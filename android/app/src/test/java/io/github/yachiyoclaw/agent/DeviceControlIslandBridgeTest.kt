package io.github.yachiyoclaw.agent

import io.github.yachiyoclaw.liveisland.LiveIslandCapabilities
import io.github.yachiyoclaw.liveisland.LiveIslandDeviceSignals
import io.github.yachiyoclaw.liveisland.LiveIslandProtocol
import io.github.yachiyoclaw.liveisland.LiveIslandScene
import io.github.yachiyoclaw.liveisland.LiveIslandSupportTier
import io.github.yachiyoclaw.liveisland.LiveIslandVendor
import io.github.yachiyoclaw.liveisland.LiveIslandVendorPolicy
import io.github.yachiyoclaw.liveisland.XiaomiHyperIslandPayload
import java.util.Locale
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DeviceControlIslandBridgeTest {

    private data class PublishedEvent(
        val text: String,
        val isInitialShow: Boolean,
        val timestampMs: Long,
    )

    private class FakeScheduledTask(
        val fireAtMs: Long,
        val runnable: Runnable,
    ) {
        var cancelled: Boolean = false
        var executed: Boolean = false
    }

    private class FakeClockScheduler(initialMs: Long = 1_000L) {
        var nowMs: Long = initialMs
        val tasks = ArrayList<FakeScheduledTask>()

        val scheduler = ThrottleScheduler { delayMs, task ->
            val scheduled = FakeScheduledTask(nowMs + delayMs, task)
            tasks.add(scheduled)
            ThrottleCancellable { scheduled.cancelled = true }
        }

        fun advanceTo(targetMs: Long) {
            nowMs = targetMs
            val due = tasks.filter { !it.cancelled && !it.executed && it.fireAtMs <= nowMs }
            for (item in due) {
                item.executed = true
                item.runnable.run()
            }
        }
    }

    @Test
    fun throttlerPublishesInitialShowImmediatelyAndCoalescesRapidUpdatesWithTrailingDelivery() {
        val env = FakeClockScheduler(initialMs = 1_000L)
        val published = ArrayList<PublishedEvent>()
        var dismissCount = 0

        val throttler = DeviceControlUpdateThrottler(
            windowMs = DeviceControlIslandBridge.THROTTLE_WINDOW_MS,
            clockMs = { env.nowMs },
            scheduler = env.scheduler,
            onPublish = { text, isInitial -> published.add(PublishedEvent(text, isInitial, env.nowMs)) },
            onDismiss = { dismissCount += 1 },
        )

        throttler.show("打开系统设置")
        assertTrue(throttler.isActive())
        assertEquals(1, published.size)
        assertEquals(PublishedEvent("打开系统设置", true, 1_000L), published[0])

        // Burst updates within 400ms window must coalesce into a single trailing delivery.
        env.nowMs = 1_050L
        throttler.update("查找 Wi-Fi")
        env.nowMs = 1_180L
        throttler.update("点击 WLAN 开关")
        env.nowMs = 1_320L
        throttler.update("等待网络恢复")

        assertEquals(1, published.size)
        assertEquals(1, env.tasks.size)
        assertEquals(1_400L, env.tasks[0].fireAtMs)

        // Reaching 400ms emits the trailing latest step text.
        env.advanceTo(1_400L)
        assertEquals(2, published.size)
        assertEquals(PublishedEvent("等待网络恢复", false, 1_400L), published[1])

        // Once >= 400ms has elapsed with no pending task, updates publish immediately.
        env.nowMs = 1_850L
        throttler.update("返回桌面")
        assertEquals(3, published.size)
        assertEquals(PublishedEvent("返回桌面", false, 1_850L), published[2])

        // Identical text after window does not trigger redundant publish.
        env.nowMs = 2_300L
        throttler.update("  返回桌面  ")
        assertEquals(3, published.size)
        assertEquals(0, dismissCount)
    }

    @Test
    fun throttlerCancelsPendingTrailingUpdateImmediatelyOnHideAndRejectsStaleCallbacks() {
        val env = FakeClockScheduler(initialMs = 5_000L)
        val published = ArrayList<PublishedEvent>()
        var dismissCount = 0

        val throttler = DeviceControlUpdateThrottler(
            windowMs = DeviceControlIslandBridge.THROTTLE_WINDOW_MS,
            clockMs = { env.nowMs },
            scheduler = env.scheduler,
            onPublish = { text, isInitial -> published.add(PublishedEvent(text, isInitial, env.nowMs)) },
            onDismiss = { dismissCount += 1 },
        )

        throttler.show("准备操作")
        env.nowMs = 5_100L
        throttler.update("即将点击确认")
        assertEquals(1, env.tasks.size)
        val pendingTask = env.tasks[0]
        assertFalse(pendingTask.cancelled)

        // Hide cancels the pending trailing update immediately.
        env.nowMs = 5_200L
        throttler.hide()
        assertFalse(throttler.isActive())
        assertTrue(pendingTask.cancelled)
        assertEquals(1, dismissCount)

        // Even if a racing scheduler invokes the cancelled runnable, zero stale notification fires.
        env.nowMs = 5_400L
        pendingTask.runnable.run()
        assertEquals(1, published.size)

        // Updates arriving while hidden are ignored.
        env.nowMs = 5_500L
        throttler.update("迟到步骤")
        assertEquals(1, published.size)

        // A new session starts cleanly and cannot be polluted by the old generation task.
        env.nowMs = 5_600L
        throttler.show("新一轮接管")
        assertTrue(throttler.isActive())
        assertEquals(2, published.size)
        assertEquals(PublishedEvent("新一轮接管", true, 5_600L), published[1])
        pendingTask.runnable.run()
        assertEquals(2, published.size)
    }

    @Test
    fun minimalIslandModeOnXiaomiHyperOsRequiresFocusOrAndroid16PromotedPermission() {
        val xiaomiFocusGranted = LiveIslandVendorPolicy.resolveCapabilities(
            LiveIslandDeviceSignals(
                manufacturer = "Xiaomi",
                brand = "Xiaomi",
                apiLevel = 35,
                systemProperties = mapOf("ro.mi.os.version.name" to "OS2.0.105.0"),
                notificationsGranted = true,
                focusPermissionGranted = true,
            ),
        )
        assertTrue(DeviceControlIslandBridge.shouldUseMinimalIslandMode(xiaomiFocusGranted, liveIslandEnabled = true))
        assertFalse(DeviceControlIslandBridge.shouldUseMinimalIslandMode(xiaomiFocusGranted, liveIslandEnabled = false))

        val xiaomiFocusDenied = LiveIslandVendorPolicy.resolveCapabilities(
            LiveIslandDeviceSignals(
                manufacturer = "Xiaomi",
                brand = "Xiaomi",
                apiLevel = 35,
                systemProperties = mapOf("ro.mi.os.version.name" to "OS2.0.105.0"),
                notificationsGranted = true,
                focusPermissionGranted = false,
            ),
        )
        assertFalse(DeviceControlIslandBridge.shouldUseMinimalIslandMode(xiaomiFocusDenied, liveIslandEnabled = true))

        val xiaomiFocusUnknown = LiveIslandVendorPolicy.resolveCapabilities(
            LiveIslandDeviceSignals(
                manufacturer = "Xiaomi",
                brand = "Redmi",
                apiLevel = 35,
                systemProperties = mapOf("ro.mi.os.version.name" to "OS2.0.2.0"),
                notificationsGranted = true,
                focusPermissionGranted = null,
            ),
        )
        assertFalse(DeviceControlIslandBridge.shouldUseMinimalIslandMode(xiaomiFocusUnknown, liveIslandEnabled = true))

        val xiaomiNotificationsBlocked = LiveIslandVendorPolicy.resolveCapabilities(
            LiveIslandDeviceSignals(
                manufacturer = "Xiaomi",
                brand = "Xiaomi",
                apiLevel = 35,
                systemProperties = mapOf("ro.mi.os.version.name" to "OS2.0.105.0"),
                notificationsGranted = false,
                focusPermissionGranted = true,
            ),
        )
        assertFalse(
            DeviceControlIslandBridge.shouldUseMinimalIslandMode(xiaomiNotificationsBlocked, liveIslandEnabled = true),
        )

        val xiaomiApi36Promoted = LiveIslandVendorPolicy.resolveCapabilities(
            LiveIslandDeviceSignals(
                manufacturer = "Xiaomi",
                brand = "Redmi",
                apiLevel = 36,
                systemProperties = mapOf("ro.mi.os.version.name" to "OS3.0.4.0"),
                notificationsGranted = true,
                focusPermissionGranted = false,
                promotedOngoingGranted = true,
            ),
        )
        assertTrue(DeviceControlIslandBridge.shouldUseMinimalIslandMode(xiaomiApi36Promoted, liveIslandEnabled = true))

        val xiaomiApi36PromotedDenied = LiveIslandVendorPolicy.resolveCapabilities(
            LiveIslandDeviceSignals(
                manufacturer = "Xiaomi",
                brand = "Redmi",
                apiLevel = 36,
                systemProperties = mapOf("ro.mi.os.version.name" to "OS3.0.4.0"),
                notificationsGranted = true,
                focusPermissionGranted = false,
                promotedOngoingGranted = false,
            ),
        )
        assertFalse(
            DeviceControlIslandBridge.shouldUseMinimalIslandMode(xiaomiApi36PromotedDenied, liveIslandEnabled = true),
        )

        val legacyMiui = LiveIslandVendorPolicy.resolveCapabilities(
            LiveIslandDeviceSignals(
                manufacturer = "Xiaomi",
                brand = "Redmi",
                apiLevel = 31,
                systemProperties = mapOf("ro.miui.ui.version.name" to "V130"),
                notificationsGranted = true,
                focusPermissionGranted = true,
            ),
        )
        assertFalse(DeviceControlIslandBridge.shouldUseMinimalIslandMode(legacyMiui, liveIslandEnabled = true))
    }

    @Test
    fun minimalIslandModeOnAndroid16RequiresPromotedPermissionAndVerifiedCharacteristics() {
        val pixel16Granted = LiveIslandVendorPolicy.resolveCapabilities(
            LiveIslandDeviceSignals(
                manufacturer = "Google",
                brand = "google",
                apiLevel = 36,
                notificationsGranted = true,
                promotedOngoingGranted = true,
                promotableVerified = null,
            ),
        )
        assertTrue(DeviceControlIslandBridge.shouldUseMinimalIslandMode(pixel16Granted, liveIslandEnabled = true))
        assertFalse(DeviceControlIslandBridge.shouldUseMinimalIslandMode(pixel16Granted, liveIslandEnabled = false))

        val pixel16VerifiedTrue = pixel16Granted.copy(promotableVerified = true)
        assertTrue(DeviceControlIslandBridge.shouldUseMinimalIslandMode(pixel16VerifiedTrue, liveIslandEnabled = true))

        val pixel16VerifiedFalse = pixel16Granted.copy(promotableVerified = false)
        assertFalse(DeviceControlIslandBridge.shouldUseMinimalIslandMode(pixel16VerifiedFalse, liveIslandEnabled = true))

        val pixel16PromotedDenied = LiveIslandVendorPolicy.resolveCapabilities(
            LiveIslandDeviceSignals(
                manufacturer = "Google",
                brand = "google",
                apiLevel = 36,
                notificationsGranted = true,
                promotedOngoingGranted = false,
            ),
        )
        assertFalse(
            DeviceControlIslandBridge.shouldUseMinimalIslandMode(pixel16PromotedDenied, liveIslandEnabled = true),
        )

        val pixel16PromotedUnknown = LiveIslandVendorPolicy.resolveCapabilities(
            LiveIslandDeviceSignals(
                manufacturer = "Google",
                brand = "google",
                apiLevel = 36,
                notificationsGranted = true,
                promotedOngoingGranted = null,
            ),
        )
        assertFalse(
            DeviceControlIslandBridge.shouldUseMinimalIslandMode(pixel16PromotedUnknown, liveIslandEnabled = true),
        )

        val pixel16NotificationsDenied = LiveIslandVendorPolicy.resolveCapabilities(
            LiveIslandDeviceSignals(
                manufacturer = "Google",
                brand = "google",
                apiLevel = 36,
                notificationsGranted = false,
                promotedOngoingGranted = true,
            ),
        )
        assertFalse(
            DeviceControlIslandBridge.shouldUseMinimalIslandMode(pixel16NotificationsDenied, liveIslandEnabled = true),
        )

        val samsungOneUi8Granted = LiveIslandVendorPolicy.resolveCapabilities(
            LiveIslandDeviceSignals(
                manufacturer = "samsung",
                brand = "samsung",
                apiLevel = 36,
                systemProperties = mapOf("ro.build.version.oneui" to "80000"),
                notificationsGranted = true,
                promotedOngoingGranted = true,
            ),
        )
        assertTrue(DeviceControlIslandBridge.shouldUseMinimalIslandMode(samsungOneUi8Granted, liveIslandEnabled = true))

        val colorOs16Granted = LiveIslandVendorPolicy.resolveCapabilities(
            LiveIslandDeviceSignals(
                manufacturer = "OPPO",
                brand = "OnePlus",
                apiLevel = 36,
                systemProperties = mapOf("ro.build.version.oplusrom" to "V16.0.0"),
                notificationsGranted = true,
                promotedOngoingGranted = true,
            ),
        )
        assertTrue(DeviceControlIslandBridge.shouldUseMinimalIslandMode(colorOs16Granted, liveIslandEnabled = true))
    }

    @Test
    fun minimalIslandModeStaysFalseOnClosedPreAndroid16OemsAndStandardOngoing() {
        val closedOemSignals = listOf(
            LiveIslandDeviceSignals(
                manufacturer = "OPPO",
                brand = "OPPO",
                apiLevel = 35,
                systemProperties = mapOf("ro.build.version.oplusrom" to "V15.0.0"),
                notificationsGranted = true,
            ),
            LiveIslandDeviceSignals(
                manufacturer = "HONOR",
                brand = "HONOR",
                apiLevel = 35,
                systemProperties = mapOf("ro.build.version.magic" to "9.0.0"),
                notificationsGranted = true,
            ),
            LiveIslandDeviceSignals(
                manufacturer = "samsung",
                brand = "samsung",
                apiLevel = 35,
                systemProperties = mapOf("ro.build.version.oneui" to "70000"),
                notificationsGranted = true,
            ),
            LiveIslandDeviceSignals(
                manufacturer = "vivo",
                brand = "vivo",
                apiLevel = 35,
                systemProperties = mapOf("ro.vivo.os.version" to "OriginOS 5"),
                notificationsGranted = true,
            ),
            LiveIslandDeviceSignals(
                manufacturer = "HUAWEI",
                brand = "HUAWEI",
                apiLevel = 33,
                systemProperties = mapOf("hw_sc.build.platform.version" to "4.2.0"),
                notificationsGranted = true,
            ),
            LiveIslandDeviceSignals(
                manufacturer = "Meizu",
                brand = "meizu",
                apiLevel = 34,
                systemProperties = mapOf("ro.flyme.version.id" to "Flyme 11.0.2.0A"),
                notificationsGranted = true,
            ),
            LiveIslandDeviceSignals(
                manufacturer = "Google",
                brand = "google",
                apiLevel = 35,
                notificationsGranted = true,
            ),
            LiveIslandDeviceSignals(
                manufacturer = "Nothing",
                brand = "Nothing",
                apiLevel = 30,
                notificationsGranted = true,
            ),
        )

        for (signal in closedOemSignals) {
            val caps = LiveIslandVendorPolicy.resolveCapabilities(signal)
            assertFalse(
                "Expected minimal island mode false for ${signal.manufacturer} API ${signal.apiLevel} (${caps.protocol})",
                DeviceControlIslandBridge.shouldUseMinimalIslandMode(caps, liveIslandEnabled = true),
            )
        }
    }

    @Test
    fun minimalIslandModeSupportsUnrestrictedActiveNativeProtocol() {
        val activeNativeCaps = LiveIslandCapabilities(
            supported = true,
            supportTier = LiveIslandSupportTier.NATIVE_PROTOCOL,
            vendor = LiveIslandVendor.OTHER,
            vendorName = "Android",
            protocol = LiveIslandProtocol.VIVO_ATOMIC_ISLAND,
            displayName = "Active Native Island",
            protocolLabel = "Active Native Island",
            supportsHyperIsland = false,
            supportsAndroidLiveUpdates = false,
            supportsPromotedOngoing = true,
            notificationsGranted = true,
            hasNotificationPermission = true,
            focusPermissionGranted = null,
            canShowXiaomiFocus = false,
            promotedOngoingGranted = null,
            hasPromotedPermission = true,
            requiresRomWhitelist = false,
            requiresAndroid16Upgrade = false,
            promotableVerified = null,
            fallbackReason = null,
            apiLevel = 35,
            romVersion = "5.0",
        )
        assertTrue(DeviceControlIslandBridge.shouldUseMinimalIslandMode(activeNativeCaps, liveIslandEnabled = true))
        assertFalse(DeviceControlIslandBridge.shouldUseMinimalIslandMode(activeNativeCaps, liveIslandEnabled = false))
    }

    @Test
    fun resolvesLocalizedCopyForChineseAndNonChineseLocales() {
        val zhCn = DeviceControlIslandBridge.resolveCopy(Locale.SIMPLIFIED_CHINESE)
        assertTrue(zhCn.isChinese)
        assertEquals("操控中", zhCn.smallLabel)
        assertTrue(zhCn.smallLabel.codePointCount(0, zhCn.smallLabel.length) <= DeviceControlIslandBridge.SHORT_TEXT_MAX_CHARS)
        assertEquals("Yachiyo 正在操控手机", zhCn.title)
        assertEquals("停止接管", zhCn.stopActionLabel)
        assertEquals("Yachiyo 正在操控手机", zhCn.capsuleTitle)
        assertEquals("停止", zhCn.capsuleStopLabel)
        assertEquals("停", zhCn.sidePillStopLabel)

        val zhTw = DeviceControlIslandBridge.resolveCopy(Locale.TRADITIONAL_CHINESE)
        assertTrue(zhTw.isChinese)
        assertEquals("操控中", zhTw.smallLabel)

        val enUs = DeviceControlIslandBridge.resolveCopy(Locale.US)
        assertFalse(enUs.isChinese)
        assertEquals("AI", enUs.smallLabel)
        assertTrue(enUs.smallLabel.codePointCount(0, enUs.smallLabel.length) <= DeviceControlIslandBridge.SHORT_TEXT_MAX_CHARS)
        assertEquals("Yachiyo is controlling your device", enUs.title)
        assertEquals("Stop", enUs.stopActionLabel)
        assertEquals("Yachiyo is controlling your device", enUs.capsuleTitle)
        assertEquals("Stop", enUs.capsuleStopLabel)
        assertEquals("Stop", enUs.sidePillStopLabel)

        val jaJp = DeviceControlIslandBridge.resolveCopy(Locale.JAPAN)
        assertFalse(jaJp.isChinese)
        assertEquals("AI", jaJp.smallLabel)
    }

    @Test
    fun clampsShortLabelToFourCodePointsWithoutSplittingSurrogatePairs() {
        assertEquals("操控中", DeviceControlIslandBridge.clampShortLabel(null, Locale.SIMPLIFIED_CHINESE))
        assertEquals("操控中", DeviceControlIslandBridge.clampShortLabel("   \n\t ", Locale.SIMPLIFIED_CHINESE))
        assertEquals("AI", DeviceControlIslandBridge.clampShortLabel("", Locale.US))
        assertEquals("正在操控", DeviceControlIslandBridge.clampShortLabel("正在操控手机屏幕", Locale.SIMPLIFIED_CHINESE))
        assertEquals("Cont", DeviceControlIslandBridge.clampShortLabel("Controlling", Locale.US))
        assertEquals("操控 中", DeviceControlIslandBridge.clampShortLabel(" \n\t操控\u0007中 ", Locale.SIMPLIFIED_CHINESE))

        val emojis = "\uD83D\uDE80".repeat(6)
        val clamped = DeviceControlIslandBridge.clampShortLabel(emojis, Locale.US)
        assertEquals(4, clamped.codePointCount(0, clamped.length))
        assertFalse(Character.isHighSurrogate(clamped.last()))
    }

    @Test
    fun formatsStepDetailWithTailClampingAndBuildsAlertLiveIslandSpec() {
        assertEquals(
            "AI 正在执行屏幕操作，可随时停止",
            DeviceControlIslandBridge.formatStepDetail("   ", Locale.SIMPLIFIED_CHINESE),
        )
        assertEquals(
            "AI is performing screen actions",
            DeviceControlIslandBridge.formatStepDetail(null, Locale.US),
        )
        assertEquals(
            "Step 1 Click Search",
            DeviceControlIslandBridge.formatStepDetail("Step 1\n\tClick\u0007Search", Locale.US),
        )

        val longStream = "prefix ".repeat(30) + "LATEST_ACTION_TAP_SEND"
        val formatted = DeviceControlIslandBridge.formatStepDetail(longStream, Locale.US, maxChars = 40)
        assertEquals(40, formatted.codePointCount(0, formatted.length))
        assertTrue(formatted.startsWith("\u2026"))
        assertTrue(formatted.endsWith("LATEST_ACTION_TAP_SEND"))

        val longEmojiStream = "\uD83D\uDE80".repeat(30)
        val formattedEmoji = DeviceControlIslandBridge.formatStepDetail(longEmojiStream, Locale.US, maxChars = 10)
        assertEquals(10, formattedEmoji.codePointCount(0, formattedEmoji.length))
        assertTrue(formattedEmoji.startsWith("\u2026"))
        assertFalse(Character.isLowSurrogate(formattedEmoji[1]))

        val initialSpec = DeviceControlIslandBridge.buildLiveIslandSpec(
            detailText = "",
            isInitialShow = true,
            sessionStartMillis = 123_456L,
            locale = Locale.SIMPLIFIED_CHINESE,
        )
        assertEquals(DeviceControlIslandBridge.ACTIVITY_ID, initialSpec.id)
        assertEquals(LiveIslandScene.AGENT, initialSpec.scene)
        assertEquals("Yachiyo 正在操控手机", initialSpec.title)
        assertEquals("AI 正在执行屏幕操作，可随时停止", initialSpec.subtitle)
        assertEquals("操控中", initialSpec.shortText)
        assertEquals(DeviceControlIslandBridge.ALERT_ACCENT_COLOR, initialSpec.accentColor)
        assertTrue(initialSpec.ongoing)
        assertTrue(initialSpec.expandOnFirstShow)
        assertTrue(initialSpec.showChronometer)
        assertEquals(123_456L, initialSpec.whenMillis)
        assertEquals("service", initialSpec.categoryOverride)
        assertEquals("停止接管", initialSpec.actionLabel)

        val updateSpec = DeviceControlIslandBridge.buildLiveIslandSpec(
            detailText = "Tapping Send button",
            isInitialShow = false,
            sessionStartMillis = 123_456L,
            locale = Locale.US,
        )
        assertFalse(updateSpec.expandOnFirstShow)
        assertEquals("AI", updateSpec.shortText)
        assertEquals("Tapping Send button", updateSpec.subtitle)
        assertEquals("service", updateSpec.categoryOverride)
        assertEquals("Stop", updateSpec.actionLabel)

        // Verify Xiaomi HyperOS serializer accepts our coral/cinnabar accent, short label, and stop action cleanly.
        val xiaomiJson = XiaomiHyperIslandPayload.buildFocusParamJson(
            XiaomiHyperIslandPayload.FocusPayloadInput(
                title = initialSpec.title,
                content = initialSpec.subtitle,
                shortText = initialSpec.shortText,
                accentColor = initialSpec.accentColor ?: DeviceControlIslandBridge.ALERT_ACCENT_COLOR,
                enableFloat = initialSpec.expandOnFirstShow,
                islandFirstFloat = initialSpec.expandOnFirstShow,
                updatable = initialSpec.ongoing,
                actionTitle = initialSpec.actionLabel,
            ),
        )
        assertTrue(xiaomiJson.contains("\"#FFEA4C5C\""))
        assertTrue(xiaomiJson.contains("\"操控中\""))
        assertTrue(xiaomiJson.contains("\"停止接管\""))
        assertTrue(xiaomiJson.contains("\"miui.focus.action_primary\""))
    }
}
