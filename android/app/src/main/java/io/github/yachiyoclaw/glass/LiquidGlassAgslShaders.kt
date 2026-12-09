package io.github.yachiyoclaw.glass

import android.graphics.RuntimeShader
import android.os.Build
import androidx.annotation.RequiresApi
import kotlin.math.max
import kotlin.math.min

/**
 * Calibrated Light/Dark optical specular-rim preset with cool refractive contour,
 * bright upper specular crown, bottom caustic bounce, and subtle prismatic dispersion.
 */
data class LiquidGlassPreset(
    val rimR: Float,
    val rimG: Float,
    val rimB: Float,
    val causticR: Float,
    val causticG: Float,
    val causticB: Float,
    val rimShine: Float,
    val topSheen: Float,
    val caustic: Float,
    val outlineAlpha: Float,
    val bevelRatio: Float = LiquidGlassAgslShaders.DEFAULT_BEVEL_RATIO,
    val contourR: Float = 0.085f,
    val contourG: Float = 0.165f,
    val contourB: Float = 0.285f,
    val dispersionCoolR: Float = 0.460f,
    val dispersionCoolG: Float = 0.780f,
    val dispersionCoolB: Float = 1.000f,
    val dispersionWarmR: Float = 1.000f,
    val dispersionWarmG: Float = 0.800f,
    val dispersionWarmB: Float = 0.640f,
    val dispersion: Float = 0.16f,
)

/** Optional user/JS tuning overrides passed via `configureOverlay(...)`. */
data class LiquidGlassOverrides(
    val rimIntensity: Float? = null,
)

/** Fully validated, finite, in-range GPU shader uniforms ready for `OVERLAY_SPECULAR_AGSL`. */
data class ClampedGlassUniforms(
    val leftPx: Float,
    val topPx: Float,
    val rightPx: Float,
    val bottomPx: Float,
    val radiusPx: Float,
    val bezelPx: Float,
    val density: Float,
    val rimR: Float,
    val rimG: Float,
    val rimB: Float,
    val causticR: Float,
    val causticG: Float,
    val causticB: Float,
    val contourR: Float,
    val contourG: Float,
    val contourB: Float,
    val dispersionCoolR: Float,
    val dispersionCoolG: Float,
    val dispersionCoolB: Float,
    val dispersionWarmR: Float,
    val dispersionWarmG: Float,
    val dispersionWarmB: Float,
    val rimShine: Float,
    val topSheen: Float,
    val caustic: Float,
    val dispersion: Float,
    val outlineAlpha: Float,
)

/** Precomputed hollow interior rounded-rect cutout bounds for TBDR overdraw clipping. */
data class InteriorCutoutBounds(
    val leftPx: Float,
    val topPx: Float,
    val rightPx: Float,
    val bottomPx: Float,
    val radiusPx: Float,
)

/**
 * Pure-JVM cache key for per-region Canvas specular rim `LinearGradient` reuse so `dispatchDraw`
 * performs zero per-frame allocations on API 30-32 / balanced tiers.
 */
data class CanvasRimGradientKey(
    val leftHalfPx: Int,
    val topHalfPx: Int,
    val rightHalfPx: Int,
    val bottomHalfPx: Int,
    val color0: Int,
    val color1: Int,
    val color2: Int,
    val color3: Int,
) {
    companion object {
        fun of(
            left: Float,
            top: Float,
            right: Float,
            bottom: Float,
            color0: Int,
            color1: Int,
            color2: Int,
            color3: Int,
        ): CanvasRimGradientKey {
            return CanvasRimGradientKey(
                leftHalfPx = (left * 2f).toInt(),
                topHalfPx = (top * 2f).toInt(),
                rightHalfPx = (right * 2f).toInt(),
                bottomHalfPx = (bottom * 2f).toInt(),
                color0 = color0,
                color1 = color1,
                color2 = color2,
                color3 = color3,
            )
        }
    }
}

/**
 * Android 13+ Skia AGSL (`RuntimeShader`) Optical Specular Rim engine.
 *
 * Renders an optical specular rim overlay above floating WebView chrome capsules while keeping the
 * interior completely transparent so WebView text and icons remain tack-sharp:
 * - Signed-distance rounded-capsule (`sdRoundRect`) geometry with outer-22% convex bevel profile
 * - Early-return on both exterior pixels (`dist > 0.75`) AND flat transparent interior pixels
 *   (`dist < -activeBandPx`), paired with host-side `clipOutPath` cutout to eliminate TBDR overdraw
 * - Exact 2-line analytic `sdRoundRect` gradient (replaces 4 extra finite-difference SDF taps)
 * - Opposing 135-degree directional specular catchlight + subtle top dome sheen + bottom bounce
 * - Strict premultiplied alpha + Adreno/Mali NaN-safe guards (`safePow`, `safeNormalize`, `max(0.0, ...)`)
 */
object LiquidGlassAgslShaders {
    const val SHADER_VERSION = "agsl-specular-rim-v4"
    const val DEFAULT_BEVEL_RATIO = 0.24f

    // Strict uniform safety bounds so malformed JS/UI inputs can never trigger GPU NaN/black-screen crashes.
    const val MIN_RIM_SHINE = 0f
    const val MAX_RIM_SHINE = 1.0f
    const val MIN_TOP_SHEEN = 0f
    const val MAX_TOP_SHEEN = 0.55f
    const val MIN_CAUSTIC = 0f
    const val MAX_CAUSTIC = 0.48f
    const val MIN_DISPERSION = 0f
    const val MAX_DISPERSION = 0.36f
    const val MIN_DENSITY = 0.75f
    const val MAX_DENSITY = 5.0f
    const val MIN_OUTLINE_ALPHA = 0f
    const val MAX_OUTLINE_ALPHA = 0.80f
    const val MIN_BEVEL_PX = 4.5f

    // Light preset: crisp cool-sapphire optical outer edge + refined 135-deg crystal catchlight,
    // luminous top crown, sky-crystal bottom caustic, and subtle cyan/warm-amber edge dispersion.
    val LIGHT_PRESET = LiquidGlassPreset(
        rimR = 1.000f,
        rimG = 1.000f,
        rimB = 1.000f,
        causticR = 0.940f,
        causticG = 0.975f,
        causticB = 1.000f,
        rimShine = 0.68f,
        topSheen = 0.28f,
        caustic = 0.22f,
        outlineAlpha = 0.20f,
        bevelRatio = DEFAULT_BEVEL_RATIO,
        contourR = 0.085f,
        contourG = 0.165f,
        contourB = 0.285f,
        dispersionCoolR = 0.460f,
        dispersionCoolG = 0.780f,
        dispersionCoolB = 1.000f,
        dispersionWarmR = 1.000f,
        dispersionWarmG = 0.800f,
        dispersionWarmB = 0.640f,
        dispersion = 0.18f,
    )

    // Dark preset: restrained smoked-obsidian optical rim with delicate ice-crystal catchlight
    // and subtle azure/violet bevel dispersion (no chalky bright white border on dark surfaces).
    val DARK_PRESET = LiquidGlassPreset(
        rimR = 0.910f,
        rimG = 0.955f,
        rimB = 1.000f,
        causticR = 0.480f,
        causticG = 0.770f,
        causticB = 1.000f,
        rimShine = 0.34f,
        topSheen = 0.12f,
        caustic = 0.11f,
        outlineAlpha = 0.20f,
        bevelRatio = DEFAULT_BEVEL_RATIO,
        contourR = 0.010f,
        contourG = 0.025f,
        contourB = 0.055f,
        dispersionCoolR = 0.400f,
        dispersionCoolG = 0.820f,
        dispersionCoolB = 1.000f,
        dispersionWarmR = 0.760f,
        dispersionWarmG = 0.660f,
        dispersionWarmB = 1.000f,
        dispersion = 0.10f,
    )

    /**
     * 120Hz hardware AGSL optical specular-rim overlay shader used by `Paint.shader` on the
     * non-interactive overlay layer over floating WebView chrome regions. Keeps the capsule interior
     * completely transparent via an early-return before the 4-tap SDF gradient so WebView text/icons
     * stay tack-sharp and interior pixels incur minimal GPU ALU.
     */
    val OVERLAY_SPECULAR_AGSL: String = """
        uniform float4 uBounds;
        uniform float uRadiusPx;
        uniform float uBezelPx;
        uniform float uDensity;
        uniform float3 uRimColor;
        uniform float3 uCausticColor;
        uniform float3 uContourColor;
        uniform float3 uDispersionCool;
        uniform float3 uDispersionWarm;
        uniform float uRimShine;
        uniform float uTopSheen;
        uniform float uCaustic;
        uniform float uDispersion;
        uniform float uOutlineAlpha;

        float safePow(float x, float y) {
            return x > 1e-4 ? pow(x, y) : 0.0;
        }

        float2 safeNormalize(float2 v) {
            float len = length(v);
            return len > 1e-4 ? (v / len) : float2(0.0, -1.0);
        }

        float sdRoundRect(float2 p, float2 halfSize, float r) {
            float2 q = abs(p) - halfSize + r;
            return length(max(q, float2(0.0))) + min(max(q.x, q.y), 0.0) - r;
        }

        half4 main(float2 fragCoord) {
            float2 rectMin = uBounds.xy;
            float2 rectMax = uBounds.zw;
            float2 size = max(rectMax - rectMin, float2(1.0));
            float2 center = 0.5 * (rectMin + rectMax);
            float2 halfSize = 0.5 * size;
            float minHalf = max(min(halfSize.x, halfSize.y), 1.0);
            float radius = clamp(uRadiusPx, 0.0, minHalf);

            float2 local = fragCoord - center;
            float dist = sdRoundRect(local, halfSize, radius);
            if (dist > 0.75) {
                return half4(0.0);
            }

            float bevelPx = clamp(uBezelPx, 1.0, minHalf);
            float contourWidth = max(0.85, 0.72 * uDensity);
            // Max possible rimWidthPx occurs at toLight = sqrt(2): sqrt(sqrt(2)) < 1.20.
            float maxRimWidthPx = max(0.85, 0.90 * uDensity) * 1.20;
            float activeBandPx = max(bezelPx, max(maxRimWidthPx, contourWidth)) + 1.0;
            // Early-return for flat transparent interior pixels (~70% fragment ALU savings).
            if (dist < -activeBandPx) {
                return half4(0.0);
            }

            // Exact analytic sdRoundRect outward normal (saves 4x finite-difference SDF taps per pixel).
            float2 q = abs(local) - halfSize + radius;
            float2 signLocal = float2(local.x < 0.0 ? -1.0 : 1.0, local.y < 0.0 ? -1.0 : 1.0);
            float2 dir = safeNormalize(signLocal * (max(q.x, q.y) > 0.0 ? max(q, float2(0.0)) : (q.x > q.y ? float2(1.0, 0.0) : float2(0.0, 1.0))));

            float x = clamp(-dist / bevelPx, 0.0, 1.0);
            float domeHeight = sqrt(max(0.0, (2.0 - x) * x));
            float bevelSlope = (1.0 - x) * (1.0 - x);

            // Keep flat interior clear; concentrate luminous optical sculpting in the outer convex bevel.
            float fresnel = safePow(1.0 - domeHeight, 2.6) * clamp(uRimShine, 0.0, 1.0) * 0.28;

            float ny = clamp(local.y / max(halfSize.y, 1.0), -1.0, 1.0);
            float topUp = clamp(-dir.y, 0.0, 1.0);
            float topMask = (1.0 - smoothstep(-0.95, 0.05, ny)) * (1.0 - smoothstep(0.0, 0.72, x));
            float topCrown = topUp * (1.0 - smoothstep(0.0, max(1.5, 1.85 * uDensity), -dist));
            float sheenAlpha = clamp(uTopSheen, 0.0, 0.55) * clamp(topMask * 0.52 + topCrown * 0.44, 0.0, 1.0);

            float down = clamp(dir.y, 0.0, 1.0);
            float bevelBand = 1.0 - smoothstep(0.0, 0.82, x);
            float causticAlpha = down * bevelBand * clamp(uCaustic, 0.0, 0.48) * 0.72;

            float diag = dir.x + dir.y;
            float toLight = abs(diag);
            float echoScale = mix(1.0, 0.82, smoothstep(-0.15, 0.15, diag));
            float rimWidthPx = max(0.85, 0.90 * uDensity) * sqrt(max(1.0, toLight));
            float along = clamp(-dist / rimWidthPx, 0.0, 1.0);
            float baseRimAlpha = clamp(uRimShine, 0.0, 1.0)
                * echoScale
                * safePow(min(1.0, toLight), 1.35)
                * (1.0 - safePow(along, 1.45));

            // 135-degree dual-lobe specular glint (pow 4.5) driven by quadratic bevel slope.
            float ndotl = dot(dir, float2(-0.70710678, -0.70710678));
            float dualLobe = safePow(max(0.0, ndotl), 4.5) + safePow(max(0.0, -ndotl), 4.5) * 0.74;
            float specularGlint = dualLobe * bevelSlope * clamp(uRimShine, 0.0, 1.0) * 0.62;
            float rimAlpha = clamp(max(baseRimAlpha, specularGlint), 0.0, 1.0);

            // Subtle radial RGB chromatic prism dispersion inside the curved glass bevel collar.
            float dispR = smoothstep(0.00, 0.18, x) * (1.0 - smoothstep(0.18, 0.50, x));
            float dispG = smoothstep(0.04, 0.24, x) * (1.0 - smoothstep(0.24, 0.58, x));
            float dispB = smoothstep(0.08, 0.30, x) * (1.0 - smoothstep(0.30, 0.66, x));
            float cornerFocus = 0.45 + 0.55 * clamp(abs(dir.x * dir.y) * 2.4, 0.0, 1.0);
            float warmWeight = smoothstep(-0.45, 0.45, diag);
            float3 dispTint = mix(uDispersionCool, uDispersionWarm, warmWeight);
            float dispGain = cornerFocus * clamp(uDispersion, 0.0, 0.36) * 0.88;
            float dispAlpha = max(dispR, max(dispG, dispB)) * dispGain;
            float3 dispPremul = float3(dispR, dispG, dispB) * dispTint * dispGain;

            float contourAlpha = (1.0 - smoothstep(0.0, contourWidth, -dist))
                * clamp(uOutlineAlpha, 0.0, 0.80) * 0.80;

            // Exact Porter-Duff srcOver: refractive contour -> caustic -> RGB dispersion -> specular rim/crown.
            float lightAlpha = clamp(max(rimAlpha, fresnel + sheenAlpha), 0.0, 1.0);
            float3 premul = uContourColor * contourAlpha;
            float totalAlpha = contourAlpha;
            premul = uCausticColor * causticAlpha + premul * (1.0 - causticAlpha);
            totalAlpha = causticAlpha + totalAlpha * (1.0 - causticAlpha);
            premul = dispPremul + premul * (1.0 - dispAlpha);
            totalAlpha = dispAlpha + totalAlpha * (1.0 - dispAlpha);
            premul = uRimColor * lightAlpha + premul * (1.0 - lightAlpha);
            totalAlpha = lightAlpha + totalAlpha * (1.0 - lightAlpha);

            float mask = 1.0 - smoothstep(-0.75, 0.75, dist);
            float outAlpha = clamp(totalAlpha * mask, 0.0, 1.0);
            float3 outPremul = clamp(premul * mask, float3(0.0), float3(outAlpha));

            return half4(half3(outPremul), half(outAlpha));
        }
    """.trimIndent()

    fun presetFor(
        scheme: LiquidGlassScheme,
        role: LiquidGlassRegionRole = LiquidGlassRegionRole.NAV,
    ): LiquidGlassPreset {
        val base = when (scheme) {
            LiquidGlassScheme.LIGHT -> LIGHT_PRESET
            LiquidGlassScheme.DARK -> DARK_PRESET
        }
        return when (role) {
            LiquidGlassRegionRole.POPOVER, LiquidGlassRegionRole.SHEET -> base.copy(
                rimShine = base.rimShine * 0.86f,
                topSheen = base.topSheen * 0.82f,
                dispersion = base.dispersion * 0.75f,
            )
            LiquidGlassRegionRole.CARD -> base.copy(
                rimShine = base.rimShine * 0.45f,
                topSheen = base.topSheen * 0.45f,
                caustic = base.caustic * 0.45f,
                dispersion = base.dispersion * 0.45f,
                outlineAlpha = base.outlineAlpha * 0.45f,
            )
            LiquidGlassRegionRole.CONTROL -> base.copy(
                rimShine = (base.rimShine * 1.08f).coerceAtMost(MAX_RIM_SHINE),
                dispersion = (base.dispersion * 1.08f).coerceAtMost(MAX_DISPERSION),
            )
            LiquidGlassRegionRole.HEADER -> base.copy(
                topSheen = (base.topSheen * 1.08f).coerceAtMost(MAX_TOP_SHEEN),
                outlineAlpha = (base.outlineAlpha * 1.05f).coerceAtMost(MAX_OUTLINE_ALPHA),
            )
            LiquidGlassRegionRole.NAV,
            LiquidGlassRegionRole.COMPOSER -> base
        }
    }

    fun sanitizeFinite(value: Float?, fallback: Float, minValue: Float, maxValue: Float): Float {
        val clampedFallback = fallback.coerceIn(minValue, maxValue)
        if (value == null || !value.isFinite()) return clampedFallback
        return value.coerceIn(minValue, maxValue)
    }

    fun buildUniforms(
        scheme: LiquidGlassScheme,
        role: LiquidGlassRegionRole,
        bounds: PixelBounds,
        density: Float,
        overrides: LiquidGlassOverrides = LiquidGlassOverrides(),
    ): ClampedGlassUniforms {
        val preset = presetFor(scheme, role)
        val safeDensity = sanitizeFinite(density, 2f, MIN_DENSITY, MAX_DENSITY)

        val safeLeft = sanitizeFinite(bounds.left, 0f, -16384f, 32768f)
        val safeTop = sanitizeFinite(bounds.top, 0f, -16384f, 32768f)
        val safeWidth = sanitizeFinite(bounds.width, 1f, 1f, 16384f)
        val safeHeight = sanitizeFinite(bounds.height, 1f, 1f, 16384f)
        val safeRight = safeLeft + safeWidth
        val safeBottom = safeTop + safeHeight

        val minDim = min(safeWidth, safeHeight)
        val minHalf = max(minDim * 0.5f, 1f)
        val safeRadius = sanitizeFinite(bounds.radiusPx, minHalf, 0f, minHalf)
        val minBevel = min(MIN_BEVEL_PX, minHalf)
        val safeBezel = (minDim * preset.bevelRatio).coerceIn(minBevel, minHalf)

        val rimShine = sanitizeFinite(overrides.rimIntensity, preset.rimShine, MIN_RIM_SHINE, MAX_RIM_SHINE)
        val topSheen = sanitizeFinite(preset.topSheen, preset.topSheen, MIN_TOP_SHEEN, MAX_TOP_SHEEN)
        val caustic = sanitizeFinite(preset.caustic, preset.caustic, MIN_CAUSTIC, MAX_CAUSTIC)
        val dispersion = sanitizeFinite(preset.dispersion, preset.dispersion, MIN_DISPERSION, MAX_DISPERSION)
        val outlineAlpha = sanitizeFinite(preset.outlineAlpha, preset.outlineAlpha, MIN_OUTLINE_ALPHA, MAX_OUTLINE_ALPHA)

        return ClampedGlassUniforms(
            leftPx = safeLeft,
            topPx = safeTop,
            rightPx = safeRight,
            bottomPx = safeBottom,
            radiusPx = safeRadius,
            bezelPx = safeBezel,
            density = safeDensity,
            rimR = preset.rimR.coerceIn(0f, 1f),
            rimG = preset.rimG.coerceIn(0f, 1f),
            rimB = preset.rimB.coerceIn(0f, 1f),
            causticR = preset.causticR.coerceIn(0f, 1f),
            causticG = preset.causticG.coerceIn(0f, 1f),
            causticB = preset.causticB.coerceIn(0f, 1f),
            contourR = preset.contourR.coerceIn(0f, 1f),
            contourG = preset.contourG.coerceIn(0f, 1f),
            contourB = preset.contourB.coerceIn(0f, 1f),
            dispersionCoolR = preset.dispersionCoolR.coerceIn(0f, 1f),
            dispersionCoolG = preset.dispersionCoolG.coerceIn(0f, 1f),
            dispersionCoolB = preset.dispersionCoolB.coerceIn(0f, 1f),
            dispersionWarmR = preset.dispersionWarmR.coerceIn(0f, 1f),
            dispersionWarmG = preset.dispersionWarmG.coerceIn(0f, 1f),
            dispersionWarmB = preset.dispersionWarmB.coerceIn(0f, 1f),
            rimShine = rimShine,
            topSheen = topSheen,
            caustic = caustic,
            dispersion = dispersion,
            outlineAlpha = outlineAlpha,
        )
    }

    /**
     * Computes the conservative transparent interior rounded-rect that lies strictly inside
     * `-activeBandPx` (plus a 1.5px AA margin) so `Canvas.clipOutPath` can skip TBDR alpha-blend
     * writes across the flat interior of large glass capsules/sheets without clipping any bevel.
     */
    fun computeInteriorCutoutBounds(uniforms: ClampedGlassUniforms): InteriorCutoutBounds? {
        val contourWidth = max(0.85f, 0.72f * uniforms.density)
        val maxRimWidth = max(0.85f, 0.90f * uniforms.density) * 1.20f
        val activeBandPx = max(uniforms.bezelPx, max(maxRimWidth, contourWidth)) + 2.5f
        val innerLeft = uniforms.leftPx + activeBandPx
        val innerTop = uniforms.topPx + activeBandPx
        val innerRight = uniforms.rightPx - activeBandPx
        val innerBottom = uniforms.bottomPx - activeBandPx
        if (innerRight - innerLeft <= 2f || innerBottom - innerTop <= 2f) {
            return null
        }
        val innerRadius = max(0f, uniforms.radiusPx - activeBandPx)
        return InteriorCutoutBounds(
            leftPx = innerLeft,
            topPx = innerTop,
            rightPx = innerRight,
            bottomPx = innerBottom,
            radiusPx = innerRadius,
        )
    }

    /** Static AGSL source validation used by JVM unit tests to catch SkSL regressions early. */
    fun validateShaderSource(source: String): List<String> {
        val issues = mutableListOf<String>()
        if (source.contains("#version")) issues.add("AGSL forbids GLSL #version directives")
        if (source.contains("precision ")) issues.add("AGSL forbids GLSL precision qualifiers")
        if (source.contains("fwidth(")) issues.add("AGSL RuntimeShader does not support fwidth()")
        if (!source.contains("half4 main(float2")) issues.add("Missing AGSL entry point half4 main(float2 ...)")
        if (!source.contains("sdRoundRect(")) issues.add("Missing sdRoundRect geometry helper")
        if (source.contains("sdRoundRect(local + float2(")) {
            issues.add("Finite-difference SDF gradient regressed; use exact analytic gradient")
        }
        if (!source.contains("sqrt(max(0.0")) issues.add("Missing NaN-safe sqrt(max(0.0, ...)) guard")
        if (!source.contains("safePow(")) issues.add("Missing Adreno/Mali NaN-safe safePow helper")
        if (!source.contains("safeNormalize(")) issues.add("Missing zero-length safeNormalize helper")
        if (!source.contains("if (dist < -activeBandPx)")) {
            issues.add("Missing interior early-return guard to avoid wasted fragment ALU")
        }
        val smoothstepPattern = Regex("""smoothstep\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,""")
        for (match in smoothstepPattern.findAll(source)) {
            val edge0 = match.groupValues[1].toDoubleOrNull()
            val edge1 = match.groupValues[2].toDoubleOrNull()
            if (edge0 != null && edge1 != null && edge0 >= edge1) {
                issues.add("Reversed or degenerate smoothstep($edge0, $edge1, ...) is undefined in AGSL/SkSL")
            }
        }
        var braceBalance = 0
        var parenBalance = 0
        for (ch in source) {
            when (ch) {
                '{' -> braceBalance += 1
                '}' -> braceBalance -= 1
                '(' -> parenBalance += 1
                ')' -> parenBalance -= 1
            }
            if (braceBalance < 0) issues.add("Unbalanced closing brace in AGSL source")
            if (parenBalance < 0) issues.add("Unbalanced closing parenthesis in AGSL source")
        }
        if (braceBalance != 0) issues.add("Unclosed braces in AGSL source ($braceBalance)")
        if (parenBalance != 0) issues.add("Unclosed parentheses in AGSL source ($parenBalance)")
        return issues
    }

    @RequiresApi(Build.VERSION_CODES.TIRAMISU)
    fun createOverlaySpecularShader(uniforms: ClampedGlassUniforms): RuntimeShader {
        val shader = RuntimeShader(OVERLAY_SPECULAR_AGSL)
        updateOverlaySpecularShader(shader, uniforms)
        return shader
    }

    @RequiresApi(Build.VERSION_CODES.TIRAMISU)
    fun updateOverlaySpecularShader(shader: RuntimeShader, uniforms: ClampedGlassUniforms) {
        shader.setFloatUniform("uBounds", uniforms.leftPx, uniforms.topPx, uniforms.rightPx, uniforms.bottomPx)
        shader.setFloatUniform("uRadiusPx", uniforms.radiusPx)
        shader.setFloatUniform("uBezelPx", uniforms.bezelPx)
        shader.setFloatUniform("uDensity", uniforms.density)
        shader.setFloatUniform("uRimColor", uniforms.rimR, uniforms.rimG, uniforms.rimB)
        shader.setFloatUniform("uCausticColor", uniforms.causticR, uniforms.causticG, uniforms.causticB)
        shader.setFloatUniform("uContourColor", uniforms.contourR, uniforms.contourG, uniforms.contourB)
        shader.setFloatUniform("uDispersionCool", uniforms.dispersionCoolR, uniforms.dispersionCoolG, uniforms.dispersionCoolB)
        shader.setFloatUniform("uDispersionWarm", uniforms.dispersionWarmR, uniforms.dispersionWarmG, uniforms.dispersionWarmB)
        shader.setFloatUniform("uRimShine", uniforms.rimShine)
        shader.setFloatUniform("uTopSheen", uniforms.topSheen)
        shader.setFloatUniform("uCaustic", uniforms.caustic)
        shader.setFloatUniform("uDispersion", uniforms.dispersion)
        shader.setFloatUniform("uOutlineAlpha", uniforms.outlineAlpha)
    }
}
