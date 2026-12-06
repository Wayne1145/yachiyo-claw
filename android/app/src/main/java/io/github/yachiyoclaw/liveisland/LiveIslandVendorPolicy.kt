package io.github.yachiyoclaw.liveisland

import android.app.NotificationManager
import android.content.Context
import android.os.Build
import java.util.Locale

enum class LiveIslandVendor(val wireValue: String, val displayName: String) {
    XIAOMI("xiaomi", "Xiaomi / Redmi / POCO"),
    OPPO("oppo", "OPPO / OnePlus / Realme"),
    VIVO("vivo", "vivo / iQOO"),
    HONOR("honor", "Honor"),
    HUAWEI("huawei", "Huawei"),
    SAMSUNG("samsung", "Samsung"),
    MEIZU("meizu", "Meizu"),
    GOOGLE("google", "Google Pixel"),
    OTHER("other", "Android"),
}

enum class LiveIslandProtocol(val wireValue: String, val defaultDisplayName: String) {
    XIAOMI_HYPER_ISLAND("XIAOMI_HYPER_ISLAND", "小米澎湃超级岛"),
    ANDROID_LIVE_UPDATES("ANDROID_LIVE_UPDATES", "Android 16 Live Updates"),
    OPPO_FLUID_CLOUD("OPPO_FLUID_CLOUD", "ColorOS 流体云"),
    VIVO_ATOMIC_ISLAND("VIVO_ATOMIC_ISLAND", "OriginOS 原子岛"),
    HONOR_MAGIC_CAPSULE("HONOR_MAGIC_CAPSULE", "MagicOS 灵动胶囊"),
    HUAWEI_LIVE_VIEW("HUAWEI_LIVE_VIEW", "HarmonyOS 实况窗"),
    SAMSUNG_NOW_BAR("SAMSUNG_NOW_BAR", "One UI Now Bar"),
    MEIZU_FLYME_LIVE("MEIZU_FLYME_LIVE", "Flyme 实况通知"),
    STANDARD_ONGOING("STANDARD_ONGOING", "标准实时通知"),
}

enum class LiveIslandSupportTier(val wireValue: String) {
    NATIVE_PROTOCOL("native_protocol"),
    ANDROID16_LIVE_UPDATES("android16_live_updates"),
    OEM_BEST_EFFORT("oem_best_effort"),
    STANDARD_ONGOING("standard_ongoing"),
}

/**
 * Pure-JVM device snapshot used for deterministic brand detection and unit testing.
 */
data class LiveIslandDeviceSignals(
    val manufacturer: String = "",
    val brand: String = "",
    val model: String = "",
    val display: String = "",
    val apiLevel: Int = 30,
    val systemProperties: Map<String, String> = emptyMap(),
    val notificationsGranted: Boolean = true,
    val focusPermissionGranted: Boolean? = null,
    val promotedOngoingGranted: Boolean? = null,
    val promotableVerified: Boolean? = null,
)

data class LiveIslandCapabilities(
    val supported: Boolean,
    val supportTier: LiveIslandSupportTier,
    val vendor: LiveIslandVendor,
    val vendorName: String,
    val protocol: LiveIslandProtocol,
    val displayName: String,
    val protocolLabel: String,
    val supportsHyperIsland: Boolean,
    val supportsAndroidLiveUpdates: Boolean,
    val supportsPromotedOngoing: Boolean,
    val notificationsGranted: Boolean,
    val hasNotificationPermission: Boolean,
    val focusPermissionGranted: Boolean?,
    val canShowXiaomiFocus: Boolean,
    val promotedOngoingGranted: Boolean?,
    val hasPromotedPermission: Boolean,
    val requiresRomWhitelist: Boolean,
    val requiresAndroid16Upgrade: Boolean,
    val promotableVerified: Boolean?,
    val fallbackReason: String?,
    val apiLevel: Int,
    val romVersion: String,
)

/**
 * Deterministic multi-brand OEM & Android 16 Live Updates detector.
 *
 * Strictly honest about closed OEM ROM whitelists vs real protocol payloads vs Android 16
 * universal Live Updates. Caches runtime capability probes so 800ms streaming updates never
 * trigger repeated Binder / ContentProvider IPC.
 */
object LiveIslandVendorPolicy {
    const val API_ANDROID_16 = 36
    const val API_ANDROID_14 = 34

    private const val PROP_XIAOMI_HYPEROS_VERSION = "ro.mi.os.version.name"
    private const val PROP_XIAOMI_MIUI_VERSION = "ro.miui.ui.version.name"
    private const val PROP_OPPO_OPLUS_VERSION = "ro.build.version.oplusrom"
    private const val PROP_OPPO_COLOR_VERSION = "ro.build.version.opporom"
    private const val PROP_ONEPLUS_ROM_VERSION = "ro.rom.version"
    private const val PROP_VIVO_OS_VERSION = "ro.vivo.os.version"
    private const val PROP_VIVO_PRODUCT_VERSION = "ro.vivo.product.version"
    private const val PROP_HONOR_MAGIC_VERSION = "ro.build.version.magic"
    private const val PROP_HUAWEI_HARMONY_VERSION = "hw_sc.build.platform.version"
    private const val PROP_HUAWEI_EMUI_VERSION = "ro.build.version.emui"
    private const val PROP_SAMSUNG_ONEUI_VERSION = "ro.build.version.oneui"
    private const val PROP_MEIZU_FLYME_VERSION = "ro.flyme.version.id"

    private val PROBED_PROPERTY_KEYS = arrayOf(
        PROP_XIAOMI_HYPEROS_VERSION,
        PROP_XIAOMI_MIUI_VERSION,
        PROP_OPPO_OPLUS_VERSION,
        PROP_OPPO_COLOR_VERSION,
        PROP_ONEPLUS_ROM_VERSION,
        PROP_VIVO_OS_VERSION,
        PROP_VIVO_PRODUCT_VERSION,
        PROP_HONOR_MAGIC_VERSION,
        PROP_HUAWEI_HARMONY_VERSION,
        PROP_HUAWEI_EMUI_VERSION,
        PROP_SAMSUNG_ONEUI_VERSION,
        PROP_MEIZU_FLYME_VERSION,
    )

    @Volatile
    private var cachedSystemProperties: Map<String, String>? = null

    @Volatile
    private var cachedCapabilities: LiveIslandCapabilities? = null

    @Volatile
    private var lastPromotableVerified: Boolean? = null

    @JvmStatic
    fun detectBrand(
        manufacturer: String?,
        brand: String?,
        display: String? = "",
        systemProperties: Map<String, String> = emptyMap(),
    ): LiveIslandVendor {
        val m = normalizeToken(manufacturer)
        val b = normalizeToken(brand)
        val d = normalizeToken(display)

        if (
            containsAny(m, "xiaomi", "redmi", "poco", "blackshark") ||
            containsAny(b, "xiaomi", "redmi", "poco", "blackshark") ||
            prop(systemProperties, PROP_XIAOMI_HYPEROS_VERSION).isNotEmpty() ||
            prop(systemProperties, PROP_XIAOMI_MIUI_VERSION).isNotEmpty()
        ) {
            return LiveIslandVendor.XIAOMI
        }

        // Check Honor before Huawei because some legacy Honor builds carried Huawei strings.
        if (
            containsAny(m, "honor") ||
            containsAny(b, "honor") ||
            prop(systemProperties, PROP_HONOR_MAGIC_VERSION).isNotEmpty()
        ) {
            return LiveIslandVendor.HONOR
        }

        if (
            containsAny(m, "huawei") ||
            containsAny(b, "huawei") ||
            prop(systemProperties, PROP_HUAWEI_HARMONY_VERSION).isNotEmpty() ||
            prop(systemProperties, PROP_HUAWEI_EMUI_VERSION).isNotEmpty()
        ) {
            return LiveIslandVendor.HUAWEI
        }

        if (
            containsAny(m, "oppo", "oneplus", "realme", "oplus") ||
            containsAny(b, "oppo", "oneplus", "realme", "oplus") ||
            prop(systemProperties, PROP_OPPO_OPLUS_VERSION).isNotEmpty() ||
            prop(systemProperties, PROP_OPPO_COLOR_VERSION).isNotEmpty()
        ) {
            return LiveIslandVendor.OPPO
        }

        if (
            containsAny(m, "vivo", "iqoo") ||
            containsAny(b, "vivo", "iqoo") ||
            prop(systemProperties, PROP_VIVO_OS_VERSION).isNotEmpty() ||
            prop(systemProperties, PROP_VIVO_PRODUCT_VERSION).isNotEmpty()
        ) {
            return LiveIslandVendor.VIVO
        }

        if (
            containsAny(m, "samsung") ||
            containsAny(b, "samsung") ||
            prop(systemProperties, PROP_SAMSUNG_ONEUI_VERSION).isNotEmpty()
        ) {
            return LiveIslandVendor.SAMSUNG
        }

        if (
            containsAny(m, "meizu") ||
            containsAny(b, "meizu") ||
            d.contains("flyme") ||
            prop(systemProperties, PROP_MEIZU_FLYME_VERSION).isNotEmpty()
        ) {
            return LiveIslandVendor.MEIZU
        }

        if (containsAny(m, "google") || containsAny(b, "google")) {
            return LiveIslandVendor.GOOGLE
        }

        return LiveIslandVendor.OTHER
    }

    /**
     * Pure-JVM honest capability resolution from [LiveIslandDeviceSignals].
     */
    @JvmStatic
    fun resolveCapabilities(signals: LiveIslandDeviceSignals): LiveIslandCapabilities {
        val safeApiLevel = signals.apiLevel.coerceAtLeast(0)
        val vendor = detectBrand(
            manufacturer = signals.manufacturer,
            brand = signals.brand,
            display = signals.display,
            systemProperties = signals.systemProperties,
        )
        val romVersion = resolveRomVersion(vendor, signals.systemProperties, signals.display)
        val supportsAndroidLiveUpdates = safeApiLevel >= API_ANDROID_16

        val protocol = when (vendor) {
            LiveIslandVendor.XIAOMI -> {
                val hyperOsProp = prop(signals.systemProperties, PROP_XIAOMI_HYPEROS_VERSION)
                val miuiProp = prop(signals.systemProperties, PROP_XIAOMI_MIUI_VERSION)
                val hasExplicitHyperOsMarker = hyperOsProp.isNotEmpty() ||
                    miuiProp.contains("816", ignoreCase = true) ||
                    miuiProp.startsWith("OS", ignoreCase = true)
                // Require Android 14+ (API 34+) AND explicit HyperOS marker so MIUI 14 (V140 on API 34)
                // or older MIUI 13/14 devices are never misclassified as HyperOS Super Island.
                // Only fall back to API-only detection on API 35+ when hidden-API blocked SystemProperties.
                val isHyperOs = (safeApiLevel >= API_ANDROID_14 && hasExplicitHyperOsMarker) ||
                    (safeApiLevel >= 35 && miuiProp.isEmpty())
                when {
                    isHyperOs -> LiveIslandProtocol.XIAOMI_HYPER_ISLAND
                    supportsAndroidLiveUpdates -> LiveIslandProtocol.ANDROID_LIVE_UPDATES
                    else -> LiveIslandProtocol.STANDARD_ONGOING
                }
            }
            LiveIslandVendor.OPPO -> LiveIslandProtocol.OPPO_FLUID_CLOUD
            LiveIslandVendor.VIVO -> LiveIslandProtocol.VIVO_ATOMIC_ISLAND
            LiveIslandVendor.HONOR -> LiveIslandProtocol.HONOR_MAGIC_CAPSULE
            LiveIslandVendor.HUAWEI -> LiveIslandProtocol.HUAWEI_LIVE_VIEW
            LiveIslandVendor.SAMSUNG -> LiveIslandProtocol.SAMSUNG_NOW_BAR
            LiveIslandVendor.MEIZU -> LiveIslandProtocol.MEIZU_FLYME_LIVE
            LiveIslandVendor.GOOGLE, LiveIslandVendor.OTHER -> {
                if (supportsAndroidLiveUpdates) {
                    LiveIslandProtocol.ANDROID_LIVE_UPDATES
                } else {
                    LiveIslandProtocol.STANDARD_ONGOING
                }
            }
        }

        val supportsHyperIsland = protocol == LiveIslandProtocol.XIAOMI_HYPER_ISLAND
        val focusGranted = if (supportsHyperIsland) signals.focusPermissionGranted else null
        val canShowXiaomiFocus = supportsHyperIsland && focusGranted == true
        val promotedGranted = if (supportsAndroidLiveUpdates) signals.promotedOngoingGranted else null
        val hasPromotedPermission = (supportsAndroidLiveUpdates && promotedGranted == true) || canShowXiaomiFocus

        val supportTier: LiveIslandSupportTier
        val supported: Boolean
        val supportsPromotedOngoing: Boolean
        val requiresRomWhitelist: Boolean
        val requiresAndroid16Upgrade: Boolean
        val fallbackReason: String?

        when (protocol) {
            LiveIslandProtocol.XIAOMI_HYPER_ISLAND -> {
                supportTier = LiveIslandSupportTier.NATIVE_PROTOCOL
                supported = true
                supportsPromotedOngoing = canShowXiaomiFocus || supportsAndroidLiveUpdates
                requiresRomWhitelist = !canShowXiaomiFocus && !supportsAndroidLiveUpdates
                requiresAndroid16Upgrade = false
                fallbackReason = if (!canShowXiaomiFocus && !supportsAndroidLiveUpdates) {
                    "xiaomi_focus_whitelist_or_permission_required"
                } else {
                    null
                }
            }
            LiveIslandProtocol.VIVO_ATOMIC_ISLAND -> {
                if (supportsAndroidLiveUpdates) {
                    supportTier = LiveIslandSupportTier.ANDROID16_LIVE_UPDATES
                    supported = true
                    supportsPromotedOngoing = true
                    requiresRomWhitelist = false
                    requiresAndroid16Upgrade = false
                    fallbackReason = null
                } else {
                    // Honest downgrade: pre-Android 16 OriginOS requires signed partner whitelist;
                    // sideloaded extras are best-effort only and must not show a native-protocol badge.
                    supportTier = LiveIslandSupportTier.OEM_BEST_EFFORT
                    supported = false
                    supportsPromotedOngoing = false
                    requiresRomWhitelist = true
                    requiresAndroid16Upgrade = true
                    fallbackReason = "vivo_superx_whitelist_or_android16_required"
                }
            }
            LiveIslandProtocol.HUAWEI_LIVE_VIEW -> {
                // Honest downgrade: HarmonyOS 3/4 Live Window requires HMS Push Kit + AGC approval,
                // and HarmonyOS NEXT does not run Android APKs.
                supportTier = LiveIslandSupportTier.OEM_BEST_EFFORT
                supported = false
                supportsPromotedOngoing = false
                requiresRomWhitelist = true
                requiresAndroid16Upgrade = false
                fallbackReason = "huawei_live_window_hms_whitelist_required"
            }
            LiveIslandProtocol.MEIZU_FLYME_LIVE -> {
                if (supportsAndroidLiveUpdates) {
                    supportTier = LiveIslandSupportTier.ANDROID16_LIVE_UPDATES
                    supported = true
                    supportsPromotedOngoing = true
                    requiresRomWhitelist = false
                    requiresAndroid16Upgrade = false
                    fallbackReason = null
                } else {
                    supportTier = LiveIslandSupportTier.OEM_BEST_EFFORT
                    supported = false
                    supportsPromotedOngoing = false
                    requiresRomWhitelist = true
                    requiresAndroid16Upgrade = true
                    fallbackReason = "meizu_flyme_whitelist_required"
                }
            }
            LiveIslandProtocol.OPPO_FLUID_CLOUD,
            LiveIslandProtocol.HONOR_MAGIC_CAPSULE,
            LiveIslandProtocol.SAMSUNG_NOW_BAR,
            -> {
                if (supportsAndroidLiveUpdates) {
                    supportTier = LiveIslandSupportTier.ANDROID16_LIVE_UPDATES
                    supported = true
                    supportsPromotedOngoing = true
                    requiresRomWhitelist = false
                    requiresAndroid16Upgrade = false
                    fallbackReason = null
                } else {
                    // Honest reporting: pre-Android 16 closed partner ROMs ignore sideloaded
                    // third-party capsules without signed store/partner SDK whitelisting.
                    supportTier = LiveIslandSupportTier.OEM_BEST_EFFORT
                    supported = false
                    supportsPromotedOngoing = false
                    requiresRomWhitelist = true
                    requiresAndroid16Upgrade = true
                    fallbackReason = when (protocol) {
                        LiveIslandProtocol.OPPO_FLUID_CLOUD -> "coloros_requires_android16_or_partner_sdk"
                        LiveIslandProtocol.HONOR_MAGIC_CAPSULE -> "magicos_requires_android16_or_capsule_kit"
                        else -> "oneui_now_bar_requires_android16"
                    }
                }
            }
            LiveIslandProtocol.ANDROID_LIVE_UPDATES -> {
                supportTier = LiveIslandSupportTier.ANDROID16_LIVE_UPDATES
                supported = true
                supportsPromotedOngoing = true
                requiresRomWhitelist = false
                requiresAndroid16Upgrade = false
                fallbackReason = null
            }
            LiveIslandProtocol.STANDARD_ONGOING -> {
                supportTier = LiveIslandSupportTier.STANDARD_ONGOING
                supported = false
                supportsPromotedOngoing = false
                requiresRomWhitelist = false
                requiresAndroid16Upgrade = vendor != LiveIslandVendor.XIAOMI
                fallbackReason = if (vendor == LiveIslandVendor.XIAOMI) {
                    "legacy_miui_unsupported"
                } else {
                    "android16_required_for_live_updates"
                }
            }
        }

        val label = protocol.defaultDisplayName
        return LiveIslandCapabilities(
            supported = supported,
            supportTier = supportTier,
            vendor = vendor,
            vendorName = vendor.displayName,
            protocol = protocol,
            displayName = label,
            protocolLabel = label,
            supportsHyperIsland = supportsHyperIsland,
            supportsAndroidLiveUpdates = supportsAndroidLiveUpdates,
            supportsPromotedOngoing = supportsPromotedOngoing,
            notificationsGranted = signals.notificationsGranted,
            hasNotificationPermission = signals.notificationsGranted,
            focusPermissionGranted = focusGranted,
            canShowXiaomiFocus = canShowXiaomiFocus,
            promotedOngoingGranted = promotedGranted,
            hasPromotedPermission = hasPromotedPermission,
            requiresRomWhitelist = requiresRomWhitelist,
            requiresAndroid16Upgrade = requiresAndroid16Upgrade,
            promotableVerified = if (supportsAndroidLiveUpdates) signals.promotableVerified else null,
            fallbackReason = fallbackReason,
            apiLevel = safeApiLevel,
            romVersion = romVersion,
        )
    }

    /**
     * Runtime Android capability resolution with in-memory caching so streaming `upsert` calls
     * avoid repeated `ContentResolver.call("canShowFocus")` Binder IPC.
     */
    @JvmStatic
    @JvmOverloads
    fun resolveCapabilities(context: Context, forceRefresh: Boolean = false): LiveIslandCapabilities {
        if (!forceRefresh) {
            cachedCapabilities?.let { return it }
        }
        val props = readCachedSystemProperties()
        val appContext = context.applicationContext ?: context
        val notificationsGranted = queryNotificationsEnabled(appContext)
        val initialVendor = detectBrand(Build.MANUFACTURER, Build.BRAND, Build.DISPLAY, props)
        val focusGranted = if (initialVendor == LiveIslandVendor.XIAOMI) {
            XiaomiHyperIslandPayload.queryCanShowFocus(appContext)
        } else {
            null
        }
        val promotedGranted = if (Build.VERSION.SDK_INT >= API_ANDROID_16) {
            queryCanPostPromotedNotifications(appContext)
        } else {
            null
        }
        val resolved = resolveCapabilities(
            LiveIslandDeviceSignals(
                manufacturer = Build.MANUFACTURER ?: "",
                brand = Build.BRAND ?: "",
                model = Build.MODEL ?: "",
                display = Build.DISPLAY ?: "",
                apiLevel = Build.VERSION.SDK_INT,
                systemProperties = props,
                notificationsGranted = notificationsGranted,
                focusPermissionGranted = focusGranted,
                promotedOngoingGranted = promotedGranted,
                promotableVerified = lastPromotableVerified,
            ),
        )
        cachedCapabilities = resolved
        return resolved
    }

    @JvmStatic
    fun recordPromotableVerified(verified: Boolean?) {
        lastPromotableVerified = verified
        val existing = cachedCapabilities
        if (existing != null && existing.supportsAndroidLiveUpdates) {
            cachedCapabilities = existing.copy(promotableVerified = verified)
        }
    }

    @JvmStatic
    fun invalidateCache() {
        cachedCapabilities = null
    }

    private fun resolveRomVersion(
        vendor: LiveIslandVendor,
        props: Map<String, String>,
        display: String,
    ): String {
        val raw = when (vendor) {
            LiveIslandVendor.XIAOMI -> firstNonEmpty(
                prop(props, PROP_XIAOMI_HYPEROS_VERSION),
                prop(props, PROP_XIAOMI_MIUI_VERSION),
            )
            LiveIslandVendor.OPPO -> firstNonEmpty(
                prop(props, PROP_OPPO_OPLUS_VERSION),
                prop(props, PROP_OPPO_COLOR_VERSION),
                prop(props, PROP_ONEPLUS_ROM_VERSION),
            )
            LiveIslandVendor.VIVO -> firstNonEmpty(
                prop(props, PROP_VIVO_OS_VERSION),
                prop(props, PROP_VIVO_PRODUCT_VERSION),
            )
            LiveIslandVendor.HONOR -> prop(props, PROP_HONOR_MAGIC_VERSION)
            LiveIslandVendor.HUAWEI -> firstNonEmpty(
                prop(props, PROP_HUAWEI_HARMONY_VERSION),
                prop(props, PROP_HUAWEI_EMUI_VERSION),
            )
            LiveIslandVendor.SAMSUNG -> formatOneUiVersion(prop(props, PROP_SAMSUNG_ONEUI_VERSION))
            LiveIslandVendor.MEIZU -> prop(props, PROP_MEIZU_FLYME_VERSION)
            LiveIslandVendor.GOOGLE, LiveIslandVendor.OTHER -> ""
        }
        if (raw.isNotEmpty()) return raw
        return display.trim().take(64)
    }

    private fun formatOneUiVersion(raw: String): String {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return ""
        val numeric = trimmed.toIntOrNull() ?: return trimmed
        if (numeric >= 10000) {
            val major = numeric / 10000
            val minor = (numeric % 10000) / 100
            return "One UI $major.$minor"
        }
        return trimmed
    }

    private fun readCachedSystemProperties(): Map<String, String> {
        cachedSystemProperties?.let { return it }
        val result = LinkedHashMap<String, String>(PROBED_PROPERTY_KEYS.size)
        for (key in PROBED_PROPERTY_KEYS) {
            val value = readSystemPropertySafe(key)
            if (value.isNotEmpty()) {
                result[key] = value
            }
        }
        cachedSystemProperties = result
        return result
    }

    private fun readSystemPropertySafe(key: String): String {
        return try {
            val clazz = Class.forName("android.os.SystemProperties")
            val method = clazz.getMethod("get", String::class.java, String::class.java)
            (method.invoke(null, key, "") as? String)?.trim() ?: ""
        } catch (_: Throwable) {
            ""
        }
    }

    private fun queryNotificationsEnabled(context: Context): Boolean {
        return try {
            val manager = context.getSystemService(NotificationManager::class.java)
            manager?.areNotificationsEnabled() ?: true
        } catch (_: Throwable) {
            true
        }
    }

    private fun queryCanPostPromotedNotifications(context: Context): Boolean? {
        return try {
            val manager = context.getSystemService(NotificationManager::class.java) ?: return null
            val method = NotificationManager::class.java.getMethod("canPostPromotedNotifications")
            method.invoke(manager) as? Boolean
        } catch (_: Throwable) {
            null
        }
    }

    private fun normalizeToken(raw: String?): String =
        raw?.trim()?.lowercase(Locale.ROOT) ?: ""

    private fun containsAny(haystack: String, vararg needles: String): Boolean {
        if (haystack.isEmpty()) return false
        for (needle in needles) {
            if (haystack.contains(needle)) return true
        }
        return false
    }

    private fun prop(props: Map<String, String>, key: String): String =
        props[key]?.trim() ?: ""

    private fun firstNonEmpty(vararg values: String): String {
        for (value in values) {
            if (value.isNotEmpty()) return value
        }
        return ""
    }
}
