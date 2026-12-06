package io.github.yachiyoclaw.liveisland

import android.app.Notification
import android.app.PendingIntent
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.graphics.drawable.Icon
import android.net.Uri
import android.os.Bundle
import androidx.core.content.ContextCompat
import io.github.yachiyoclaw.R

/**
 * Authentic Xiaomi HyperOS 2/3 Super Island & Focus Notification payload builder + Yachiyo portrait
 * app-icon renderer.
 *
 * - Pre-renders crisp circular Bitmaps directly from the real Yachiyo app launcher icon
 *   (`R.mipmap.ic_launcher_foreground` / `R.mipmap.ic_launcher_round`) for `miui.focus.pics`
 *   (80x80 px, well below Xiaomi's 100 KB Binder limit and immune to cross-process VectorDrawable
 *   rasterization bugs) and notification `setLargeIcon` (96x96 px).
 * - Aligns strictly to mutually-exclusive HyperOS `param_v2` / `param_island` templates:
 *   `bigIslandArea` pairs `imageTextInfoLeft` (`pic` + `picDark`) with EITHER `progressTextInfo`
 *   OR `textInfo` (never mixed), omits redundant `isCCW` on top-level `progressInfo`, and clamps
 *   small-island Chinese pills to <= 4 CJK characters so narrow punch-hole islands never truncate.
 * - Pure-JVM JSON serializer with zero Android `org.json` runtime dependency.
 */
object XiaomiHyperIslandPayload {
    const val EXTRA_FOCUS_PARAM = "miui.focus.param"
    const val EXTRA_FOCUS_PICS = "miui.focus.pics"
    const val EXTRA_FOCUS_ACTIONS = "miui.focus.actions"
    const val EXTRA_FOCUS_ENABLE_FLOAT = "miui.focus.enableFloat"
    const val PIC_KEY_APP = "miui.focus.pic_app"
    const val PIC_KEY_APP_DARK = "miui.focus.pic_app_dark"
    const val ACTION_KEY_PRIMARY = "miui.focus.action_primary"
    const val BUSINESS_ID = "yachiyo_ai"
    const val MAX_SHORT_TEXT_CHARS = 7
    const val MAX_SMALL_ISLAND_CJK_CHARS = 4
    const val MAX_SMALL_ISLAND_ASCII_CHARS = 6
    const val DEFAULT_ACCENT_COLOR = "#007AFF"
    private const val ISLAND_ICON_SIZE_PX = 80
    private const val LARGE_ICON_SIZE_PX = 96
    private const val DEFAULT_TITLE_COLOR_LIGHT = "#17202C"
    private const val DEFAULT_TITLE_COLOR_DARK = "#F4F6FA"
    private const val DEFAULT_CONTENT_COLOR_LIGHT = "#5D6876"
    private const val DEFAULT_CONTENT_COLOR_DARK = "#B8C2D0"
    private const val DEFAULT_PROGRESS_UNREACH_COLOR = "#33FFFFFF"
    private const val LIGHT_ICON_BG_ARGB = 0xFFF8FAFC.toInt()
    private const val DARK_ICON_BG_ARGB = 0xFF1B2230.toInt()
    private const val LIGHT_ICON_RING_ARGB = 0x1F17202C
    private const val DARK_ICON_RING_ARGB = 0x33FFFFFF
    private const val FOCUS_AUTHORITY_URI = "content://miui.statusbar.notification.public"
    private const val FOCUS_CALL_METHOD = "canShowFocus"
    private const val FOCUS_RESULT_KEY = "canShowFocus"

    @Volatile
    private var cachedLightIslandBitmap: Bitmap? = null

    @Volatile
    private var cachedDarkIslandBitmap: Bitmap? = null

    @Volatile
    private var cachedLargeNotificationBitmap: Bitmap? = null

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
        val actionTitle: String? = null,
        val actionKey: String = ACTION_KEY_PRIMARY,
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
        val rawShortCandidate = input.shortText.ifBlank {
            if (clampedProgress != null) "$clampedProgress%" else safeTitle
        }
        val safeShortText = clampShortText(raw = rawShortCandidate, maxChars = MAX_SHORT_TEXT_CHARS)
        val safeSmallIslandText = clampSmallIslandText(rawShortCandidate)
        val safeTicker = sanitizeText(
            input.ticker.ifBlank { "$safeTitle · $safeSmallIslandText" },
            maxChars = 80,
            fallback = safeTitle,
        )
        val safeAodTitle = sanitizeText(
            input.aodTitle.ifBlank { safeSmallIslandText },
            maxChars = 24,
            fallback = safeSmallIslandText,
        )
        val safeBusiness = sanitizeBusinessId(input.business)
        val safePicLightKey = sanitizeText(input.picKey, maxChars = 48, fallback = PIC_KEY_APP)
        val safePicDarkKey = sanitizeText(input.picDarkKey, maxChars = 48, fallback = PIC_KEY_APP_DARK)
        val safeActionTitle = sanitizeText(input.actionTitle, maxChars = 16, fallback = "")
        val safeActionKey = sanitizeText(input.actionKey, maxChars = 48, fallback = ACTION_KEY_PRIMARY)
        val accent = normalizeHexColor(input.accentColor, DEFAULT_ACCENT_COLOR)
        val effectiveEnableFloat = input.enableFloat && input.updatable
        val effectiveIslandFirstFloat = input.islandFirstFloat && input.updatable

        val sb = StringBuilder(768)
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

        // baseInfo (type: 1 standard card with Yachiyo portrait light/dark picInfo)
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

        // Optional top-level progressInfo for determinate focus cards (no redundant isCCW)
        if (clampedProgress != null) {
            sb.append(',')
            appendFieldName(sb, "progressInfo")
            sb.append('{')
            appendIntField(sb, "progress", clampedProgress)
            sb.append(',')
            appendStringField(sb, "colorProgress", accent)
            sb.append('}')
        }

        // Optional HyperOS Focus Card text-capsule action button (type=2; paired with Notification.Action in miui.focus.actions)
        if (safeActionTitle.isNotEmpty()) {
            sb.append(',')
            appendFieldName(sb, "actions")
            sb.append('[')
            sb.append('{')
            appendIntField(sb, "type", 2)
            sb.append(',')
            appendStringField(sb, "action", safeActionKey)
            sb.append(',')
            appendStringField(sb, "actionTitle", safeActionTitle)
            sb.append(',')
            appendStringField(sb, "actionBgColor", accent)
            sb.append(',')
            appendStringField(sb, "actionTitleColor", "#FFFFFF")
            sb.append('}')
            sb.append(']')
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
        appendStringField(sb, "title", sanitizeText(safeTitle, maxChars = 16, fallback = "Yachiyo"))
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

        // smallIslandArea: Yachiyo portrait icon + concise <=4 CJK / <=6 ASCII pill text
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
        appendStringField(sb, "title", safeSmallIslandText)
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
     * Builds the compact `miui.focus.pics` Bundle using pre-rendered 80x80 circular Bitmaps of
     * the real Yachiyo portrait app icon (`Icon.createWithBitmap`), avoiding cross-process
     * VectorDrawable rasterization bugs and staying comfortably under Xiaomi's 100 KB limit.
     */
    @JvmStatic
    fun buildFocusPicsBundle(context: Context): Bundle? {
        return try {
            val lightIcon = resolveIslandAppIcon(context, darkSurface = false)
            val darkIcon = resolveIslandAppIcon(context, darkSurface = true)
            if (lightIcon == null && darkIcon == null) return null
            Bundle(2).apply {
                if (lightIcon != null) {
                    putParcelable(PIC_KEY_APP, lightIcon)
                }
                if (darkIcon != null) {
                    putParcelable(PIC_KEY_APP_DARK, darkIcon)
                }
            }
        } catch (_: Throwable) {
            null
        }
    }

    @JvmStatic
    @JvmOverloads
    fun buildFocusActionsBundle(
        context: Context,
        actionTitle: String?,
        actionIntent: PendingIntent?,
        actionKey: String = ACTION_KEY_PRIMARY,
    ): Bundle? {
        if (actionIntent == null) return null
        val safeTitle = sanitizeText(actionTitle, maxChars = 16, fallback = "")
        if (safeTitle.isEmpty()) return null
        return try {
            val actionIcon = try {
                Icon.createWithResource(context.applicationContext ?: context, android.R.drawable.ic_menu_close_clear_cancel)
            } catch (_: Throwable) {
                null
            }
            val action = Notification.Action.Builder(actionIcon, safeTitle, actionIntent).build()
            Bundle(1).apply {
                putParcelable(actionKey, action)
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

    /**
     * Returns a cached 80x80 circular Yachiyo portrait [Icon] for Super Island / OEM live capsules.
     */
    @JvmStatic
    @JvmOverloads
    fun resolveIslandAppIcon(context: Context, darkSurface: Boolean = true): Icon? {
        return try {
            val bitmap = resolveIslandAppIconBitmap(context, darkSurface)
            if (bitmap != null) {
                Icon.createWithBitmap(bitmap)
            } else {
                Icon.createWithResource(context, R.mipmap.ic_launcher_round)
            }
        } catch (_: Throwable) {
            null
        }
    }

    /**
     * Returns a cached 96x96 circular Yachiyo portrait [Icon] for `Notification.Builder.setLargeIcon`.
     */
    @JvmStatic
    fun resolveLargeAppIcon(context: Context): Icon? {
        return try {
            val bitmap = resolveLargeAppIconBitmap(context)
            if (bitmap != null) {
                Icon.createWithBitmap(bitmap)
            } else {
                Icon.createWithResource(context, R.mipmap.ic_launcher_round)
            }
        } catch (_: Throwable) {
            null
        }
    }

    /**
     * Returns a cached 96x96 circular Yachiyo portrait [Bitmap] for notification large icons.
     */
    @JvmStatic
    fun resolveLargeAppIconBitmap(context: Context): Bitmap? {
        cachedLargeNotificationBitmap?.let { existing ->
            if (!existing.isRecycled) return existing
        }
        val rendered = renderYachiyoPortraitBitmap(context, LARGE_ICON_SIZE_PX, darkSurface = false)
        if (rendered != null) {
            cachedLargeNotificationBitmap = rendered
        }
        return rendered
    }

    @JvmStatic
    fun resolveIslandAppIconBitmap(context: Context, darkSurface: Boolean): Bitmap? {
        val cached = if (darkSurface) cachedDarkIslandBitmap else cachedLightIslandBitmap
        if (cached != null && !cached.isRecycled) return cached
        val rendered = renderYachiyoPortraitBitmap(context, ISLAND_ICON_SIZE_PX, darkSurface)
        if (rendered != null) {
            if (darkSurface) {
                cachedDarkIslandBitmap = rendered
            } else {
                cachedLightIslandBitmap = rendered
            }
        }
        return rendered
    }

    private fun renderYachiyoPortraitBitmap(context: Context, sizePx: Int, darkSurface: Boolean): Bitmap? {
        return try {
            val appContext = context.applicationContext ?: context
            val res = appContext.resources ?: return null
            val foreground = BitmapFactory.decodeResource(res, R.mipmap.ic_launcher_foreground)
            val output = Bitmap.createBitmap(sizePx, sizePx, Bitmap.Config.ARGB_8888)
            try {
                val canvas = Canvas(output)
                val cx = sizePx / 2f
                val cy = sizePx / 2f
                val radius = sizePx / 2f

                val clipPath = Path().apply {
                    addCircle(cx, cy, radius, Path.Direction.CW)
                }
                val saveCount = canvas.save()
                canvas.clipPath(clipPath)

                val bgPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                    style = Paint.Style.FILL
                    color = if (darkSurface) DARK_ICON_BG_ARGB else LIGHT_ICON_BG_ARGB
                }
                canvas.drawCircle(cx, cy, radius, bgPaint)

                if (foreground != null) {
                    // Adaptive icon foreground places the Yachiyo portrait inside the 66/108 safe zone;
                    // scale 1.32x inside the circle so the portrait fills the badge cleanly without cropping.
                    val drawSize = sizePx * 1.32f
                    val inset = (sizePx - drawSize) / 2f
                    val dst = RectF(inset, inset, inset + drawSize, inset + drawSize)
                    val bitmapPaint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG)
                    canvas.drawBitmap(foreground, null, dst, bitmapPaint)
                } else {
                    val fallbackDrawable = ContextCompat.getDrawable(appContext, R.mipmap.ic_launcher_round)
                        ?: ContextCompat.getDrawable(appContext, R.mipmap.ic_launcher)
                    if (fallbackDrawable != null) {
                        fallbackDrawable.setBounds(0, 0, sizePx, sizePx)
                        fallbackDrawable.draw(canvas)
                    }
                }

                canvas.restoreToCount(saveCount)

                val ringPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                    style = Paint.Style.STROKE
                    strokeWidth = (sizePx * 0.02f).coerceAtLeast(1f)
                    color = if (darkSurface) DARK_ICON_RING_ARGB else LIGHT_ICON_RING_ARGB
                }
                canvas.drawCircle(cx, cy, radius - ringPaint.strokeWidth / 2f, ringPaint)
            } finally {
                if (foreground != null && !foreground.isRecycled) {
                    foreground.recycle()
                }
            }
            output
        } catch (_: Throwable) {
            try {
                val appContext = context.applicationContext ?: context
                BitmapFactory.decodeResource(appContext.resources, R.mipmap.ic_launcher_round)
            } catch (_: Throwable) {
                null
            }
        }
    }

    /**
     * Clamps narrow small-island pill text so CJK pills stay <= 4 Han characters (preventing
     * truncation beside punch-hole cutouts) while compact ASCII/numeric pills keep <= 6 chars.
     */
    @JvmStatic
    fun clampSmallIslandText(raw: String?): String {
        val cleaned = collapseWhitespace(raw)
        if (cleaned.isEmpty()) return "Yachiyo".take(MAX_SMALL_ISLAND_ASCII_CHARS)
        val hasWideChar = cleaned.any { isWideCjkOrEmoji(it) }
        val limit = if (hasWideChar) MAX_SMALL_ISLAND_CJK_CHARS else MAX_SMALL_ISLAND_ASCII_CHARS
        val codePointCount = cleaned.codePointCount(0, cleaned.length)
        if (codePointCount <= limit) return cleaned
        return cleaned.substring(0, cleaned.offsetByCodePoints(0, limit))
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

    private fun isWideCjkOrEmoji(ch: Char): Boolean {
        val code = ch.code
        return code >= 0x2E80 || Character.isSurrogate(ch)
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
