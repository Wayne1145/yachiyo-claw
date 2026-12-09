package io.github.yachiyoclaw.glass

import android.app.Activity
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.graphics.RuntimeShader
import android.graphics.Shader
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.provider.Settings
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.annotation.RequiresApi
import java.lang.ref.WeakReference
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/** Supported floating Liquid Glass region geometries matching frontend `setRegions(...)`. */
enum class LiquidGlassShape(val wireValue: String) {
    CAPSULE("capsule"),
    CIRCLE("circle"),
    ROUNDED_RECT("rounded-rect");

    companion object {
        fun parse(raw: String?): LiquidGlassShape {
            return when (raw?.trim()?.lowercase()) {
                "capsule" -> CAPSULE
                "circle" -> CIRCLE
                else -> ROUNDED_RECT
            }
        }
    }
}

/** Semantic UI chrome role for role-tuned optical specular-rim presets. */
enum class LiquidGlassRegionRole(val wireValue: String) {
    NAV("nav"),
    HEADER("header"),
    COMPOSER("composer"),
    CONTROL("control"),
    POPOVER("popover"),
    SHEET("sheet"),
    CARD("card");

    companion object {
        fun parse(raw: String?): LiquidGlassRegionRole {
            return when (raw?.trim()?.lowercase()) {
                "nav" -> NAV
                "header" -> HEADER
                "composer" -> COMPOSER
                "control" -> CONTROL
                "popover" -> POPOVER
                "sheet" -> SHEET
                "card" -> CARD
                else -> NAV
            }
        }
    }
}

/** Raw region payload decoded from JS before validation/clamping. */
data class LiquidGlassRegionInput(
    val id: String?,
    val x: Double?,
    val y: Double?,
    val width: Double?,
    val height: Double?,
    val cornerRadius: Double?,
    val shape: String?,
    val role: String?,
)

/** Validated, finite region in CSS dp coordinates relative to the WebView viewport. */
data class LiquidGlassRegion(
    val id: String,
    val xDp: Float,
    val yDp: Float,
    val widthDp: Float,
    val heightDp: Float,
    val cornerRadiusDp: Float,
    val shape: LiquidGlassShape,
    val role: LiquidGlassRegionRole,
)

/** Physical-pixel origin delta between the Capacitor WebView and the LiquidGlassOverlayView. */
data class CoordinateOffsetPx(
    val offsetX: Float,
    val offsetY: Float,
) {
    companion object {
        val ZERO = CoordinateOffsetPx(0f, 0f)
    }
}

/** Physical pixel bounding rectangle and resolved corner radius for GPU shader/Canvas rendering. */
data class PixelBounds(
    val left: Float,
    val top: Float,
    val right: Float,
    val bottom: Float,
    val radiusPx: Float,
) {
    val width: Float get() = right - left
    val height: Float get() = bottom - top
}

/** Configuration state passed from `configureOverlay(...)`. */
data class LiquidGlassOverlayConfig(
    val enabled: Boolean = false,
    val scheme: LiquidGlassScheme = LiquidGlassScheme.LIGHT,
    val quality: LiquidGlassQuality = LiquidGlassQuality.AUTO,
    val overrides: LiquidGlassOverrides = LiquidGlassOverrides(),
)

/** Result of `configureOverlay(...)`. */
data class OverlayApplyResult(
    val applied: Boolean,
    val activeTier: LiquidGlassTier,
    val crossWindowBlurApplied: Boolean,
)

/** Result of `setRegions(...)`. */
data class RegionsApplyResult(
    val applied: Boolean,
    val regionCount: Int,
    val activeTier: LiquidGlassTier,
)

/** Runtime overlay availability snapshot emitted to JS whenever thermal/power/shader state changes. */
data class LiquidGlassOverlayStateSnapshot(
    val nativeOverlayActive: Boolean,
    val degraded: Boolean,
    val activeTier: LiquidGlassTier,
    val effectiveQuality: LiquidGlassQuality,
    val thermalThrottled: Boolean,
    val powerSaveMode: Boolean,
    val capabilities: LiquidGlassCapabilities,
    val reason: String,
)

/** Pure-JVM state transition policy shared by `LiquidGlassSurfaceController` and unit tests. */
object LiquidGlassOverlayStatePolicy {
    fun resolveEffectiveTier(
        activeTier: LiquidGlassTier,
        shaderCompilationFailed: Boolean,
    ): LiquidGlassTier {
        return if (shaderCompilationFailed && activeTier == LiquidGlassTier.HARDWARE_AGSL) {
            LiquidGlassTier.HARDWARE_BLUR
        } else {
            activeTier
        }
    }

    fun canRenderNativeOverlay(
        enabled: Boolean,
        effectiveQuality: LiquidGlassQuality,
        effectiveTier: LiquidGlassTier,
    ): Boolean {
        return enabled &&
            effectiveQuality != LiquidGlassQuality.REDUCED &&
            effectiveTier != LiquidGlassTier.SURFACE_FALLBACK
    }

    fun buildSnapshot(
        enabled: Boolean,
        regionCount: Int,
        activeTier: LiquidGlassTier,
        effectiveQuality: LiquidGlassQuality,
        capabilities: LiquidGlassCapabilities,
        shaderCompilationFailed: Boolean,
        reason: String,
    ): LiquidGlassOverlayStateSnapshot {
        val effectiveTier = resolveEffectiveTier(activeTier, shaderCompilationFailed)
        val canRender = canRenderNativeOverlay(enabled, effectiveQuality, effectiveTier)
        val nativeOverlayActive = canRender && regionCount > 0
        val degraded = enabled && (!canRender || capabilities.thermalThrottled || capabilities.powerSaveMode)
        return LiquidGlassOverlayStateSnapshot(
            nativeOverlayActive = nativeOverlayActive,
            degraded = degraded,
            activeTier = effectiveTier,
            effectiveQuality = effectiveQuality,
            thermalThrottled = capabilities.thermalThrottled,
            powerSaveMode = capabilities.powerSaveMode,
            capabilities = capabilities,
            reason = reason,
        )
    }

    fun hasMeaningfulChange(
        previous: LiquidGlassOverlayStateSnapshot?,
        next: LiquidGlassOverlayStateSnapshot,
    ): Boolean {
        if (previous == null) return true
        return previous.nativeOverlayActive != next.nativeOverlayActive ||
            previous.degraded != next.degraded ||
            previous.activeTier != next.activeTier ||
            previous.effectiveQuality != next.effectiveQuality ||
            previous.thermalThrottled != next.thermalThrottled ||
            previous.powerSaveMode != next.powerSaveMode ||
            previous.capabilities.recommendedQuality != next.capabilities.recommendedQuality ||
            previous.capabilities.reducedMotion != next.capabilities.reducedMotion
    }
}

/** Pure-JVM validation, WebView-to-overlay coordinate offset, and density conversion for glass regions. */
object LiquidGlassRegionValidator {
    const val MAX_REGIONS = 24
    const val MIN_DIMENSION_DP = 1f
    const val MAX_DIMENSION_DP = 4096f
    const val MIN_COORD_DP = -4096f
    const val MAX_COORD_DP = 16384f
    const val MAX_OFFSET_PX = 16384f
    const val MAX_ID_LENGTH = 64

    fun sanitizeRegions(inputs: List<LiquidGlassRegionInput>): List<LiquidGlassRegion> {
        if (inputs.isEmpty()) return emptyList()
        val deduped = LinkedHashMap<String, LiquidGlassRegion>()
        for (input in inputs) {
            val sanitizedId = input.id?.trim()?.take(MAX_ID_LENGTH).orEmpty()
            if (sanitizedId.isEmpty()) continue

            val rawX = input.x ?: continue
            val rawY = input.y ?: continue
            val rawW = input.width ?: continue
            val rawH = input.height ?: continue
            if (!rawX.isFinite() || !rawY.isFinite() || !rawW.isFinite() || !rawH.isFinite()) continue
            if (rawW < MIN_DIMENSION_DP || rawH < MIN_DIMENSION_DP) continue

            val xDp = rawX.toFloat().coerceIn(MIN_COORD_DP, MAX_COORD_DP)
            val yDp = rawY.toFloat().coerceIn(MIN_COORD_DP, MAX_COORD_DP)
            val widthDp = rawW.toFloat().coerceIn(MIN_DIMENSION_DP, MAX_DIMENSION_DP)
            val heightDp = rawH.toFloat().coerceIn(MIN_DIMENSION_DP, MAX_DIMENSION_DP)

            val shape = LiquidGlassShape.parse(input.shape)
            val role = LiquidGlassRegionRole.parse(input.role)
            val maxRadiusDp = min(widthDp, heightDp) * 0.5f

            val cornerRadiusDp = when (shape) {
                LiquidGlassShape.CAPSULE, LiquidGlassShape.CIRCLE -> maxRadiusDp
                LiquidGlassShape.ROUNDED_RECT -> {
                    val rawRadius = input.cornerRadius
                    if (rawRadius == null || !rawRadius.isFinite()) {
                        0f
                    } else {
                        rawRadius.toFloat().coerceIn(0f, maxRadiusDp)
                    }
                }
            }

            if (!deduped.containsKey(sanitizedId) && deduped.size >= MAX_REGIONS) {
                continue
            }
            deduped[sanitizedId] = LiquidGlassRegion(
                id = sanitizedId,
                xDp = xDp,
                yDp = yDp,
                widthDp = widthDp,
                heightDp = heightDp,
                cornerRadiusDp = cornerRadiusDp,
                shape = shape,
                role = role,
            )
        }
        return deduped.values.toList()
    }

    /**
     * Computes the exact physical-pixel delta from `overlayView`'s origin to `webView`'s origin
     * using window coordinates (`View.getLocationInWindow`), eliminating Y/X drift across
     * edge-to-edge status bars, display cutouts, split-screen, and IME adjustResize transitions.
     */
    fun computeWebViewOffsetPx(
        webViewWindowX: Int,
        webViewWindowY: Int,
        overlayWindowX: Int,
        overlayWindowY: Int,
    ): CoordinateOffsetPx {
        val dx = (webViewWindowX - overlayWindowX).toFloat().coerceIn(-MAX_OFFSET_PX, MAX_OFFSET_PX)
        val dy = (webViewWindowY - overlayWindowY).toFloat().coerceIn(-MAX_OFFSET_PX, MAX_OFFSET_PX)
        return CoordinateOffsetPx(offsetX = dx, offsetY = dy)
    }

    fun toPixelBounds(
        region: LiquidGlassRegion,
        density: Float,
        offset: CoordinateOffsetPx = CoordinateOffsetPx.ZERO,
    ): PixelBounds {
        val safeDensity = LiquidGlassAgslShaders.sanitizeFinite(
            density,
            2f,
            LiquidGlassAgslShaders.MIN_DENSITY,
            LiquidGlassAgslShaders.MAX_DENSITY,
        )
        val safeOffsetX = LiquidGlassAgslShaders.sanitizeFinite(offset.offsetX, 0f, -MAX_OFFSET_PX, MAX_OFFSET_PX)
        val safeOffsetY = LiquidGlassAgslShaders.sanitizeFinite(offset.offsetY, 0f, -MAX_OFFSET_PX, MAX_OFFSET_PX)
        val left = region.xDp * safeDensity + safeOffsetX
        val top = region.yDp * safeDensity + safeOffsetY
        val widthPx = max(region.widthDp * safeDensity, 1f)
        val heightPx = max(region.heightDp * safeDensity, 1f)
        val maxRadiusPx = min(widthPx, heightPx) * 0.5f
        val radiusPx = (region.cornerRadiusDp * safeDensity).coerceIn(0f, maxRadiusPx)
        return PixelBounds(
            left = left,
            top = top,
            right = left + widthPx,
            bottom = top + heightPx,
            radiusPx = radiusPx,
        )
    }
}

/**
 * Fixed-capacity slot pool indexed by concurrent visible draw slot (`0 until capacity`) rather
 * than dynamic `regionId`. Supports per-frame compilation budgeting (`maxCompilesPerFrame`) so
 * entering a dense screen (12-16 regions) spreads synchronous AGSL `RuntimeShader` compilation
 * smoothly across vsyncs (<= 4 slots/frame) while uncompiled slots fall back cleanly to Canvas
 * specular rims until warmed up on the following frame.
 */
internal class LiquidGlassShaderSlotPool<T : Any>(
    val capacity: Int = LiquidGlassRegionValidator.MAX_REGIONS,
    val maxCompilesPerFrame: Int = DEFAULT_MAX_COMPILES_PER_FRAME,
) {
    init {
        require(capacity > 0) { "capacity must be positive" }
        require(maxCompilesPerFrame > 0) { "maxCompilesPerFrame must be positive" }
    }

    private val slots = arrayOfNulls<Any>(capacity)
    private var compilesThisFrame = 0
    private var deferredThisFrame = false

    val allocatedCount: Int
        get() {
            var count = 0
            for (slot in slots) {
                if (slot != null) count += 1
            }
            return count
        }

    val hasDeferredWarmup: Boolean
        get() = deferredThisFrame

    fun beginFrame() {
        compilesThisFrame = 0
        deferredThisFrame = false
    }

    @Suppress("UNCHECKED_CAST")
    fun getOrCreateWithinBudget(slotIndex: Int, factory: () -> T): T? {
        val safeIndex = slotIndex.coerceIn(0, capacity - 1)
        val existing = slots[safeIndex] as T?
        if (existing != null) return existing
        if (compilesThisFrame >= maxCompilesPerFrame) {
            deferredThisFrame = true
            return null
        }
        val created = factory()
        slots[safeIndex] = created
        compilesThisFrame += 1
        return created
    }

    @Suppress("UNCHECKED_CAST")
    fun getOrCreate(slotIndex: Int, factory: () -> T): T {
        val safeIndex = slotIndex.coerceIn(0, capacity - 1)
        val existing = slots[safeIndex] as T?
        if (existing != null) return existing
        val created = factory()
        slots[safeIndex] = created
        return created
    }

    fun clear() {
        slots.fill(null)
        compilesThisFrame = 0
        deferredThisFrame = false
    }

    companion object {
        const val DEFAULT_MAX_COMPILES_PER_FRAME = 4
    }
}

/**
 * Pure-JVM translation-invariant, size-bucketed cache key for API 30-32 / fallback Canvas
 * specular rim `LinearGradient` reuse. Drawing in local `(0, 0)` coordinates via `Canvas.translate`
 * lets moving/scrolling regions reuse cached gradients with zero allocations and reduces resize
 * animation churn to 8px quantization buckets.
 */
internal data class QuantizedRimGradientKey(
    val widthBucketPx: Int,
    val heightBucketPx: Int,
    val color0: Int,
    val color1: Int,
    val color2: Int,
    val color3: Int,
) {
    companion object {
        const val SIZE_BUCKET_PX = 8

        fun quantizeDimensionPx(sizePx: Float): Int {
            val safe = if (sizePx.isFinite() && sizePx > 0f) sizePx else 1f
            val rounded = ((safe + (SIZE_BUCKET_PX * 0.5f)) / SIZE_BUCKET_PX).toInt()
            return max(1, rounded) * SIZE_BUCKET_PX
        }

        fun of(
            widthPx: Float,
            heightPx: Float,
            color0: Int,
            color1: Int,
            color2: Int,
            color3: Int,
        ): QuantizedRimGradientKey {
            return QuantizedRimGradientKey(
                widthBucketPx = quantizeDimensionPx(widthPx),
                heightBucketPx = quantizeDimensionPx(heightPx),
                color0 = color0,
                color1 = color1,
                color2 = color2,
                color3 = color3,
            )
        }
    }
}

/**
 * Manages the optional hardware-accelerated native Android Optical Specular Rim overlay layer
 * (AGSL `RuntimeShader` on API 33+, cached zero-FBO Canvas rim on API 31-32) with live thermal
 * and power-save throttling downgrade, without ever interfering with WebView touch dispatch or
 * leaking Activity/View references.
 */
class LiquidGlassSurfaceController(
    activity: Activity,
    private val onStateChanged: ((LiquidGlassOverlayStateSnapshot) -> Unit)? = null,
) {
    private val activityRef = WeakReference(activity)
    private val appContext: Context = activity.applicationContext
    private val mainHandler = Handler(Looper.getMainLooper())
    private val thermalHysteresis = LiquidGlassThermalHysteresis()
    private var pendingThermalRecoveryRunnable: Runnable? = null
    private var anchorWebViewRef: WeakReference<View>? = null
    private var overlayView: LiquidGlassOverlayView? = null
    private var currentConfig: LiquidGlassOverlayConfig = LiquidGlassOverlayConfig()
    private var currentRegions: List<LiquidGlassRegion> = emptyList()
    private var currentActiveTier: LiquidGlassTier = LiquidGlassTier.SURFACE_FALLBACK
    private var currentEffectiveQuality: LiquidGlassQuality = LiquidGlassQuality.REDUCED
    private var cachedCapabilities: LiquidGlassCapabilities? = null
    private var cachedThermalStatus: Int = LiquidGlassCapabilityPolicy.THERMAL_STATUS_NONE
    private var shaderCompilationFailed: Boolean = false
    private var lastEmittedState: LiquidGlassOverlayStateSnapshot? = null
    private var thermalListener: PowerManager.OnThermalStatusChangedListener? = null
    private var powerSaveReceiver: BroadcastReceiver? = null
    @Volatile
    private var destroyed: Boolean = false

    init {
        registerThermalListener()
        registerPowerSaveReceiver()
    }

    fun setAnchorWebView(webView: View?) {
        if (destroyed) return
        val previous = anchorWebViewRef?.get()
        if (previous === webView) return
        anchorWebViewRef = webView?.let { WeakReference(it) }
        overlayView?.setAnchorWebView(webView)
    }

    fun collectCapabilitySignals(thermalStatusOverride: Int? = null): CapabilitySignals {
        val activity = activeActivity()
        val hardwareAccelerated = activity?.window?.decorView?.isHardwareAccelerated ?: true
        val crossWindowBlurEnabled = if (activity != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            Api31WindowSupport.isCrossWindowBlurEnabled(activity)
        } else {
            false
        }
        val powerManager = appContext.getSystemService(Context.POWER_SERVICE) as? PowerManager
        val powerSaveMode = runCatching { powerManager?.isPowerSaveMode == true }.getOrDefault(false)
        val rawThermalStatus = thermalStatusOverride ?: runCatching {
            powerManager?.currentThermalStatus ?: LiquidGlassCapabilityPolicy.THERMAL_STATUS_NONE
        }.getOrDefault(LiquidGlassCapabilityPolicy.THERMAL_STATUS_NONE)
        val thermalDecision = thermalHysteresis.observe(rawThermalStatus, SystemClock.elapsedRealtime())
        scheduleThermalRecoveryIfNeeded(thermalDecision.scheduleRecoveryDelayMs)
        val thermalStatus = thermalDecision.effectiveThermalStatus
        val reducedMotion = runCatching {
            Settings.Global.getFloat(
                appContext.contentResolver,
                Settings.Global.ANIMATOR_DURATION_SCALE,
                1f,
            ) == 0f
        }.getOrDefault(false)
        return CapabilitySignals(
            apiLevel = Build.VERSION.SDK_INT,
            hardwareAccelerated = hardwareAccelerated,
            crossWindowBlurEnabled = crossWindowBlurEnabled,
            powerSaveMode = powerSaveMode,
            reducedMotion = reducedMotion,
            thermalStatus = thermalStatus,
        )
    }

    fun getCapabilities(): LiquidGlassCapabilities {
        val signals = collectCapabilitySignals()
        val evaluated = LiquidGlassCapabilityPolicy.evaluate(signals)
        cachedCapabilities = evaluated
        cachedThermalStatus = signals.thermalStatus
        return evaluated
    }

    fun configureOverlay(config: LiquidGlassOverlayConfig): OverlayApplyResult {
        val activity = activeActivity()
        if (destroyed || activity == null) {
            return OverlayApplyResult(
                applied = false,
                activeTier = LiquidGlassTier.SURFACE_FALLBACK,
                crossWindowBlurApplied = false,
            )
        }
        val signals = collectCapabilitySignals()
        val capabilities = LiquidGlassCapabilityPolicy.evaluate(signals)
        cachedCapabilities = capabilities
        cachedThermalStatus = signals.thermalStatus
        val resolved = LiquidGlassCapabilityPolicy.resolveOverlayMode(
            capabilities = capabilities,
            enabled = config.enabled,
            requestedQuality = config.quality,
            thermalStatus = signals.thermalStatus,
        )
        currentConfig = config
        currentActiveTier = resolved.activeTier
        currentEffectiveQuality = resolved.effectiveQuality
        syncOverlayView(activity)
        notifyStateChangedIfNeeded(capabilities = capabilities, reason = "configure")

        val effectiveTier = LiquidGlassOverlayStatePolicy.resolveEffectiveTier(
            activeTier = resolved.activeTier,
            shaderCompilationFailed = shaderCompilationFailed,
        )
        return OverlayApplyResult(
            applied = true,
            activeTier = effectiveTier,
            crossWindowBlurApplied = false,
        )
    }

    fun setRegions(regions: List<LiquidGlassRegion>): RegionsApplyResult {
        val activity = activeActivity()
        if (destroyed || activity == null) {
            return RegionsApplyResult(
                applied = false,
                regionCount = 0,
                activeTier = LiquidGlassTier.SURFACE_FALLBACK,
            )
        }
        // Reuse cached capability signals during rapid 60-120Hz layout updates to avoid
        // main-thread Binder / ContentResolver IPC jank.
        val capabilities = cachedCapabilities ?: getCapabilities()
        val resolved = LiquidGlassCapabilityPolicy.resolveOverlayMode(
            capabilities = capabilities,
            enabled = currentConfig.enabled,
            requestedQuality = currentConfig.quality,
            thermalStatus = cachedThermalStatus,
        )
        val effectiveTier = LiquidGlassOverlayStatePolicy.resolveEffectiveTier(
            activeTier = resolved.activeTier,
            shaderCompilationFailed = shaderCompilationFailed,
        )
        val canRender = LiquidGlassOverlayStatePolicy.canRenderNativeOverlay(
            enabled = currentConfig.enabled,
            effectiveQuality = resolved.effectiveQuality,
            effectiveTier = effectiveTier,
        )
        val unchanged = regions == currentRegions &&
            resolved.activeTier == currentActiveTier &&
            resolved.effectiveQuality == currentEffectiveQuality &&
            (!canRender || regions.isEmpty() || overlayView?.isAttachedToWindow == true)

        currentRegions = regions
        currentActiveTier = resolved.activeTier
        currentEffectiveQuality = resolved.effectiveQuality

        if (!unchanged) {
            syncOverlayView(activity)
        }

        val applied = canRender && currentRegions.isNotEmpty()
        return RegionsApplyResult(
            applied = applied,
            regionCount = if (applied) currentRegions.size else 0,
            activeTier = effectiveTier,
        )
    }

    fun clearRegions() {
        if (currentRegions.isEmpty() && overlayView == null) return
        currentRegions = emptyList()
        overlayView?.clearAndHide()
    }

    fun onResume() {
        refreshCapabilitiesAndSync(thermalStatusOverride = null, reason = "resume")
    }

    fun onConfigurationChanged() {
        refreshCapabilitiesAndSync(thermalStatusOverride = null, reason = "configuration")
    }

    fun destroy() {
        destroyed = true
        cancelPendingThermalRecovery()
        unregisterThermalListener()
        unregisterPowerSaveReceiver()
        val activity = activityRef.get()
        val cleanup = Runnable {
            overlayView?.let { view ->
                view.releaseResources()
                (view.parent as? ViewGroup)?.removeView(view)
            }
            overlayView = null
            currentRegions = emptyList()
            cachedCapabilities = null
            lastEmittedState = null
            anchorWebViewRef?.clear()
            anchorWebViewRef = null
            activityRef.clear()
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            cleanup.run()
        } else if (activity != null && !activity.isDestroyed) {
            activity.runOnUiThread(cleanup)
        } else {
            overlayView = null
            currentRegions = emptyList()
            cachedCapabilities = null
            lastEmittedState = null
            anchorWebViewRef?.clear()
            anchorWebViewRef = null
            activityRef.clear()
        }
    }

    private fun registerThermalListener() {
        val powerManager = appContext.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return
        val controllerRef = WeakReference(this)
        val listener = PowerManager.OnThermalStatusChangedListener { status ->
            val controller = controllerRef.get() ?: return@OnThermalStatusChangedListener
            if (controller.destroyed) return@OnThermalStatusChangedListener
            val activity = controller.activeActivity() ?: return@OnThermalStatusChangedListener
            activity.runOnUiThread {
                if (!controller.destroyed) {
                    controller.refreshCapabilitiesAndSync(
                        thermalStatusOverride = status,
                        reason = "thermal",
                    )
                }
            }
        }
        runCatching {
            powerManager.addThermalStatusListener(listener)
            thermalListener = listener
        }
    }

    private fun unregisterThermalListener() {
        val listener = thermalListener ?: return
        thermalListener = null
        val powerManager = appContext.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return
        runCatching {
            powerManager.removeThermalStatusListener(listener)
        }
    }

    private fun registerPowerSaveReceiver() {
        val controllerRef = WeakReference(this)
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context?, intent: Intent?) {
                if (intent?.action != PowerManager.ACTION_POWER_SAVE_MODE_CHANGED) return
                val controller = controllerRef.get() ?: return
                if (controller.destroyed) return
                val activity = controller.activeActivity() ?: return
                activity.runOnUiThread {
                    if (!controller.destroyed) {
                        controller.refreshCapabilitiesAndSync(
                            thermalStatusOverride = null,
                            reason = "power-save",
                        )
                    }
                }
            }
        }
        val filter = IntentFilter(PowerManager.ACTION_POWER_SAVE_MODE_CHANGED)
        runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                appContext.registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED)
            } else {
                @Suppress("UnspecifiedRegisterReceiverFlag")
                appContext.registerReceiver(receiver, filter)
            }
            powerSaveReceiver = receiver
        }
    }

    private fun unregisterPowerSaveReceiver() {
        val receiver = powerSaveReceiver ?: return
        powerSaveReceiver = null
        runCatching {
            appContext.unregisterReceiver(receiver)
        }
    }

    private fun refreshCapabilitiesAndSync(thermalStatusOverride: Int?, reason: String) {
        val activity = activeActivity() ?: return
        val signals = collectCapabilitySignals(thermalStatusOverride)
        val capabilities = LiquidGlassCapabilityPolicy.evaluate(signals)
        cachedCapabilities = capabilities
        cachedThermalStatus = signals.thermalStatus
        val resolved = LiquidGlassCapabilityPolicy.resolveOverlayMode(
            capabilities = capabilities,
            enabled = currentConfig.enabled,
            requestedQuality = currentConfig.quality,
            thermalStatus = signals.thermalStatus,
        )
        currentActiveTier = resolved.activeTier
        currentEffectiveQuality = resolved.effectiveQuality
        syncOverlayView(activity)
        notifyStateChangedIfNeeded(capabilities = capabilities, reason = reason)
    }

    private fun notifyStateChangedIfNeeded(
        capabilities: LiquidGlassCapabilities,
        reason: String,
    ) {
        if (destroyed) return
        val next = LiquidGlassOverlayStatePolicy.buildSnapshot(
            enabled = currentConfig.enabled,
            regionCount = currentRegions.size,
            activeTier = currentActiveTier,
            effectiveQuality = currentEffectiveQuality,
            capabilities = capabilities,
            shaderCompilationFailed = shaderCompilationFailed,
            reason = reason,
        )
        if (!LiquidGlassOverlayStatePolicy.hasMeaningfulChange(lastEmittedState, next)) {
            return
        }
        lastEmittedState = next
        onStateChanged?.invoke(next)
    }

    private fun scheduleThermalRecoveryIfNeeded(delayMs: Long) {
        cancelPendingThermalRecovery()
        if (destroyed || delayMs <= 0L) return
        val controllerRef = WeakReference(this)
        val runnable = Runnable {
            val controller = controllerRef.get() ?: return@Runnable
            controller.pendingThermalRecoveryRunnable = null
            if (controller.destroyed) return@Runnable
            val decision = controller.thermalHysteresis.advance(SystemClock.elapsedRealtime())
            if (decision.scheduleRecoveryDelayMs > 0L) {
                controller.scheduleThermalRecoveryIfNeeded(decision.scheduleRecoveryDelayMs)
                return@Runnable
            }
            controller.refreshCapabilitiesAndSync(
                thermalStatusOverride = null,
                reason = "thermal-recovery",
            )
        }
        pendingThermalRecoveryRunnable = runnable
        mainHandler.postDelayed(runnable, delayMs)
    }

    private fun cancelPendingThermalRecovery() {
        val pending = pendingThermalRecoveryRunnable ?: return
        pendingThermalRecoveryRunnable = null
        mainHandler.removeCallbacks(pending)
    }

    private fun handleShaderCompilationFallback() {
        if (destroyed || shaderCompilationFailed) return
        val activity = activeActivity() ?: return
        shaderCompilationFailed = true
        syncOverlayView(activity)
        val capabilities = cachedCapabilities ?: getCapabilities()
        notifyStateChangedIfNeeded(capabilities = capabilities, reason = "shader-fallback")
    }

    private fun activeActivity(): Activity? {
        if (destroyed) return null
        val activity = activityRef.get() ?: return null
        if (activity.isDestroyed || activity.isFinishing) return null
        return activity
    }

    private fun syncOverlayView(activity: Activity) {
        val effectiveTier = LiquidGlassOverlayStatePolicy.resolveEffectiveTier(
            activeTier = currentActiveTier,
            shaderCompilationFailed = shaderCompilationFailed,
        )
        val shouldRender = LiquidGlassOverlayStatePolicy.canRenderNativeOverlay(
            enabled = currentConfig.enabled,
            effectiveQuality = currentEffectiveQuality,
            effectiveTier = effectiveTier,
        ) && currentRegions.isNotEmpty()
        if (!shouldRender) {
            overlayView?.clearAndHide()
            return
        }
        val view = ensureOverlayView(activity) ?: return
        view.setAnchorWebView(anchorWebViewRef?.get())
        val density = activity.resources.displayMetrics.density
        view.updateState(
            config = currentConfig,
            regions = currentRegions,
            activeTier = effectiveTier,
            density = density,
        )
    }

    private fun ensureOverlayView(activity: Activity): LiquidGlassOverlayView? {
        overlayView?.let { existing ->
            if (existing.isAttachedToWindow || existing.parent != null) {
                return existing
            }
        }
        val contentRoot = activity.findViewById<ViewGroup>(android.R.id.content) ?: return null
        val created = LiquidGlassOverlayView(
            context = activity,
            onShaderCompilationFailed = { handleShaderCompilationFallback() },
        )
        created.setAnchorWebView(anchorWebViewRef?.get())
        val params = FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT,
        )
        contentRoot.addView(created, params)
        overlayView = created
        return created
    }

    @RequiresApi(Build.VERSION_CODES.S)
    private object Api31WindowSupport {
        fun isCrossWindowBlurEnabled(activity: Activity): Boolean {
            return runCatching { activity.windowManager?.isCrossWindowBlurEnabled == true }.getOrDefault(false)
        }
    }
}

/**
 * Non-interactive hardware-accelerated overlay container (`clickable=false, focusable=false`)
 * rendering sculpted optical specular rims above declared WebView chrome regions without ever
 * allocating full-screen blur FBOs, intercepting touch dispatch, or blurring WebView text.
 */
private class LiquidGlassOverlayView(
    context: Context,
    private val onShaderCompilationFailed: (() -> Unit)? = null,
) : FrameLayout(context) {
    private var anchorWebViewRef: WeakReference<View>? = null
    private var config: LiquidGlassOverlayConfig = LiquidGlassOverlayConfig()
    private var regions: List<LiquidGlassRegion> = emptyList()
    private var activeTier: LiquidGlassTier = LiquidGlassTier.SURFACE_FALLBACK
    private var density: Float = context.resources.displayMetrics.density
    private var released: Boolean = false
    private var shaderFallbackPosted: Boolean = false

    private val deferredShaderFallbackRunnable = Runnable {
        if (!released) {
            onShaderCompilationFailed?.invoke()
        }
    }

    private val agslHost: Any? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        Api33AgslDrawHelper(
            onShaderCompilationFailed = {
                // Never invoke JS bridge (`notifyListeners` / `evaluateJavascript`) synchronously
                // inside `dispatchDraw`; defer to the next UI looper frame via `View.post`.
                if (!released && !shaderFallbackPosted) {
                    shaderFallbackPosted = true
                    post(deferredShaderFallbackRunnable)
                }
            },
        )
    } else {
        null
    }

    // Translation-invariant, size-bucketed LRU gradient cache so API 30-32 / balanced tiers
    // share immutable LinearGradient instances across identical sizes, translations, and 8px resize steps.
    private val rimGradientCache = object : LinkedHashMap<QuantizedRimGradientKey, LinearGradient>(
        RIM_GRADIENT_CACHE_CAPACITY,
        0.75f,
        true,
    ) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<QuantizedRimGradientKey, LinearGradient>?): Boolean {
            return size > RIM_GRADIENT_CACHE_CAPACITY
        }
    }

    private val strokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
    }
    private val contourPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
    }
    private val innerGlowPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
    }
    private val scratchRect = RectF()
    private val webViewLocationScratch = IntArray(2)
    private val overlayLocationScratch = IntArray(2)
    private val rimGradientColors = IntArray(4)
    private val rimGradientStops = floatArrayOf(0f, 0.30f, 0.58f, 1f)

    init {
        isClickable = false
        isFocusable = false
        isFocusableInTouchMode = false
        isLongClickable = false
        importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
        clipToPadding = false
        clipChildren = false
        setWillNotDraw(false)
        visibility = GONE
    }

    fun setAnchorWebView(webView: View?) {
        anchorWebViewRef = webView?.let { WeakReference(it) }
    }

    override fun hasOverlappingRendering(): Boolean = false

    override fun dispatchTouchEvent(ev: MotionEvent): Boolean = false

    override fun onInterceptTouchEvent(ev: MotionEvent): Boolean = false

    override fun onTouchEvent(event: MotionEvent): Boolean = false

    fun updateState(
        config: LiquidGlassOverlayConfig,
        regions: List<LiquidGlassRegion>,
        activeTier: LiquidGlassTier,
        density: Float,
    ) {
        this.config = config
        this.regions = regions
        this.activeTier = activeTier
        this.density = LiquidGlassAgslShaders.sanitizeFinite(
            density,
            2f,
            LiquidGlassAgslShaders.MIN_DENSITY,
            LiquidGlassAgslShaders.MAX_DENSITY,
        )

        val targetVisibility = if (config.enabled && regions.isNotEmpty()) VISIBLE else GONE
        if (visibility != targetVisibility) {
            visibility = targetVisibility
        }
        invalidate()
    }

    fun clearAndHide() {
        val hadRegions = regions.isNotEmpty()
        regions = emptyList()
        // Keep compiled RuntimeShader instances warm across modal/keyboard/route hide cycles;
        // full GPU resource release happens in releaseResources() on Activity destroy.
        if (visibility != GONE) {
            visibility = GONE
            invalidate()
        } else if (hadRegions) {
            invalidate()
        }
    }

    fun releaseResources() {
        released = true
        removeCallbacks(deferredShaderFallbackRunnable)
        clearAndHide()
        rimGradientCache.clear()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            (agslHost as? Api33AgslDrawHelper)?.clear()
        }
        anchorWebViewRef?.clear()
        anchorWebViewRef = null
    }

    private fun resolveWebViewOffsetPx(): CoordinateOffsetPx {
        val webView = anchorWebViewRef?.get() ?: return CoordinateOffsetPx.ZERO
        if (!webView.isAttachedToWindow || !isAttachedToWindow) return CoordinateOffsetPx.ZERO
        webView.getLocationInWindow(webViewLocationScratch)
        getLocationInWindow(overlayLocationScratch)
        return LiquidGlassRegionValidator.computeWebViewOffsetPx(
            webViewWindowX = webViewLocationScratch[0],
            webViewWindowY = webViewLocationScratch[1],
            overlayWindowX = overlayLocationScratch[0],
            overlayWindowY = overlayLocationScratch[1],
        )
    }

    override fun dispatchDraw(canvas: Canvas) {
        val webViewOffset = resolveWebViewOffsetPx()
        super.dispatchDraw(canvas)
        if (!config.enabled || regions.isEmpty() || width <= 0 || height <= 0) return

        val viewW = width.toFloat()
        val viewH = height.toFloat()
        val agslEnabled = activeTier == LiquidGlassTier.HARDWARE_AGSL &&
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
        if (agslEnabled && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            (agslHost as? Api33AgslDrawHelper)?.beginFrame()
        }
        var visibleSlotIndex = 0

        for (region in regions) {
            val bounds = LiquidGlassRegionValidator.toPixelBounds(region, density, webViewOffset)
            if (bounds.right <= 0f || bounds.bottom <= 0f || bounds.left >= viewW || bounds.top >= viewH) {
                continue
            }
            val slotIndex = visibleSlotIndex
            visibleSlotIndex += 1
            val uniforms = LiquidGlassAgslShaders.buildUniforms(
                scheme = config.scheme,
                role = region.role,
                bounds = bounds,
                density = density,
                overrides = config.overrides,
            )

            val drawnWithAgsl = agslEnabled &&
                Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                (agslHost as? Api33AgslDrawHelper)?.drawRegion(canvas, slotIndex, uniforms) == true

            if (!drawnWithAgsl) {
                drawCanvasSpecularRim(canvas, uniforms)
            }
        }

        if (
            agslEnabled &&
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            (agslHost as? Api33AgslDrawHelper)?.hasDeferredWarmup == true &&
            !released
        ) {
            postInvalidateOnAnimation()
        }
    }

    private fun drawCanvasSpecularRim(canvas: Canvas, uniforms: ClampedGlassUniforms) {
        val rimWidthPx = max(0.85f, 0.90f * uniforms.density)
        val inset = rimWidthPx * 0.5f
        scratchRect.set(
            uniforms.leftPx + inset,
            uniforms.topPx + inset,
            uniforms.rightPx - inset,
            uniforms.bottomPx - inset,
        )
        val rectWidth = scratchRect.width()
        val rectHeight = scratchRect.height()
        if (rectWidth <= 0f || rectHeight <= 0f) return
        val radius = max(0f, uniforms.radiusPx - inset)

        // Cool-tinted refractive hairline contour separating glass edges cleanly in both light & dark modes.
        val contourAlpha = (uniforms.outlineAlpha * 180f).roundToInt().coerceIn(0, 255)
        if (contourAlpha > 0) {
            val contourR = (uniforms.contourR * 255f).roundToInt().coerceIn(0, 255)
            val contourG = (uniforms.contourG * 255f).roundToInt().coerceIn(0, 255)
            val contourB = (uniforms.contourB * 255f).roundToInt().coerceIn(0, 255)
            contourPaint.color = Color.argb(contourAlpha, contourR, contourG, contourB)
            contourPaint.strokeWidth = max(0.85f, 0.72f * uniforms.density)
            canvas.drawRoundRect(scratchRect, radius, radius, contourPaint)
        }

        val rimR = (uniforms.rimR * 255f).roundToInt().coerceIn(0, 255)
        val rimG = (uniforms.rimG * 255f).roundToInt().coerceIn(0, 255)
        val rimB = (uniforms.rimB * 255f).roundToInt().coerceIn(0, 255)

        // Soft zero-FBO inner bevel echo with subtle cool chromatic lift on balanced/API 31-32 tiers.
        if (activeTier == LiquidGlassTier.HARDWARE_BLUR) {
            val softAlpha = ((uniforms.topSheen * 110f) + (uniforms.dispersion * 36f)).roundToInt().coerceIn(0, 52)
            if (softAlpha > 0) {
                val innerInset = rimWidthPx * 1.45f
                val innerLeft = uniforms.leftPx + innerInset
                val innerTop = uniforms.topPx + innerInset
                val innerRight = uniforms.rightPx - innerInset
                val innerBottom = uniforms.bottomPx - innerInset
                if (innerRight > innerLeft && innerBottom > innerTop) {
                    val dispR = ((uniforms.rimR * 0.72f + uniforms.dispersionCoolR * 0.28f) * 255f).roundToInt().coerceIn(0, 255)
                    val dispG = ((uniforms.rimG * 0.72f + uniforms.dispersionCoolG * 0.28f) * 255f).roundToInt().coerceIn(0, 255)
                    val dispB = ((uniforms.rimB * 0.72f + uniforms.dispersionCoolB * 0.28f) * 255f).roundToInt().coerceIn(0, 255)
                    innerGlowPaint.color = Color.argb(softAlpha, dispR, dispG, dispB)
                    innerGlowPaint.strokeWidth = max(1.0f, 1.55f * uniforms.density)
                    val innerRadius = max(0f, uniforms.radiusPx - innerInset)
                    canvas.drawRoundRect(
                        innerLeft,
                        innerTop,
                        innerRight,
                        innerBottom,
                        innerRadius,
                        innerRadius,
                        innerGlowPaint,
                    )
                }
            }
        }

        // Opposing 135-degree diagonal specular catchlight using cached quantized LinearGradient.
        val peakAlpha = (uniforms.rimShine * 224f).roundToInt().coerceIn(0, 224)
        val midAlpha = (uniforms.rimShine * 72f).roundToInt().coerceIn(0, 224)
        val quietAlpha = (uniforms.rimShine * 28f).roundToInt().coerceIn(0, 224)
        val echoAlpha = (uniforms.rimShine * 176f).roundToInt().coerceIn(0, 224)

        val c0 = Color.argb(peakAlpha, rimR, rimG, rimB)
        val c1 = Color.argb(midAlpha, rimR, rimG, rimB)
        val c2 = Color.argb(quietAlpha, rimR, rimG, rimB)
        val c3 = Color.argb(echoAlpha, rimR, rimG, rimB)

        val cacheKey = QuantizedRimGradientKey.of(
            rectWidth,
            rectHeight,
            c0,
            c1,
            c2,
            c3,
        )
        val gradient = rimGradientCache[cacheKey] ?: run {
            rimGradientColors[0] = c0
            rimGradientColors[1] = c1
            rimGradientColors[2] = c2
            rimGradientColors[3] = c3
            LinearGradient(
                0f,
                0f,
                cacheKey.widthBucketPx.toFloat(),
                cacheKey.heightBucketPx.toFloat(),
                rimGradientColors,
                rimGradientStops,
                Shader.TileMode.CLAMP,
            ).also { created ->
                rimGradientCache[cacheKey] = created
            }
        }

        val saveCount = canvas.save()
        try {
            canvas.translate(scratchRect.left, scratchRect.top)
            strokePaint.strokeWidth = rimWidthPx
            strokePaint.shader = gradient
            canvas.drawRoundRect(0f, 0f, rectWidth, rectHeight, radius, radius, strokePaint)
        } finally {
            strokePaint.shader = null
            canvas.restoreToCount(saveCount)
        }
    }

    @RequiresApi(Build.VERSION_CODES.TIRAMISU)
    private class Api33AgslDrawHelper(
        private val onShaderCompilationFailed: (() -> Unit)? = null,
    ) {
        // Fixed-capacity slot pool indexed by concurrent visible draw slot (0 until MAX_REGIONS)
        // with per-frame compilation budgeting (<= 4 cold compiles/frame) so both dense initial
        // screens and subsequent tab switches stay within the 8.33ms 120Hz frame budget.
        private val shaderPool = LiquidGlassShaderSlotPool<RuntimeShader>(
            capacity = LiquidGlassRegionValidator.MAX_REGIONS,
            maxCompilesPerFrame = LiquidGlassShaderSlotPool.DEFAULT_MAX_COMPILES_PER_FRAME,
        )
        private val shaderPaint = Paint(Paint.ANTI_ALIAS_FLAG)
        private val interiorClipPath = Path()
        private val interiorClipRect = RectF()
        private var shaderCompilationFailed = false

        val hasDeferredWarmup: Boolean
            get() = !shaderCompilationFailed && shaderPool.hasDeferredWarmup

        fun beginFrame() {
            shaderPool.beginFrame()
        }

        fun clear() {
            shaderPool.clear()
        }

        fun drawRegion(canvas: Canvas, slotIndex: Int, uniforms: ClampedGlassUniforms): Boolean {
            // Software canvases (e.g. screenshot/accessibility snapshots) cannot execute RuntimeShader;
            // fall back for this frame only without permanently disabling hardware AGSL.
            if (shaderCompilationFailed || !canvas.isHardwareAccelerated) return false
            return runCatching {
                val shader = shaderPool.getOrCreateWithinBudget(slotIndex) {
                    RuntimeShader(LiquidGlassAgslShaders.OVERLAY_SPECULAR_AGSL)
                } ?: return@runCatching false
                LiquidGlassAgslShaders.updateOverlaySpecularShader(shader, uniforms)
                shaderPaint.shader = shader
                val cutout = LiquidGlassAgslShaders.computeInteriorCutoutBounds(uniforms)
                if (cutout != null) {
                    interiorClipPath.rewind()
                    interiorClipRect.set(cutout.leftPx, cutout.topPx, cutout.rightPx, cutout.bottomPx)
                    interiorClipPath.addRoundRect(
                        interiorClipRect,
                        cutout.radiusPx,
                        cutout.radiusPx,
                        Path.Direction.CW,
                    )
                    val saveCount = canvas.save()
                    try {
                        canvas.clipOutPath(interiorClipPath)
                        canvas.drawRect(
                            uniforms.leftPx - 1f,
                            uniforms.topPx - 1f,
                            uniforms.rightPx + 1f,
                            uniforms.bottomPx + 1f,
                            shaderPaint,
                        )
                    } finally {
                        canvas.restoreToCount(saveCount)
                    }
                } else {
                    canvas.drawRect(
                        uniforms.leftPx - 1f,
                        uniforms.topPx - 1f,
                        uniforms.rightPx + 1f,
                        uniforms.bottomPx + 1f,
                        shaderPaint,
                    )
                }
                shaderPaint.shader = null
                true
            }.getOrElse {
                shaderCompilationFailed = true
                shaderPool.clear()
                shaderPaint.shader = null
                onShaderCompilationFailed?.invoke()
                false
            }
        }
    }

    private companion object {
        const val RIM_GRADIENT_CACHE_CAPACITY = LiquidGlassRegionValidator.MAX_REGIONS * 2
    }
}
