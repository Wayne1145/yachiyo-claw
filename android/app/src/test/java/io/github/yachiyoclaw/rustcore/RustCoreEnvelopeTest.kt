package io.github.yachiyoclaw.rustcore

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RustCoreEnvelopeTest {

    @Test
    fun parsesSuccessEnvelopeWithNestedObjectsAndEscapedStrings() {
        val raw = """{"ok":true,"data":{"id":"mem-1","content":"Hello \"Rust\" \\ CJK:\u4e2d\u6587","tags":["a","b"],"nested":{"k":1}}}"""
        val result = RustCoreJson.parseEnvelope(raw)

        assertTrue(result.ok)
        assertNull(result.errorCode)
        assertEquals(
            """{"id":"mem-1","content":"Hello \"Rust\" \\ CJK:\u4e2d\u6587","tags":["a","b"],"nested":{"k":1}}""",
            result.dataJson,
        )
        assertEquals(result.dataJson, result.toCapacitorObjectJson())
    }

    @Test
    fun wrapsArrayPayloadsForCapacitorJsObjectResolution() {
        val raw = """{"ok":true,"data":[{"item":{"id":"m1"},"score":0.92},{"item":{"id":"m2"},"score":0.81}]}"""
        val result = RustCoreJson.parseEnvelope(raw)

        assertTrue(result.ok)
        assertEquals(
            """{"hits":[{"item":{"id":"m1"},"score":0.92},{"item":{"id":"m2"},"score":0.81}]}""",
            result.toCapacitorObjectJson("hits"),
        )
        assertEquals(
            """{"items":[{"item":{"id":"m1"},"score":0.92},{"item":{"id":"m2"},"score":0.81}]}""",
            result.toCapacitorObjectJson("items"),
        )
    }

    @Test
    fun parsesStructuredErrorEnvelopeAndMapsDiagnosticsAndCapacitorCodes() {
        val raw = """{"ok":false,"error":{"code":"ssrf_blocked","message":"blocked http://127.0.0.1/?token=secret12345","retryable":false}}"""
        val result = RustCoreJson.parseEnvelope(raw)

        assertFalse(result.ok)
        assertEquals("ssrf_blocked", result.errorCode)
        assertEquals("RUST_CORE_SSRF_BLOCKED", result.capacitorErrorCode())
        assertEquals("request", result.diagnosticEvent())
        assertEquals("warn", result.diagnosticLevel())
        assertFalse(result.retryable)
        assertTrue(result.sanitizedErrorMessage().contains("token=[redacted]"))
        assertFalse(result.sanitizedErrorMessage().contains("secret12345"))
    }

    @Test
    fun sanitizesBearerTokensAndApiKeysInErrorMessages() {
        val sanitized = RustCoreJson.sanitizeMessage(
            "Upstream failed\nAuthorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc with key sk-proj-1234567890abcdef"
        )
        assertFalse(sanitized.contains('\n'))
        assertFalse(sanitized.contains("eyJhbGci"))
        assertFalse(sanitized.contains("sk-proj-1234567890abcdef"))
        assertTrue(sanitized.contains("Bearer [redacted]"))
        assertTrue(sanitized.contains("[redacted]"))
    }

    @Test
    fun handlesMalformedOrEmptyEnvelopesSafely() {
        val empty = RustCoreJson.parseEnvelope("")
        assertFalse(empty.ok)
        assertEquals("protocol_error", empty.errorCode)
        assertEquals("RUST_CORE_PROTOCOL_ERROR", empty.capacitorErrorCode())

        val malformed = RustCoreJson.parseEnvelope("{not valid json")
        assertFalse(malformed.ok)
        assertEquals("protocol_error", malformed.errorCode)

        val missingOk = RustCoreJson.parseEnvelope("""{"data":{"x":1}}""")
        assertFalse(missingOk.ok)
        assertEquals("protocol_error", missingOk.errorCode)
    }

    @Test
    fun injectsDefaultFieldOnlyWhenAbsent() {
        assertEquals(
            """{"mode":"codex"}""",
            RustCoreJson.withDefaultStringField("{}", "mode", "codex"),
        )
        assertEquals(
            """{"mode":"codex","port":1455}""",
            RustCoreJson.withDefaultStringField("""{"port":1455}""", "mode", "codex"),
        )
        assertEquals(
            """{"mode":"chatgpt","port":1455}""",
            RustCoreJson.withDefaultStringField("""{"mode":"chatgpt","port":1455}""", "mode", "codex"),
        )
    }

    @Test
    fun enrichesStatusObjectAndBuildsUnavailableFallback() {
        val unavailable = RustCoreJson.buildUnavailableStatusJson("/data/yachiyo_core.db", "dlopen failed")
        assertTrue(unavailable.contains("\"loaded\":false"))
        assertTrue(unavailable.contains("\"available\":false"))
        assertTrue(unavailable.contains("\"error\":\"dlopen failed\""))
        assertTrue(unavailable.contains("\"loadError\":\"dlopen failed\""))

        val enriched = RustCoreJson.enrichStatusObjectJson("""{"version":"0.1.0","abiVersion":1,"initialized":true}""")
        assertEquals(
            """{"loaded":true,"available":true,"version":"0.1.0","abiVersion":1,"initialized":true}""",
            enriched,
        )
    }

    @Test
    fun parsesFastPathAndExtraFieldEnvelopesAndExtractsTopLevelStringFields() {
        val extraField = RustCoreJson.parseEnvelope("""{"ok":true,"data":{"a":1},"extra":"ignored"}""")
        assertTrue(extraField.ok)
        assertEquals("""{"a":1}""", extraField.dataJson)

        val json = """{"executionId":"exec-42","toolName":"workspace_read","arguments":{"executionId":"nested"}}"""
        assertEquals("exec-42", RustCoreJson.extractStringField(json, "executionId"))
        assertEquals("workspace_read", RustCoreJson.extractStringField(json, "toolName"))
        assertNull(RustCoreJson.extractStringField(json, "missing"))
    }
}
