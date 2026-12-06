package io.github.yachiyoclaw.glass

import android.app.Activity
import android.content.res.Configuration
import android.os.Build
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import org.json.JSONObject

/**
 * Capacitor native bridge exposing Android 13+ AGSL (`RuntimeShader`) optical specular-rim overlay
 * and Android 12 lightweight cached Canvas rim capabilities to the Yachiyo renderer.
 */
@CapacitorPlugin(name = "YachiyoLiquidGlass")
class YachiyoLiquidGlassPlugin : Plugin() {
    private var controller: LiquidGlassSurfaceController? = null
    @Volatile
    private var destroyed: Boolean = false

    override fun load() {
        destroyed = false
        val hostActivity = activity ?: return
        runOnUiThreadIfActive(hostActivity) {
            ensureController(hostActivity)
        }
    }

    @PluginMethod
    fun getCapabilities(call: PluginCall) {
        val hostActivity = activity
        if (destroyed || hostActivity == null) {
            val fallback = LiquidGlassCapabilityPolicy.evaluate(
                CapabilitySignals(
                    apiLevel = Build.VERSION.SDK_INT,
                    hardwareAccelerated = false,
                ),
            )
            call.resolve(capabilitiesToJson(fallback))
            return
        }
        hostActivity.runOnUiThread {
            if (destroyed || hostActivity.isDestroyed || hostActivity.isFinishing) {
                val fallback = LiquidGlassCapabilityPolicy.evaluate(
                    CapabilitySignals(
                        apiLevel = Build.VERSION.SDK_INT,
                        hardwareAccelerated = false,
                    ),
                )
                call.resolve(capabilitiesToJson(fallback))
                return@runOnUiThread
            }
            val caps = ensureController(hostActivity).getCapabilities()
            call.resolve(capabilitiesToJson(caps))
        }
    }

    @PluginMethod
    fun configureOverlay(call: PluginCall) {
        val data = call.data
        val enabled = call.getBoolean("enabled", false) ?: false
        val scheme = LiquidGlassScheme.parse(call.getString("scheme"))
        val quality = LiquidGlassQuality.parse(call.getString("quality"))
        val overrides = LiquidGlassOverrides(
            rimIntensity = optNullableDouble(data, "rimIntensity")?.toFloat(),
        )
        val config = LiquidGlassOverlayConfig(
            enabled = enabled,
            scheme = scheme,
            quality = quality,
            overrides = overrides,
        )

        val hostActivity = activity
        if (destroyed || hostActivity == null) {
            call.resolve(
                overlayResultToJson(
                    OverlayApplyResult(
                        applied = false,
                        activeTier = LiquidGlassTier.SURFACE_FALLBACK,
                        crossWindowBlurApplied = false,
                    ),
                ),
            )
            return
        }
        hostActivity.runOnUiThread {
            if (destroyed || hostActivity.isDestroyed || hostActivity.isFinishing) {
                call.resolve(
                    overlayResultToJson(
                        OverlayApplyResult(
                            applied = false,
                            activeTier = LiquidGlassTier.SURFACE_FALLBACK,
                            crossWindowBlurApplied = false,
                        ),
                    ),
                )
                return@runOnUiThread
            }
            val result = ensureController(hostActivity).configureOverlay(config)
            call.resolve(overlayResultToJson(result))
        }
    }

    @PluginMethod
    fun setRegions(call: PluginCall) {
        val rawArray = call.getArray("regions")
        val inputs = ArrayList<LiquidGlassRegionInput>()
        if (rawArray != null) {
            val count = rawArray.length()
            for (index in 0 until count) {
                val obj = rawArray.optJSONObject(index) ?: continue
                inputs.add(
                    LiquidGlassRegionInput(
                        id = optNullableString(obj, "id"),
                        x = optNullableDouble(obj, "x"),
                        y = optNullableDouble(obj, "y"),
                        width = optNullableDouble(obj, "width"),
                        height = optNullableDouble(obj, "height"),
                        cornerRadius = optNullableDouble(obj, "cornerRadius"),
                        shape = optNullableString(obj, "shape"),
                        role = optNullableString(obj, "role"),
                    ),
                )
            }
        }
        val sanitized = LiquidGlassRegionValidator.sanitizeRegions(inputs)

        val hostActivity = activity
        if (destroyed || hostActivity == null) {
            call.resolve(
                regionsResultToJson(
                    RegionsApplyResult(
                        applied = false,
                        regionCount = 0,
                        activeTier = LiquidGlassTier.SURFACE_FALLBACK,
                    ),
                ),
            )
            return
        }
        hostActivity.runOnUiThread {
            if (destroyed || hostActivity.isDestroyed || hostActivity.isFinishing) {
                call.resolve(
                    regionsResultToJson(
                        RegionsApplyResult(
                            applied = false,
                            regionCount = 0,
                            activeTier = LiquidGlassTier.SURFACE_FALLBACK,
                        ),
                    ),
                )
                return@runOnUiThread
            }
            val result = ensureController(hostActivity).setRegions(sanitized)
            call.resolve(regionsResultToJson(result))
        }
    }

    @PluginMethod
    fun clearRegions(call: PluginCall) {
        val hostActivity = activity
        if (destroyed || hostActivity == null) {
            val result = JSObject()
            result.put("cleared", true)
            call.resolve(result)
            return
        }
        hostActivity.runOnUiThread {
            if (!destroyed && !hostActivity.isDestroyed && !hostActivity.isFinishing) {
                controller?.clearRegions()
            }
            val result = JSObject()
            result.put("cleared", true)
            call.resolve(result)
        }
    }

    override fun handleOnResume() {
        super.handleOnResume()
        val hostActivity = activity ?: return
        runOnUiThreadIfActive(hostActivity) {
            ensureController(hostActivity).onResume()
        }
    }

    override fun handleOnConfigurationChanged(newConfig: Configuration) {
        super.handleOnConfigurationChanged(newConfig)
        val hostActivity = activity ?: return
        runOnUiThreadIfActive(hostActivity) {
            ensureController(hostActivity).onConfigurationChanged()
        }
    }

    override fun handleOnDestroy() {
        destroyed = true
        controller?.destroy()
        controller = null
        super.handleOnDestroy()
    }

    private fun ensureController(hostActivity: Activity): LiquidGlassSurfaceController {
        val existing = controller
        if (existing != null) {
            existing.setAnchorWebView(bridge?.webView)
            return existing
        }
        val created = LiquidGlassSurfaceController(hostActivity) { snapshot ->
            emitStateChanged(snapshot)
        }
        created.setAnchorWebView(bridge?.webView)
        controller = created
        return created
    }

    private fun emitStateChanged(snapshot: LiquidGlassOverlayStateSnapshot) {
        if (destroyed) return
        notifyListeners(EVENT_STATE_CHANGED, stateSnapshotToJson(snapshot))
    }

    private fun runOnUiThreadIfActive(hostActivity: Activity, block: () -> Unit) {
        if (destroyed) return
        hostActivity.runOnUiThread {
            if (!destroyed && !hostActivity.isDestroyed && !hostActivity.isFinishing) {
                block()
            }
        }
    }

    companion object {
        const val EVENT_STATE_CHANGED = "stateChanged"

        private fun stateSnapshotToJson(snapshot: LiquidGlassOverlayStateSnapshot): JSObject {
            val result = JSObject()
            result.put("nativeOverlayActive", snapshot.nativeOverlayActive)
            result.put("degraded", snapshot.degraded)
            result.put("activeTier", snapshot.activeTier.wireValue)
            result.put("effectiveQuality", snapshot.effectiveQuality.wireValue)
            result.put("thermalThrottled", snapshot.thermalThrottled)
            result.put("powerSaveMode", snapshot.powerSaveMode)
            result.put("reason", snapshot.reason)
            result.put("capabilities", capabilitiesToJson(snapshot.capabilities))
            return result
        }

        private fun capabilitiesToJson(caps: LiquidGlassCapabilities): JSObject {
            val result = JSObject()
            result.put("tier", caps.tier.wireValue)
            result.put("supportsAgsl", caps.supportsAgsl)
            result.put("supportsRenderEffect", caps.supportsRenderEffect)
            result.put("supportsCrossWindowBlur", caps.supportsCrossWindowBlur)
            result.put("apiLevel", caps.apiLevel)
            result.put("recommendedQuality", caps.recommendedQuality.wireValue)
            result.put("powerSaveMode", caps.powerSaveMode)
            result.put("reducedMotion", caps.reducedMotion)
            result.put("thermalThrottled", caps.thermalThrottled)
            result.put("shaderVersion", caps.shaderVersion)
            return result
        }

        private fun overlayResultToJson(outcome: OverlayApplyResult): JSObject {
            val result = JSObject()
            result.put("applied", outcome.applied)
            result.put("activeTier", outcome.activeTier.wireValue)
            result.put("crossWindowBlurApplied", outcome.crossWindowBlurApplied)
            return result
        }

        private fun regionsResultToJson(outcome: RegionsApplyResult): JSObject {
            val result = JSObject()
            result.put("applied", outcome.applied)
            result.put("regionCount", outcome.regionCount)
            result.put("activeTier", outcome.activeTier.wireValue)
            return result
        }

        private fun optNullableString(obj: JSONObject?, key: String): String? {
            if (obj == null || obj.isNull(key)) return null
            return obj.opt(key)?.toString()
        }

        private fun optNullableDouble(obj: JSONObject?, key: String): Double? {
            if (obj == null || obj.isNull(key)) return null
            return (obj.opt(key) as? Number)?.toDouble()
        }
    }
}
