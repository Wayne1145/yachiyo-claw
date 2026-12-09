package io.github.yachiyoclaw.scheduler;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import org.junit.Test;

public final class HeadlessAgentRuntimeTest {
    @Test public void normalizesOpenAiCompatibleChatCompletionEndpoint() throws Exception {
        assertEquals(
            "https://api.example.com/v1/chat/completions",
            HeadlessAgentRuntime.endpoint("https://api.example.com/v1/").toString()
        );
        assertEquals(
            "https://api.example.com/v1/chat/completions",
            HeadlessAgentRuntime.endpoint("https://api.example.com/v1/chat/completions").toString()
        );
    }

    @Test public void sanitizesToolFailuresBeforeReturningThemToTheModel() {
        assertEquals("headless_tool_failed", HeadlessAgentRuntime.safeToolError(new Exception()));
        assertEquals("bad path", HeadlessAgentRuntime.safeToolError(new Exception("bad\0path")));
    }

    @Test public void resolvesRustProviderKindsAcrossAllSupportedProtocols() {
        assertEquals("codexResponses", HeadlessAgentRuntime.resolveRustProviderKind("chatgpt-account", "https://chatgpt.com/backend-api/codex"));
        assertEquals("anthropic", HeadlessAgentRuntime.resolveRustProviderKind("claude", "https://api.anthropic.com/v1"));
        assertEquals("gemini", HeadlessAgentRuntime.resolveRustProviderKind("gemini", "https://generativelanguage.googleapis.com/v1beta"));
        assertEquals("local", HeadlessAgentRuntime.resolveRustProviderKind("local", ""));
        assertEquals("openaiResponses", HeadlessAgentRuntime.resolveRustProviderKind("openai-responses", "https://api.openai.com/v1/responses"));
        assertEquals("openaiChat", HeadlessAgentRuntime.resolveRustProviderKind("openai", "https://api.openai.com/v1"));
    }

    @Test public void parsesPerStepCheckpointStreamEventsAndIgnoresOtherEvents() {
        String checkpointEvent = "{\"streamId\":\"exec-9\",\"seq\":4,\"eventType\":\"checkpoint\","
            + "\"data\":{\"phase\":\"tool_applied:workspace_read\",\"step\":2,\"messageCount\":5,"
            + "\"stepsCompleted\":2,\"toolCallsExecuted\":1,\"timestampMs\":1710000001234}}";
        HeadlessAgentRuntime.CheckpointEvent parsed =
            HeadlessAgentRuntime.parseCheckpointStreamEvent(checkpointEvent);
        assertNotNull(parsed);
        assertEquals(2, parsed.step());
        assertEquals("tool_applied:workspace_read", parsed.stage());
        assertEquals(5, parsed.messageCount());
        assertEquals(2, parsed.stepsCompleted());
        assertEquals(1, parsed.toolCallsExecuted());
        assertEquals(1710000001234L, parsed.timestampMs());
        assertNull(parsed.result());

        assertNull(HeadlessAgentRuntime.parseCheckpointStreamEvent("{\"streamId\":\"exec-9\",\"eventType\":\"delta\",\"data\":{\"text\":\"hi\"}}"));
        assertNull(HeadlessAgentRuntime.parseCheckpointStreamEvent(""));
        assertNull(HeadlessAgentRuntime.parseCheckpointStreamEvent(null));
    }

    @Test public void avoidsDuplicateBuiltinInstructionsAndForbidsMidRunFallbackReexecution() {
        String custom = HeadlessAgentRuntime.rustSystemPrompt("  Check daily weather.  ");
        assertEquals("Check daily weather.", custom);
        assertFalse(custom.contains("headless Android Agent"));
        assertEquals("", HeadlessAgentRuntime.rustSystemPrompt(null));

        // Only allow fallback when native bridge is unavailable before execution starts.
        assertTrue(HeadlessAgentRuntime.shouldFallbackToLegacyJavaLoop("unavailable", false));
        // Never fall back after Rust loop progressed or on internal_error (prevents duplicate tool writes/billing).
        assertFalse(HeadlessAgentRuntime.shouldFallbackToLegacyJavaLoop("unavailable", true));
        assertFalse(HeadlessAgentRuntime.shouldFallbackToLegacyJavaLoop("internal_error", false));
        assertFalse(HeadlessAgentRuntime.shouldFallbackToLegacyJavaLoop("internal_error", true));
        assertFalse(HeadlessAgentRuntime.shouldFallbackToLegacyJavaLoop("timeout", true));
    }

    @Test public void clampsOversizedResultTextDeterministically() {
        assertEquals("short", HeadlessAgentRuntime.clampTextForResultJson("short", 100));
        String big = "x".repeat(500);
        String clamped = HeadlessAgentRuntime.clampTextForResultJson(big, 64);
        assertEquals(64, clamped.length());
        assertTrue(clamped.endsWith("\n[truncated]"));
    }
}
