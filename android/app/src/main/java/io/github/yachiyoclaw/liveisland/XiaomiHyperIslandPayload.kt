package io.github.yachiyoclaw.liveisland

import android.content.Context
import android.graphics.drawable.Icon
import android.net.Uri
import android.os.Bundle
import io.github.yachiyoclaw.R

/**
 * Authentic Xiaomi HyperOS 2/3 Super Island & Focus Notification payload builder.
 *
 * Aligns strictly to mutually-exclusive HyperOS `param_v2` / `param_island` templates:
 * - `bigIslandArea` pairs `imageTextInfoLeft` (`pic` + `picDark`) with EITHER
 *   `progressTextInfo` (when determinate progress exists) OR `textInfo` (status-only) — never mixed.
 * - `baseInfo` uses `type: 1` with dual-tone `picInfo` (`ic_yachiyo_island_light` / `ic_yachiyo_island_dark`)
 *   so light focus cards never render an invisible white-on-white icon.
 * - Pure-JVM JSON serializer with zero Android `org.json` runtime dependency.
 */
object XiaomiHyperIslandPayload {
    const val EXTRA_FOCUS_PARAM = "miui.focus.param"
    const val EXTRA_FOCUS_PICS = "miui.focus.pics"
    const val EXTRA_FOCUS_ENABLE_FLOAT = "miui.focus.enableFloat"
    const val PIC_KEY_APP = "miui.focus.pic_app"
    const val PIC_KEY_APP_DARK = "miui.focus.pic_app_dark"
    const val BUSINESS_ID = "yachiyo_ai"
    const val MAX_SHORT_TEXT_CHARS = 7
    const val DEFAULT_ACCENT_COLOR = "#007AFF"
    private const val DEFAULT_TITLE_COLOR_LIGHT = "#17202C"
    private const val DEFAULT_TITLE_COLOR_DARK = "#F4F6FA"
    private const val DEFAULT_CONTENT_COLOR_LIGHT = "#5D6876"
    private const val DEFAULT_CONTENT_COLOR_DARK = "#B8C2D0"
    private const val DEFAULT_PROGRESS_UNREACH_COLOR = "#33FFFFFF"
    private const val FOCUS_AUTHORITY_URI = "content://miui.statusbar.notification.public"
    private const val FOCUS_CALL_METHOD = "canShowFocus"
    private const val FOCUS_RESULT_KEY = "canShowFocus"

    data class FocusPayloadInput(
        val title: String,
        val content: String,
        val shortText: String,
        val ticker: String = "",
        val aodTitle: String = "",
        val business: String = BUSINESS_ID,
        val progress: Int? = null,
        val indeterminate: Boolean = false,
        val accentColor: String = DEFAULT_ACCENT_COLOR,
        val enableFloat: Boolean = false,
        val islandFirstFloat: Boolean = false,
        val updatable: Boolean = true,
        val picKey: String = PIC_KEY_APP,
        val picDarkKey: String = PIC_KEY_APP_DARK,
    )

    /**
     * Pure-JVM JSON serialization for `miui.focus.param` (`param_v2` + `param_island`).
     */
    @JvmStatic
    fun buildFocusParamJson(input: FocusPayloadInput): String {
        val safeTitle = sanitizeText(input.title, maxChars = 64, fallback = "Yachiyo Claw")
        val safeContent = sanitizeText(input.content, maxChars = 120, fallback = safeTitle)
        val clampedProgress = if (!input.indeterminate && input.progress != null) {
            clampProgress(input.progress)
        } else {
            null
        }
        val safeShortText = clampShortText(
            raw = input.shortText.ifBlank {
                if (clampedProgress != null) "$clampedProgress%" else safeTitle
            },
            maxChars = MAX_SHORT_TEXT_CHARS,
        )
        val safeTicker = sanitizeText(
            input.ticker.ifBlank { "$safeTitle · $safeShortText" },
            maxChars = 80,
            fallback = safeTitle,
        )
        val safeAodTitle = sanitizeText(
            input.aodTitle.ifBlank { safeShortText },
            maxChars = 24,
            fallback = safeShortText,
        )
        val safeBusiness = sanitizeBusinessId(input.business)
        val safePicLightKey = sanitizeText(input.picKey, maxChars = 48, fallback = PIC_KEY_APP)
        val safePicDarkKey = sanitizeText(input.picDarkKey, maxChars = 48, fallback = PIC_KEY_APP_DARK)
        val accent = normalizeHexColor(input.accentColor, DEFAULT_ACCENT_COLOR)
        val effectiveEnableFloat = input.enableFloat && input.updatable
        val effectiveIslandFirstFloat = input.islandFirstFloat && input.updatable

        val sb = StringBuilder(720)
        sb.append('{')
        appendFieldName(sb, "param_v2")
        sb.append('{')
        appendIntField(sb, "protocol", 1)
        sb.append(',')
        appendStringField(sb, "business", safeBusiness)
        sb.append(',')
        appendStringField(sb, "ticker", safeTicker)
        sb.append(',')
        appendStringField(sb, "tickerPic", safePicDarkKey)
        sb.append(',')
        appendBooleanField(sb, "updatable", input.updatable)
        sb.append(',')
        appendBooleanField(sb, "enableFloat", effectiveEnableFloat)
        sb.append(',')
        appendBooleanField(sb, "islandFirstFloat", effectiveIslandFirstFloat)
        sb.append(',')
        appendStringField(sb, "aodTitle", safeAodTitle)
        sb.append(',')
        appendStringField(sb, "aodPic", safePicDarkKey)
        sb.append(',')

        // baseInfo (type: 1 standard card with dual-tone picInfo)
        appendFieldName(sb, "baseInfo")
        sb.append('{')
        appendIntField(sb, "type", 1)
        sb.append(',')
        appendStringField(sb, "title", safeTitle)
        sb.append(',')
        appendStringField(sb, "content", safeContent)
        sb.append(',')
        appendFieldName(sb, "picInfo")
        sb.append('{')
        appendIntField(sb, "type", 1)
        sb.append(',')
        appendStringField(sb, "pic", safePicLightKey)
        sb.append(',')
        appendStringField(sb, "picDark", safePicDarkKey)
        sb.append('}')
        sb.append(',')
        appendStringField(sb, "colorTitle", DEFAULT_TITLE_COLOR_LIGHT)
        sb.append(',')
        appendStringField(sb, "colorTitleDark", DEFAULT_TITLE_COLOR_DARK)
        sb.append(',')
        appendStringField(sb, "colorContent", DEFAULT_CONTENT_COLOR_LIGHT)
        sb.append(',')
        appendStringField(sb, "colorContentDark", DEFAULT_CONTENT_COLOR_DARK)
        sb.append('}')

        // Optional top-level progressInfo for determinate focus cards
        if (clampedProgress != null) {
            sb.append(',')
            appendFieldName(sb, "progressInfo")
            sb.append('{')
            appendIntField(sb, "progress", clampedProgress)
            sb.append(',')
            appendStringField(sb, "colorProgress", accent)
            sb.append(',')
            appendBooleanField(sb, "isCCW", false)
            sb.append('}')
        }

        // param_island (strict mutually-exclusive HyperOS 2/3 Super Island templates)
        sb.append(',')
        appendFieldName(sb, "param_island")
        sb.append('{')
        appendIntField(sb, "islandProperty", 1)
        sb.append(',')
        appendStringField(sb, "highlightColor", accent)
        sb.append(',')

        // bigIslandArea: left imageTextInfoLeft + mutually-exclusive right progressTextInfo OR textInfo
        appendFieldName(sb, "bigIslandArea")
        sb.append('{')
        appendFieldName(sb, "imageTextInfoLeft")
        sb.append('{')
        appendIntField(sb, "type", 1)
        sb.append(',')
        appendFieldName(sb, "picInfo")
        sb.append('{')
        appendIntField(sb, "type", 1)
        sb.append(',')
        appendStringField(sb, "pic", safePicLightKey)
        sb.append(',')
        appendStringField(sb, "picDark", safePicDarkKey)
        sb.append('}')
        sb.append(',')
        appendFieldName(sb, "textInfo")
        sb.append('{')
        appendStringField(sb, "title", sanitizeText(safeTitle, maxChars = 18, fallback = "Yachiyo"))
        sb.append(',')
        appendBooleanField(sb, "narrowFont", false)
        sb.append('}')
        sb.append('}')
        sb.append(',')

        if (clampedProgress != null) {
            appendFieldName(sb, "progressTextInfo")
            sb.append('{')
            appendFieldName(sb, "progressInfo")
            sb.append('{')
            appendIntField(sb, "progress", clampedProgress)
            sb.append(',')
            appendStringField(sb, "colorReach", accent)
            sb.append(',')
            appendStringField(sb, "colorUnReach", DEFAULT_PROGRESS_UNREACH_COLOR)
            sb.append(',')
            appendBooleanField(sb, "isCCW", false)
            sb.append('}')
            sb.append(',')
            appendFieldName(sb, "textInfo")
            sb.append('{')
            appendStringField(sb, "title", safeShortText)
            sb.append(',')
            appendBooleanField(sb, "showHighlightColor", true)
            sb.append('}')
            sb.append('}')
        } else {
            appendFieldName(sb, "textInfo")
            sb.append('{')
            appendStringField(sb, "title", safeShortText)
            sb.append(',')
            appendBooleanField(sb, "showHighlightColor", true)
            sb.append('}')
        }
        sb.append('}')

        // smallIslandArea: dark-pill visible icon + compact short text
        sb.append(',')
        appendFieldName(sb, "smallIslandArea")
        sb.append('{')
        appendFieldName(sb, "picInfo")
        sb.append('{')
        appendIntField(sb, "type", 1)
        sb.append(',')
        appendStringField(sb, "pic", safePicDarkKey)
        sb.append(',')
        appendStringField(sb, "picDark", safePicDarkKey)
        sb.append('}')
        sb.append(',')
        appendFieldName(sb, "textInfo")
        sb.append('{')
        appendStringField(sb, "title", safeShortText)
        sb.append(',')
        appendBooleanField(sb, "showHighlightColor", true)
        sb.append('}')
        sb.append('}')

        sb.append('}') // param_island
        sb.append('}') // param_v2
        sb.append('}') // root
        return sb.toString()
    }

    /**
     * Safely queries Xiaomi HyperOS Focus Notification permission via ContentProvider.
     * Returns `null` on non-Xiaomi devices, older MIUI versions, or restricted ROMs.
     */
    @JvmStatic
    fun queryCanShowFocus(context: Context): Boolean? {
        return try {
            val uri = Uri.parse(FOCUS_AUTHORITY_URI)
            val args = Bundle(1).apply {
                putString("package", context.packageName)
            }
            val result = context.contentResolver.call(uri, FOCUS_CALL_METHOD, null, args)
            if (result != null && result.containsKey(FOCUS_RESULT_KEY)) {
                result.getBoolean(FOCUS_RESULT_KEY, false)
            } else {
                null
            }
        } catch (_: Throwable) {
            null
        }
    }

    /**
     * Builds the compact dual-tone `miui.focus.pics` Bundle using lightweight vector drawables
     * (`ic_yachiyo_island_light` for light Focus Cards and `ic_yachiyo_island_dark` for dark islands),
     * staying far below Xiaomi's 100 KB Binder payload limit.
     */
    @JvmStatic
    fun buildFocusPicsBundle(context: Context): Bundle? {
        return try {
            val lightRes = resolveLightIslandIconRes(context)
            val darkRes = resolveDarkIslandIconRes(context)
            if (lightRes == 0 && darkRes == 0) return null
            Bundle(2).apply {
                if (lightRes != 0) {
                    putParcelable(PIC_KEY_APP, Icon.createWithResource(context, lightRes))
                }
                if (darkRes != 0) {
                    putParcelable(PIC_KEY_APP_DARK, Icon.createWithResource(context, darkRes))
                }
            }
        } catch (_: Throwable) {
            null
        }
    }

    @JvmStatic
    fun resolveStatusBarSmallIconRes(context: Context): Int {
        val monochrome = R.drawable.ic_launcher_monochrome
        if (monochrome != 0) return monochrome
        return context.applicationInfo?.icon ?: android.R.drawable.stat_notify_sync
    }

    @JvmStatic
    fun resolveLightIslandIconRes(context: Context): Int {
        val light = R.drawable.ic_yachiyo_island_light
        if (light != 0) return light
        return resolveStatusBarSmallIconRes(context)
    }

    @JvmStatic
    fun resolveDarkIslandIconRes(context: Context): Int {
        val dark = R.drawable.ic_yachiyo_island_dark
        if (dark != 0) return dark
        return resolveStatusBarSmallIconRes(context)
    }

    /**
     * Clamps pill text to [maxChars] Unicode code points so surrogate pairs are never split
     * and status-bar capsules stay crisp on Xiaomi Super Island & Android 16 Live Updates.
     */
    @JvmStatic
    fun clampShortText(raw: String?, maxChars: Int = MAX_SHORT_TEXT_CHARS): String {
        val cleaned = collapseWhitespace(raw)
        if (cleaned.isEmpty()) return "Yachiyo".take(maxChars.coerceAtLeast(1))
        val limit = maxChars.coerceAtLeast(1)
        val codePointCount = cleaned.codePointCount(0, cleaned.length)
        if (codePointCount <= limit) return cleaned
        val endIndex = cleaned.offsetByCodePoints(0, limit)
        return cleaned.substring(0, endIndex)
    }

    @JvmStatic
    fun clampProgress(progress: Int): Int = progress.coerceIn(0, 100)

    @JvmStatic
    fun normalizeHexColor(raw: String?, fallback: String = DEFAULT_ACCENT_COLOR): String {
        val trimmed = raw?.trim() ?: ""
        if (trimmed.isEmpty()) return fallback
        val normalized = if (trimmed.startsWith("#")) trimmed else "#$trimmed"
        val hex = normalized.substring(1)
        val validLength = hex.length == 6 || hex.length == 8
        if (!validLength) return fallback
        for (ch in hex) {
            val isHex = (ch in '0'..'9') || (ch in 'a'..'f') || (ch in 'A'..'F')
            if (!isHex) return fallback
        }
        return "#${hex.uppercase()}"
    }

    @JvmStatic
    fun parseArgbColor(rawHex: String?, fallbackArgb: Int = 0xFF007AFF.toInt()): Int {
        val normalized = normalizeHexColor(rawHex, "")
        if (normalized.isEmpty()) return fallbackArgb
        val hex = normalized.substring(1)
        return try {
            val parsed = hex.toLong(16)
            if (hex.length == 6) {
                (0xFF000000L or parsed).toInt()
            } else {
                parsed.toInt()
            }
        } catch (_: Throwable) {
            fallbackArgb
        }
    }

    internal fun sanitizeText(raw: String?, maxChars: Int, fallback: String): String {
        val cleaned = collapseWhitespace(raw)
        if (cleaned.isEmpty()) return fallback
        val limit = maxChars.coerceAtLeast(1)
        val count = cleaned.codePointCount(0, cleaned.length)
        if (count <= limit) return cleaned
        return cleaned.substring(0, cleaned.offsetByCodePoints(0, limit))
    }

    private fun sanitizeBusinessId(raw: String?): String {
        val trimmed = raw?.trim() ?: ""
        if (trimmed.isEmpty()) return BUSINESS_ID
        val sb = StringBuilder(trimmed.length.coerceAtMost(32))
        for (ch in trimmed) {
            if (sb.length >= 32) break
            if (ch in 'a'..'z' || ch in 'A'..'Z' || ch in '0'..'9' || ch == '_' || ch == '-') {
                sb.append(ch)
            }
        }
        return if (sb.isEmpty()) BUSINESS_ID else sb.toString()
    }

    private fun collapseWhitespace(raw: String?): String {
        if (raw.isNullOrEmpty()) return ""
        val sb = StringBuilder(raw.length)
        var lastWasSpace = true
        for (ch in raw) {
            val isControl = ch.code < 0x20 || ch.code == 0x7F
            if (ch.isWhitespace() || isControl) {
                if (!lastWasSpace) {
                    sb.append(' ')
                    lastWasSpace = true
                }
            } else {
                sb.append(ch)
                lastWasSpace = false
            }
        }
        if (sb.isNotEmpty() && sb[sb.length - 1] == ' ') {
            sb.setLength(sb.length - 1)
        }
        return sb.toString()
    }

    private fun appendFieldName(sb: StringBuilder, name: String) {
        appendJsonString(sb, name)
        sb.append(':')
    }

    private fun appendStringField(sb: StringBuilder, name: String, value: String) {
        appendFieldName(sb, name)
        appendJsonString(sb, value)
    }

    private fun appendIntField(sb: StringBuilder, name: String, value: Int) {
        appendFieldName(sb, name)
        sb.append(value)
    }

    private fun appendBooleanField(sb: StringBuilder, name: String, value: Boolean) {
        appendFieldName(sb, name)
        sb.append(if (value) "true" else "false")
    }

    internal fun appendJsonString(sb: StringBuilder, value: String) {
        sb.append('"')
        for (ch in value) {
            when (ch) {
                '"' -> sb.append("\\\"")
                '\\' -> sb.append("\\\\")
                '\b' -> sb.append("\\b")
                '\u000C' -> sb.append("\\f")
                '\n' -> sb.append("\\n")
                '\r' -> sb.append("\\r")
                '\t' -> sb.append("\\t")
                else -> {
                    if (ch.code < 0x20) {
                        sb.append("\\u")
                        val hex = ch.code.toString(16).padStart(4, '0')
                        sb.append(hex)
                    } else {
                        sb.append(ch)
                    }
                }
            }
        }
        sb.append('"')
    }
}
