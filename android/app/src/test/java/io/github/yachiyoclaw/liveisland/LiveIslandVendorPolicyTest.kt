package io.github.yachiyoclaw.liveisland

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LiveIslandVendorPolicyTest {

    @Test
    fun detectsXiaomiRedmiPocoHyperOs2And3HonestlyBasedOnFocusAndApiLevel() {
        val xiaomiGranted = LiveIslandVendorPolicy.resolveCapabilities(
            LiveIslandDeviceSignals(
                manufacturer = "Xiaomi",
                brand = "Xiaomi",
                apiLevel = 35,
                systemProperties = mapOf("ro.mi.os.version.name" to "OS2.0.105.0"),
                notificationsGranted = true,
                focusPermissionGranted = true,
            ),
        )
        assertEquals(LiveIslandVendor.XIAOMI, xiaomiGranted.vendor)
        assertEquals(LiveIslandProtocol.XIAOMI_HYPER_ISLAND, xiaomiGranted.protocol)
        assertEquals(LiveIslandSupportTier.NATIVE_PROTOCOL, xiaomiGranted.supportTier)
        assertTrue(xiaomiGranted.supported)
        assertTrue(xiaomiGranted.supportsHyperIsland)
        assertTrue(xiaomiGranted.canShowXiaomiFocus)
        assertTrue(xiaomiGranted.hasPromotedPermission)
        assertTrue(xiaomiGranted.supportsPromotedOngoing)
        assertFalse(xiaomiGranted.requiresRomWhitelist)
        assertFalse(xiaomiGranted.requiresAndroid16Upgrade)
        assertNull(xiaomiGranted.fallbackReason)
        assertEquals("OS2.0.105.0", xiaomiGranted.romVersion)

        // Sideloaded Xiaomi HyperOS 2 (API 35) without store whitelist -> honest reporting!
        val xiaomiUnwhitelisted = LiveIslandVendorPolicy.resolveCapabilities(
            LiveIslandDeviceSignals(
                manufacturer = "Xiaomi",
                brand = "Redmi",
                apiLevel = 35,
                systemProperties = mapOf("ro.mi.os.version.name" to "OS2.0.200.0"),
                notificationsGranted = true,
                focusPermissionGranted = false,
            ),
        )
        assertEquals(LiveIslandSupportTier.NATIVE_PROTOCOL, xiaomiUnwhitelisted.supportTier)
        assertTrue(xiaomiUnwhitelisted.supported)
        assertFalse(xiaomiUnwhitelisted.canShowXiaomiFocus)
        assertFalse(xiaomiUnwhitelisted.supportsPromotedOngoing)
        assertTrue(xiaomiUnwhitelisted.requiresRomWhitelist)
        assertEquals("xiaomi_focus_whitelist_or_permission_required", xiaomiUnwhitelisted.fallbackReason)

        // Xiaomi HyperOS 3 on Android 16 (API 36) gains universal Live Updates bridge too
        val redmiHyperOs3 = LiveIslandVendorPolicy.resolveCapabilities(
            LiveIslandDeviceSignals(
                manufacturer = "Xiaomi",
                brand = "Redmi",
                apiLevel = 36,
                systemProperties = mapOf("ro.mi.os.version.name" to "OS3.0.4.0"),
                notificationsGranted = true,
                focusPermissionGranted = false,
                promotedOngoingGranted = true,
                promotableVerified = true,
            ),
        )
        assertEquals(LiveIslandProtocol.XIAOMI_HYPER_ISLAND, redmiHyperOs3.protocol)
        assertTrue(redmiHyperOs3.supportsHyperIsland)
        assertTrue(redmiHyperOs3.supportsAndroidLiveUpdates)
        assertTrue(redmiHyperOs3.supportsPromotedOngoing)
        assertTrue(redmiHyperOs3.hasPromotedPermission)
        assertEquals(true, redmiHyperOs3.promotableVerified)
        assertFalse(redmiHyperOs3.requiresRomWhitelist)
    }

    @Test
    fun legacyMiuiWithoutHyperOsFallsBackToStandardOngoing() {
        val legacyMiui = LiveIslandVendorPolicy.resolveCapabilities(
            LiveIslandDeviceSignals(
                manufacturer = "Xiaomi",
                brand = "Redmi",
                apiLevel = 31,
                systemProperties = mapOf("ro.miui.ui.version.name" to "V130"),
                focusPermissionGranted = true,
            ),
        )
        assertEquals(LiveIslandVendor.XIAOMI, legacyMiui.vendor)
        assertEquals(LiveIslandProtocol.STANDARD_ONGOING, legacyMiui.protocol)
        assertEquals(LiveIslandSupportTier.STANDARD_ONGOING, legacyMiui.supportTier)
        assertFalse(legacyMiui.supported)
        assertFalse(legacyMiui.supportsHyperIsland)
        assertFalse(legacyMiui.supportsPromotedOngoing)
        assertNull(legacyMiui.focusPermissionGranted)
    }

    @Test
    fun reportsClosedOemsHonestlyOnApi35AndUpgradesToAndroid16LiveUpdatesOnApi36() {
        // OPPO ColorOS 15 (API 35) -> honest oem_best_effort, NOT falsely claiming promoted ongoing
        val oppo15 = LiveIslandVendorPolicy.resolveCapabilities(
            LiveIslandDeviceSignals(
                manufacturer = "OPPO",
                brand = "OPPO",
                apiLevel = 35,
                systemProperties = mapOf("ro.build.version.oplusrom" to "V15.0.0"),
            ),
        )
        assertEquals(LiveIslandProtocol.OPPO_FLUID_CLOUD, oppo15.protocol)
        assertEquals(LiveIslandSupportTier.OEM_BEST_EFFORT, oppo15.supportTier)
        assertFalse(oppo15.supported)
        assertFalse(oppo15.supportsPromotedOngoing)
        assertTrue(oppo15.requiresRomWhitelist)
        assertTrue(oppo15.requiresAndroid16Upgrade)
        assertNotNull(oppo15.fallbackReason)

        // OnePlus ColorOS/OxygenOS 16 (API 36) -> real Android 16 Live Updates
        val onePlus16 = LiveIslandVendorPolicy.resolveCapabilities(
            LiveIslandDeviceSignals(
                manufacturer = "OnePlus",
                brand = "OnePlus",
                apiLevel = 36,
                systemProperties = mapOf("ro.build.version.oplusrom" to "V16.0.0"),
                promotedOngoingGranted = true,
            ),
        )
        assertEquals(LiveIslandProtocol.OPPO_FLUID_CLOUD, onePlus16.protocol)
        assertEquals(LiveIslandSupportTier.ANDROID16_LIVE_UPDATES, onePlus16.supportTier)
        assertTrue(onePlus16.supported)
        assertTrue(onePlus16.supportsAndroidLiveUpdates)
        assertTrue(onePlus16.supportsPromotedOngoing)
        assertFalse(onePlus16.requiresRomWhitelist)
        assertFalse(onePlus16.requiresAndroid16Upgrade)

        // Honor MagicOS 9 (API 35) vs MagicOS 10 (API 36)
        val honor9 = LiveIslandVendorPolicy.resolveCapabilities(
            LiveIslandDeviceSignals(
                manufacturer = "HONOR",
                brand = "HONOR",
                apiLevel = 35,
                systemProperties = mapOf("ro.build.version.magic" to "9.0.0"),
            ),
        )
        assertEquals(LiveIslandProtocol.HONOR_MAGIC_CAPSULE, honor9.protocol)
        assertEquals(LiveIslandSupportTier.OEM_BEST_EFFORT, honor9.supportTier)
        assertFalse(honor9.supported)
        assertFalse(honor9.supportsPromotedOngoing)
        assertTrue(honor9.requiresAndroid16Upgrade)

        // Samsung One UI 7 (API 35) vs One UI 8 (API 36)
        val samsung7 = LiveIslandVendorPolicy.resolveCapabilities(
            LiveIslandDeviceSignals(
                manufacturer = "samsung",
                brand = "samsung",
                apiLevel = 35,
                systemProperties = mapOf("ro.build.version.oneui" to "70000"),
            ),
        )
        assertEquals("One UI 7.0", samsung7.romVersion)
        assertEquals(LiveIslandSupportTier.OEM_BEST_EFFORT, samsung7.supportTier)
        assertFalse(samsung7.supported)
        assertFalse(samsung7.supportsPromotedOngoing)
        assertTrue(samsung7.requiresAndroid16Upgrade)

        val samsung8 = LiveIslandVendorPolicy.resolveCapabilities(
            LiveIslandDeviceSignals(
                manufacturer = "samsung",
                brand = "samsung",
                apiLevel = 36,
                systemProperties = mapOf("ro.build.version.oneui" to "80000"),
                promotedOngoingGranted = true,
            ),
        )
        assertEquals("One UI 8.0", samsung8.romVersion)
        assertEquals(LiveIslandSupportTier.ANDROID16_LIVE_UPDATES, samsung8.supportTier)
        assertTrue(samsung8.supported)
        assertTrue(samsung8.supportsPromotedOngoing)
        assertFalse(samsung8.requiresAndroid16Upgrade)
    }

    @Test
    fun requiresExplicitHyperOsMarkerOnApi34ToAvoidMisclassifyingMiui14() {
        val miui14OnApi34 = LiveIslandVendorPolicy.resolveCapabilities(
            LiveIslandDeviceSignals(
                manufacturer = "Xiaomi",
                brand = "Xiaomi",
                apiLevel = 34,
                systemProperties = mapOf("ro.miui.ui.version.name" to "V140"),
                focusPermissionGranted = true,
            ),
        )
        assertEquals(LiveIslandVendor.XIAOMI, miui14OnApi34.vendor)
        assertEquals(LiveIslandProtocol.STANDARD_ONGOING, miui14OnApi34.protocol)
        assertEquals(LiveIslandSupportTier.STANDARD_ONGOING, miui14OnApi34.supportTier)
        assertFalse(miui14OnApi34.supported)
        assertFalse(miui14OnApi34.supportsHyperIsland)

        val api33WithMarker = LiveIslandVendorPolicy.resolveCapabilities(
            LiveIslandDeviceSignals(
                manufacturer = "Xiaomi",
                brand = "Redmi",
                apiLevel = 33,
                systemProperties = mapOf("ro.mi.os.version.name" to "OS1.0.4.0"),
                focusPermissionGranted = true,
            ),
        )
        assertEquals(LiveIslandProtocol.STANDARD_ONGOING, api33WithMarker.protocol)
        assertFalse(api33WithMarker.supportsHyperIsland)

        val api34WithEmptyProps = LiveIslandVendorPolicy.resolveCapabilities(
            LiveIslandDeviceSignals(
                manufacturer = "Xiaomi",
                brand = "Xiaomi",
                apiLevel = 34,
                systemProperties = emptyMap(),
            ),
        )
        assertEquals(LiveIslandProtocol.STANDARD_ONGOING, api34WithEmptyProps.protocol)
        assertFalse(api34WithEmptyProps.supportsHyperIsland)

        val hyperOsV816OnApi34 = LiveIslandVendorPolicy.resolveCapabilities(
            LiveIslandDeviceSignals(
                manufacturer = "Xiaomi",
                brand = "POCO",
                apiLevel = 34,
                systemProperties = mapOf("ro.miui.ui.version.name" to "V816"),
                focusPermissionGranted = true,
            ),
        )
        assertEquals(LiveIslandProtocol.XIAOMI_HYPER_ISLAND, hyperOsV816OnApi34.protocol)
        assertEquals(LiveIslandSupportTier.NATIVE_PROTOCOL, hyperOsV816OnApi34.supportTier)
        assertTrue(hyperOsV816OnApi34.supportsHyperIsland)

        val api35BlockedPropsFallback = LiveIslandVendorPolicy.resolveCapabilities(
            LiveIslandDeviceSignals(
                manufacturer = "Xiaomi",
                brand = "Xiaomi",
                apiLevel = 35,
                systemProperties = emptyMap(),
                focusPermissionGranted = false,
            ),
        )
        assertEquals(LiveIslandProtocol.XIAOMI_HYPER_ISLAND, api35BlockedPropsFallback.protocol)
        assertTrue(api35BlockedPropsFallback.supportsHyperIsland)
    }

    @Test
    fun reportsVivoHuaweiAndMeizuHonestlyAsBestEffortPreApi36AndUpgradesOnApi36() {
        val vivo5 = LiveIslandVendorPolicy.resolveCapabilities(
            LiveIslandDeviceSignals(
                manufacturer = "vivo",
                brand = "iQOO",
                apiLevel = 35,
                systemProperties = mapOf("ro.vivo.os.version" to "OriginOS 5"),
            ),
        )
        assertEquals(LiveIslandVendor.VIVO, vivo5.vendor)
        assertEquals(LiveIslandProtocol.VIVO_ATOMIC_ISLAND, vivo5.protocol)
        assertEquals(LiveIslandSupportTier.OEM_BEST_EFFORT, vivo5.supportTier)
        assertFalse(vivo5.supported)
        assertFalse(vivo5.supportsPromotedOngoing)
        assertTrue(vivo5.requiresRomWhitelist)
        assertTrue(vivo5.requiresAndroid16Upgrade)

        val vivo6 = LiveIslandVendorPolicy.resolveCapabilities(
            LiveIslandDeviceSignals(
                manufacturer = "vivo",
                brand = "vivo",
                apiLevel = 36,
                systemProperties = mapOf("ro.vivo.os.version" to "OriginOS 6"),
                promotedOngoingGranted = true,
            ),
        )
        assertEquals(LiveIslandSupportTier.ANDROID16_LIVE_UPDATES, vivo6.supportTier)
        assertTrue(vivo6.supported)
        assertTrue(vivo6.supportsPromotedOngoing)
        assertFalse(vivo6.requiresRomWhitelist)
        assertFalse(vivo6.requiresAndroid16Upgrade)

        val huawei = LiveIslandVendorPolicy.resolveCapabilities(
            LiveIslandDeviceSignals(
                manufacturer = "HUAWEI",
                brand = "HUAWEI",
                apiLevel = 33,
                systemProperties = mapOf("hw_sc.build.platform.version" to "4.2.0"),
            ),
        )
        assertEquals(LiveIslandProtocol.HUAWEI_LIVE_VIEW, huawei.protocol)
        assertEquals(LiveIslandSupportTier.OEM_BEST_EFFORT, huawei.supportTier)
        assertFalse(huawei.supported)
        assertFalse(huawei.supportsPromotedOngoing)
        assertTrue(huawei.requiresRomWhitelist)

        val meizu = LiveIslandVendorPolicy.resolveCapabilities(
            LiveIslandDeviceSignals(
                manufacturer = "Meizu",
                brand = "meizu",
                apiLevel = 34,
                systemProperties = mapOf("ro.flyme.version.id" to "Flyme 11.0.2.0A"),
            ),
        )
        assertEquals(LiveIslandProtocol.MEIZU_FLYME_LIVE, meizu.protocol)
        assertEquals(LiveIslandSupportTier.OEM_BEST_EFFORT, meizu.supportTier)
        assertFalse(meizu.supported)
        assertFalse(meizu.supportsPromotedOngoing)
        assertTrue(meizu.requiresRomWhitelist)
        assertTrue(meizu.requiresAndroid16Upgrade)

        val meizu16 = LiveIslandVendorPolicy.resolveCapabilities(
            LiveIslandDeviceSignals(
                manufacturer = "Meizu",
                brand = "meizu",
                apiLevel = 36,
                systemProperties = mapOf("ro.flyme.version.id" to "Flyme 12.0.0.0A"),
                promotedOngoingGranted = true,
            ),
        )
        assertEquals(LiveIslandProtocol.MEIZU_FLYME_LIVE, meizu16.protocol)
        assertEquals(LiveIslandSupportTier.ANDROID16_LIVE_UPDATES, meizu16.supportTier)
        assertTrue(meizu16.supported)
        assertTrue(meizu16.supportsPromotedOngoing)
        assertFalse(meizu16.requiresRomWhitelist)
        assertFalse(meizu16.requiresAndroid16Upgrade)
    }

    @Test
    fun detectsPixelAndroid16LiveUpdatesAndStandardFallbackOnAndroid11To15() {
        val pixel16 = LiveIslandVendorPolicy.resolveCapabilities(
            LiveIslandDeviceSignals(
                manufacturer = "Google",
                brand = "google",
                apiLevel = 36,
                notificationsGranted = true,
                promotedOngoingGranted = true,
                promotableVerified = true,
            ),
        )
        assertEquals(LiveIslandProtocol.ANDROID_LIVE_UPDATES, pixel16.protocol)
        assertEquals(LiveIslandSupportTier.ANDROID16_LIVE_UPDATES, pixel16.supportTier)
        assertTrue(pixel16.supported)
        assertTrue(pixel16.supportsAndroidLiveUpdates)
        assertTrue(pixel16.supportsPromotedOngoing)
        assertTrue(pixel16.hasPromotedPermission)
        assertEquals(true, pixel16.promotableVerified)
        assertNull(pixel16.fallbackReason)

        val pixel15 = LiveIslandVendorPolicy.resolveCapabilities(
            LiveIslandDeviceSignals(
                manufacturer = "Google",
                brand = "google",
                apiLevel = 35,
            ),
        )
        assertEquals(LiveIslandProtocol.STANDARD_ONGOING, pixel15.protocol)
        assertEquals(LiveIslandSupportTier.STANDARD_ONGOING, pixel15.supportTier)
        assertFalse(pixel15.supported)
        assertFalse(pixel15.supportsPromotedOngoing)
        assertTrue(pixel15.requiresAndroid16Upgrade)
    }

    @Test
    fun parsesAllLiveIslandScenesSafely() {
        assertEquals(LiveIslandScene.CHAT, LiveIslandScene.parse("chat"))
        assertEquals(LiveIslandScene.AGENT, LiveIslandScene.parse("AGENT"))
        assertEquals(LiveIslandScene.LOCAL_MODEL, LiveIslandScene.parse("local_model"))
        assertEquals(LiveIslandScene.DOWNLOAD, LiveIslandScene.parse("download"))
        assertEquals(LiveIslandScene.REALTIME, LiveIslandScene.parse("realtime"))
        assertEquals(LiveIslandScene.BUILD, LiveIslandScene.parse("build"))
        assertEquals(LiveIslandScene.TEST, LiveIslandScene.parse(" test "))
        assertEquals(LiveIslandScene.CHAT, LiveIslandScene.parse("unknown"))
        assertEquals(LiveIslandScene.CHAT, LiveIslandScene.parse(null))
    }
}
