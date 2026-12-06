package io.github.yachiyoclaw.glass

import android.graphics.RuntimeShader
import android.os.Build
import androidx.annotation.RequiresApi
import kotlin.math.max
import kotlin.math.min

/**
 * Calibrated Light/Dark optical specular-rim preset aligned with `qiyu-diary` Glisse optics
 * and Yachiyo Flow Glass.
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
    val rimShine: Float,
    val topSheen: Float,
    val caustic: Float,
    val outlineAlpha: Float,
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
 *   (`dist < -activeBandPx`), skipping the 4-tap finite-difference gradient and pow/smoothstep ALU
 *   for ~70% of interior fragment invocations
 * - Opposing 135-degree directional specular catchlight + subtle top dome sheen + bottom bounce
 * - Strict premultiplied alpha + Adreno/Mali NaN-safe guards (`safePow`, `safeNormalize`, `max(0.0, ...)`)
 */
object LiquidGlassAgslShaders {
    const val SHADER_VERSION = "agsl-specular-rim-v2"
    const val DEFAULT_BEVEL_RATIO = 0.22f

    // Strict uniform safety bounds so malformed JS/UI inputs can never trigger GPU NaN/black-screen crashes.
    const val MIN_RIM_SHINE = 0f
    const val MAX_RIM_SHINE = 1.0f
    const val MIN_TOP_SHEEN = 0f
    const val MAX_TOP_SHEEN = 0.40f
    const val MIN_CAUSTIC = 0f
    const val MAX_CAUSTIC = 0.40f
    const val MIN_DENSITY = 0.75f
    const val MAX_DENSITY = 5.0f
    const val MIN_OUTLINE_ALPHA = 0f
    const val MAX_OUTLINE_ALPHA = 0.80f
    const val MIN_BEVEL_PX = 4.0f

    // Light preset: delicate luminous white 135-deg catchlight with subtle warm bottom caustic.
    val LIGHT_PRESET = LiquidGlassPreset(
        rimR = 1.000f,
        rimG = 1.000f,
        rimB = 1.000f,
        causticR = 1.000f,
        causticG = 0.960f,
        causticB = 0.910f,
        rimShine = 0.72f,
        topSheen = 0.14f,
        caustic = 0.12f,
        outlineAlpha = 0.08f,
        bevelRatio = DEFAULT_BEVEL_RATIO,
    )

    // Dark preset: lifted cool crystal specular rim over dark smoked glass (never muddy black).
    val DARK_PRESET = LiquidGlassPreset(
        rimR = 0.880f,
        rimG = 0.930f,
        rimB = 1.000f,
        causticR = 0.550f,
        causticG = 0.760f,
        causticB = 1.000f,
        rimShine = 0.34f,
        topSheen = 0.09f,
        caustic = 0.09f,
        outlineAlpha = 0.36f,
        bevelRatio = DEFAULT_BEVEL_RATIO,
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
        uniform float uRimShine;
        uniform float uTopSheen;
        uniform float uCaustic;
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
            float contourWidth = max(0.75, 0.5 * uDensity);
            // Max possible rimWidthPx occurs at toLight = sqrt(2): sqrt(sqrt(2)) < 1.20.
            float maxRimWidthPx = max(1.0, 1.22 * uDensity) * 1.20;
            float activeBandPx = max(bezelPx, max(maxRimWidthPx, contourWidth)) + 1.0;
            // Early-return for flat transparent interior pixels (~70% fragment ALU savings).
            if (dist < -activeBandPx) {
                return half4(0.0);
            }

            float eps = max(0.75 * uDensity, 0.75);
            float2 grad = float2(
                sdRoundRect(local + float2(eps, 0.0), halfSize, radius) -
                sdRoundRect(local - float2(eps, 0.0), halfSize, radius),
                sdRoundRect(local + float2(0.0, eps), halfSize, radius) -
                sdRoundRect(local - float2(0.0, eps), halfSize, radius)
            );
            float2 dir = safeNormalize(grad);

            float x = clamp(-dist / bevelPx, 0.0, 1.0);
            float domeHeight = sqrt(max(0.0, (2.0 - x) * x));

            // Keep flat interior clear; concentrate luminous optical sculpting in the outer-22% bevel.
            float fresnel = safePow(1.0 - domeHeight, 3.0) * clamp(uRimShine, 0.0, 1.0) * 0.22;

            float ny = clamp(local.y / max(halfSize.y, 1.0), -1.0, 1.0);
            float topMask = (1.0 - smoothstep(-0.95, -0.10, ny)) * (1.0 - smoothstep(0.0, 0.75, x));
            float sheenAlpha = clamp(uTopSheen, 0.0, 0.40) * topMask * 0.45;

            float down = clamp(dir.y, 0.0, 1.0);
            float bevelBand = 1.0 - smoothstep(0.0, 0.80, x);
            float causticAlpha = down * bevelBand * clamp(uCaustic, 0.0, 0.40) * 0.65;

            float diag = dir.x + dir.y;
            float toLight = abs(diag);
            float echoScale = mix(1.0, 0.78, smoothstep(-0.15, 0.15, diag));
            float rimWidthPx = max(1.0, 1.22 * uDensity) * sqrt(max(1.0, toLight));
            float along = clamp(-dist / rimWidthPx, 0.0, 1.0);
            float rimAlpha = clamp(uRimShine, 0.0, 1.0)
                * echoScale
                * safePow(min(1.0, toLight), 1.5)
                * (1.0 - safePow(along, 1.5));

            float contourAlpha = (1.0 - smoothstep(0.0, contourWidth, -dist))
                * clamp(uOutlineAlpha, 0.0, 0.80) * 0.65;

            // Exact Porter-Duff srcOver: dark hairline contour -> caustic bounce -> Fresnel/sheen/135-deg rim.
            float lightAlpha = clamp(max(rimAlpha, fresnel + sheenAlpha), 0.0, 1.0);
            float3 premul = float3(0.0);
            float totalAlpha = contourAlpha;
            premul = uCausticColor * causticAlpha + premul * (1.0 - causticAlpha);
            totalAlpha = causticAlpha + totalAlpha * (1.0 - causticAlpha);
            premul = uRimColor * lightAlpha + premul * (1.0 - lightAlpha);
            totalAlpha = lightAlpha + totalAlpha * (1.0 - lightAlpha);

            float mask = 1.0 - smoothstep(-0.5, 0.5, dist);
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
                rimShine = base.rimShine * 0.85f,
                topSheen = base.topSheen * 0.80f,
            )
            LiquidGlassRegionRole.CONTROL -> base.copy(
                rimShine = (base.rimShine * 1.05f).coerceAtMost(MAX_RIM_SHINE),
            )
            LiquidGlassRegionRole.NAV,
            LiquidGlassRegionRole.HEADER,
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
            rimShine = rimShine,
            topSheen = topSheen,
            caustic = caustic,
            outlineAlpha = outlineAlpha,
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
        shader.setFloatUniform("uRimShine", uniforms.rimShine)
        shader.setFloatUniform("uTopSheen", uniforms.topSheen)
        shader.setFloatUniform("uCaustic", uniforms.caustic)
        shader.setFloatUniform("uOutlineAlpha", uniforms.outlineAlpha)
    }
}
