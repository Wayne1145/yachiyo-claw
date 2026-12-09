package io.github.yachiyoclaw.liveisland

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import io.github.yachiyoclaw.MainActivity
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import org.json.JSONObject

/**
 * Capacitor native bridge exposing honest, multi-brand Android Live Island & Android 16 Live Updates
 * (Xiaomi HyperOS Super Island, Android 16 Live Updates, vivo OriginOS Atomic Island,
 * Huawei HarmonyOS Live Window, Meizu Flyme Live Capsule, OPPO/Honor/Samsung Android 16 bridge)
 * to the Yachiyo renderer.
 */
@CapacitorPlugin(name = "YachiyoLiveIsland")
class YachiyoLiveIslandPlugin : Plugin() {
    private val activeNotificationIds = ConcurrentHashMap<String, Int>()
    private val testFutures = CopyOnWriteArrayList<ScheduledFuture<*>>()

    @Volatile
    private var testScheduler: ScheduledExecutorService? = null

    @Volatile
    private var warmupExecutor: java.util.concurrent.ExecutorService? = null

    @Volatile
    private var destroyed = false

    override fun load() {
        destroyed = false
        val appContext = context?.applicationContext ?: return
        // Move legacy file migration, channel creation, SystemProperties reflection, and
        // ContentResolver.call("canShowFocus") off MainActivity.onCreate() main thread.
        submitBackgroundWork {
            if (destroyed) return@submitBackgroundWork
            LiveIslandNotificationEnhancer.syncPreferencesFileFromLegacyIfMissing(appContext)
            ensureLiveIslandChannel(appContext)
            LiveIslandVendorPolicy.resolveCapabilities(appContext, forceRefresh = true)
        }
    }

    override fun handleOnResume() {
        super.handleOnResume()
        val appContext = context?.applicationContext ?: return
        submitBackgroundWork {
            if (destroyed) return@submitBackgroundWork
            LiveIslandVendorPolicy.resolveCapabilities(appContext, forceRefresh = true)
        }
    }

    @PluginMethod
    fun getCapabilities(call: PluginCall) {
        val appContext = context?.applicationContext
        if (appContext == null) {
            call.resolve(fallbackCapabilitiesJson())
            return
        }
        val caps = LiveIslandVendorPolicy.resolveCapabilities(appContext, forceRefresh = true)
        val enabled = LiveIslandNotificationEnhancer.isEnabled(appContext)
        val backgroundOnly = LiveIslandNotificationEnhancer.isBackgroundOnly(appContext)
        call.resolve(capabilitiesToJson(caps, enabled, backgroundOnly))
    }

    @PluginMethod
    fun setEnabled(call: PluginCall) {
        val appContext = context?.applicationContext
        val enabled = call.getBoolean("enabled", true) ?: true
        if (appContext != null) {
            LiveIslandNotificationEnhancer.setEnabled(appContext, enabled)
            if (!enabled) {
                cancelTestSequence()
                dismissAllNotifications(appContext)
            }
        }
        val result = JSObject()
        result.put("enabled", enabled)
        call.resolve(result)
    }

    @PluginMethod
    fun setBackgroundOnly(call: PluginCall) {
        val appContext = context?.applicationContext
        val backgroundOnly = call.getBoolean("backgroundOnly", true) ?: true
        if (appContext != null) {
            LiveIslandNotificationEnhancer.setBackgroundOnly(appContext, backgroundOnly)
        }
        val result = JSObject()
        result.put("backgroundOnly", backgroundOnly)
        call.resolve(result)
    }

    @PluginMethod
    fun upsert(call: PluginCall) {
        val appContext = context?.applicationContext
        if (destroyed || appContext == null) {
            call.resolve(
                upsertResultJson(
                    posted = false,
                    id = "",
                    notificationId = 0,
                    protocol = LiveIslandProtocol.STANDARD_ONGOING.wireValue,
                ),
            )
            return
        }

        val id = normalizeActivityId(call.getString("id"))
        val scene = LiveIslandScene.parse(call.getString("scene"))
        val title = call.getString("title") ?: "Yachiyo Claw"
        val subtitle = call.getString("subtitle") ?: ""
        val shortText = call.getString("shortText") ?: ""
        val rawProgress = if (call.data.has("progress") && !call.data.isNull("progress")) {
            (call.data.opt("progress") as? Number)?.toInt()
        } else {
            null
        }
        val indeterminate = call.getBoolean("indeterminate", false) ?: false
        val accentColor = call.getString("accentColor")
        val ongoing = call.getBoolean("ongoing", true) ?: true
        val expandOnFirstShow = call.getBoolean("expandOnFirstShow", false) ?: false
        val showChronometer = call.getBoolean("showChronometer", false) ?: false
        val explicitSessionId = call.getString("sessionId")?.trim()?.take(96)
        val derivedSessionId = when {
            !explicitSessionId.isNullOrEmpty() -> explicitSessionId
            id.startsWith("chat:") && id.length > 5 -> id.substring(5).take(96)
            else -> null
        }

        val spec = LiveIslandSpec(
            id = id,
            scene = scene,
            title = title,
            subtitle = subtitle,
            shortText = shortText,
            progress = rawProgress,
            indeterminate = indeterminate,
            accentColor = accentColor,
            ongoing = ongoing,
            expandOnFirstShow = expandOnFirstShow,
            showChronometer = showChronometer,
            sessionId = derivedSessionId,
        )

        // Read cached capabilities (zero repeated ContentResolver IPC on 800ms updates).
        val caps = LiveIslandVendorPolicy.resolveCapabilities(appContext, forceRefresh = false)
        val notificationId = postLiveIsland(appContext, spec, respectEnabledPreference = true)
        call.resolve(
            upsertResultJson(
                posted = notificationId > 0,
                id = id,
                notificationId = notificationId,
                protocol = caps.protocol.wireValue,
            ),
        )
    }

    @PluginMethod
    fun dismiss(call: PluginCall) {
        val appContext = context?.applicationContext
        val rawId = call.getString("id")?.trim()
        if (appContext != null) {
            if (rawId.isNullOrEmpty()) {
                cancelTestSequence()
                dismissAllNotifications(appContext)
            } else {
                val id = normalizeActivityId(rawId)
                if (id == TEST_ACTIVITY_ID) {
                    cancelTestSequence()
                }
                dismissNotificationById(appContext, id)
            }
        }
        val result = JSObject()
        result.put("dismissed", true)
        call.resolve(result)
    }

    @PluginMethod
    fun sendTestIsland(call: PluginCall) {
        val appContext = context?.applicationContext
        if (destroyed || appContext == null) {
            val failed = JSObject()
            failed.put("started", false)
            failed.put("id", TEST_ACTIVITY_ID)
            failed.put("protocol", LiveIslandProtocol.STANDARD_ONGOING.wireValue)
            failed.put("durationMs", TEST_DURATION_MS)
            call.resolve(failed)
            return
        }

        cancelTestSequence()
        val caps = LiveIslandVendorPolicy.resolveCapabilities(appContext, forceRefresh = true)
        val brandLabel = caps.displayName

        val step1Posted = postLiveIsland(
            context = appContext,
            spec = LiveIslandSpec(
                id = TEST_ACTIVITY_ID,
                scene = LiveIslandScene.TEST,
                title = "Yachiyo 实时胶囊测试",
                subtitle = "$brandLabel · 正在模拟实时任务 (35%)",
                shortText = "35%",
                progress = 35,
                indeterminate = false,
                accentColor = LiveIslandScene.TEST.defaultAccentColor,
                ongoing = true,
                expandOnFirstShow = true,
            ),
            respectEnabledPreference = false,
        ) > 0

        val scheduler = ensureTestScheduler()
        scheduleTestStep(scheduler, 2_600L) {
            if (destroyed) return@scheduleTestStep
            postLiveIsland(
                context = appContext,
                spec = LiveIslandSpec(
                    id = TEST_ACTIVITY_ID,
                    scene = LiveIslandScene.TEST,
                    title = "Yachiyo 实时活动同步中",
                    subtitle = "$brandLabel · 进度胶囊更新正常 (75%)",
                    shortText = "75%",
                    progress = 75,
                    indeterminate = false,
                    accentColor = LiveIslandScene.TEST.defaultAccentColor,
                    ongoing = true,
                    expandOnFirstShow = false,
                ),
                respectEnabledPreference = false,
            )
        }
        scheduleTestStep(scheduler, 5_400L) {
            if (destroyed) return@scheduleTestStep
            postLiveIsland(
                context = appContext,
                spec = LiveIslandSpec(
                    id = TEST_ACTIVITY_ID,
                    scene = LiveIslandScene.TEST,
                    title = "Yachiyo 测试完成",
                    subtitle = "$brandLabel · 测试胶囊即将自动收起",
                    shortText = "完成",
                    progress = 100,
                    indeterminate = false,
                    accentColor = "#10B981",
                    ongoing = false,
                    expandOnFirstShow = false,
                ),
                respectEnabledPreference = false,
            )
        }
        scheduleTestStep(scheduler, TEST_DURATION_MS.toLong()) {
            if (destroyed) return@scheduleTestStep
            dismissNotificationById(appContext, TEST_ACTIVITY_ID)
        }

        val result = JSObject()
        result.put("started", step1Posted)
        result.put("id", TEST_ACTIVITY_ID)
        result.put("protocol", caps.protocol.wireValue)
        result.put("durationMs", TEST_DURATION_MS)
        call.resolve(result)
    }

    @PluginMethod
    fun openPermissionSettings(call: PluginCall) {
        val hostContext: Context? = activity ?: context
        if (hostContext == null) {
            val failed = JSObject()
            failed.put("opened", false)
            failed.put("target", "none")
            call.resolve(failed)
            return
        }

        val appContext = hostContext.applicationContext ?: hostContext
        val caps = LiveIslandVendorPolicy.resolveCapabilities(appContext, forceRefresh = true)
        val candidates = buildPermissionSettingsIntents(appContext, caps)
        var opened = false
        var openedTarget = "none"

        for ((targetName, intent) in candidates) {
            if (tryStartActivity(hostContext, intent)) {
                opened = true
                openedTarget = targetName
                break
            }
        }

        val result = JSObject()
        result.put("opened", opened)
        result.put("target", openedTarget)
        call.resolve(result)
    }

    @PluginMethod
    fun consumePendingTapTarget(call: PluginCall) {
        val appContext = context?.applicationContext
        if (appContext == null) {
            call.resolve(JSObject())
            return
        }
        call.resolve(consumeStoredTapTarget(appContext))
    }

    /** Called by MainActivity when a Live Island notification tap arrives while WebView is active. */
    fun emitTapTarget(id: String, scene: String, sessionId: String) {
        val payload = JSObject().apply {
            put("id", id)
            put("scene", scene)
            put("sessionId", sessionId)
        }
        notifyListeners(EVENT_ISLAND_TAPPED, payload, true)
    }

    override fun handleOnDestroy() {
        destroyed = true
        cancelTestSequence()
        try {
            testScheduler?.shutdownNow()
        } catch (_: Throwable) {
            // Ignore shutdown errors during teardown.
        }
        testScheduler = null
        try {
            warmupExecutor?.shutdownNow()
        } catch (_: Throwable) {
            // Ignore shutdown errors during teardown.
        }
        warmupExecutor = null
        super.handleOnDestroy()
    }

    private fun submitBackgroundWork(task: () -> Unit) {
        if (destroyed) return
        val executor = synchronized(this) {
            if (destroyed) return
            warmupExecutor?.takeUnless { it.isShutdown }
                ?: Executors.newSingleThreadExecutor { runnable ->
                    Thread(runnable, "yachiyo-live-island-io").apply { isDaemon = true }
                }.also { warmupExecutor = it }
        }
        try {
            executor.execute {
                try {
                    task()
                } catch (_: Throwable) {
                    // Background capability refresh must never crash the host process.
                }
            }
        } catch (_: Throwable) {
            // Ignore rejected tasks during teardown.
        }
    }

    private fun canPostNotifications(context: Context, manager: NotificationManager): Boolean {
        val notificationsEnabled = try {
            manager.areNotificationsEnabled()
        } catch (_: RuntimeException) {
            false
        }
        val runtimePermissionGranted = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            try {
                context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
            } catch (_: RuntimeException) {
                false
            }
        } else {
            true
        }
        return canPostLiveIslandNotifications(
            apiLevel = Build.VERSION.SDK_INT,
            notificationsEnabled = notificationsEnabled,
            postNotificationsGranted = runtimePermissionGranted,
        )
    }

    private fun postLiveIsland(
        context: Context,
        spec: LiveIslandSpec,
        respectEnabledPreference: Boolean,
    ): Int {
        if (respectEnabledPreference && !LiveIslandNotificationEnhancer.isEnabled(context)) {
            return 0
        }
        val manager = context.getSystemService(NotificationManager::class.java) ?: return 0
        if (!canPostNotifications(context, manager)) {
            return 0
        }
        ensureLiveIslandChannel(context)

        val notificationId = allocateNotificationId(spec.id)
        val launchIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra(EXTRA_LIVE_ISLAND_ID, spec.id)
            putExtra(EXTRA_LIVE_ISLAND_SCENE, spec.scene.wireValue)
            if (!spec.sessionId.isNullOrEmpty()) {
                putExtra(EXTRA_LIVE_ISLAND_SESSION_ID, spec.sessionId)
            }
        }
        val pendingIntent = PendingIntent.getActivity(
            context,
            notificationId,
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val smallIconRes = XiaomiHyperIslandPayload.resolveStatusBarSmallIconRes(context)
        val safeTitle = XiaomiHyperIslandPayload.sanitizeText(spec.title, maxChars = 64, fallback = "Yachiyo Claw")
        val safeSubtitle = XiaomiHyperIslandPayload.sanitizeText(spec.subtitle, maxChars = 120, fallback = "")

        val builder = Notification.Builder(context, CHANNEL_ID)
            .setSmallIcon(smallIconRes)
            .setContentTitle(safeTitle)
            .setContentIntent(pendingIntent)
            .setAutoCancel(!spec.ongoing)
            .setOnlyAlertOnce(true)
            .setOngoing(spec.ongoing)

        if (safeSubtitle.isNotEmpty()) {
            builder.setContentText(safeSubtitle)
        }

        LiveIslandNotificationEnhancer.enhance(
            context = context,
            builder = builder,
            spec = spec,
            respectEnabledPreference = respectEnabledPreference,
        )

        val notification = LiveIslandNotificationEnhancer.buildAndVerify(builder)
        return try {
            manager.notify(notificationId, notification)
            if (spec.ongoing) {
                activeNotificationIds[spec.id] = notificationId
            } else {
                activeNotificationIds.remove(spec.id)
            }
            notificationId
        } catch (_: RuntimeException) {
            // Revoked POST_NOTIFICATIONS or OEM notification rate limits must never crash the app.
            0
        }
    }

    private fun emitEndFrameBeforeCancel(context: Context, id: String, notificationId: Int) {
        try {
            val builder = Notification.Builder(context, CHANNEL_ID)
                .setSmallIcon(XiaomiHyperIslandPayload.resolveStatusBarSmallIconRes(context))
                .setContentTitle("Yachiyo Claw")
                .setOnlyAlertOnce(true)
                .setOngoing(false)
            LiveIslandNotificationEnhancer.emitOemEndFrameIfNeeded(
                context = context,
                notificationId = notificationId,
                baseBuilder = builder,
                spec = LiveIslandSpec(id = id, ongoing = false),
            )
        } catch (_: Throwable) {
            // Best-effort OEM capsule teardown prior to notification cancel.
        }
    }

    private fun dismissNotificationById(context: Context, id: String) {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        val notificationId = activeNotificationIds.remove(id) ?: allocateNotificationId(id)
        emitEndFrameBeforeCancel(context, id, notificationId)
        LiveIslandNotificationEnhancer.markDismissed(id)
        try {
            manager.cancel(notificationId)
        } catch (_: RuntimeException) {
            // Ignore notification cancellation errors.
        }
    }

    private fun dismissAllNotifications(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        val snapshot = HashMap<String, Int>(activeNotificationIds)
        val ids = HashSet<Int>(snapshot.values)
        ids.add(allocateNotificationId(DEFAULT_ACTIVITY_ID))
        ids.add(allocateNotificationId(TEST_ACTIVITY_ID))
        activeNotificationIds.clear()
        for ((activityId, notificationId) in snapshot) {
            emitEndFrameBeforeCancel(context, activityId, notificationId)
        }
        LiveIslandNotificationEnhancer.clearActiveOperations()
        for (notificationId in ids) {
            try {
                manager.cancel(notificationId)
            } catch (_: RuntimeException) {
                // Ignore notification cancellation errors.
            }
        }
        // Also sweep any non-foreground notifications on our Live Island channel that may have
        // survived process restarts or been posted from helper components in the same app UID.
        try {
            val active = manager.activeNotifications ?: return
            for (sbn in active) {
                val notification = sbn.notification ?: continue
                if (notification.channelId != CHANNEL_ID) continue
                if ((notification.flags and Notification.FLAG_FOREGROUND_SERVICE) != 0) continue
                try {
                    if (sbn.tag != null) {
                        manager.cancel(sbn.tag, sbn.id)
                    } else {
                        manager.cancel(sbn.id)
                    }
                } catch (_: RuntimeException) {
                    // Ignore individual cancellation failures.
                }
            }
        } catch (_: RuntimeException) {
            // Ignore activeNotifications restrictions on custom OEM ROMs.
        }
    }

    private fun ensureLiveIslandChannel(context: Context) {
        try {
            val manager = context.getSystemService(NotificationManager::class.java) ?: return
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

    private fun buildPermissionSettingsIntents(
        context: Context,
        caps: LiveIslandCapabilities,
    ): List<Pair<String, Intent>> {
        val pkg = context.packageName
        val intents = ArrayList<Pair<String, Intent>>(4)

        if (Build.VERSION.SDK_INT >= LiveIslandVendorPolicy.API_ANDROID_16 && caps.promotedOngoingGranted != true) {
            intents.add(
                "promoted_notifications" to Intent(ACTION_MANAGE_APP_POST_PROMOTED_NOTIFICATIONS).apply {
                    data = Uri.parse("package:$pkg")
                },
            )
        }

        if (caps.protocol == LiveIslandProtocol.XIAOMI_HYPER_ISLAND) {
            intents.add(
                "xiaomi_channel_notifications" to Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS).apply {
                    putExtra(Settings.EXTRA_APP_PACKAGE, pkg)
                    putExtra(Settings.EXTRA_CHANNEL_ID, CHANNEL_ID)
                },
            )
            intents.add(
                "xiaomi_app_notifications" to Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
                    putExtra(Settings.EXTRA_APP_PACKAGE, pkg)
                },
            )
        } else {
            intents.add(
                "app_notifications" to Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
                    putExtra(Settings.EXTRA_APP_PACKAGE, pkg)
                },
            )
        }

        intents.add(
            "app_details" to Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                data = Uri.parse("package:$pkg")
            },
        )
        return intents
    }

    private fun tryStartActivity(hostContext: Context, intent: Intent): Boolean {
        return try {
            if (hostContext !is android.app.Activity) {
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            val pm = hostContext.packageManager
            if (pm != null && intent.resolveActivity(pm) == null) {
                return false
            }
            hostContext.startActivity(intent)
            true
        } catch (_: Throwable) {
            false
        }
    }

    private fun ensureTestScheduler(): ScheduledExecutorService {
        testScheduler?.let { existing ->
            if (!existing.isShutdown) return existing
        }
        val created = Executors.newSingleThreadScheduledExecutor { runnable ->
            Thread(runnable, "yachiyo-live-island-test").apply { isDaemon = true }
        }
        testScheduler = created
        return created
    }

    private fun scheduleTestStep(
        scheduler: ScheduledExecutorService,
        delayMs: Long,
        task: () -> Unit,
    ) {
        try {
            val future = scheduler.schedule(
                {
                    try {
                        task()
                    } catch (_: Throwable) {
                        // Never allow background demo timer to crash the process.
                    }
                },
                delayMs,
                TimeUnit.MILLISECONDS,
            )
            testFutures.add(future)
        } catch (_: Throwable) {
            // Ignore scheduling failure during plugin teardown.
        }
    }

    private fun cancelTestSequence() {
        for (future in testFutures) {
            try {
                future.cancel(false)
            } catch (_: Throwable) {
                // Ignore cancellation error.
            }
        }
        testFutures.clear()
    }

    private fun allocateNotificationId(id: String): Int {
        activeNotificationIds[id]?.let { return it }
        val offset = Math.floorMod(id.hashCode(), NOTIFICATION_ID_SPAN)
        return BASE_NOTIFICATION_ID + offset
    }

    companion object {
        const val CHANNEL_ID = "yachiyo_live_island"
        const val EXTRA_LIVE_ISLAND_ID = "liveIslandId"
        const val EXTRA_LIVE_ISLAND_SCENE = "liveIslandScene"
        const val EXTRA_LIVE_ISLAND_SESSION_ID = "liveIslandSessionId"
        private const val EVENT_ISLAND_TAPPED = "islandTapped"
        private const val TAP_PREFS = "yachiyo_live_island_tap"
        private const val KEY_TAP_ID = "id"
        private const val KEY_TAP_SCENE = "scene"
        private const val KEY_TAP_SESSION_ID = "sessionId"
        private const val CHANNEL_NAME = "实时活动与超级岛"
        private const val CHANNEL_DESCRIPTION = "用于展示 AI 生成、本地模型推理、语音对话和构建进度的实时胶囊。"
        private const val DEFAULT_ACTIVITY_ID = "active"
        private const val TEST_ACTIVITY_ID = "live-island-test"
        private const val TEST_DURATION_MS = 8_000
        private const val BASE_NOTIFICATION_ID = 52_000
        private const val NOTIFICATION_ID_SPAN = 1_000
        private const val ACTION_MANAGE_APP_POST_PROMOTED_NOTIFICATIONS =
            "android.settings.MANAGE_APP_POST_PROMOTED_NOTIFICATIONS"

        /**
         * Pure-JVM gate ensuring Android 13+ (API 33+) without `POST_NOTIFICATIONS` or with
         * app notifications disabled honestly reports `posted: false` instead of silently dropping.
         */
        @JvmStatic
        fun canPostLiveIslandNotifications(
            apiLevel: Int,
            notificationsEnabled: Boolean,
            postNotificationsGranted: Boolean,
        ): Boolean {
            if (!notificationsEnabled) return false
            if (apiLevel >= Build.VERSION_CODES.TIRAMISU && !postNotificationsGranted) return false
            return true
        }

        @JvmStatic
        fun setPendingTapTarget(context: Context, id: String?, scene: String?, sessionId: String?) {
            try {
                val appContext = context.applicationContext ?: context
                val prefs = appContext.getSharedPreferences(TAP_PREFS, Context.MODE_PRIVATE)
                prefs.edit()
                    .putString(KEY_TAP_ID, id?.trim() ?: "")
                    .putString(KEY_TAP_SCENE, scene?.trim() ?: "")
                    .putString(KEY_TAP_SESSION_ID, sessionId?.trim() ?: "")
                    .apply()
            } catch (_: RuntimeException) {
                // Best-effort pending tap persistence.
            }
        }

        private fun consumeStoredTapTarget(context: Context): JSObject {
            val result = JSObject()
            try {
                val prefs = context.getSharedPreferences(TAP_PREFS, Context.MODE_PRIVATE)
                val id = prefs.getString(KEY_TAP_ID, "") ?: ""
                val scene = prefs.getString(KEY_TAP_SCENE, "") ?: ""
                val sessionId = prefs.getString(KEY_TAP_SESSION_ID, "") ?: ""
                if (id.isNotEmpty() || sessionId.isNotEmpty()) {
                    prefs.edit().clear().apply()
                    result.put("id", id)
                    result.put("scene", scene)
                    result.put("sessionId", sessionId)
                }
            } catch (_: RuntimeException) {
                // Return empty target if storage is locked or unavailable.
            }
            return result
        }

        private fun normalizeActivityId(raw: String?): String {
            val trimmed = raw?.trim() ?: ""
            return if (trimmed.isEmpty()) DEFAULT_ACTIVITY_ID else trimmed.take(64)
        }

        private fun capabilitiesToJson(
            caps: LiveIslandCapabilities,
            enabled: Boolean,
            backgroundOnly: Boolean,
        ): JSObject {
            val permissions = JSObject()
            permissions.put("notificationsGranted", caps.notificationsGranted)
            permissions.put("focusNotificationGranted", caps.focusPermissionGranted ?: JSONObject.NULL)
            permissions.put("promotedOngoingGranted", caps.promotedOngoingGranted ?: JSONObject.NULL)

            val result = JSObject()
            // Shared honest capability contract
            result.put("supported", caps.supported)
            result.put("enabled", enabled)
            result.put("backgroundOnly", backgroundOnly)
            result.put("protocol", caps.protocol.wireValue)
            result.put("supportTier", caps.supportTier.wireValue)
            result.put("vendorName", caps.vendorName)
            result.put("protocolLabel", caps.protocolLabel)
            result.put("romVersion", caps.romVersion)
            result.put("apiLevel", caps.apiLevel)
            result.put("hasNotificationPermission", caps.hasNotificationPermission)
            result.put("hasPromotedPermission", caps.hasPromotedPermission)
            result.put("canShowXiaomiFocus", caps.canShowXiaomiFocus)
            result.put("requiresRomWhitelist", caps.requiresRomWhitelist)
            result.put("requiresAndroid16Upgrade", caps.requiresAndroid16Upgrade)
            result.put("promotableVerified", caps.promotableVerified ?: JSONObject.NULL)
            result.put("fallbackReason", caps.fallbackReason ?: JSONObject.NULL)
            // Backwards-compatible fields
            result.put("vendor", caps.vendor.wireValue)
            result.put("displayName", caps.displayName)
            result.put("supportsHyperIsland", caps.supportsHyperIsland)
            result.put("supportsAndroidLiveUpdates", caps.supportsAndroidLiveUpdates)
            result.put("supportsPromotedOngoing", caps.supportsPromotedOngoing)
            result.put("permissions", permissions)
            return result
        }

        private fun fallbackCapabilitiesJson(): JSObject {
            val fallback = LiveIslandVendorPolicy.resolveCapabilities(
                LiveIslandDeviceSignals(
                    manufacturer = Build.MANUFACTURER ?: "",
                    brand = Build.BRAND ?: "",
                    apiLevel = Build.VERSION.SDK_INT,
                    notificationsGranted = false,
                ),
            )
            return capabilitiesToJson(fallback, enabled = true, backgroundOnly = true)
        }

        private fun upsertResultJson(
            posted: Boolean,
            id: String,
            notificationId: Int,
            protocol: String,
        ): JSObject {
            val result = JSObject()
            result.put("posted", posted)
            result.put("id", id)
            result.put("notificationId", notificationId)
            result.put("protocol", protocol)
            return result
        }
    }
}
