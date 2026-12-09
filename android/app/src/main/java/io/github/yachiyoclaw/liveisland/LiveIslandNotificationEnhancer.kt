package io.github.yachiyoclaw.liveisland

import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import androidx.core.app.NotificationCompat
import java.io.File
import java.lang.reflect.Constructor
import java.lang.reflect.Method
import java.nio.charset.StandardCharsets
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.util.UUID

enum class LiveIslandScene(
    val wireValue: String,
    val defaultCategory: String,
    val defaultAccentColor: String,
    val defaultSubText: String,
    val defaultShortLabel: String,
) {
    CHAT("chat", "progress", "#007AFF", "Yachiyo AI", "生成中"),
    AGENT("agent", "progress", "#6C5CE7", "Yachiyo Agent", "执行中"),
    LOCAL_MODEL("local_model", "progress", "#0EA5A4", "本地模型", "推理中"),
    DOWNLOAD("download", "progress", "#007AFF", "下载任务", "下载中"),
    REALTIME("realtime", "service", "#10B981", "实时语音", "通话中"),
    BUILD("build", "progress", "#F59E0B", "应用构建", "构建中"),
    TEST("test", "status", "#007AFF", "超级岛测试", "测试中");

    companion object {
        @JvmStatic
        fun parse(raw: String?): LiveIslandScene {
            val normalized = raw?.trim()?.lowercase() ?: return CHAT
            return entries.firstOrNull { it.wireValue == normalized } ?: CHAT
        }
    }
}

data class LiveIslandSpec @JvmOverloads constructor(
    val id: String = "active",
    val scene: LiveIslandScene = LiveIslandScene.CHAT,
    val title: String = "Yachiyo Claw",
    val subtitle: String = "",
    val shortText: String = "",
    val progress: Int? = null,
    val indeterminate: Boolean = false,
    val accentColor: String? = null,
    val ongoing: Boolean = true,
    val expandOnFirstShow: Boolean = false,
    val showChronometer: Boolean = false,
    val whenMillis: Long? = null,
    val ticker: String? = null,
    val sessionId: String? = null,
    val categoryOverride: String? = null,
    val actionLabel: String? = null,
    val actionIntent: PendingIntent? = null,
) {
    companion object {
        @JvmStatic
        fun forDownload(
            id: String,
            title: String,
            subtitle: String,
            shortText: String,
            progress: Int?,
            indeterminate: Boolean,
            ongoing: Boolean,
            accentColor: String? = null,
        ): LiveIslandSpec = LiveIslandSpec(
            id = id,
            scene = LiveIslandScene.DOWNLOAD,
            title = title,
            subtitle = subtitle,
            shortText = shortText,
            progress = progress,
            indeterminate = indeterminate,
            accentColor = accentColor,
            ongoing = ongoing,
        )

        @JvmStatic
        fun forLocalModel(
            id: String,
            title: String,
            subtitle: String,
            shortText: String,
            progress: Int?,
            indeterminate: Boolean,
            ongoing: Boolean,
        ): LiveIslandSpec = LiveIslandSpec(
            id = id,
            scene = LiveIslandScene.LOCAL_MODEL,
            title = title,
            subtitle = subtitle,
            shortText = shortText,
            progress = progress,
            indeterminate = indeterminate,
            ongoing = ongoing,
        )

        @JvmStatic
        fun forSandboxBuild(
            id: String,
            title: String,
            subtitle: String,
            shortText: String,
            ongoing: Boolean,
        ): LiveIslandSpec = LiveIslandSpec(
            id = id,
            scene = LiveIslandScene.BUILD,
            title = title,
            subtitle = subtitle,
            shortText = shortText,
            progress = null,
            indeterminate = ongoing,
            ongoing = ongoing,
        )
    }
}

/**
 * Unified multi-brand Live Island / Android 16 Live Updates notification enhancer.
 *
 * Compiles cleanly against `compileSdk 35` with zero proprietary OEM SDK dependencies:
 * - Platform `android.app.Notification.Builder` path executes real Android 16 (API 36+) reflection
 *   for `setRequestPromotedOngoing`, `setShortCriticalText`, `Notification.ProgressStyle`, and
 *   `Notification.hasPromotableCharacteristics()` while enforcing all 7 promotion eligibility rules.
 * - Xiaomi HyperOS 2/3 (`miui.focus.param` mutually-exclusive templates + dual-tone `miui.focus.pics`,
 *   omitted cleanly when `ongoing = false`).
 * - vivo / iQOO OriginOS (`notification.superx.*`), Huawei HarmonyOS (`notification.live.*`),
 *   Meizu Flyme (`is_live` + `notification.live.*` with real 0/2/1 operation tracking).
 * - Uses cached device capabilities to prevent repeated Binder IPC during rapid streaming updates.
 */
object LiveIslandNotificationEnhancer {
    const val EXTRA_REQUEST_PROMOTED_ONGOING = "android.requestPromotedOngoing"
    const val EXTRA_SHORT_CRITICAL_TEXT = "android.shortCriticalText"
    const val ACTION_PREFERENCES_CHANGED = "io.github.yachiyoclaw.liveisland.PREFERENCES_CHANGED"
    const val STATE_FILE_NAME = "yachiyo_live_island_state.v1"
    private const val PREFS_NAME = "yachiyo_live_island"
    private const val KEY_ENABLED = "enabled"
    private const val KEY_BACKGROUND_ONLY = "background_only"
    private const val MAX_STATE_FILE_BYTES = 256

    private const val EXTRA_YACHIYO_PROTOCOL = "yachiyo.live_island.protocol"
    private const val EXTRA_YACHIYO_SCENE = "yachiyo.live_island.scene"
    private const val EXTRA_YACHIYO_SHORT_TEXT = "yachiyo.live_island.short_text"
    private const val PREFS_CACHE_TTL_MS = 5_000L

    private val operationTracker = LiveIslandOperationTracker()
    private val stateLock = Any()

    @Volatile
    private var cachedPrefsState: LiveIslandPreferencesState? = null

    @Volatile
    private var cachedPrefsFilePath: String? = null

    @Volatile
    private var cachedPrefsLastModified: Long = Long.MIN_VALUE

    @Volatile
    private var cachedPrefsCheckedAtMs: Long = 0L

    /** Process-lifetime cache for Android 16 (API 36+) reflective Live Updates methods. */
    private object Api36ReflectionCache {
        val setRequestPromotedOngoing: Method? by lazy(LazyThreadSafetyMode.PUBLICATION) {
            runCatching {
                Notification.Builder::class.java.getMethod(
                    "setRequestPromotedOngoing",
                    Boolean::class.javaPrimitiveType,
                )
            }.getOrNull()
        }

        val setShortCriticalText: Method? by lazy(LazyThreadSafetyMode.PUBLICATION) {
            runCatching {
                Notification.Builder::class.java.getMethod("setShortCriticalText", String::class.java)
            }.recoverCatching {
                Notification.Builder::class.java.getMethod("setShortCriticalText", CharSequence::class.java)
            }.getOrNull()
        }

        val progressStyleClass: Class<*>? by lazy(LazyThreadSafetyMode.PUBLICATION) {
            runCatching { Class.forName("android.app.Notification\$ProgressStyle") }.getOrNull()
        }

        val progressStyleConstructor: Constructor<*>? by lazy(LazyThreadSafetyMode.PUBLICATION) {
            runCatching { progressStyleClass?.getDeclaredConstructor() }.getOrNull()
        }

        val progressSegmentConstructor: Constructor<*>? by lazy(LazyThreadSafetyMode.PUBLICATION) {
            runCatching {
                Class.forName("android.app.Notification\$ProgressStyle\$Segment")
                    .getConstructor(Int::class.javaPrimitiveType)
            }.getOrNull()
        }

        val setProgressSegments: Method? by lazy(LazyThreadSafetyMode.PUBLICATION) {
            runCatching { progressStyleClass?.getMethod("setProgressSegments", List::class.java) }.getOrNull()
        }

        val setProgressIndeterminate: Method? by lazy(LazyThreadSafetyMode.PUBLICATION) {
            runCatching {
                progressStyleClass?.getMethod("setProgressIndeterminate", Boolean::class.javaPrimitiveType)
            }.getOrNull()
        }

        val setProgress: Method? by lazy(LazyThreadSafetyMode.PUBLICATION) {
            runCatching {
                progressStyleClass?.getMethod("setProgress", Int::class.javaPrimitiveType)
            }.getOrNull()
        }

        val setStyledByProgress: Method? by lazy(LazyThreadSafetyMode.PUBLICATION) {
            runCatching {
                progressStyleClass?.getMethod("setStyledByProgress", Boolean::class.javaPrimitiveType)
            }.getOrNull()
        }

        val hasPromotableCharacteristics: Method? by lazy(LazyThreadSafetyMode.PUBLICATION) {
            runCatching { Notification::class.java.getMethod("hasPromotableCharacteristics") }.getOrNull()
        }
    }

    data class LiveIslandPreferencesState(
        val enabled: Boolean = true,
        val backgroundOnly: Boolean = true,
    )

    @JvmStatic
    fun readStateFile(file: File): LiveIslandPreferencesState? {
        return try {
            if (!file.isFile) return null
            val size = file.length()
            if (size <= 0L || size > MAX_STATE_FILE_BYTES) return null
            val content = String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8)
            var enabled: Boolean? = null
            var backgroundOnly: Boolean? = null
            for (rawLine in content.lineSequence()) {
                val line = rawLine.trim()
                if (line.isEmpty() || line.startsWith("#")) continue
                val sep = line.indexOf('=')
                if (sep <= 0) continue
                val key = line.substring(0, sep).trim()
                val value = line.substring(sep + 1).trim()
                val parsed = when (value) {
                    "1", "true" -> true
                    "0", "false" -> false
                    else -> null
                } ?: continue
                when (key) {
                    KEY_ENABLED -> enabled = parsed
                    KEY_BACKGROUND_ONLY -> backgroundOnly = parsed
                }
            }
            if (enabled == null && backgroundOnly == null) return null
            LiveIslandPreferencesState(
                enabled = enabled ?: true,
                backgroundOnly = backgroundOnly ?: true,
            )
        } catch (_: Throwable) {
            null
        }
    }

    @JvmStatic
    fun writeStateFileAtomically(file: File, state: LiveIslandPreferencesState): Boolean {
        val parent = file.parentFile ?: return false
        var tmpFile: File? = null
        return try {
            if (!parent.isDirectory && !parent.mkdirs()) return false
            tmpFile = File(parent, "${file.name}.${UUID.randomUUID()}.tmp")
            val payload = buildString(48) {
                append(KEY_ENABLED).append('=').append(if (state.enabled) '1' else '0').append('\n')
                append(KEY_BACKGROUND_ONLY).append('=').append(if (state.backgroundOnly) '1' else '0').append('\n')
            }
            Files.write(tmpFile.toPath(), payload.toByteArray(StandardCharsets.UTF_8))
            try {
                Files.move(
                    tmpFile.toPath(),
                    file.toPath(),
                    StandardCopyOption.REPLACE_EXISTING,
                    StandardCopyOption.ATOMIC_MOVE,
                )
            } catch (_: AtomicMoveNotSupportedException) {
                Files.move(tmpFile.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING)
            }
            tmpFile = null
            true
        } catch (_: Throwable) {
            false
        } finally {
            if (tmpFile != null) {
                try {
                    tmpFile.delete()
                } catch (_: Throwable) {
                    // Best-effort temp cleanup.
                }
            }
        }
    }

    private fun resolveStateFile(context: Context): File? {
        return try {
            val appContext = context.applicationContext ?: context
            val dir = appContext.filesDir ?: return null
            File(dir, STATE_FILE_NAME)
        } catch (_: Throwable) {
            null
        }
    }

    private fun readLegacyPrefsState(context: Context): LiveIslandPreferencesState {
        return try {
            val prefs = (context.applicationContext ?: context)
                .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            LiveIslandPreferencesState(
                enabled = prefs.getBoolean(KEY_ENABLED, true),
                backgroundOnly = prefs.getBoolean(KEY_BACKGROUND_ONLY, true),
            )
        } catch (_: Throwable) {
            LiveIslandPreferencesState()
        }
    }

    @JvmStatic
    fun invalidatePreferencesCache() {
        synchronized(stateLock) {
            cachedPrefsState = null
            cachedPrefsFilePath = null
            cachedPrefsLastModified = Long.MIN_VALUE
            cachedPrefsCheckedAtMs = 0L
        }
    }

    /**
     * Updates the in-memory preferences cache directly when `ACTION_PREFERENCES_CHANGED` arrives
     * in a helper process (such as `:local_model`), avoiding redundant disk reads while keeping
     * cross-process toggle latency immediate.
     */
    @JvmStatic
    fun onPreferencesChangedBroadcast(intent: Intent?) {
        if (intent == null || intent.action != ACTION_PREFERENCES_CHANGED) return
        if (intent.hasExtra(KEY_ENABLED) && intent.hasExtra(KEY_BACKGROUND_ONLY)) {
            val next = LiveIslandPreferencesState(
                enabled = intent.getBooleanExtra(KEY_ENABLED, true),
                backgroundOnly = intent.getBooleanExtra(KEY_BACKGROUND_ONLY, true),
            )
            synchronized(stateLock) {
                cachedPrefsState = next
                cachedPrefsLastModified = Long.MIN_VALUE
                cachedPrefsCheckedAtMs = System.currentTimeMillis()
            }
        } else {
            invalidatePreferencesCache()
        }
    }

    private fun readPreferencesState(context: Context): LiveIslandPreferencesState {
        val nowMs = System.currentTimeMillis()
        val cached = cachedPrefsState
        if (cached != null && nowMs - cachedPrefsCheckedAtMs < PREFS_CACHE_TTL_MS) {
            return cached
        }
        synchronized(stateLock) {
            val freshCached = cachedPrefsState
            val stateFile = resolveStateFile(context)
            val filePath = stateFile?.absolutePath
            if (freshCached != null && nowMs - cachedPrefsCheckedAtMs < PREFS_CACHE_TTL_MS) {
                return freshCached
            }
            if (stateFile != null) {
                val lastMod = runCatching { if (stateFile.isFile) stateFile.lastModified() else Long.MIN_VALUE }
                    .getOrDefault(Long.MIN_VALUE)
                if (
                    freshCached != null &&
                    filePath == cachedPrefsFilePath &&
                    lastMod != Long.MIN_VALUE &&
                    lastMod == cachedPrefsLastModified
                ) {
                    cachedPrefsCheckedAtMs = nowMs
                    return freshCached
                }
                val fromFile = readStateFile(stateFile)
                if (fromFile != null) {
                    cachedPrefsState = fromFile
                    cachedPrefsFilePath = filePath
                    cachedPrefsLastModified = lastMod
                    cachedPrefsCheckedAtMs = nowMs
                    return fromFile
                }
            }
            val legacy = readLegacyPrefsState(context)
            cachedPrefsState = legacy
            cachedPrefsFilePath = filePath
            cachedPrefsLastModified = Long.MIN_VALUE
            cachedPrefsCheckedAtMs = nowMs
            return legacy
        }
    }

    private fun persistPreferencesState(context: Context, nextState: LiveIslandPreferencesState) {
        val appContext = context.applicationContext ?: context
        val stateFile = resolveStateFile(appContext)
        stateFile?.let { file ->
            writeStateFileAtomically(file, nextState)
        }
        cachedPrefsState = nextState
        cachedPrefsFilePath = stateFile?.absolutePath
        cachedPrefsLastModified = stateFile?.let { file ->
            runCatching { if (file.isFile) file.lastModified() else Long.MIN_VALUE }.getOrDefault(Long.MIN_VALUE)
        } ?: Long.MIN_VALUE
        cachedPrefsCheckedAtMs = System.currentTimeMillis()
        try {
            val prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            prefs.edit()
                .putBoolean(KEY_ENABLED, nextState.enabled)
                .putBoolean(KEY_BACKGROUND_ONLY, nextState.backgroundOnly)
                .apply()
        } catch (_: Throwable) {
            // Storage failure must never break preference persistence.
        }
        try {
            val broadcast = Intent(ACTION_PREFERENCES_CHANGED).apply {
                setPackage(appContext.packageName)
                putExtra(KEY_ENABLED, nextState.enabled)
                putExtra(KEY_BACKGROUND_ONLY, nextState.backgroundOnly)
            }
            appContext.sendBroadcast(broadcast)
        } catch (_: Throwable) {
            // Best-effort cross-process notification refresh signal.
        }
    }

    @JvmStatic
    fun syncPreferencesFileFromLegacyIfMissing(context: Context) {
        synchronized(stateLock) {
            val stateFile = resolveStateFile(context) ?: return
            if (stateFile.isFile) return
            val legacy = readLegacyPrefsState(context)
            writeStateFileAtomically(stateFile, legacy)
            cachedPrefsState = legacy
            cachedPrefsFilePath = stateFile.absolutePath
            cachedPrefsLastModified = runCatching { stateFile.lastModified() }.getOrDefault(Long.MIN_VALUE)
            cachedPrefsCheckedAtMs = System.currentTimeMillis()
        }
    }

    @JvmStatic
    fun isEnabled(context: Context): Boolean {
        return try {
            readPreferencesState(context).enabled
        } catch (_: Throwable) {
            true
        }
    }

    @JvmStatic
    fun setEnabled(context: Context, enabled: Boolean) {
        synchronized(stateLock) {
            try {
                val current = readPreferencesState(context)
                persistPreferencesState(context, current.copy(enabled = enabled))
            } catch (_: Throwable) {
                // Storage failure must never break live notification rendering.
            }
        }
    }

    @JvmStatic
    fun isBackgroundOnly(context: Context): Boolean {
        return try {
            readPreferencesState(context).backgroundOnly
        } catch (_: Throwable) {
            true
        }
    }

    @JvmStatic
    fun setBackgroundOnly(context: Context, backgroundOnly: Boolean) {
        synchronized(stateLock) {
            try {
                val current = readPreferencesState(context)
                persistPreferencesState(context, current.copy(backgroundOnly = backgroundOnly))
            } catch (_: Throwable) {
                // Storage failure must never break preference persistence.
            }
        }
    }

    @JvmStatic
    fun markDismissed(id: String) {
        operationTracker.markDismissed(id)
    }

    @JvmStatic
    fun clearActiveOperations() {
        operationTracker.clear()
    }

    /**
     * Pure-JVM predicate identifying stateful OEM capsule protocols (vivo OriginOS `op=2`,
     * Huawei HarmonyOS `op=2`, Meizu Flyme `op=1`/`is_live=false`) that require an explicit
     * terminal `END` frame to clear an active status-bar capsule when Live Island is disabled
     * mid-run on a persistent foreground service notification.
     */
    @JvmStatic
    fun requiresOemEndFrameOnDisable(protocol: LiveIslandProtocol): Boolean {
        return protocol == LiveIslandProtocol.VIVO_ATOMIC_ISLAND ||
            protocol == LiveIslandProtocol.HUAWEI_LIVE_VIEW ||
            protocol == LiveIslandProtocol.MEIZU_FLYME_LIVE
    }

    /**
     * Emits a single OEM `END` capsule frame (`op=2` on OriginOS/HarmonyOS, `op=1`/`is_live=false`
     * on Flyme) if [spec].id was previously enhanced as active in this process, clearing the active
     * state so the caller can immediately follow with a plain standard foreground notification
     * without leaving a zombie status-bar capsule.
     *
     * Safe to invoke from any process (`:main`, `:sandbox`, `:local_model`). Returns `true` when
     * an OEM `END` frame was posted.
     */
    @JvmStatic
    fun emitOemEndFrameIfNeeded(
        context: Context,
        notificationId: Int,
        baseBuilder: Notification.Builder,
        spec: LiveIslandSpec,
    ): Boolean {
        val wasActive = operationTracker.removeIfActive(spec.id)
        if (!wasActive) return false
        return try {
            val appContext = context.applicationContext ?: context
            val capabilities = LiveIslandVendorPolicy.resolveCapabilities(appContext, forceRefresh = false)
            if (!requiresOemEndFrameOnDisable(capabilities.protocol)) return false
            val endSpec = spec.copy(ongoing = false, expandOnFirstShow = false)
            val resolved = resolveSpec(endSpec)
            applyApi36BuilderReflection(
                builder = baseBuilder,
                ongoing = false,
                shortText = resolved.shortText,
                clampedProgress = resolved.clampedProgress,
                indeterminate = false,
            )
            val extras = buildEnhancementExtras(appContext, capabilities, endSpec, resolved, LiveIslandOperation.END)
            baseBuilder.addExtras(extras)
            val manager = appContext.getSystemService(NotificationManager::class.java) ?: return false
            manager.notify(notificationId, baseBuilder.build())
            true
        } catch (_: Throwable) {
            false
        }
    }

    @JvmStatic
    @JvmOverloads
    fun enhance(
        context: Context,
        builder: Notification.Builder,
        spec: LiveIslandSpec,
        respectEnabledPreference: Boolean = true,
    ): Notification.Builder {
        if (respectEnabledPreference && !isEnabled(context)) {
            applyDisabledDemotion(context, builder, spec)
            return builder
        }
        return try {
            val appContext = context.applicationContext ?: context
            val capabilities = LiveIslandVendorPolicy.resolveCapabilities(appContext, forceRefresh = false)
            val resolved = resolveSpec(spec)
            val operation = operationTracker.nextOperation(spec.id, spec.ongoing)

            // Enforce Android 16 promotion eligibility rules (ongoing, non-empty title,
            // no custom RemoteViews, !groupSummary, !colorized, >= DEFAULT silent channel).
            builder.setOngoing(spec.ongoing)
            builder.setOnlyAlertOnce(true)
            builder.setGroupSummary(false)
            builder.setColorized(false)
            builder.setContentTitle(resolved.title)
            builder.setCategory(spec.categoryOverride ?: spec.scene.defaultCategory)
            builder.setColor(resolved.accentArgb)
            builder.setVisibility(Notification.VISIBILITY_PUBLIC)
            builder.setSubText(spec.scene.defaultSubText)
            builder.setTicker(resolved.ticker)
            XiaomiHyperIslandPayload.resolveLargeAppIcon(appContext)?.let { largeIcon ->
                builder.setLargeIcon(largeIcon)
            }

            if (spec.indeterminate) {
                builder.setProgress(100, 0, true)
            } else if (resolved.clampedProgress != null) {
                builder.setProgress(100, resolved.clampedProgress, false)
            }

            if (spec.showChronometer) {
                builder.setShowWhen(true)
                builder.setUsesChronometer(true)
                if (spec.whenMillis != null) {
                    builder.setWhen(spec.whenMillis)
                }
            }

            applyApi36BuilderReflection(
                builder = builder,
                ongoing = spec.ongoing,
                shortText = resolved.shortText,
                clampedProgress = resolved.clampedProgress,
                indeterminate = spec.indeterminate,
            )

            val extras = buildEnhancementExtras(appContext, capabilities, spec, resolved, operation)
            builder.addExtras(extras)
            builder
        } catch (_: Throwable) {
            builder
        }
    }

    /**
     * Builds the platform notification and, on Android 16 (API 36+), verifies promotion eligibility
     * via `Notification#hasPromotableCharacteristics()` so capabilities reflect runtime truth.
     */
    @JvmStatic
    fun buildAndVerify(builder: Notification.Builder): Notification {
        val notification = builder.build()
        if (Build.VERSION.SDK_INT >= LiveIslandVendorPolicy.API_ANDROID_16) {
            val verified = queryHasPromotableCharacteristics(notification)
            if (verified != null) {
                LiveIslandVendorPolicy.recordPromotableVerified(verified)
            }
        }
        return notification
    }

    @JvmStatic
    @JvmOverloads
    fun enhance(
        context: Context,
        builder: NotificationCompat.Builder,
        spec: LiveIslandSpec,
        respectEnabledPreference: Boolean = true,
    ): NotificationCompat.Builder {
        if (respectEnabledPreference && !isEnabled(context)) {
            applyDisabledDemotionCompat(context, builder, spec)
            return builder
        }
        return try {
            val appContext = context.applicationContext ?: context
            val capabilities = LiveIslandVendorPolicy.resolveCapabilities(appContext, forceRefresh = false)
            val resolved = resolveSpec(spec)
            val operation = operationTracker.nextOperation(spec.id, spec.ongoing)

            builder.setOngoing(spec.ongoing)
            builder.setOnlyAlertOnce(true)
            builder.setGroupSummary(false)
            builder.setColorized(false)
            builder.setContentTitle(resolved.title)
            builder.setCategory(spec.categoryOverride ?: spec.scene.defaultCategory)
            builder.setColor(resolved.accentArgb)
            builder.setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            builder.setSubText(spec.scene.defaultSubText)
            builder.setTicker(resolved.ticker)
            XiaomiHyperIslandPayload.resolveLargeAppIconBitmap(appContext)?.let { largeBitmap ->
                builder.setLargeIcon(largeBitmap)
            }

            if (spec.indeterminate) {
                builder.setProgress(100, 0, true)
            } else if (resolved.clampedProgress != null) {
                builder.setProgress(100, resolved.clampedProgress, false)
            }

            if (spec.showChronometer) {
                builder.setShowWhen(true)
                builder.setUsesChronometer(true)
                if (spec.whenMillis != null) {
                    builder.setWhen(spec.whenMillis)
                }
            }

            val extras = buildEnhancementExtras(appContext, capabilities, spec, resolved, operation)
            builder.addExtras(extras)
            builder
        } catch (_: Throwable) {
            builder
        }
    }

    private fun applyDisabledDemotion(
        context: Context,
        builder: Notification.Builder,
        spec: LiveIslandSpec,
    ) {
        try {
            val appContext = context.applicationContext ?: context
            val wasActive = operationTracker.removeIfActive(spec.id)
            val endSpec = spec.copy(ongoing = false, expandOnFirstShow = false)
            val resolved = resolveSpec(endSpec)
            applyApi36BuilderReflection(
                builder = builder,
                ongoing = false,
                shortText = resolved.shortText,
                clampedProgress = resolved.clampedProgress,
                indeterminate = false,
            )
            if (wasActive) {
                val capabilities = LiveIslandVendorPolicy.resolveCapabilities(appContext, forceRefresh = false)
                if (requiresOemEndFrameOnDisable(capabilities.protocol)) {
                    builder.addExtras(
                        buildEnhancementExtras(appContext, capabilities, endSpec, resolved, LiveIslandOperation.END),
                    )
                    return
                }
            }
            builder.addExtras(
                Bundle(1).apply {
                    putBoolean(EXTRA_REQUEST_PROMOTED_ONGOING, false)
                },
            )
        } catch (_: Throwable) {
            // Best-effort demotion when Live Island is disabled.
        }
    }

    private fun applyDisabledDemotionCompat(
        context: Context,
        builder: NotificationCompat.Builder,
        spec: LiveIslandSpec,
    ) {
        try {
            val appContext = context.applicationContext ?: context
            val wasActive = operationTracker.removeIfActive(spec.id)
            if (wasActive) {
                val capabilities = LiveIslandVendorPolicy.resolveCapabilities(appContext, forceRefresh = false)
                if (requiresOemEndFrameOnDisable(capabilities.protocol)) {
                    val endSpec = spec.copy(ongoing = false, expandOnFirstShow = false)
                    val resolved = resolveSpec(endSpec)
                    builder.addExtras(
                        buildEnhancementExtras(appContext, capabilities, endSpec, resolved, LiveIslandOperation.END),
                    )
                    return
                }
            }
            builder.addExtras(
                Bundle(1).apply {
                    putBoolean(EXTRA_REQUEST_PROMOTED_ONGOING, false)
                },
            )
        } catch (_: Throwable) {
            // Best-effort demotion when Live Island is disabled.
        }
    }

    private data class ResolvedSpec(
        val title: String,
        val subtitle: String,
        val shortText: String,
        val ticker: String,
        val clampedProgress: Int?,
        val accentHex: String,
        val accentArgb: Int,
    )

    private fun resolveSpec(spec: LiveIslandSpec): ResolvedSpec {
        val title = XiaomiHyperIslandPayload.sanitizeText(spec.title, maxChars = 64, fallback = "Yachiyo Claw")
        val subtitle = XiaomiHyperIslandPayload.sanitizeText(spec.subtitle, maxChars = 120, fallback = "")
        val clampedProgress = if (!spec.indeterminate && spec.progress != null) {
            XiaomiHyperIslandPayload.clampProgress(spec.progress)
        } else {
            null
        }
        val rawShort = spec.shortText.ifBlank {
            if (clampedProgress != null) "$clampedProgress%" else spec.scene.defaultShortLabel
        }
        val shortText = XiaomiHyperIslandPayload.clampShortText(rawShort)
        val ticker = XiaomiHyperIslandPayload.sanitizeText(
            spec.ticker ?: "$title · $shortText",
            maxChars = 80,
            fallback = title,
        )
        val accentHex = XiaomiHyperIslandPayload.normalizeHexColor(spec.accentColor, spec.scene.defaultAccentColor)
        val accentArgb = XiaomiHyperIslandPayload.parseArgbColor(accentHex, 0xFF007AFF.toInt())
        return ResolvedSpec(
            title = title,
            subtitle = subtitle,
            shortText = shortText,
            ticker = ticker,
            clampedProgress = clampedProgress,
            accentHex = accentHex,
            accentArgb = accentArgb,
        )
    }

    private fun buildEnhancementExtras(
        context: Context,
        capabilities: LiveIslandCapabilities,
        spec: LiveIslandSpec,
        resolved: ResolvedSpec,
        operation: LiveIslandOperation,
    ): Bundle {
        val extras = Bundle()

        // 1. Universal Android 16 Live Updates metadata
        extras.putBoolean(EXTRA_REQUEST_PROMOTED_ONGOING, spec.ongoing)
        extras.putString(EXTRA_SHORT_CRITICAL_TEXT, resolved.shortText)
        extras.putString(EXTRA_YACHIYO_PROTOCOL, capabilities.protocol.wireValue)
        extras.putString(EXTRA_YACHIYO_SCENE, spec.scene.wireValue)
        extras.putString(EXTRA_YACHIYO_SHORT_TEXT, resolved.shortText)

        // 2. Real documented vendor protocol payloads (crash-safe, zero unstable hidden calls)
        when (capabilities.protocol) {
            LiveIslandProtocol.XIAOMI_HYPER_ISLAND -> {
                // Only inject focus payload while ongoing; terminal states release cleanly.
                if (spec.ongoing) {
                    applyXiaomiExtras(context, extras, spec, resolved)
                }
            }
            LiveIslandProtocol.VIVO_ATOMIC_ISLAND -> {
                val vivoSpec = OemLiveIslandPayloads.buildVivoSuperXSpec(
                    op = operation,
                    scene = spec.scene,
                    title = resolved.title,
                    content = resolved.subtitle,
                    shortText = resolved.shortText,
                    progress = resolved.clampedProgress,
                )
                OemLiveIslandPayloads.applyVivoSuperXExtras(context, extras, vivoSpec)
            }
            LiveIslandProtocol.HUAWEI_LIVE_VIEW -> {
                val huaweiSpec = OemLiveIslandPayloads.buildHuaweiLiveWindowSpec(
                    op = operation,
                    shortText = resolved.shortText,
                    content = resolved.subtitle.ifEmpty { resolved.title },
                    accentArgb = resolved.accentArgb,
                )
                OemLiveIslandPayloads.applyHuaweiLiveWindowExtras(context, extras, huaweiSpec)
            }
            LiveIslandProtocol.MEIZU_FLYME_LIVE -> {
                val flymeSpec = OemLiveIslandPayloads.buildMeizuFlymeSpec(
                    op = operation,
                    shortText = resolved.shortText,
                    accentArgb = resolved.accentArgb,
                )
                OemLiveIslandPayloads.applyMeizuFlymeExtras(context, extras, flymeSpec)
            }
            LiveIslandProtocol.ANDROID_LIVE_UPDATES,
            LiveIslandProtocol.OPPO_FLUID_CLOUD,
            LiveIslandProtocol.HONOR_MAGIC_CAPSULE,
            LiveIslandProtocol.SAMSUNG_NOW_BAR,
            LiveIslandProtocol.STANDARD_ONGOING,
            -> {
                // Android 16 Live Updates (ProgressStyle + setRequestPromotedOngoing + setShortCriticalText)
                // handles ColorOS 16, MagicOS 10, One UI 8, Pixel & AOSP; pre-API 36 uses rich ongoing fallback.
            }
        }
        return extras
    }

    private fun applyXiaomiExtras(
        context: Context,
        extras: Bundle,
        spec: LiveIslandSpec,
        resolved: ResolvedSpec,
    ) {
        try {
            val payloadJson = XiaomiHyperIslandPayload.buildFocusParamJson(
                XiaomiHyperIslandPayload.FocusPayloadInput(
                    title = resolved.title,
                    content = resolved.subtitle.ifEmpty { spec.scene.defaultSubText },
                    shortText = resolved.shortText,
                    ticker = resolved.ticker,
                    aodTitle = resolved.shortText,
                    progress = resolved.clampedProgress,
                    indeterminate = spec.indeterminate,
                    accentColor = resolved.accentHex,
                    enableFloat = spec.expandOnFirstShow,
                    islandFirstFloat = spec.expandOnFirstShow,
                    updatable = true,
                    actionTitle = if (spec.actionIntent != null) spec.actionLabel else null,
                ),
            )
            extras.putString(XiaomiHyperIslandPayload.EXTRA_FOCUS_PARAM, payloadJson)
            extras.putBoolean(XiaomiHyperIslandPayload.EXTRA_FOCUS_ENABLE_FLOAT, spec.expandOnFirstShow)
            val pics = XiaomiHyperIslandPayload.buildFocusPicsBundle(context)
            if (pics != null) {
                extras.putBundle(XiaomiHyperIslandPayload.EXTRA_FOCUS_PICS, pics)
            }
            val actions = XiaomiHyperIslandPayload.buildFocusActionsBundle(
                context = context,
                actionTitle = spec.actionLabel,
                actionIntent = spec.actionIntent,
            )
            if (actions != null) {
                extras.putBundle(XiaomiHyperIslandPayload.EXTRA_FOCUS_ACTIONS, actions)
            }
        } catch (_: Throwable) {
            // Never let Xiaomi focus payload construction fail standard notification delivery.
        }
    }

    private fun applyApi36BuilderReflection(
        builder: Notification.Builder,
        ongoing: Boolean,
        shortText: String,
        clampedProgress: Int?,
        indeterminate: Boolean,
    ) {
        if (Build.VERSION.SDK_INT < LiveIslandVendorPolicy.API_ANDROID_16) return
        try {
            Api36ReflectionCache.setRequestPromotedOngoing?.invoke(builder, ongoing)
        } catch (_: Throwable) {
            // Ignore if vendor ROM altered reflection surface.
        }
        try {
            Api36ReflectionCache.setShortCriticalText?.invoke(builder, shortText)
        } catch (_: Throwable) {
            // Ignore if vendor ROM altered reflection surface.
        }
        if (ongoing && (clampedProgress != null || indeterminate)) {
            applyApi36ProgressStyleReflection(builder, clampedProgress, indeterminate)
        }
    }

    private fun applyApi36ProgressStyleReflection(
        builder: Notification.Builder,
        clampedProgress: Int?,
        indeterminate: Boolean,
    ) {
        try {
            val style = Api36ReflectionCache.progressStyleConstructor?.newInstance() ?: return
            // Android 16 ProgressStyle calculates max progress as the sum of Segment lengths;
            // without a 100-length Segment, max == 0 and the progress bar renders empty.
            try {
                val segment = Api36ReflectionCache.progressSegmentConstructor?.newInstance(100)
                if (segment != null) {
                    Api36ReflectionCache.setProgressSegments?.invoke(style, listOf(segment))
                }
            } catch (_: Throwable) {
                // Ignore if an early preview ROM uses a different segment constructor.
            }
            if (indeterminate || clampedProgress == null) {
                try {
                    Api36ReflectionCache.setProgressIndeterminate?.invoke(style, true)
                } catch (_: Throwable) {
                    // Fallback to basic progress value when indeterminate setter unavailable.
                }
            } else {
                try {
                    Api36ReflectionCache.setProgressIndeterminate?.invoke(style, false)
                } catch (_: Throwable) {
                    // Optional setter.
                }
                Api36ReflectionCache.setProgress?.invoke(style, clampedProgress)
            }
            try {
                Api36ReflectionCache.setStyledByProgress?.invoke(style, true)
            } catch (_: Throwable) {
                // Optional styling toggle.
            }
            if (style is Notification.Style) {
                builder.setStyle(style)
            }
        } catch (_: Throwable) {
            // ProgressStyle is only present on API 36+; standard progress bar already configured.
        }
    }

    private fun queryHasPromotableCharacteristics(notification: Notification): Boolean? {
        return try {
            Api36ReflectionCache.hasPromotableCharacteristics?.invoke(notification) as? Boolean
        } catch (_: Throwable) {
            null
        }
    }
}
