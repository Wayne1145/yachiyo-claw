package io.github.yachiyoclaw.glass

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class LiquidGlassRegionValidationTest {

    @Test
    fun sanitizesValidRegionsAndNormalizesShapeCornerRadii() {
        val sanitized = LiquidGlassRegionValidator.sanitizeRegions(
            listOf(
                LiquidGlassRegionInput(
                    id = "bottom-nav",
                    x = 10.0,
                    y = 740.0,
                    width = 370.0,
                    height = 64.0,
                    cornerRadius = 999.0,
                    shape = "capsule",
                    role = "nav",
                ),
                LiquidGlassRegionInput(
                    id = "header-back",
                    x = 12.0,
                    y = 48.0,
                    width = 44.0,
                    height = 44.0,
                    cornerRadius = 0.0,
                    shape = "circle",
                    role = "control",
                ),
                LiquidGlassRegionInput(
                    id = "composer",
                    x = 12.0,
                    y = 620.0,
                    width = 366.0,
                    height = 96.0,
                    cornerRadius = 26.0,
                    shape = "rounded-rect",
                    role = "composer",
                ),
                LiquidGlassRegionInput(
                    id = "settings-card-0",
                    x = 16.0,
                    y = 160.0,
                    width = 358.0,
                    height = 180.0,
                    cornerRadius = 20.0,
                    shape = "rounded-rect",
                    role = "card",
                ),
            ),
        )

        assertEquals(4, sanitized.size)

        val nav = sanitized[0]
        assertEquals("bottom-nav", nav.id)
        assertEquals(LiquidGlassShape.CAPSULE, nav.shape)
        assertEquals(LiquidGlassRegionRole.NAV, nav.role)
        assertEquals(32f, nav.cornerRadiusDp, 1e-4f)

        val back = sanitized[1]
        assertEquals(LiquidGlassShape.CIRCLE, back.shape)
        assertEquals(LiquidGlassRegionRole.CONTROL, back.role)
        assertEquals(22f, back.cornerRadiusDp, 1e-4f)

        val composer = sanitized[2]
        assertEquals(LiquidGlassShape.ROUNDED_RECT, composer.shape)
        assertEquals(LiquidGlassRegionRole.COMPOSER, composer.role)
        assertEquals(26f, composer.cornerRadiusDp, 1e-4f)

        val card = sanitized[3]
        assertEquals(LiquidGlassShape.ROUNDED_RECT, card.shape)
        assertEquals(LiquidGlassRegionRole.CARD, card.role)
        assertEquals(20f, card.cornerRadiusDp, 1e-4f)
    }

    @Test
    fun filtersMalformedRegionsAndClampsExtremeCoordinates() {
        val sanitized = LiquidGlassRegionValidator.sanitizeRegions(
            listOf(
                LiquidGlassRegionInput(id = "   ", x = 0.0, y = 0.0, width = 100.0, height = 50.0, cornerRadius = 10.0, shape = "capsule", role = "nav"),
                LiquidGlassRegionInput(id = "nan-x", x = Double.NaN, y = 0.0, width = 100.0, height = 50.0, cornerRadius = 10.0, shape = "capsule", role = "nav"),
                LiquidGlassRegionInput(id = "zero-w", x = 0.0, y = 0.0, width = 0.0, height = 50.0, cornerRadius = 10.0, shape = "capsule", role = "nav"),
                LiquidGlassRegionInput(id = "neg-h", x = 0.0, y = 0.0, width = 100.0, height = -5.0, cornerRadius = 10.0, shape = "capsule", role = "nav"),
                LiquidGlassRegionInput(id = "inf-w", x = 0.0, y = 0.0, width = Double.POSITIVE_INFINITY, height = 50.0, cornerRadius = 10.0, shape = "capsule", role = "nav"),
                LiquidGlassRegionInput(
                    id = "clamped-ok",
                    x = -99999.0,
                    y = 99999.0,
                    width = 99999.0,
                    height = 80.0,
                    cornerRadius = Double.NaN,
                    shape = "rounded-rect",
                    role = "sheet",
                ),
            ),
        )

        assertEquals(1, sanitized.size)
        val only = sanitized[0]
        assertEquals("clamped-ok", only.id)
        assertEquals(LiquidGlassRegionValidator.MIN_COORD_DP, only.xDp, 1e-4f)
        assertEquals(LiquidGlassRegionValidator.MAX_COORD_DP, only.yDp, 1e-4f)
        assertEquals(LiquidGlassRegionValidator.MAX_DIMENSION_DP, only.widthDp, 1e-4f)
        assertEquals(80f, only.heightDp, 1e-4f)
        assertEquals(0f, only.cornerRadiusDp, 1e-4f)
        assertEquals(LiquidGlassRegionRole.SHEET, only.role)
    }

    @Test
    fun deduplicatesIdsAndEnforcesMaxRegionCap() {
        val inputs = (1..35).map { idx ->
            LiquidGlassRegionInput(
                id = if (idx == 2) "r1" else "r$idx",
                x = idx * 4.0,
                y = 10.0,
                width = 48.0,
                height = 48.0,
                cornerRadius = 24.0,
                shape = "circle",
                role = "control",
            )
        }

        val sanitized = LiquidGlassRegionValidator.sanitizeRegions(inputs)
        assertEquals(LiquidGlassRegionValidator.MAX_REGIONS, sanitized.size)
        // Duplicate id "r1" updated with second entry's x = 8.0 while preserving slot.
        assertEquals("r1", sanitized[0].id)
        assertEquals(8f, sanitized[0].xDp, 1e-4f)
    }

    @Test
    fun convertsDpRegionsToPhysicalPixelBoundsWithClampedDensity() {
        val region = LiquidGlassRegion(
            id = "pill",
            xDp = 12f,
            yDp = 24f,
            widthDp = 200f,
            heightDp = 64f,
            cornerRadiusDp = 32f,
            shape = LiquidGlassShape.CAPSULE,
            role = LiquidGlassRegionRole.NAV,
        )

        val px3x = LiquidGlassRegionValidator.toPixelBounds(region, density = 3.0f)
        assertEquals(36f, px3x.left, 1e-4f)
        assertEquals(72f, px3x.top, 1e-4f)
        assertEquals(636f, px3x.right, 1e-4f)
        assertEquals(264f, px3x.bottom, 1e-4f)
        assertEquals(96f, px3x.radiusPx, 1e-4f)

        // Malformed NaN / extreme density clamps cleanly to [0.75, 5.0].
        val pxNan = LiquidGlassRegionValidator.toPixelBounds(region, density = Float.NaN)
        assertEquals(24f, pxNan.left, 1e-4f) // fallback density 2.0
        val pxHuge = LiquidGlassRegionValidator.toPixelBounds(region, density = 99f)
        assertEquals(60f, pxHuge.left, 1e-4f) // clamped to 5.0
        assertTrue(pxHuge.radiusPx <= pxHuge.height * 0.5f + 1e-4f)
    }

    @Test
    fun mapsWebViewWindowOffsetsToOverlayCoordinatesWithoutDrift() {
        val region = LiquidGlassRegion(
            id = "bottom-nav",
            xDp = 10f,
            yDp = 740f,
            widthDp = 370f,
            heightDp = 64f,
            cornerRadiusDp = 32f,
            shape = LiquidGlassShape.CAPSULE,
            role = LiquidGlassRegionRole.NAV,
        )

        // Edge-to-edge: WebView and overlay share window origin (0, 0).
        val edgeToEdge = LiquidGlassRegionValidator.computeWebViewOffsetPx(0, 0, 0, 0)
        assertEquals(CoordinateOffsetPx.ZERO, edgeToEdge)

        // Status bar / display cutout shifts WebView down 108px & right 84px relative to overlay.
        val cutoutOffset = LiquidGlassRegionValidator.computeWebViewOffsetPx(
            webViewWindowX = 84,
            webViewWindowY = 108,
            overlayWindowX = 0,
            overlayWindowY = 0,
        )
        assertEquals(84f, cutoutOffset.offsetX, 1e-4f)
        assertEquals(108f, cutoutOffset.offsetY, 1e-4f)

        val shifted = LiquidGlassRegionValidator.toPixelBounds(region, density = 3.0f, offset = cutoutOffset)
        assertEquals(30f + 84f, shifted.left, 1e-4f)
        assertEquals(2220f + 108f, shifted.top, 1e-4f)
        assertEquals(1110f, shifted.width, 1e-4f)
        assertEquals(192f, shifted.height, 1e-4f)
        assertEquals(96f, shifted.radiusPx, 1e-4f)

        // Split-screen: both views start at (0, 620) -> relative offset is 0 (no double-counting).
        val splitOffset = LiquidGlassRegionValidator.computeWebViewOffsetPx(0, 620, 0, 620)
        assertEquals(0f, splitOffset.offsetX, 1e-4f)
        assertEquals(0f, splitOffset.offsetY, 1e-4f)

        // Non-finite offset values are sanitized safely to 0.
        val sanitizedOffset = LiquidGlassRegionValidator.toPixelBounds(
            region,
            density = 2.0f,
            offset = CoordinateOffsetPx(Float.NaN, Float.POSITIVE_INFINITY),
        )
        assertEquals(20f, sanitizedOffset.left, 1e-4f)
        assertEquals(1480f, sanitizedOffset.top, 1e-4f)
    }
}
