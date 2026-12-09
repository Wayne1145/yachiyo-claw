package io.github.yachiyoclaw.glass

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LiquidGlassCapabilityPolicyTest {

    @Test
    fun api33PlusHardwareAcceleratedSelectsAgslFull() {
        val caps = LiquidGlassCapabilityPolicy.evaluate(
            CapabilitySignals(
                apiLevel = 34,
                hardwareAccelerated = true,
                crossWindowBlurEnabled = true,
                powerSaveMode = false,
                reducedMotion = false,
                thermalStatus = LiquidGlassCapabilityPolicy.THERMAL_STATUS_NONE,
            ),
        )

        assertEquals(LiquidGlassTier.HARDWARE_AGSL, caps.tier)
        assertTrue(caps.supportsAgsl)
        assertTrue(caps.supportsRenderEffect)
        assertTrue(caps.supportsCrossWindowBlur)
        assertEquals(34, caps.apiLevel)
        assertEquals(LiquidGlassQuality.FULL, caps.recommendedQuality)
        assertFalse(caps.powerSaveMode)
        assertFalse(caps.reducedMotion)
        assertFalse(caps.thermalThrottled)
        assertEquals(LiquidGlassAgslShaders.SHADER_VERSION, caps.shaderVersion)
    }

    @Test
    fun api31And32SelectHardwareBlurBalanced() {
        for (api in listOf(31, 32)) {
            val caps = LiquidGlassCapabilityPolicy.evaluate(
                CapabilitySignals(
                    apiLevel = api,
                    hardwareAccelerated = true,
                    crossWindowBlurEnabled = true,
                ),
            )

            assertEquals(LiquidGlassTier.HARDWARE_BLUR, caps.tier)
            assertFalse(caps.supportsAgsl)
            assertTrue(caps.supportsRenderEffect)
            assertTrue(caps.supportsCrossWindowBlur)
            assertEquals(LiquidGlassQuality.BALANCED, caps.recommendedQuality)
        }
    }

    @Test
    fun api30SelectsSurfaceFallbackAndDisablesCrossWindowBlur() {
        val normalCaps = LiquidGlassCapabilityPolicy.evaluate(
            CapabilitySignals(
                apiLevel = 30,
                hardwareAccelerated = true,
                crossWindowBlurEnabled = true,
                reducedMotion = false,
            ),
        )
        assertEquals(LiquidGlassTier.SURFACE_FALLBACK, normalCaps.tier)
        assertFalse(normalCaps.supportsAgsl)
        assertFalse(normalCaps.supportsRenderEffect)
        assertFalse(normalCaps.supportsCrossWindowBlur)
        assertEquals(LiquidGlassQuality.BALANCED, normalCaps.recommendedQuality)

        val reducedMotionCaps = LiquidGlassCapabilityPolicy.evaluate(
            CapabilitySignals(
                apiLevel = 30,
                hardwareAccelerated = true,
                reducedMotion = true,
            ),
        )
        assertEquals(LiquidGlassQuality.REDUCED, reducedMotionCaps.recommendedQuality)
    }

    @Test
    fun softwareRenderedWindowFallsBackEvenOnApi35() {
        val caps = LiquidGlassCapabilityPolicy.evaluate(
            CapabilitySignals(
                apiLevel = 35,
                hardwareAccelerated = false,
                crossWindowBlurEnabled = true,
            ),
        )

        assertEquals(LiquidGlassTier.SURFACE_FALLBACK, caps.tier)
        assertFalse(caps.supportsAgsl)
        assertFalse(caps.supportsRenderEffect)
        assertFalse(caps.supportsCrossWindowBlur)
    }

    @Test
    fun powerSaveAndSevereThermalThrottleStepDownToReducedFallback() {
        val powerSaveCaps = LiquidGlassCapabilityPolicy.evaluate(
            CapabilitySignals(
                apiLevel = 35,
                hardwareAccelerated = true,
                powerSaveMode = true,
            ),
        )
        assertEquals(LiquidGlassTier.HARDWARE_AGSL, powerSaveCaps.tier)
        assertEquals(LiquidGlassQuality.REDUCED, powerSaveCaps.recommendedQuality)
        assertTrue(powerSaveCaps.powerSaveMode)

        val autoMode = LiquidGlassCapabilityPolicy.resolveOverlayMode(
            capabilities = powerSaveCaps,
            enabled = true,
            requestedQuality = LiquidGlassQuality.AUTO,
        )
        assertEquals(LiquidGlassTier.SURFACE_FALLBACK, autoMode.activeTier)
        assertEquals(LiquidGlassQuality.REDUCED, autoMode.effectiveQuality)

        val forcedFullUnderPowerSave = LiquidGlassCapabilityPolicy.resolveOverlayMode(
            capabilities = powerSaveCaps,
            enabled = true,
            requestedQuality = LiquidGlassQuality.FULL,
        )
        assertEquals(LiquidGlassTier.SURFACE_FALLBACK, forcedFullUnderPowerSave.activeTier)
        assertEquals(LiquidGlassQuality.REDUCED, forcedFullUnderPowerSave.effectiveQuality)

        val severeThermalCaps = LiquidGlassCapabilityPolicy.evaluate(
            CapabilitySignals(
                apiLevel = 35,
                hardwareAccelerated = true,
                thermalStatus = LiquidGlassCapabilityPolicy.THERMAL_STATUS_SEVERE,
            ),
        )
        assertTrue(severeThermalCaps.thermalThrottled)
        assertEquals(LiquidGlassQuality.REDUCED, severeThermalCaps.recommendedQuality)
    }

    @Test
    fun reducedMotionAndModerateThermalStepAutoToBalancedWhileAllowingExplicitFull() {
        val reducedMotionCaps = LiquidGlassCapabilityPolicy.evaluate(
            CapabilitySignals(
                apiLevel = 33,
                hardwareAccelerated = true,
                reducedMotion = true,
            ),
        )
        assertEquals(LiquidGlassQuality.BALANCED, reducedMotionCaps.recommendedQuality)

        val autoMode = LiquidGlassCapabilityPolicy.resolveOverlayMode(
            capabilities = reducedMotionCaps,
            enabled = true,
            requestedQuality = LiquidGlassQuality.AUTO,
        )
        assertEquals(LiquidGlassTier.HARDWARE_BLUR, autoMode.activeTier)
        assertEquals(LiquidGlassQuality.BALANCED, autoMode.effectiveQuality)

        val explicitFull = LiquidGlassCapabilityPolicy.resolveOverlayMode(
            capabilities = reducedMotionCaps,
            enabled = true,
            requestedQuality = LiquidGlassQuality.FULL,
        )
        assertEquals(LiquidGlassTier.HARDWARE_AGSL, explicitFull.activeTier)
        assertEquals(LiquidGlassQuality.FULL, explicitFull.effectiveQuality)

        val moderateThermalCaps = LiquidGlassCapabilityPolicy.evaluate(
            CapabilitySignals(
                apiLevel = 34,
                hardwareAccelerated = true,
                thermalStatus = LiquidGlassCapabilityPolicy.THERMAL_STATUS_MODERATE,
            ),
        )
        assertFalse(moderateThermalCaps.thermalThrottled)
        assertEquals(LiquidGlassQuality.BALANCED, moderateThermalCaps.recommendedQuality)
    }

    @Test
    fun overlayResolutionHonorsDisabledAndQualityOverridesAcrossTiers() {
        val api33Caps = LiquidGlassCapabilityPolicy.evaluate(CapabilitySignals(apiLevel = 33))
        val disabled = LiquidGlassCapabilityPolicy.resolveOverlayMode(api33Caps, enabled = false, requestedQuality = LiquidGlassQuality.FULL)
        assertEquals(LiquidGlassTier.SURFACE_FALLBACK, disabled.activeTier)
        assertEquals(LiquidGlassQuality.REDUCED, disabled.effectiveQuality)

        val balanced = LiquidGlassCapabilityPolicy.resolveOverlayMode(api33Caps, enabled = true, requestedQuality = LiquidGlassQuality.BALANCED)
        assertEquals(LiquidGlassTier.HARDWARE_BLUR, balanced.activeTier)
        assertEquals(LiquidGlassQuality.BALANCED, balanced.effectiveQuality)

        val reduced = LiquidGlassCapabilityPolicy.resolveOverlayMode(api33Caps, enabled = true, requestedQuality = LiquidGlassQuality.REDUCED)
        assertEquals(LiquidGlassTier.SURFACE_FALLBACK, reduced.activeTier)
        assertEquals(LiquidGlassQuality.REDUCED, reduced.effectiveQuality)

        // API 31 requesting FULL caps safely at HARDWARE_BLUR / BALANCED.
        val api31Caps = LiquidGlassCapabilityPolicy.evaluate(CapabilitySignals(apiLevel = 31))
        val api31Full = LiquidGlassCapabilityPolicy.resolveOverlayMode(api31Caps, enabled = true, requestedQuality = LiquidGlassQuality.FULL)
        assertEquals(LiquidGlassTier.HARDWARE_BLUR, api31Full.activeTier)
        assertEquals(LiquidGlassQuality.BALANCED, api31Full.effectiveQuality)
    }

    @Test
    fun parsesSchemeAndQualitySafely() {
        assertEquals(LiquidGlassScheme.DARK, LiquidGlassScheme.parse("DARK"))
        assertEquals(LiquidGlassScheme.LIGHT, LiquidGlassScheme.parse("light"))
        assertEquals(LiquidGlassScheme.LIGHT, LiquidGlassScheme.parse(null))
        assertEquals(LiquidGlassScheme.LIGHT, LiquidGlassScheme.parse("unknown"))

        assertEquals(LiquidGlassQuality.FULL, LiquidGlassQuality.parse(" full "))
        assertEquals(LiquidGlassQuality.BALANCED, LiquidGlassQuality.parse("balanced"))
        assertEquals(LiquidGlassQuality.REDUCED, LiquidGlassQuality.parse("REDUCED"))
        assertEquals(LiquidGlassQuality.AUTO, LiquidGlassQuality.parse("bogus"))
        assertEquals(LiquidGlassQuality.AUTO, LiquidGlassQuality.parse(null))
    }

    @Test
    fun liveThermalEscalationDowngradesActiveOverlayTierSmoothly() {
        val normalCaps = LiquidGlassCapabilityPolicy.evaluate(
            CapabilitySignals(apiLevel = 35, thermalStatus = LiquidGlassCapabilityPolicy.THERMAL_STATUS_NONE),
        )
        val normalMode = LiquidGlassCapabilityPolicy.resolveOverlayMode(
            capabilities = normalCaps,
            enabled = true,
            requestedQuality = LiquidGlassQuality.AUTO,
            thermalStatus = LiquidGlassCapabilityPolicy.THERMAL_STATUS_NONE,
        )
        assertEquals(LiquidGlassTier.HARDWARE_AGSL, normalMode.activeTier)
        assertEquals(LiquidGlassQuality.FULL, normalMode.effectiveQuality)

        val moderateCaps = LiquidGlassCapabilityPolicy.evaluate(
            CapabilitySignals(apiLevel = 35, thermalStatus = LiquidGlassCapabilityPolicy.THERMAL_STATUS_MODERATE),
        )
        val moderateMode = LiquidGlassCapabilityPolicy.resolveOverlayMode(
            capabilities = moderateCaps,
            enabled = true,
            requestedQuality = LiquidGlassQuality.AUTO,
            thermalStatus = LiquidGlassCapabilityPolicy.THERMAL_STATUS_MODERATE,
        )
        assertEquals(LiquidGlassTier.HARDWARE_BLUR, moderateMode.activeTier)
        assertEquals(LiquidGlassQuality.BALANCED, moderateMode.effectiveQuality)

        val severeCaps = LiquidGlassCapabilityPolicy.evaluate(
            CapabilitySignals(apiLevel = 35, thermalStatus = LiquidGlassCapabilityPolicy.THERMAL_STATUS_SEVERE),
        )
        val severeMode = LiquidGlassCapabilityPolicy.resolveOverlayMode(
            capabilities = severeCaps,
            enabled = true,
            requestedQuality = LiquidGlassQuality.FULL,
            thermalStatus = LiquidGlassCapabilityPolicy.THERMAL_STATUS_SEVERE,
        )
        assertEquals(LiquidGlassTier.SURFACE_FALLBACK, severeMode.activeTier)
        assertEquals(LiquidGlassQuality.REDUCED, severeMode.effectiveQuality)
    }

    @Test
    fun overlayStatePolicyDetectsThermalDowngradeRecoveryAndShaderFallback() {
        val normalCaps = LiquidGlassCapabilityPolicy.evaluate(
            CapabilitySignals(apiLevel = 35, thermalStatus = LiquidGlassCapabilityPolicy.THERMAL_STATUS_NONE),
        )
        val activeSnapshot = LiquidGlassOverlayStatePolicy.buildSnapshot(
            enabled = true,
            regionCount = 4,
            activeTier = LiquidGlassTier.HARDWARE_AGSL,
            effectiveQuality = LiquidGlassQuality.FULL,
            capabilities = normalCaps,
            shaderCompilationFailed = false,
            reason = "configure",
        )
        assertTrue(activeSnapshot.nativeOverlayActive)
        assertFalse(activeSnapshot.degraded)
        assertEquals(LiquidGlassTier.HARDWARE_AGSL, activeSnapshot.activeTier)
        assertTrue(LiquidGlassOverlayStatePolicy.hasMeaningfulChange(null, activeSnapshot))

        // Duplicate snapshot with different reason must not trigger redundant JS bridge notifications.
        val duplicateSnapshot = activeSnapshot.copy(reason = "resume")
        assertFalse(LiquidGlassOverlayStatePolicy.hasMeaningfulChange(activeSnapshot, duplicateSnapshot))

        // Severe thermal escalation hides native overlay and marks degraded = true so JS restores CSS rims.
        val severeCaps = LiquidGlassCapabilityPolicy.evaluate(
            CapabilitySignals(apiLevel = 35, thermalStatus = LiquidGlassCapabilityPolicy.THERMAL_STATUS_SEVERE),
        )
        val severeSnapshot = LiquidGlassOverlayStatePolicy.buildSnapshot(
            enabled = true,
            regionCount = 4,
            activeTier = LiquidGlassTier.SURFACE_FALLBACK,
            effectiveQuality = LiquidGlassQuality.REDUCED,
            capabilities = severeCaps,
            shaderCompilationFailed = false,
            reason = "thermal",
        )
        assertFalse(severeSnapshot.nativeOverlayActive)
        assertTrue(severeSnapshot.degraded)
        assertTrue(severeSnapshot.thermalThrottled)
        assertEquals(LiquidGlassTier.SURFACE_FALLBACK, severeSnapshot.activeTier)
        assertTrue(LiquidGlassOverlayStatePolicy.hasMeaningfulChange(activeSnapshot, severeSnapshot))

        // Thermal recovery restores active native overlay state and emits again.
        val recoveredSnapshot = LiquidGlassOverlayStatePolicy.buildSnapshot(
            enabled = true,
            regionCount = 4,
            activeTier = LiquidGlassTier.HARDWARE_AGSL,
            effectiveQuality = LiquidGlassQuality.FULL,
            capabilities = normalCaps,
            shaderCompilationFailed = false,
            reason = "thermal",
        )
        assertTrue(recoveredSnapshot.nativeOverlayActive)
        assertFalse(recoveredSnapshot.degraded)
        assertTrue(LiquidGlassOverlayStatePolicy.hasMeaningfulChange(severeSnapshot, recoveredSnapshot))

        // AGSL shader failure steps down cleanly to HARDWARE_BLUR Canvas rim without marking degraded.
        val shaderFallback = LiquidGlassOverlayStatePolicy.buildSnapshot(
            enabled = true,
            regionCount = 4,
            activeTier = LiquidGlassTier.HARDWARE_AGSL,
            effectiveQuality = LiquidGlassQuality.FULL,
            capabilities = normalCaps,
            shaderCompilationFailed = true,
            reason = "shader-fallback",
        )
        assertTrue(shaderFallback.nativeOverlayActive)
        assertFalse(shaderFallback.degraded)
        assertEquals(LiquidGlassTier.HARDWARE_BLUR, shaderFallback.activeTier)
        assertTrue(LiquidGlassOverlayStatePolicy.hasMeaningfulChange(recoveredSnapshot, shaderFallback))
    }

    @Test
    fun overlayStatePolicyDetectsLivePowerSaveDowngradeAndRecovery() {
        val normalCaps = LiquidGlassCapabilityPolicy.evaluate(
            CapabilitySignals(apiLevel = 35, hardwareAccelerated = true, powerSaveMode = false),
        )
        val activeSnapshot = LiquidGlassOverlayStatePolicy.buildSnapshot(
            enabled = true,
            regionCount = 4,
            activeTier = LiquidGlassTier.HARDWARE_AGSL,
            effectiveQuality = LiquidGlassQuality.FULL,
            capabilities = normalCaps,
            shaderCompilationFailed = false,
            reason = "configure",
        )
        assertTrue(activeSnapshot.nativeOverlayActive)
        assertFalse(activeSnapshot.degraded)
        assertFalse(activeSnapshot.powerSaveMode)

        val powerSaveCaps = LiquidGlassCapabilityPolicy.evaluate(
            CapabilitySignals(apiLevel = 35, hardwareAccelerated = true, powerSaveMode = true),
        )
        val powerSaveMode = LiquidGlassCapabilityPolicy.resolveOverlayMode(
            capabilities = powerSaveCaps,
            enabled = true,
            requestedQuality = LiquidGlassQuality.FULL,
        )
        val powerSaveSnapshot = LiquidGlassOverlayStatePolicy.buildSnapshot(
            enabled = true,
            regionCount = 4,
            activeTier = powerSaveMode.activeTier,
            effectiveQuality = powerSaveMode.effectiveQuality,
            capabilities = powerSaveCaps,
            shaderCompilationFailed = false,
            reason = "power-save",
        )
        assertFalse(powerSaveSnapshot.nativeOverlayActive)
        assertTrue(powerSaveSnapshot.degraded)
        assertTrue(powerSaveSnapshot.powerSaveMode)
        assertFalse(powerSaveSnapshot.thermalThrottled)
        assertEquals(LiquidGlassTier.SURFACE_FALLBACK, powerSaveSnapshot.activeTier)
        assertEquals(LiquidGlassQuality.REDUCED, powerSaveSnapshot.effectiveQuality)
        assertTrue(LiquidGlassOverlayStatePolicy.hasMeaningfulChange(activeSnapshot, powerSaveSnapshot))

        val recoveredMode = LiquidGlassCapabilityPolicy.resolveOverlayMode(
            capabilities = normalCaps,
            enabled = true,
            requestedQuality = LiquidGlassQuality.FULL,
        )
        val recoveredSnapshot = LiquidGlassOverlayStatePolicy.buildSnapshot(
            enabled = true,
            regionCount = 4,
            activeTier = recoveredMode.activeTier,
            effectiveQuality = recoveredMode.effectiveQuality,
            capabilities = normalCaps,
            shaderCompilationFailed = false,
            reason = "power-save",
        )
        assertTrue(recoveredSnapshot.nativeOverlayActive)
        assertFalse(recoveredSnapshot.degraded)
        assertFalse(recoveredSnapshot.powerSaveMode)
        assertEquals(LiquidGlassTier.HARDWARE_AGSL, recoveredSnapshot.activeTier)
        assertTrue(LiquidGlassOverlayStatePolicy.hasMeaningfulChange(powerSaveSnapshot, recoveredSnapshot))
    }

    @Test
    fun thermalHysteresisEscalatesImmediatelyAndPreventsModerateSevereOscillationFlicker() {
        val hysteresis = LiquidGlassThermalHysteresis(
            moderateRecoveryDwellMs = 8_000L,
            coolRecoveryDwellMs = 2_000L,
        )

        // Escalation to SEVERE applies immediately with zero recovery timer.
        val enteredSevere = hysteresis.observe(LiquidGlassCapabilityPolicy.THERMAL_STATUS_SEVERE, nowMs = 1_000L)
        assertEquals(LiquidGlassCapabilityPolicy.THERMAL_STATUS_SEVERE, enteredSevere.effectiveThermalStatus)
        assertEquals(0L, enteredSevere.scheduleRecoveryDelayMs)

        // Dropping to MODERATE holds SEVERE for 8s dwell so boundary jitter never flickers GONE <-> VISIBLE.
        val dropToModerate = hysteresis.observe(LiquidGlassCapabilityPolicy.THERMAL_STATUS_MODERATE, nowMs = 2_000L)
        assertEquals(LiquidGlassCapabilityPolicy.THERMAL_STATUS_SEVERE, dropToModerate.effectiveThermalStatus)
        assertEquals(8_000L, dropToModerate.scheduleRecoveryDelayMs)

        // Bouncing back to SEVERE cancels recovery without ever flipping out of SEVERE.
        val bounceBackSevere = hysteresis.observe(LiquidGlassCapabilityPolicy.THERMAL_STATUS_SEVERE, nowMs = 5_000L)
        assertEquals(LiquidGlassCapabilityPolicy.THERMAL_STATUS_SEVERE, bounceBackSevere.effectiveThermalStatus)
        assertEquals(0L, bounceBackSevere.scheduleRecoveryDelayMs)

        // Sustained MODERATE for full 8s recovers cleanly to MODERATE.
        val secondDrop = hysteresis.observe(LiquidGlassCapabilityPolicy.THERMAL_STATUS_MODERATE, nowMs = 6_000L)
        assertEquals(LiquidGlassCapabilityPolicy.THERMAL_STATUS_SEVERE, secondDrop.effectiveThermalStatus)
        assertEquals(8_000L, secondDrop.scheduleRecoveryDelayMs)

        val stillHolding = hysteresis.advance(nowMs = 13_999L)
        assertEquals(LiquidGlassCapabilityPolicy.THERMAL_STATUS_SEVERE, stillHolding.effectiveThermalStatus)
        assertEquals(1L, stillHolding.scheduleRecoveryDelayMs)

        val recoveredModerate = hysteresis.advance(nowMs = 14_000L)
        assertEquals(LiquidGlassCapabilityPolicy.THERMAL_STATUS_MODERATE, recoveredModerate.effectiveThermalStatus)
        assertEquals(0L, recoveredModerate.scheduleRecoveryDelayMs)

        // Rapid cooling from SEVERE straight to NONE recovers after shorter 2s cool dwell.
        hysteresis.observe(LiquidGlassCapabilityPolicy.THERMAL_STATUS_SEVERE, nowMs = 20_000L)
        val coolDrop = hysteresis.observe(LiquidGlassCapabilityPolicy.THERMAL_STATUS_NONE, nowMs = 21_000L)
        assertEquals(LiquidGlassCapabilityPolicy.THERMAL_STATUS_SEVERE, coolDrop.effectiveThermalStatus)
        assertEquals(2_000L, coolDrop.scheduleRecoveryDelayMs)

        val recoveredCool = hysteresis.advance(nowMs = 23_000L)
        assertEquals(LiquidGlassCapabilityPolicy.THERMAL_STATUS_NONE, recoveredCool.effectiveThermalStatus)
        assertEquals(0L, recoveredCool.scheduleRecoveryDelayMs)
    }
}
