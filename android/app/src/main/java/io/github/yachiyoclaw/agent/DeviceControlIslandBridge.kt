package io.github.yachiyoclaw.agent

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.drawable.Icon
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.core.content.ContextCompat
import io.github.yachiyoclaw.MainActivity
import io.github.yachiyoclaw.liveisland.LiveIslandCapabilities
import io.github.yachiyoclaw.liveisland.LiveIslandNotificationEnhancer
import io.github.yachiyoclaw.liveisland.LiveIslandScene
import io.github.yachiyoclaw.liveisland.LiveIslandSpec
import io.github.yachiyoclaw.liveisland.LiveIslandSupportTier
import io.github.yachiyoclaw.liveisland.LiveIslandVendorPolicy
import io.github.yachiyoclaw.liveisland.XiaomiHyperIslandPayload
import io.github.yachiyoclaw.liveisland.YachiyoLiveIslandPlugin
import java.util.Locale

data class DeviceControlCopy(
    val isChinese: Boolean,
    val smallLabel: String,
    val title: String,
    val defaultSubtitle: String,
    val stopActionLabel: String,
    val capsuleTitle: String,
    val capsuleStopLabel: String,
    val sidePillStopLabel: String,
    val sidePillContentDescription: String,
)

fun interface ThrottleCancellable {
    fun cancel()
}

fun interface ThrottleScheduler {
    fun schedule(delayMs: Long, task: Runnable): ThrottleCancellable
}

/**
 * Pure-JVM 400ms coalescing throttler for device-control live island updates.
 *
 * - Initial [show] publishes immediately.
 * - Rapid [update] calls inside [windowMs] coalesce and guarantee trailing delivery of the latest text.
 * - [hide] cancels any pending trailing task immediately and invalidates the generation token so
 *   zero stale notifications can ever fire after dismissal.
 */
class DeviceControlUpdateThrottler(
    private val windowMs: Long = DeviceControlIslandBridge.THROTTLE_WINDOW_MS,
    private val clockMs: () -> Long,
    private val scheduler: ThrottleScheduler,
    private val onPublish: (text: String, isInitialShow: Boolean) -> Unit,
    private val onDismiss: () -> Unit,
) {
    private val lock = Any()
    private val effectiveWindowMs = windowMs.coerceAtLeast(1L)

    private var active = false
    private var generation = 0L
    private var lastPublishAtMs = Long.MIN_VALUE
    private var lastPublishedNormalized: String? = null
    private var pendingText: String? = null
    private var hasPendingUpdate = false
    private var pendingHandle: ThrottleCancellable? = null

    fun isActive(): Boolean = synchronized(lock) { active }

    fun show(initialText: String) {
        synchronized(lock) {
            cancelPendingLocked()
            generation += 1L
            active = true
            lastPublishAtMs = clockMs()
            lastPublishedNormalized = initialText.trim()
            onPublish(initialText, true)
        }
    }

    fun update(text: String) {
        synchronized(lock) {
            if (!active) return
            val normalized = text.trim()
            val now = clockMs()
            val elapsed = if (lastPublishAtMs == Long.MIN_VALUE) {
                effectiveWindowMs
            } else {
                (now - lastPublishAtMs).coerceAtLeast(0L)
            }

            if (pendingHandle == null && elapsed >= effectiveWindowMs) {
                if (normalized == lastPublishedNormalized) return
                lastPublishAtMs = now
                lastPublishedNormalized = normalized
                onPublish(text, false)
                return
            }

            pendingText = text
            hasPendingUpdate = true
            if (pendingHandle == null) {
                val delayMs = (effectiveWindowMs - elapsed).coerceAtLeast(1L)
                val expectedGeneration = generation
                pendingHandle = scheduler.schedule(delayMs, Runnable { flushPending(expectedGeneration) })
            }
        }
    }

    fun hide() {
        synchronized(lock) {
            cancelPendingLocked()
            active = false
            generation += 1L
            lastPublishAtMs = Long.MIN_VALUE
            lastPublishedNormalized = null
            onDismiss()
        }
    }

    private fun flushPending(expectedGeneration: Long) {
        synchronized(lock) {
            if (!active || generation != expectedGeneration) return
            pendingHandle = null
            if (!hasPendingUpdate) return
            val textToEmit = pendingText ?: ""
            pendingText = null
            hasPendingUpdate = false
            val normalized = textToEmit.trim()
            if (normalized == lastPublishedNormalized) return
            lastPublishAtMs = clockMs()
            lastPublishedNormalized = normalized
            onPublish(textToEmit, false)
        }
    }

    private fun cancelPendingLocked() {
        try {
            pendingHandle?.cancel()
        } catch (_: Throwable) {
            // Cancellation failure must never block hide/show transitions.
        }
        pendingHandle = null
        pendingText = null
        hasPendingUpdate = false
    }
}

/**
 * Dedicated Live Island & ongoing notification bridge for "AI 正在操控手机" (`YachiyoDeviceAccessPlugin`).
 *
 * - Publishes a dedicated ongoing notification (`NOTIFICATION_ID = 4302`) on the silent
 *   `yachiyo_live_island` channel with coral/cinnabar alert accent (`#FFEA4C5C`), ultra-short
 *   small-island label (`操控中` / `AI`), live step detail, and a package-scoped non-exported
 *   Stop Action (`停止接管` / `Stop`).
 * - Coalesces rapid `updateOperationOverlay(text)` bursts with a 400ms trailing window and
 *   cancels pending updates immediately on hide.
 * - Exposes an honest [shouldUseMinimalIslandMode] predicate that returns `true` ONLY when a real
 *   OS island is genuinely active (never hiding the fallback top capsule when the island won't show).
 */
class DeviceControlIslandBridge(context: Context) {
    private val appContext: Context = context.applicationContext ?: context
    private val mainHandler = Handler(Looper.getMainLooper())

    @Volatile
    private var sessionStartMillis: Long = 0L

    private val throttler = DeviceControlUpdateThrottler(
        windowMs = THROTTLE_WINDOW_MS,
        clockMs = { SystemClock.elapsedRealtime() },
        scheduler = ThrottleScheduler { delayMs, task ->
            mainHandler.postDelayed(task, delayMs)
            ThrottleCancellable { mainHandler.removeCallbacks(task) }
        },
        onPublish = { text, isInitialShow -> publishNotification(text, isInitialShow) },
        onDismiss = { dismissNotification() },
    )

    fun show(initialText: String?) {
        sessionStartMillis = System.currentTimeMillis()
        throttler.show(initialText ?: "")
    }

    fun update(text: String?) {
        throttler.update(text ?: "")
    }

    fun hide() {
        sessionStartMillis = 0L
        throttler.hide()
    }

    private fun publishNotification(text: String, isInitialShow: Boolean) {
        try {
            if (!hasNotificationPermission(appContext)) return
            val manager = appContext.getSystemService(NotificationManager::class.java) ?: return
            ensureLiveIslandChannel(manager)

            val locale = resolveContextLocale(appContext)
            val copy = resolveCopy(locale)
            val startMs = sessionStartMillis.takeIf { it > 0L } ?: System.currentTimeMillis()
            val stopPendingIntent = buildStopPendingIntent(appContext)
            val spec = buildLiveIslandSpec(
                detailText = text,
                isInitialShow = isInitialShow,
                sessionStartMillis = startMs,
                locale = locale,
            ).copy(
                actionIntent = stopPendingIntent,
            )

            val launchIntent = Intent(appContext, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra(YachiyoLiveIslandPlugin.EXTRA_LIVE_ISLAND_ID, ACTIVITY_ID)
                putExtra(YachiyoLiveIslandPlugin.EXTRA_LIVE_ISLAND_SCENE, LiveIslandScene.AGENT.wireValue)
            }
            val launchPendingIntent = PendingIntent.getActivity(
                appContext,
                NOTIFICATION_ID,
                launchIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )

            val stopIcon = try {
                Icon.createWithResource(appContext, android.R.drawable.ic_menu_close_clear_cancel)
            } catch (_: Throwable) {
                null
            }
            val stopAction = Notification.Action.Builder(
                stopIcon,
                copy.stopActionLabel,
                stopPendingIntent,
            ).build()

            val smallIconRes = XiaomiHyperIslandPayload.resolveStatusBarSmallIconRes(appContext)
            val builder = Notification.Builder(appContext, CHANNEL_ID)
                .setSmallIcon(smallIconRes)
                .setContentTitle(spec.title)
                .setContentText(spec.subtitle)
                .setContentIntent(launchPendingIntent)
                .setOngoing(true)
                .setAutoCancel(false)
                .setOnlyAlertOnce(true)
                .setCategory(Notification.CATEGORY_SERVICE)
                .setColor(ALERT_ACCENT_ARGB)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setShowWhen(true)
                .setUsesChronometer(true)
                .setWhen(startMs)
                .addAction(stopAction)
            XiaomiHyperIslandPayload.resolveLargeAppIcon(appContext)?.let { builder.setLargeIcon(it) }

            LiveIslandNotificationEnhancer.enhance(
                context = appContext,
                builder = builder,
                spec = spec,
                respectEnabledPreference = true,
            )

            val notification = LiveIslandNotificationEnhancer.buildAndVerify(builder)
            manager.notify(NOTIFICATION_ID, notification)
        } catch (_: Throwable) {
            // Revoked notification permission or OEM rate limits must never disrupt device control.
        }
    }

    private fun dismissNotification() {
        try {
            LiveIslandNotificationEnhancer.markDismissed(ACTIVITY_ID)
            val manager = appContext.getSystemService(NotificationManager::class.java)
            manager?.cancel(NOTIFICATION_ID)
        } catch (_: Throwable) {
            // Ignore notification cancellation quirks during teardown.
        }
    }

    private fun ensureLiveIslandChannel(manager: NotificationManager) {
        try {
            val channel = NotificationChannel(
                CHANNEL_ID,
                CHANNEL_NAME,
                NotificationManager.IMPORTANCE_DEFAULT,
            ).apply {
                description = CHANNEL_DESCRIPTION
                setSound(null, null)
                enableVibration(false)
                enableLights(false)
                setShowBadge(false)
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            }
            manager.createNotificationChannel(channel)
        } catch (_: RuntimeException) {
            // Ignore OEM channel creation quirks.
        }
    }

    companion object {
        const val NOTIFICATION_ID = 4302
        const val ACTIVITY_ID = "device-control"
        const val CHANNEL_ID = YachiyoLiveIslandPlugin.CHANNEL_ID
        const val ACTION_STOP_DEVICE_CONTROL = "io.github.yachiyoclaw.action.STOP_DEVICE_CONTROL"
        const val ALERT_ACCENT_COLOR = "#FFEA4C5C"
        @JvmField
        val ALERT_ACCENT_ARGB: Int = 0xFFEA4C5C.toInt()
        const val THROTTLE_WINDOW_MS = 400L
        const val SHORT_TEXT_MAX_CHARS = 4
        const val DETAIL_MAX_CHARS = 120

        private const val STOP_REQUEST_CODE = 43_021
        private const val CHANNEL_NAME = "实时活动与超级岛"
        private const val CHANNEL_DESCRIPTION = "用于展示 AI 生成、本地模型推理、语音对话和构建进度的实时胶囊。"

        /**
         * Pure-JVM honest predicate deciding whether `YachiyoDeviceAccessPlugin` may auto-hide the
         * top status capsule and switch to minimal island mode (edge glow + draggable side stop pill).
         *
         * Returns `true` ONLY when notifications are granted, Live Island is enabled, AND the real
         * OS island is genuinely active (Xiaomi `canShowXiaomiFocus == true`, Android 16+ with
         * `promotedOngoingGranted == true` and not rejected by `hasPromotableCharacteristics()`,
         * or a non-whitelist-gated active native protocol).
         */
        @JvmStatic
        fun shouldUseMinimalIslandMode(
            capabilities: LiveIslandCapabilities,
            liveIslandEnabled: Boolean,
        ): Boolean {
            if (!liveIslandEnabled || !capabilities.notificationsGranted || !capabilities.supported) {
                return false
            }
            if (capabilities.canShowXiaomiFocus) {
                return true
            }
            if (capabilities.supportsAndroidLiveUpdates) {
                return capabilities.promotedOngoingGranted == true && capabilities.promotableVerified != false
            }
            return capabilities.supportTier == LiveIslandSupportTier.NATIVE_PROTOCOL &&
                !capabilities.requiresRomWhitelist &&
                capabilities.supportsPromotedOngoing
        }

        /**
         * Runtime Android helper evaluating [shouldUseMinimalIslandMode] with live permission and
         * OEM capability checks. Fails safe to `false` so the fallback top capsule is never hidden
         * unless the OS island is genuinely active.
         */
        @JvmStatic
        @JvmOverloads
        fun shouldUseMinimalIslandMode(
            context: Context,
            forceRefresh: Boolean = true,
        ): Boolean {
            return try {
                val appContext = context.applicationContext ?: context
                if (!hasNotificationPermission(appContext)) return false
                val liveIslandEnabled = LiveIslandNotificationEnhancer.isEnabled(appContext)
                if (!liveIslandEnabled) return false
                val capabilities = LiveIslandVendorPolicy.resolveCapabilities(appContext, forceRefresh = forceRefresh)
                shouldUseMinimalIslandMode(capabilities, liveIslandEnabled)
            } catch (_: Throwable) {
                false
            }
        }

        @JvmStatic
        fun hasNotificationPermission(context: Context): Boolean {
            return try {
                val appContext = context.applicationContext ?: context
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    val granted = ContextCompat.checkSelfPermission(
                        appContext,
                        Manifest.permission.POST_NOTIFICATIONS,
                    ) == PackageManager.PERMISSION_GRANTED
                    if (!granted) return false
                }
                val manager = appContext.getSystemService(NotificationManager::class.java)
                manager?.areNotificationsEnabled() ?: true
            } catch (_: Throwable) {
                false
            }
        }

        @JvmStatic
        fun buildStopPendingIntent(context: Context): PendingIntent {
            val appContext = context.applicationContext ?: context
            val stopIntent = Intent(ACTION_STOP_DEVICE_CONTROL).apply {
                setPackage(appContext.packageName)
            }
            return PendingIntent.getBroadcast(
                appContext,
                STOP_REQUEST_CODE,
                stopIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
        }

        @JvmStatic
        @JvmOverloads
        fun resolveCopy(locale: Locale = Locale.getDefault()): DeviceControlCopy {
            val isZh = locale.language.equals("zh", ignoreCase = true)
            return if (isZh) {
                DeviceControlCopy(
                    isChinese = true,
                    smallLabel = "操控中",
                    title = "Yachiyo 正在操控手机",
                    defaultSubtitle = "AI 正在执行屏幕操作，可随时停止",
                    stopActionLabel = "停止接管",
                    capsuleTitle = "Yachiyo 正在操控手机",
                    capsuleStopLabel = "停止",
                    sidePillStopLabel = "停",
                    sidePillContentDescription = "停止 AI 操控手机",
                )
            } else {
                DeviceControlCopy(
                    isChinese = false,
                    smallLabel = "AI",
                    title = "Yachiyo is controlling your device",
                    defaultSubtitle = "AI is performing screen actions",
                    stopActionLabel = "Stop",
                    capsuleTitle = "Yachiyo is controlling your device",
                    capsuleStopLabel = "Stop",
                    sidePillStopLabel = "Stop",
                    sidePillContentDescription = "Stop AI device control",
                )
            }
        }

        @JvmStatic
        @JvmOverloads
        fun clampShortLabel(
            raw: String?,
            locale: Locale = Locale.getDefault(),
            maxChars: Int = SHORT_TEXT_MAX_CHARS,
        ): String {
            val limit = maxChars.coerceAtLeast(1)
            val cleaned = collapseWhitespace(raw)
            val candidate = cleaned.ifEmpty { resolveCopy(locale).smallLabel }
            return XiaomiHyperIslandPayload.clampShortText(candidate, limit)
        }

        @JvmStatic
        @JvmOverloads
        fun formatStepDetail(
            raw: String?,
            locale: Locale = Locale.getDefault(),
            maxChars: Int = DETAIL_MAX_CHARS,
        ): String {
            val limit = maxChars.coerceAtLeast(4)
            val cleaned = collapseWhitespace(raw)
            if (cleaned.isEmpty()) return resolveCopy(locale).defaultSubtitle
            val totalCodePoints = cleaned.codePointCount(0, cleaned.length)
            if (totalCodePoints <= limit) return cleaned
            // Keep the trailing latest action when streaming text exceeds the notification line budget.
            val startIndex = cleaned.offsetByCodePoints(0, totalCodePoints - (limit - 1))
            return "\u2026" + cleaned.substring(startIndex)
        }

        @JvmStatic
        @JvmOverloads
        fun buildLiveIslandSpec(
            detailText: String?,
            isInitialShow: Boolean,
            sessionStartMillis: Long,
            locale: Locale = Locale.getDefault(),
            shortLabelOverride: String? = null,
        ): LiveIslandSpec {
            val copy = resolveCopy(locale)
            val shortText = clampShortLabel(shortLabelOverride, locale, SHORT_TEXT_MAX_CHARS)
            val detail = formatStepDetail(detailText, locale, DETAIL_MAX_CHARS)
            return LiveIslandSpec(
                id = ACTIVITY_ID,
                scene = LiveIslandScene.AGENT,
                title = copy.title,
                subtitle = detail,
                shortText = shortText,
                progress = null,
                indeterminate = false,
                accentColor = ALERT_ACCENT_COLOR,
                ongoing = true,
                expandOnFirstShow = isInitialShow,
                showChronometer = true,
                whenMillis = sessionStartMillis,
                ticker = "${copy.title} · $shortText",
                categoryOverride = Notification.CATEGORY_SERVICE,
                actionLabel = copy.stopActionLabel,
            )
        }

        private fun resolveContextLocale(context: Context): Locale {
            return try {
                val locales = context.resources?.configuration?.locales
                if (locales != null && !locales.isEmpty) {
                    locales.get(0) ?: Locale.getDefault()
                } else {
                    Locale.getDefault()
                }
            } catch (_: Throwable) {
                Locale.getDefault()
            }
        }

        private fun collapseWhitespace(raw: String?): String {
            if (raw.isNullOrEmpty()) return ""
            val sb = StringBuilder(raw.length)
            var lastWasSpace = true
            for (ch in raw) {
                val isControl = ch.code < 0x20 || ch.code == 0x7F
                if (ch.isWhitespace() || isControl) {
                    if (!lastWasSpace) {
                        sb.append(' ')
                        lastWasSpace = true
                    }
                } else {
                    sb.append(ch)
                    lastWasSpace = false
                }
            }
            if (sb.isNotEmpty() && sb[sb.length - 1] == ' ') {
                sb.setLength(sb.length - 1)
            }
            return sb.toString()
        }
    }
}
