package io.github.yachiyoclaw.glass

/** Hardware capability tier for Android native Liquid Glass rendering. */
enum class LiquidGlassTier(val wireValue: String) {
    HARDWARE_AGSL("HARDWARE_AGSL"),
    HARDWARE_BLUR("HARDWARE_BLUR"),
    SURFACE_FALLBACK("SURFACE_FALLBACK"),
}

/** Adaptive Light/Dark optical scheme matching Yachiyo Flow Glass & qiyu-diary presets. */
enum class LiquidGlassScheme(val wireValue: String) {
    LIGHT("light"),
    DARK("dark");

    companion object {
        fun parse(raw: String?): LiquidGlassScheme {
            return when (raw?.trim()?.lowercase()) {
                "dark" -> DARK
                else -> LIGHT
            }
        }
    }
}

/** User or policy quality level matching frontend `LiquidGlassQuality`. */
enum class LiquidGlassQuality(val wireValue: String) {
    AUTO("auto"),
    FULL("full"),
    BALANCED("balanced"),
    REDUCED("reduced");

    val isResolved: Boolean
        get() = this != AUTO

    companion object {
        fun parse(raw: String?): LiquidGlassQuality {
            return when (raw?.trim()?.lowercase()) {
                "full" -> FULL
                "balanced" -> BALANCED
                "reduced" -> REDUCED
                else -> AUTO
            }
        }
    }
}

/** Pure-JVM snapshot of Android OS / GPU / power / thermal signals for deterministic tiering. */
data class CapabilitySignals(
    val apiLevel: Int,
    val hardwareAccelerated: Boolean = true,
    val crossWindowBlurEnabled: Boolean = false,
    val powerSaveMode: Boolean = false,
    val reducedMotion: Boolean = false,
    val thermalStatus: Int = LiquidGlassCapabilityPolicy.THERMAL_STATUS_NONE,
)

/** Evaluated hardware capabilities reported to JS via `YachiyoLiquidGlass.getCapabilities()`. */
data class LiquidGlassCapabilities(
    val tier: LiquidGlassTier,
    val supportsAgsl: Boolean,
    val supportsRenderEffect: Boolean,
    val supportsCrossWindowBlur: Boolean,
    val apiLevel: Int,
    val recommendedQuality: LiquidGlassQuality,
    val powerSaveMode: Boolean,
    val reducedMotion: Boolean,
    val thermalThrottled: Boolean,
    val shaderVersion: String = LiquidGlassAgslShaders.SHADER_VERSION,
)

/** Effective active rendering mode after merging device capabilities, thermal/power state, and user preference. */
data class ResolvedOverlayMode(
    val activeTier: LiquidGlassTier,
    val effectiveQuality: LiquidGlassQuality,
)

/**
 * Deterministic Android API + GPU + thermal/power capability tiering policy:
 * - API 33+ (Android 13+): `HARDWARE_AGSL` (GPU `RuntimeShader` optical specular-rim overlay)
 * - API 31-32 (Android 12): `HARDWARE_BLUR` (lightweight zero-FBO cached Canvas specular-rim overlay)
 * - API 30 (Android 11), power saver, severe thermal throttle, or software windows: `SURFACE_FALLBACK`
 */
object LiquidGlassCapabilityPolicy {
    const val API_RENDER_EFFECT = 31
    const val API_AGSL_RUNTIME_SHADER = 33

    // Mirror android.os.PowerManager.THERMAL_STATUS_* constants for pure-JVM unit testability.
    const val THERMAL_STATUS_NONE = 0
    const val THERMAL_STATUS_LIGHT = 1
    const val THERMAL_STATUS_MODERATE = 2
    const val THERMAL_STATUS_SEVERE = 3
    const val THERMAL_STATUS_CRITICAL = 4
    const val THERMAL_STATUS_EMERGENCY = 5
    const val THERMAL_STATUS_SHUTDOWN = 6

    fun evaluate(signals: CapabilitySignals): LiquidGlassCapabilities {
        val safeApiLevel = signals.apiLevel.coerceAtLeast(1)
        val supportsRenderEffect = signals.hardwareAccelerated && safeApiLevel >= API_RENDER_EFFECT
        val supportsAgsl = signals.hardwareAccelerated && safeApiLevel >= API_AGSL_RUNTIME_SHADER
        val supportsCrossWindowBlur = supportsRenderEffect && signals.crossWindowBlurEnabled

        val tier = when {
            supportsAgsl -> LiquidGlassTier.HARDWARE_AGSL
            supportsRenderEffect -> LiquidGlassTier.HARDWARE_BLUR
            else -> LiquidGlassTier.SURFACE_FALLBACK
        }

        val thermalThrottled = signals.thermalStatus >= THERMAL_STATUS_SEVERE
        val thermalModerate = signals.thermalStatus >= THERMAL_STATUS_MODERATE

        val recommendedQuality = when {
            signals.powerSaveMode || thermalThrottled -> LiquidGlassQuality.REDUCED
            tier == LiquidGlassTier.HARDWARE_AGSL -> {
                if (signals.reducedMotion || thermalModerate) {
                    LiquidGlassQuality.BALANCED
                } else {
                    LiquidGlassQuality.FULL
                }
            }
            tier == LiquidGlassTier.HARDWARE_BLUR -> LiquidGlassQuality.BALANCED
            else -> {
                if (signals.reducedMotion) LiquidGlassQuality.REDUCED else LiquidGlassQuality.BALANCED
            }
        }

        return LiquidGlassCapabilities(
            tier = tier,
            supportsAgsl = supportsAgsl,
            supportsRenderEffect = supportsRenderEffect,
            supportsCrossWindowBlur = supportsCrossWindowBlur,
            apiLevel = safeApiLevel,
            recommendedQuality = recommendedQuality,
            powerSaveMode = signals.powerSaveMode,
            reducedMotion = signals.reducedMotion,
            thermalThrottled = thermalThrottled,
            shaderVersion = LiquidGlassAgslShaders.SHADER_VERSION,
        )
    }

    fun resolveOverlayMode(
        capabilities: LiquidGlassCapabilities,
        enabled: Boolean,
        requestedQuality: LiquidGlassQuality,
        thermalStatus: Int = if (capabilities.thermalThrottled) THERMAL_STATUS_SEVERE else THERMAL_STATUS_NONE,
    ): ResolvedOverlayMode {
        if (!enabled) {
            return ResolvedOverlayMode(
                activeTier = LiquidGlassTier.SURFACE_FALLBACK,
                effectiveQuality = LiquidGlassQuality.REDUCED,
            )
        }

        val powerOrThermalConstrained = capabilities.powerSaveMode || thermalStatus >= THERMAL_STATUS_SEVERE

        val effectiveQuality = when (requestedQuality) {
            LiquidGlassQuality.AUTO -> capabilities.recommendedQuality
            LiquidGlassQuality.REDUCED -> LiquidGlassQuality.REDUCED
            LiquidGlassQuality.BALANCED -> {
                if (powerOrThermalConstrained) LiquidGlassQuality.REDUCED else LiquidGlassQuality.BALANCED
            }
            LiquidGlassQuality.FULL -> {
                when {
                    powerOrThermalConstrained -> LiquidGlassQuality.REDUCED
                    capabilities.supportsAgsl -> LiquidGlassQuality.FULL
                    else -> LiquidGlassQuality.BALANCED
                }
            }
        }

        val activeTier = when {
            effectiveQuality == LiquidGlassQuality.REDUCED -> LiquidGlassTier.SURFACE_FALLBACK
            effectiveQuality == LiquidGlassQuality.FULL && capabilities.supportsAgsl -> LiquidGlassTier.HARDWARE_AGSL
            capabilities.supportsRenderEffect -> LiquidGlassTier.HARDWARE_BLUR
            else -> LiquidGlassTier.SURFACE_FALLBACK
        }

        return ResolvedOverlayMode(
            activeTier = activeTier,
            effectiveQuality = effectiveQuality,
        )
    }
}

/** Result of filtering raw OS thermal status transitions through recovery hysteresis. */
data class ThermalHysteresisDecision(
    val effectiveThermalStatus: Int,
    val scheduleRecoveryDelayMs: Long,
)

/**
 * Pure-JVM thermal recovery hysteresis filter preventing `GONE <-> VISIBLE` overlay flicker
 * when Android's thermal HAL oscillates rapidly on the `MODERATE <-> SEVERE` boundary:
 * - Escalation to `>= THERMAL_STATUS_SEVERE` applies immediately (0ms delay).
 * - Recovery out of `SEVERE` requires sustained cooling dwell (`8_000ms` at `MODERATE`,
 *   or `2_000ms` at `<= LIGHT`) without bouncing back to `SEVERE`.
 */
class LiquidGlassThermalHysteresis(
    private val moderateRecoveryDwellMs: Long = DEFAULT_MODERATE_RECOVERY_DWELL_MS,
    private val coolRecoveryDwellMs: Long = DEFAULT_COOL_RECOVERY_DWELL_MS,
) {
    private var effectiveStatus: Int = LiquidGlassCapabilityPolicy.THERMAL_STATUS_NONE
    private var lastRawStatus: Int = LiquidGlassCapabilityPolicy.THERMAL_STATUS_NONE
    private var pendingRecoveryTarget: Int? = null
    private var pendingRecoveryReadyAtMs: Long = -1L

    fun currentEffectiveStatus(): Int = effectiveStatus

    fun observe(rawStatus: Int, nowMs: Long): ThermalHysteresisDecision {
        val clampedRaw = rawStatus.coerceAtLeast(LiquidGlassCapabilityPolicy.THERMAL_STATUS_NONE)
        lastRawStatus = clampedRaw

        if (clampedRaw >= LiquidGlassCapabilityPolicy.THERMAL_STATUS_SEVERE) {
            effectiveStatus = clampedRaw
            pendingRecoveryTarget = null
            pendingRecoveryReadyAtMs = -1L
            return ThermalHysteresisDecision(effectiveStatus, 0L)
        }

        if (effectiveStatus >= LiquidGlassCapabilityPolicy.THERMAL_STATUS_SEVERE) {
            val requiredDwellMs = if (clampedRaw >= LiquidGlassCapabilityPolicy.THERMAL_STATUS_MODERATE) {
                moderateRecoveryDwellMs
            } else {
                coolRecoveryDwellMs
            }
            if (requiredDwellMs <= 0L) {
                effectiveStatus = clampedRaw
                pendingRecoveryTarget = null
                pendingRecoveryReadyAtMs = -1L
                return ThermalHysteresisDecision(effectiveStatus, 0L)
            }
            val existingReadyAt = pendingRecoveryReadyAtMs
            val candidateReadyAt = nowMs + requiredDwellMs
            if (pendingRecoveryTarget == null || existingReadyAt < 0L) {
                pendingRecoveryTarget = clampedRaw
                pendingRecoveryReadyAtMs = candidateReadyAt
            } else {
                pendingRecoveryTarget = clampedRaw
                // Dropping to <= LIGHT can shorten an ongoing MODERATE dwell, never extend past it.
                if (candidateReadyAt < existingReadyAt) {
                    pendingRecoveryReadyAtMs = candidateReadyAt
                }
            }
            val remainingMs = pendingRecoveryReadyAtMs - nowMs
            if (remainingMs <= 0L) {
                effectiveStatus = clampedRaw
                pendingRecoveryTarget = null
                pendingRecoveryReadyAtMs = -1L
                return ThermalHysteresisDecision(effectiveStatus, 0L)
            }
            return ThermalHysteresisDecision(effectiveStatus, remainingMs)
        }

        effectiveStatus = clampedRaw
        pendingRecoveryTarget = null
        pendingRecoveryReadyAtMs = -1L
        return ThermalHysteresisDecision(effectiveStatus, 0L)
    }

    fun advance(nowMs: Long): ThermalHysteresisDecision {
        val target = pendingRecoveryTarget ?: return ThermalHysteresisDecision(effectiveStatus, 0L)
        val remainingMs = pendingRecoveryReadyAtMs - nowMs
        if (remainingMs > 0L) {
            return ThermalHysteresisDecision(effectiveStatus, remainingMs)
        }
        effectiveStatus = lastRawStatus.coerceAtMost(target)
        pendingRecoveryTarget = null
        pendingRecoveryReadyAtMs = -1L
        return ThermalHysteresisDecision(effectiveStatus, 0L)
    }

    companion object {
        const val DEFAULT_MODERATE_RECOVERY_DWELL_MS = 8_000L
        const val DEFAULT_COOL_RECOVERY_DWELL_MS = 2_000L
    }
}
