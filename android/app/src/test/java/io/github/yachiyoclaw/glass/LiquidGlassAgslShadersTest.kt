package io.github.yachiyoclaw.glass

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class LiquidGlassAgslShadersTest {

    @Test
    fun overlayAgslShaderPassesStaticValidationAndInteriorEarlyReturnGuard() {
        val overlayIssues = LiquidGlassAgslShaders.validateShaderSource(
            LiquidGlassAgslShaders.OVERLAY_SPECULAR_AGSL,
        )
        assertEquals("Overlay AGSL shader validation issues: $overlayIssues", emptyList<String>(), overlayIssues)

        val src = LiquidGlassAgslShaders.OVERLAY_SPECULAR_AGSL
        assertTrue(src.contains("sdRoundRect("))
        assertTrue(src.contains("(2.0 - x) * x"))
        assertTrue(src.contains("dir.x + dir.y"))
        assertTrue(src.contains("0.90 * uDensity"))
        assertTrue(src.contains("uDispersionCool"))
        assertTrue(src.contains("uDispersionWarm"))
        assertTrue(src.contains("uContourColor"))
        assertTrue(src.contains("4.5"))
        assertTrue(src.contains("smoothstep(-0.75, 0.75, dist)"))
        assertTrue(src.contains("if (dist > 0.75)"))
        assertTrue(src.contains("if (dist < -activeBandPx)"))
        assertTrue(src.contains("half4(half3(outPremul), half(outAlpha))"))
        assertTrue(!src.contains("sdRoundRect(local + float2("))

        // Ensure finite-difference SDF gradient regression is caught by static validator.
        val finiteDiffRegression = src + "\n// sdRoundRect(local + float2(eps, 0.0), halfSize, radius)"
        val finiteDiffIssues = LiquidGlassAgslShaders.validateShaderSource(finiteDiffRegression)
        assertTrue(finiteDiffIssues.any { it.contains("analytic gradient") })

        // Ensure reversed smoothstep(edge0 >= edge1) is caught by static validator (Adreno/Mali UB guard).
        val brokenSmoothstep = src.replace(
            "smoothstep(-0.15, 0.15, diag)",
            "smoothstep(0.15, -0.15, diag)",
        )
        val smoothstepIssues = LiquidGlassAgslShaders.validateShaderSource(brokenSmoothstep)
        assertTrue(smoothstepIssues.any { it.contains("smoothstep") })

        // Ensure removing the interior early-return optimization is caught by validation.
        val missingEarlyReturn = src.replace("if (dist < -activeBandPx)", "if (false)")
        val earlyReturnIssues = LiquidGlassAgslShaders.validateShaderSource(missingEarlyReturn)
        assertTrue(earlyReturnIssues.any { it.contains("early-return") })
    }

    @Test
    fun lightAndDarkPresetsMatchCalibratedSpecularRimConstants() {
        val light = LiquidGlassAgslShaders.presetFor(LiquidGlassScheme.LIGHT, LiquidGlassRegionRole.NAV)
        assertEquals(1.000f, light.rimR, 1e-4f)
        assertEquals(1.000f, light.rimG, 1e-4f)
        assertEquals(1.000f, light.rimB, 1e-4f)
        assertEquals(0.68f, light.rimShine, 1e-4f)
        assertEquals(0.28f, light.topSheen, 1e-4f)
        assertEquals(0.22f, light.caustic, 1e-4f)
        assertEquals(0.18f, light.dispersion, 1e-4f)
        assertEquals(0.20f, light.outlineAlpha, 1e-4f)
        assertEquals(0.24f, light.bevelRatio, 1e-4f)
        assertTrue(light.contourB > light.contourR)

        val dark = LiquidGlassAgslShaders.presetFor(LiquidGlassScheme.DARK, LiquidGlassRegionRole.NAV)
        assertEquals(0.910f, dark.rimR, 1e-4f)
        assertEquals(0.955f, dark.rimG, 1e-4f)
        assertEquals(1.000f, dark.rimB, 1e-4f)
        assertEquals(0.34f, dark.rimShine, 1e-4f)
        assertEquals(0.12f, dark.topSheen, 1e-4f)
        assertEquals(0.11f, dark.caustic, 1e-4f)
        assertEquals(0.10f, dark.dispersion, 1e-4f)
        assertEquals(0.20f, dark.outlineAlpha, 1e-4f)

        val lightSheet = LiquidGlassAgslShaders.presetFor(LiquidGlassScheme.LIGHT, LiquidGlassRegionRole.SHEET)
        assertTrue(lightSheet.rimShine < light.rimShine)
        assertTrue(lightSheet.topSheen < light.topSheen)

        val lightCard = LiquidGlassAgslShaders.presetFor(LiquidGlassScheme.LIGHT, LiquidGlassRegionRole.CARD)
        assertEquals(light.rimShine * 0.45f, lightCard.rimShine, 1e-4f)
        assertEquals(light.topSheen * 0.45f, lightCard.topSheen, 1e-4f)
        assertEquals(light.caustic * 0.45f, lightCard.caustic, 1e-4f)
        assertEquals(light.outlineAlpha * 0.45f, lightCard.outlineAlpha, 1e-4f)
        assertTrue(lightCard.dispersion < light.dispersion)

        val lightHeader = LiquidGlassAgslShaders.presetFor(LiquidGlassScheme.LIGHT, LiquidGlassRegionRole.HEADER)
        assertTrue(lightHeader.topSheen > light.topSheen)

        val darkControl = LiquidGlassAgslShaders.presetFor(LiquidGlassScheme.DARK, LiquidGlassRegionRole.CONTROL)
        assertTrue(darkControl.rimShine > dark.rimShine)
    }

    @Test
    fun hostileNanAndOutOfRangeOverridesAreStrictlyClamped() {
        val uniforms = LiquidGlassAgslShaders.buildUniforms(
            scheme = LiquidGlassScheme.LIGHT,
            role = LiquidGlassRegionRole.NAV,
            bounds = PixelBounds(left = 30f, top = 2100f, right = 1050f, bottom = 2292f, radiusPx = Float.POSITIVE_INFINITY),
            density = Float.NaN,
            overrides = LiquidGlassOverrides(rimIntensity = -5.0f),
        )

        assertEquals(2.0f, uniforms.density, 1e-4f)
        assertEquals(0.0f, uniforms.rimShine, 1e-4f)
        assertTrue(uniforms.radiusPx <= (uniforms.bottomPx - uniforms.topPx) * 0.5f + 1e-4f)
        assertTrue(uniforms.bezelPx >= LiquidGlassAgslShaders.MIN_BEVEL_PX)
        assertTrue(uniforms.bezelPx <= (uniforms.bottomPx - uniforms.topPx) * 0.5f)

        val clampedHighRim = LiquidGlassAgslShaders.buildUniforms(
            scheme = LiquidGlassScheme.LIGHT,
            role = LiquidGlassRegionRole.NAV,
            bounds = PixelBounds(0f, 0f, 300f, 120f, 60f),
            density = 2f,
            overrides = LiquidGlassOverrides(rimIntensity = 99.0f),
        )
        assertEquals(LiquidGlassAgslShaders.MAX_RIM_SHINE, clampedHighRim.rimShine, 1e-4f)

        val nanDefaults = LiquidGlassAgslShaders.buildUniforms(
            scheme = LiquidGlassScheme.DARK,
            role = LiquidGlassRegionRole.NAV,
            bounds = PixelBounds(0f, 0f, 300f, 120f, 60f),
            density = 3f,
            overrides = LiquidGlassOverrides(rimIntensity = Float.NaN),
        )
        assertEquals(LiquidGlassAgslShaders.DARK_PRESET.rimShine, nanDefaults.rimShine, 1e-4f)
    }

    @Test
    fun tinyRegionsClampBezelAndGradientCacheKeyDetectsGeometryOrColorChanges() {
        val tinyBounds = PixelBounds(left = 10f, top = 10f, right = 16f, bottom = 16f, radiusPx = 50f)
        val tinyUniforms = LiquidGlassAgslShaders.buildUniforms(
            scheme = LiquidGlassScheme.LIGHT,
            role = LiquidGlassRegionRole.CONTROL,
            bounds = tinyBounds,
            density = 3f,
        )
        assertEquals(3f, tinyUniforms.radiusPx, 1e-4f)
        assertTrue(tinyUniforms.bezelPx in 1f..3f)

        val keyA = CanvasRimGradientKey.of(10f, 20f, 300f, 84f, 0x11, 0x22, 0x33, 0x44)
        val keySame = CanvasRimGradientKey.of(10.1f, 20.1f, 300.1f, 84.1f, 0x11, 0x22, 0x33, 0x44)
        val keyMoved = CanvasRimGradientKey.of(10f, 22f, 300f, 86f, 0x11, 0x22, 0x33, 0x44)
        val keyRecolored = CanvasRimGradientKey.of(10f, 20f, 300f, 84f, 0x99, 0x22, 0x33, 0x44)

        assertEquals(keyA, keySame)
        assertNotEquals(keyA, keyMoved)
        assertNotEquals(keyA, keyRecolored)
    }

    @Test
    fun shaderSlotPoolReusesCompiledSlotsAcrossRotatingRegionIdsWithoutRecompilation() {
        val pool = LiquidGlassShaderSlotPool<String>(capacity = LiquidGlassRegionValidator.MAX_REGIONS)
        var compilations = 0
        val compile = {
            compilations += 1
            "shader-$compilations"
        }

        // Frame 1 (Chat tab): 5 concurrent visible regions compile 5 slots.
        val chatFrameShaders = (0 until 5).map { slot -> pool.getOrCreate(slot, compile) }
        assertEquals(5, compilations)
        assertEquals(5, pool.allocatedCount)

        // Frame 2 (Develop tab with completely different region IDs): 0 recompilations, exact instances reused.
        val developFrameShaders = (0 until 5).map { slot -> pool.getOrCreate(slot, compile) }
        assertEquals(5, compilations)
        assertEquals(chatFrameShaders, developFrameShaders)

        // Frame 3 (Settings tab with 8 concurrent visible regions): only 3 additional slots compiled.
        val settingsFrameShaders = (0 until 8).map { slot -> pool.getOrCreate(slot, compile) }
        assertEquals(8, compilations)
        assertEquals(8, pool.allocatedCount)
        assertEquals(chatFrameShaders, settingsFrameShaders.subList(0, 5))

        // Out-of-bounds slot indices clamp safely into [0, capacity - 1] without growing past capacity.
        assertEquals(settingsFrameShaders[0], pool.getOrCreate(-3, compile))
        val lastSlot = pool.getOrCreate(LiquidGlassRegionValidator.MAX_REGIONS + 10, compile)
        assertEquals(9, compilations)
        assertEquals(lastSlot, pool.getOrCreate(LiquidGlassRegionValidator.MAX_REGIONS - 1, compile))
        assertEquals(9, compilations)

        pool.clear()
        assertEquals(0, pool.allocatedCount)
        assertNotEquals(lastSlot, pool.getOrCreate(0, compile))
        assertEquals(10, compilations)
    }

    @Test
    fun shaderSlotPoolBatchesColdWarmupWithinFrameBudgetAndStabilizesToZeroCompiles() {
        val pool = LiquidGlassShaderSlotPool<String>(
            capacity = LiquidGlassRegionValidator.MAX_REGIONS,
            maxCompilesPerFrame = 4,
        )
        var compilations = 0
        val compile = {
            compilations += 1
            "shader-$compilations"
        }

        // Frame 1 (12 concurrent glass regions): compiles at most 4 slots; remaining 8 fall back to Canvas.
        pool.beginFrame()
        val frame1 = (0 until 12).map { slot -> pool.getOrCreateWithinBudget(slot, compile) }
        assertEquals(4, compilations)
        assertEquals(4, pool.allocatedCount)
        assertTrue(pool.hasDeferredWarmup)
        assertEquals(4, frame1.count { it != null })
        assertEquals(8, frame1.count { it == null })

        // Frame 2: reuses slots 0..3 and compiles slots 4..7 (total 8); slots 8..11 still deferred.
        pool.beginFrame()
        val frame2 = (0 until 12).map { slot -> pool.getOrCreateWithinBudget(slot, compile) }
        assertEquals(8, compilations)
        assertEquals(8, pool.allocatedCount)
        assertTrue(pool.hasDeferredWarmup)
        assertEquals(frame1.subList(0, 4), frame2.subList(0, 4))
        assertEquals(8, frame2.count { it != null })

        // Frame 3: compiles final slots 8..11 (total 12); warmup completes with hasDeferredWarmup == false.
        pool.beginFrame()
        val frame3 = (0 until 12).map { slot -> pool.getOrCreateWithinBudget(slot, compile) }
        assertEquals(12, compilations)
        assertEquals(12, pool.allocatedCount)
        assertTrue(!pool.hasDeferredWarmup)
        assertEquals(12, frame3.count { it != null })

        // Frame 4+: zero recompilations and zero deferred invalidations across all 12 slots.
        pool.beginFrame()
        val frame4 = (0 until 12).map { slot -> pool.getOrCreateWithinBudget(slot, compile) }
        assertEquals(12, compilations)
        assertTrue(!pool.hasDeferredWarmup)
        assertEquals(frame3, frame4)
    }

    @Test
    fun quantizedRimGradientKeyBucketsResizeJitterAndIgnoresTranslation() {
        val base = QuantizedRimGradientKey.of(366f, 64f, 0x11, 0x22, 0x33, 0x44)
        // Small resize delta within the same 8px quantization bucket shares the exact same key.
        val slightResize = QuantizedRimGradientKey.of(368.5f, 65.2f, 0x11, 0x22, 0x33, 0x44)
        // Crossing into the next 8px bucket generates a distinct key.
        val largerResize = QuantizedRimGradientKey.of(380f, 64f, 0x11, 0x22, 0x33, 0x44)
        val recolored = QuantizedRimGradientKey.of(366f, 64f, 0x99, 0x22, 0x33, 0x44)

        assertEquals(368, base.widthBucketPx)
        assertEquals(64, base.heightBucketPx)
        assertEquals(base, slightResize)
        assertNotEquals(base, largerResize)
        assertNotEquals(base, recolored)

        // Malformed non-finite or non-positive sizes safely clamp to one positive bucket.
        val malformed = QuantizedRimGradientKey.of(Float.NaN, -12f, 0x11, 0x22, 0x33, 0x44)
        assertEquals(QuantizedRimGradientKey.SIZE_BUCKET_PX, malformed.widthBucketPx)
        assertEquals(QuantizedRimGradientKey.SIZE_BUCKET_PX, malformed.heightBucketPx)
    }

    @Test
    fun interiorCutoutBoundsClipsLargeCapsulesAndSkipsTinyControls() {
        val navUniforms = LiquidGlassAgslShaders.buildUniforms(
            scheme = LiquidGlassScheme.LIGHT,
            role = LiquidGlassRegionRole.NAV,
            bounds = PixelBounds(left = 30f, top = 2100f, right = 1050f, bottom = 2292f, radiusPx = 96f),
            density = 3f,
        )
        val cutout = LiquidGlassAgslShaders.computeInteriorCutoutBounds(navUniforms)
        assertTrue(cutout != null)
        requireNotNull(cutout)
        assertTrue(cutout.leftPx > navUniforms.leftPx + navUniforms.bezelPx)
        assertTrue(cutout.rightPx < navUniforms.rightPx - navUniforms.bezelPx)
        assertTrue(cutout.topPx > navUniforms.topPx + navUniforms.bezelPx)
        assertTrue(cutout.bottomPx < navUniforms.bottomPx - navUniforms.bezelPx)
        assertTrue(cutout.radiusPx < navUniforms.radiusPx)

        val tinyUniforms = LiquidGlassAgslShaders.buildUniforms(
            scheme = LiquidGlassScheme.LIGHT,
            role = LiquidGlassRegionRole.CONTROL,
            bounds = PixelBounds(left = 10f, top = 10f, right = 26f, bottom = 26f, radiusPx = 8f),
            density = 3f,
        )
        assertEquals(null, LiquidGlassAgslShaders.computeInteriorCutoutBounds(tinyUniforms))
    }
}
