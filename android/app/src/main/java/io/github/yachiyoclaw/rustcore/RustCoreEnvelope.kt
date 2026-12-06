package io.github.yachiyoclaw.rustcore

import java.util.Locale

/**
 * Structured result parsed from a Rust Core `FfiEnvelope<T>` JSON response.
 *
 * Uses pure Kotlin/JVM parsing so every layer below the Capacitor plugin runs in host JUnit tests
 * without touching Android's stubbed `org.json` classes.
 */
data class RustCallResult(
    val ok: Boolean,
    val dataJson: String?,
    val errorCode: String?,
    val errorMessage: String?,
    val retryable: Boolean = false,
) {
    fun capacitorErrorCode(): String {
        val raw = (errorCode ?: "unknown_error").trim()
        val normalized = buildString(raw.length) {
            for (ch in raw) {
                when {
                    ch.isLetterOrDigit() -> append(ch.uppercaseChar())
                    else -> append('_')
                }
            }
        }.trim('_').ifEmpty { "UNKNOWN_ERROR" }
        return if (normalized.startsWith("RUST_CORE_")) normalized else "RUST_CORE_$normalized"
    }

    fun sanitizedErrorMessage(): String {
        val raw = errorMessage?.trim().orEmpty()
        if (raw.isEmpty()) {
            return "Rust core operation failed (${errorCode ?: "unknown_error"})."
        }
        return RustCoreJson.sanitizeMessage(raw)
    }

    fun diagnosticEvent(): String {
        return when (errorCode?.lowercase()) {
            "network_error", "ssrf_blocked", "auth_error", "timeout", "protocol_error" -> "request"
            else -> "log"
        }
    }

    fun diagnosticLevel(): String {
        return when (errorCode?.lowercase()) {
            "invalid_argument",
            "not_found",
            "cancelled",
            "ssrf_blocked",
            "policy_denied",
            "foreground_required",
            "unavailable" -> "warn"
            else -> "error"
        }
    }

    /**
     * Produces a JSON object string suitable for Capacitor `JSObject(...)`.
     * When [arrayWrapperKey] is provided and [dataJson] is a JSON array, wraps it as
     * `{"<arrayWrapperKey>": [...]}` because Capacitor `PluginCall.resolve` requires a JSON object.
     */
    fun toCapacitorObjectJson(arrayWrapperKey: String? = null): String {
        val raw = dataJson?.trim()
        if (raw.isNullOrEmpty() || raw == "null") {
            return if (arrayWrapperKey != null) {
                """{"${RustCoreJson.escapeString(arrayWrapperKey)}":[]}"""
            } else {
                "{}"
            }
        }
        if (raw.startsWith('[')) {
            val key = arrayWrapperKey ?: "items"
            return """{"${RustCoreJson.escapeString(key)}":$raw}"""
        }
        if (raw.startsWith('{')) {
            return raw
        }
        return """{"value":$raw}"""
    }
}

/**
 * Lightweight, zero-dependency RFC 8259 JSON parser & builder for Rust Core FFI envelopes.
 */
internal object RustCoreJson {
    private val SECRET_KEY_PATTERN = Regex("""\b(?:sk|rk|pk)-[A-Za-z0-9_-]{12,}\b""")
    private val BEARER_PATTERN = Regex("""(?i)\bBearer\s+[A-Za-z0-9._~+/=-]{8,}""")
    private val QUERY_SECRET_PATTERN = Regex("""(?i)([?&](?:token|key|secret|code|password|access_token|refresh_token)=)[^&\s"'<>]+""")

    fun escapeString(value: String): String {
        val sb = StringBuilder(value.length + 8)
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
                        sb.append(String.format(Locale.ROOT, "\\u%04x", ch.code))
                    } else {
                        sb.append(ch)
                    }
                }
            }
        }
        return sb.toString()
    }

    fun quote(value: String?): String {
        return if (value == null) "null" else "\"${escapeString(value)}\""
    }

    fun sanitizeMessage(raw: String): String {
        var sanitized = raw
            .replace('\r', ' ')
            .replace('\n', ' ')
            .replace('\t', ' ')
            .trim()
        sanitized = BEARER_PATTERN.replace(sanitized, "Bearer [redacted]")
        sanitized = SECRET_KEY_PATTERN.replace(sanitized, "[redacted]")
        sanitized = QUERY_SECRET_PATTERN.replace(sanitized, "$1[redacted]")
        return if (sanitized.length > 240) sanitized.substring(0, 240) + "..." else sanitized
    }

    fun errorEnvelope(code: String, message: String, retryable: Boolean = false): String {
        return """{"ok":false,"error":{"code":${quote(code)},"message":${quote(sanitizeMessage(message))},"retryable":$retryable}}"""
    }

    fun unavailableEnvelope(detail: String?): String {
        val message = if (detail.isNullOrBlank()) {
            "rust_core_native_unavailable"
        } else {
            "rust_core_native_unavailable: $detail"
        }
        return errorEnvelope("unavailable", message, false)
    }

    fun buildUnavailableStatusJson(dbPath: String?, loadError: String?): String {
        val sb = StringBuilder(256)
        sb.append('{')
        sb.append("\"loaded\":false,")
        sb.append("\"available\":false,")
        sb.append("\"version\":\"unavailable\",")
        sb.append("\"abiVersion\":1,")
        sb.append("\"initialized\":false,")
        sb.append("\"dbPath\":").append(quote(dbPath)).append(',')
        sb.append("\"engines\":{\"storage\":false,\"net\":false,\"agent\":false,\"localIpc\":false},")
        sb.append("\"proxyConfigured\":false,")
        sb.append("\"keystoreHostAttached\":false,")
        sb.append("\"deviceHostAttached\":false,")
        sb.append("\"localInferenceHostAttached\":false")
        if (!loadError.isNullOrBlank()) {
            val safeError = quote(sanitizeMessage(loadError))
            sb.append(",\"error\":").append(safeError)
            sb.append(",\"loadError\":").append(safeError)
        }
        sb.append('}')
        return sb.toString()
    }

    fun enrichStatusObjectJson(coreStatusObjectJson: String, loadError: String? = null): String {
        val trimmed = coreStatusObjectJson.trim()
        if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
            return buildUnavailableStatusJson(null, loadError ?: "invalid_status_payload")
        }
        val inner = trimmed.substring(1, trimmed.length - 1).trim()
        val sb = StringBuilder(trimmed.length + 64)
        sb.append("{\"loaded\":true,\"available\":true")
        if (inner.isNotEmpty()) {
            sb.append(',').append(inner)
        }
        if (!loadError.isNullOrBlank()) {
            val safeError = quote(sanitizeMessage(loadError))
            sb.append(",\"error\":").append(safeError)
            sb.append(",\"loadError\":").append(safeError)
        }
        sb.append('}')
        return sb.toString()
    }

    /**
     * Ensures a JSON object payload has a default string field (e.g., `"mode":"codex"` for
     * `oauthPrepareCodex`) without mutating callers that already specified it.
     */
    fun withDefaultStringField(payloadJson: String?, key: String, defaultValue: String): String {
        val trimmed = payloadJson?.trim().orEmpty()
        if (trimmed.isEmpty() || trimmed == "{}") {
            return """{${quote(key)}:${quote(defaultValue)}}"""
        }
        val fields = parseTopLevelObjectFields(trimmed) ?: return trimmed
        if (fields.containsKey(key)) return trimmed
        val inner = trimmed.substring(1, trimmed.length - 1).trim()
        return if (inner.isEmpty()) {
            """{${quote(key)}:${quote(defaultValue)}}"""
        } else {
            """{${quote(key)}:${quote(defaultValue)},$inner}"""
        }
    }

    fun parseEnvelope(rawJson: String?): RustCallResult {
        if (rawJson.isNullOrBlank()) {
            return RustCallResult(
                ok = false,
                dataJson = null,
                errorCode = "protocol_error",
                errorMessage = "empty_ffi_response",
                retryable = false,
            )
        }
        val trimmed = rawJson.trim()
        // Zero-map fast path for canonical Rust serde success envelopes: {"ok":true,"data":<value>}
        if (trimmed.startsWith(FAST_OK_DATA_PREFIX) && trimmed.endsWith('}')) {
            val valueStart = skipWhitespace(trimmed, FAST_OK_DATA_PREFIX.length, trimmed.length - 1)
            if (valueStart < trimmed.length - 1) {
                val valueEnd = findValueEnd(trimmed, valueStart, trimmed.length - 1)
                if (valueEnd != null && skipWhitespace(trimmed, valueEnd, trimmed.length - 1) == trimmed.length - 1) {
                    return RustCallResult(
                        ok = true,
                        dataJson = trimmed.substring(valueStart, valueEnd),
                        errorCode = null,
                        errorMessage = null,
                        retryable = false,
                    )
                }
            }
        }
        val fields = parseTopLevelObjectFields(trimmed)
            ?: return RustCallResult(
                ok = false,
                dataJson = null,
                errorCode = "protocol_error",
                errorMessage = "malformed_ffi_envelope",
                retryable = false,
            )

        val okRaw = fields["ok"]?.trim()
        val ok = when (okRaw) {
            "true" -> true
            "false" -> false
            else -> return RustCallResult(
                ok = false,
                dataJson = null,
                errorCode = "protocol_error",
                errorMessage = "missing_envelope_ok_flag",
                retryable = false,
            )
        }

        if (ok) {
            return RustCallResult(
                ok = true,
                dataJson = fields["data"]?.trim(),
                errorCode = null,
                errorMessage = null,
                retryable = false,
            )
        }

        val errorFields = fields["error"]?.let { parseTopLevelObjectFields(it) }
        val code = errorFields?.get("code")?.let { unquoteString(it) } ?: "internal_error"
        val message = errorFields?.get("message")?.let { unquoteString(it) } ?: "rust_core_error"
        val retryable = errorFields?.get("retryable")?.trim() == "true"

        return RustCallResult(
            ok = false,
            dataJson = null,
            errorCode = code,
            errorMessage = message,
            retryable = retryable,
        )
    }

    private const val FAST_OK_DATA_PREFIX = """{"ok":true,"data":"""

    internal fun extractStringField(json: String?, fieldName: String): String? {
        if (json.isNullOrBlank()) return null
        val fields = parseTopLevelObjectFields(json) ?: return null
        val raw = fields[fieldName] ?: return null
        return unquoteString(raw)
    }

    internal fun parseTopLevelObjectFields(json: String): Map<String, String>? {
        val s = json.trim()
        if (s.length < 2 || s.first() != '{' || s.last() != '}') return null
        val fields = LinkedHashMap<String, String>()
        var i = 1
        val end = s.length - 1
        i = skipWhitespace(s, i, end)
        if (i >= end) return fields

        while (i < end) {
            i = skipWhitespace(s, i, end)
            if (i >= end || s[i] != '"') return null
            val keyEnd = findStringEnd(s, i, end) ?: return null
            val key = unquoteString(s.substring(i, keyEnd)) ?: return null
            i = skipWhitespace(s, keyEnd, end)
            if (i >= end || s[i] != ':') return null
            i = skipWhitespace(s, i + 1, end)
            if (i >= end) return null
            val valueEnd = findValueEnd(s, i, end) ?: return null
            fields[key] = s.substring(i, valueEnd)
            i = skipWhitespace(s, valueEnd, end)
            if (i >= end) break
            if (s[i] != ',') return null
            i += 1
        }
        return fields
    }

    internal fun unquoteString(rawToken: String): String? {
        val s = rawToken.trim()
        if (s.length < 2 || s.first() != '"' || s.last() != '"') return null
        val sb = StringBuilder(s.length - 2)
        var i = 1
        val end = s.length - 1
        while (i < end) {
            val ch = s[i]
            if (ch == '\\') {
                if (i + 1 >= end) return null
                when (val esc = s[i + 1]) {
                    '"' -> { sb.append('"'); i += 2 }
                    '\\' -> { sb.append('\\'); i += 2 }
                    '/' -> { sb.append('/'); i += 2 }
                    'b' -> { sb.append('\b'); i += 2 }
                    'f' -> { sb.append('\u000C'); i += 2 }
                    'n' -> { sb.append('\n'); i += 2 }
                    'r' -> { sb.append('\r'); i += 2 }
                    't' -> { sb.append('\t'); i += 2 }
                    'u' -> {
                        if (i + 6 > end) return null
                        val hex = s.substring(i + 2, i + 6)
                        val codePoint = hex.toIntOrNull(16) ?: return null
                        sb.append(codePoint.toChar())
                        i += 6
                    }
                    else -> return null
                }
            } else {
                sb.append(ch)
                i += 1
            }
        }
        return sb.toString()
    }

    private fun skipWhitespace(s: String, start: Int, end: Int): Int {
        var i = start
        while (i < end && s[i].isWhitespace()) i += 1
        return i
    }

    private fun findStringEnd(s: String, start: Int, end: Int): Int? {
        var i = start + 1
        while (i < end) {
            val ch = s[i]
            if (ch == '\\') {
                i += 2
                continue
            }
            if (ch == '"') return i + 1
            i += 1
        }
        return null
    }

    private fun findValueEnd(s: String, start: Int, end: Int): Int? {
        return when (s[start]) {
            '"' -> findStringEnd(s, start, end)
            '{', '[' -> findBalancedContainerEnd(s, start, end)
            else -> {
                var i = start
                while (i < end && s[i] != ',' && s[i] != '}' && !s[i].isWhitespace()) {
                    i += 1
                }
                if (i == start) null else i
            }
        }
    }

    private fun findBalancedContainerEnd(s: String, start: Int, end: Int): Int? {
        val stack = ArrayList<Char>(8)
        var i = start
        while (i < end) {
            val ch = s[i]
            when (ch) {
                '"' -> {
                    val strEnd = findStringEnd(s, i, end) ?: return null
                    i = strEnd
                    continue
                }
                '{' -> stack.add('}')
                '[' -> stack.add(']')
                '}', ']' -> {
                    if (stack.isEmpty() || stack.removeAt(stack.lastIndex) != ch) return null
                    if (stack.isEmpty()) return i + 1
                }
            }
            i += 1
        }
        return null
    }
}
