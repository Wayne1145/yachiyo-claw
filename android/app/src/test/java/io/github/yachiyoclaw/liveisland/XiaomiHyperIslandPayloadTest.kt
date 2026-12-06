package io.github.yachiyoclaw.liveisland

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class XiaomiHyperIslandPayloadTest {

    @Test
    fun buildsMutuallyExclusiveHyperOs2And3ProgressTemplateWithDualToneIcons() {
        val json = XiaomiHyperIslandPayload.buildFocusParamJson(
            XiaomiHyperIslandPayload.FocusPayloadInput(
                title = "Yachiyo 正在回复",
                content = "Gemma 4 E4B · 48 tok/s",
                shortText = "68%",
                progress = 68,
                indeterminate = false,
                accentColor = "#0ea5a4",
                enableFloat = true,
                islandFirstFloat = true,
            ),
        )

        val root = parseJsonObject(json)
        val paramV2 = asObj(root["param_v2"])
        assertEquals(1L, paramV2["protocol"])
        assertEquals("yachiyo_ai", paramV2["business"])
        assertEquals("miui.focus.pic_app_dark", paramV2["tickerPic"])
        assertEquals("miui.focus.pic_app_dark", paramV2["aodPic"])
        assertEquals(true, paramV2["updatable"])
        assertEquals(true, paramV2["enableFloat"])
        assertEquals(true, paramV2["islandFirstFloat"])
        assertEquals("68%", paramV2["aodTitle"])

        val baseInfo = asObj(paramV2["baseInfo"])
        assertEquals(1L, baseInfo["type"])
        assertEquals("Yachiyo 正在回复", baseInfo["title"])
        assertEquals("Gemma 4 E4B · 48 tok/s", baseInfo["content"])
        val basePic = asObj(baseInfo["picInfo"])
        assertEquals("miui.focus.pic_app", basePic["pic"])
        assertEquals("miui.focus.pic_app_dark", basePic["picDark"])

        val progressInfo = asObj(paramV2["progressInfo"])
        assertEquals(68L, progressInfo["progress"])
        assertEquals("#0EA5A4", progressInfo["colorProgress"])
        assertNull(progressInfo["isCCW"])
        assertNull(paramV2["actions"])

        val island = asObj(paramV2["param_island"])
        assertEquals(1L, island["islandProperty"])
        assertEquals("#0EA5A4", island["highlightColor"])

        val big = asObj(island["bigIslandArea"])
        val left = asObj(big["imageTextInfoLeft"])
        assertEquals(1L, left["type"])
        assertEquals("miui.focus.pic_app", asObj(left["picInfo"])["pic"])
        assertEquals("miui.focus.pic_app_dark", asObj(left["picInfo"])["picDark"])
        assertEquals("Yachiyo 正在回复", asObj(left["textInfo"])["title"])

        // Mutually-exclusive progressTextInfo template: NO stray sibling textInfo / progressInfo!
        assertNull(big["textInfo"])
        assertNull(big["progressInfo"])
        val progressTextInfo = asObj(big["progressTextInfo"])
        val islandProgress = asObj(progressTextInfo["progressInfo"])
        assertEquals(68L, islandProgress["progress"])
        assertEquals("#0EA5A4", islandProgress["colorReach"])
        assertEquals("#33FFFFFF", islandProgress["colorUnReach"])
        assertNull(islandProgress["isCCW"])
        assertEquals("68%", asObj(progressTextInfo["textInfo"])["title"])

        val small = asObj(island["smallIslandArea"])
        assertEquals("miui.focus.pic_app_dark", asObj(small["picInfo"])["pic"])
        assertEquals("68%", asObj(small["textInfo"])["title"])
    }

    @Test
    fun usesMutuallyExclusiveTextTemplateWhenIndeterminateAndDisablesFloatWhenNotUpdatable() {
        val json = XiaomiHyperIslandPayload.buildFocusParamJson(
            XiaomiHyperIslandPayload.FocusPayloadInput(
                title = "AI 思考中",
                content = "正在检索知识库",
                shortText = "思考中",
                progress = 50,
                indeterminate = true,
                updatable = false,
                enableFloat = true,
                islandFirstFloat = true,
            ),
        )
        val paramV2 = asObj(parseJsonObject(json)["param_v2"])
        assertEquals(false, paramV2["updatable"])
        assertEquals(false, paramV2["enableFloat"])
        assertEquals(false, paramV2["islandFirstFloat"])
        assertNull(paramV2["progressInfo"])

        val big = asObj(asObj(paramV2["param_island"])["bigIslandArea"])
        assertNull(big["progressTextInfo"])
        assertNull(big["progressInfo"])
        assertEquals("思考中", asObj(big["textInfo"])["title"])
    }

    @Test
    fun clampsProgressAndShortTextWithoutSplittingSurrogatePairs() {
        assertEquals(0, XiaomiHyperIslandPayload.clampProgress(-42))
        assertEquals(100, XiaomiHyperIslandPayload.clampProgress(188))
        assertEquals(55, XiaomiHyperIslandPayload.clampProgress(55))

        assertEquals("1234567", XiaomiHyperIslandPayload.clampShortText("1234567890"))
        assertEquals("正在生成回复内", XiaomiHyperIslandPayload.clampShortText("正在生成回复内容啊"))
        assertEquals("Yachiyo", XiaomiHyperIslandPayload.clampShortText("   \n\t  "))
        assertEquals("正在生成", XiaomiHyperIslandPayload.clampSmallIslandText("正在生成回复内容"))
        assertEquals("操控中", XiaomiHyperIslandPayload.clampSmallIslandText("操控中"))
        assertEquals("SuperL", XiaomiHyperIslandPayload.clampSmallIslandText("SuperLongChipLabel"))
        assertEquals("68%", XiaomiHyperIslandPayload.clampSmallIslandText("68%"))

        val emojis = "\uD83D\uDE80".repeat(8)
        val clampedEmoji = XiaomiHyperIslandPayload.clampShortText(emojis)
        assertEquals(7, clampedEmoji.codePointCount(0, clampedEmoji.length))
        assertFalse(Character.isHighSurrogate(clampedEmoji.last()))

        val overMaxJson = XiaomiHyperIslandPayload.buildFocusParamJson(
            XiaomiHyperIslandPayload.FocusPayloadInput(
                title = "Download",
                content = "Model",
                shortText = "SuperLongChipLabel",
                progress = 999,
            ),
        )
        val paramV2 = asObj(parseJsonObject(overMaxJson)["param_v2"])
        assertEquals(100L, asObj(paramV2["progressInfo"])["progress"])
        val island = asObj(paramV2["param_island"])
        assertEquals(
            "SuperLo",
            asObj(asObj(island["bigIslandArea"])["progressTextInfo"]).let { asObj(it["textInfo"])["title"] },
        )
        assertEquals(
            "SuperL",
            asObj(island["smallIslandArea"]).let { asObj(it["textInfo"])["title"] },
        )
    }

    @Test
    fun includesHyperOsFocusActionButtonWhenActionTitleProvided() {
        val json = XiaomiHyperIslandPayload.buildFocusParamJson(
            XiaomiHyperIslandPayload.FocusPayloadInput(
                title = "Yachiyo 正在操控设备",
                content = "点击设置",
                shortText = "操控中",
                indeterminate = true,
                accentColor = "#2563EB",
                actionTitle = "停止接管",
            ),
        )
        val paramV2 = asObj(parseJsonObject(json)["param_v2"])
        val actions = paramV2["actions"] as? List<*>
        assertTrue("Expected actions array", actions != null && actions.size == 1)
        val action = asObj(actions!![0])
        assertEquals(2L, action["type"])
        assertEquals(XiaomiHyperIslandPayload.ACTION_KEY_PRIMARY, action["action"])
        assertEquals("停止接管", action["actionTitle"])
        assertEquals("#2563EB", action["actionBgColor"])
        assertEquals("#FFFFFF", action["actionTitleColor"])
    }

    @Test
    fun escapesQuotesBackslashesControlCharsAndNormalizesColors() {
        val json = XiaomiHyperIslandPayload.buildFocusParamJson(
            XiaomiHyperIslandPayload.FocusPayloadInput(
                title = "Quote \"A\" \\ Path\nLine2\tTab",
                content = "Control\u0007Char \"safe\" \\ ok",
                shortText = "\"A\\B\"",
                accentColor = "not-a-color",
                business = "yachiyo!@#_ai",
            ),
        )

        val root = parseJsonObject(json)
        val paramV2 = asObj(root["param_v2"])
        assertEquals("yachiyo_ai", paramV2["business"])
        val baseInfo = asObj(paramV2["baseInfo"])
        assertEquals("Quote \"A\" \\ Path Line2 Tab", baseInfo["title"])
        assertEquals("Control Char \"safe\" \\ ok", baseInfo["content"])
        assertEquals(XiaomiHyperIslandPayload.DEFAULT_ACCENT_COLOR, asObj(paramV2["param_island"])["highlightColor"])

        val rawEscaped = StringBuilder()
        XiaomiHyperIslandPayload.appendJsonString(rawEscaped, "a\"b\\c\nd\te\u0001")
        assertEquals("\"a\\\"b\\\\c\\nd\\te\\u0001\"", rawEscaped.toString())

        assertEquals("#AABBCC", XiaomiHyperIslandPayload.normalizeHexColor("aabbcc"))
        assertEquals("#80AABBCC", XiaomiHyperIslandPayload.normalizeHexColor("#80aabbcc"))
        assertEquals("#007AFF", XiaomiHyperIslandPayload.normalizeHexColor("#12345"))
        assertEquals(0xFF0EA5A4.toInt(), XiaomiHyperIslandPayload.parseArgbColor("#0ea5a4"))
        assertEquals(0xFF007AFF.toInt(), XiaomiHyperIslandPayload.parseArgbColor("invalid"))
    }

    @Suppress("UNCHECKED_CAST")
    private fun asObj(value: Any?): Map<String, Any?> {
        assertTrue("Expected JSON object, got: $value", value is Map<*, *>)
        return value as Map<String, Any?>
    }

    private fun parseJsonObject(json: String): Map<String, Any?> {
        val parser = StrictJsonParser(json)
        val parsed = parser.parseValue()
        parser.expectEnd()
        return asObj(parsed)
    }

    private class StrictJsonParser(private val src: String) {
        private var pos = 0

        fun parseValue(): Any? {
            skipWhitespace()
            if (pos >= src.length) throw AssertionError("Unexpected end of JSON")
            return when (src[pos]) {
                '{' -> parseObject()
                '[' -> parseArray()
                '"' -> parseString()
                't' -> expectLiteral("true", true)
                'f' -> expectLiteral("false", false)
                'n' -> expectLiteral("null", null)
                '-', in '0'..'9' -> parseNumber()
                else -> throw AssertionError("Unexpected char '${src[pos]}' at $pos")
            }
        }

        fun expectEnd() {
            skipWhitespace()
            assertEquals("Trailing characters after JSON root", src.length, pos)
        }

        private fun parseObject(): Map<String, Any?> {
            pos++
            skipWhitespace()
            val map = LinkedHashMap<String, Any?>()
            if (pos < src.length && src[pos] == '}') {
                pos++
                return map
            }
            while (true) {
                skipWhitespace()
                val key = parseString()
                skipWhitespace()
                assertEquals(':', src[pos++])
                map[key] = parseValue()
                skipWhitespace()
                when (src[pos++]) {
                    ',' -> continue
                    '}' -> return map
                    else -> throw AssertionError("Expected ',' or '}' at ${pos - 1}")
                }
            }
        }

        private fun parseArray(): List<Any?> {
            pos++
            skipWhitespace()
            val list = ArrayList<Any?>()
            if (pos < src.length && src[pos] == ']') {
                pos++
                return list
            }
            while (true) {
                list.add(parseValue())
                skipWhitespace()
                when (src[pos++]) {
                    ',' -> continue
                    ']' -> return list
                    else -> throw AssertionError("Expected ',' or ']' at ${pos - 1}")
                }
            }
        }

        private fun parseString(): String {
            assertEquals('"', src[pos++])
            val sb = StringBuilder()
            while (pos < src.length) {
                val ch = src[pos++]
                when {
                    ch == '"' -> return sb.toString()
                    ch == '\\' -> {
                        val esc = src[pos++]
                        when (esc) {
                            '"' -> sb.append('"')
                            '\\' -> sb.append('\\')
                            '/' -> sb.append('/')
                            'b' -> sb.append('\b')
                            'f' -> sb.append('\u000C')
                            'n' -> sb.append('\n')
                            'r' -> sb.append('\r')
                            't' -> sb.append('\t')
                            'u' -> {
                                val hex = src.substring(pos, pos + 4)
                                pos += 4
                                sb.append(hex.toInt(16).toChar())
                            }
                            else -> throw AssertionError("Invalid JSON escape '\\$esc'")
                        }
                    }
                    ch.code < 0x20 -> throw AssertionError("Unescaped control char ${ch.code}")
                    else -> sb.append(ch)
                }
            }
            throw AssertionError("Unterminated JSON string")
        }

        private fun parseNumber(): Long {
            val start = pos
            if (src[pos] == '-') pos++
            while (pos < src.length && src[pos] in '0'..'9') pos++
            return src.substring(start, pos).toLong()
        }

        private fun <T> expectLiteral(literal: String, value: T): T {
            assertTrue("Expected '$literal' at $pos", src.startsWith(literal, pos))
            pos += literal.length
            return value
        }

        private fun skipWhitespace() {
            while (pos < src.length && src[pos] in charArrayOf(' ', '\n', '\r', '\t')) pos++
        }
    }
}
