package io.github.yachiyoclaw.model;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertTrue;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.junit.Test;

public final class LiteRtSessionPolicyTest {
    @Test
    public void reusesWarmGpuEngineAcrossContextAndThreadChangesAndLazyMultimodalUpgrades() {
        // Preloaded 4096 GPU engine serves 2048 and 4096 requests even if cpuThreads differs.
        assertTrue(LiteRtSessionPolicy.canReuseEngine(
            "/models/gemma4.litertlm", 4096, "gpu", "GPU", 6, false, false,
            "/models/gemma4.litertlm", 2048, "gpu", 4, false, false
        ));
        assertTrue(LiteRtSessionPolicy.canReuseEngine(
            "/models/gemma4.litertlm", 4096, "gpu", "GPU", 6, false, false,
            "/models/gemma4.litertlm", 4096, "gpu", 6, false, false
        ));

        // CPU engine reloads when thread count changes.
        assertFalse(LiteRtSessionPolicy.canReuseEngine(
            "/models/gemma4.litertlm", 4096, "cpu", "CPU", 4, false, false,
            "/models/gemma4.litertlm", 4096, "cpu", 6, false, false
        ));

        // Text-only engine upgrades lazily when an image arrives, and later text-only turns reuse it.
        assertFalse(LiteRtSessionPolicy.canReuseEngine(
            "/models/gemma4.litertlm", 4096, "gpu", "GPU", 6, false, false,
            "/models/gemma4.litertlm", 4096, "gpu", 6, true, false
        ));
        assertTrue(LiteRtSessionPolicy.canReuseEngine(
            "/models/gemma4.litertlm", 4096, "gpu", "GPU", 6, true, false,
            "/models/gemma4.litertlm", 4096, "gpu", 6, false, false
        ));
    }

    @Test
    public void reusesMultiTurnConversationWithToolsAndIsolatesSessionsAndThinkingMode() {
        Map<String, String> toolsA = new LinkedHashMap<>();
        toolsA.put("weather", "Get weather|{\"type\":\"object\"}");
        toolsA.put("time", "Get time|{\"type\":\"object\"}");

        Map<String, String> toolsB = new LinkedHashMap<>();
        toolsB.put("time", "Get time|{\"type\":\"object\"}");
        toolsB.put("weather", "Get weather|{\"type\":\"object\"}");

        Map<String, String> toolsChanged = new LinkedHashMap<>();
        toolsChanged.put("time", "Get time|{\"type\":\"object\"}");
        toolsChanged.put("weather", "Get extended forecast|{\"type\":\"object\"}");

        String sigA = LiteRtSessionPolicy.toolsSignature(toolsA);
        String sigB = LiteRtSessionPolicy.toolsSignature(toolsB);
        String sigChanged = LiteRtSessionPolicy.toolsSignature(toolsChanged);
        assertEquals(sigA, sigB);
        assertFalse(sigA.isEmpty());
        assertNotEquals(sigA, sigChanged);

        List<String> turns = List.of(
            LiteRtSessionPolicy.normalizeTurnKey("user", "Check Tokyo weather", ""),
            LiteRtSessionPolicy.normalizeTurnKey("model", "", "weather(city=Tokyo)")
        );

        // Same session + tools + thinking mode -> KV cache hit!
        assertTrue(LiteRtSessionPolicy.canReuseConversation(
            "sess-1", "System prompt", sigA, false, turns,
            "sess-1", "System prompt", sigB, false, turns
        ));

        // Tool schema change -> cache miss.
        assertFalse(LiteRtSessionPolicy.canReuseConversation(
            "sess-1", "System prompt", sigA, false, turns,
            "sess-1", "System prompt", sigChanged, false, turns
        ));

        // Different session -> isolated.
        assertFalse(LiteRtSessionPolicy.canReuseConversation(
            "sess-1", "System prompt", sigA, false, turns,
            "sess-2", "System prompt", sigB, false, turns
        ));

        // Toggling enableThinking -> rebuild conversation so template flag updates.
        assertFalse(LiteRtSessionPolicy.canReuseConversation(
            "sess-1", "System prompt", sigA, false, turns,
            "sess-1", "System prompt", sigB, true, turns
        ));
    }

    @Test
    public void isolatesPersistentCacheDirPerModelAndBackend() {
        String gpuKey = LiteRtSessionPolicy.cacheDirKey("/models/gemma-4-E4B.litertlm", "gpu");
        String cpuKey = LiteRtSessionPolicy.cacheDirKey("/models/gemma-4-E4B.litertlm", "cpu");
        assertTrue(gpuKey.startsWith("gpu-"));
        assertTrue(cpuKey.startsWith("cpu-"));
        assertNotEquals(gpuKey, cpuKey);
        assertEquals(gpuKey, LiteRtSessionPolicy.cacheDirKey("/models/gemma-4-E4B.litertlm", "gpu"));
    }

    @Test
    public void retainsToolOnlyAssistantTurnsAndCanonicalizesNestedToolArguments() {
        assertTrue(LiteRtSessionPolicy.shouldRetainTurn(false, true));
        assertTrue(LiteRtSessionPolicy.shouldRetainTurn(true, false));
        assertFalse(LiteRtSessionPolicy.shouldRetainTurn(false, false));

        Map<String, Object> argsA = new LinkedHashMap<>();
        argsA.put("city", "Tokyo");
        argsA.put("options", Map.of("units", "metric", "days", 3));
        Map<String, Object> argsB = new LinkedHashMap<>();
        argsB.put("options", Map.of("days", 3, "units", "metric"));
        argsB.put("city", "Tokyo");

        assertEquals(
            LiteRtSessionPolicy.canonicalToolCallSignature("get_weather", argsA),
            LiteRtSessionPolicy.canonicalToolCallSignature("get_weather", argsB)
        );
    }

    @Test
    public void suppressesThinkingPromptWithoutDoublingOpeningTag() {
        String thinkTemplate = "{% if enable_thinking %}<think>{% endif %}";
        // Plain assistant header -> appends empty think block.
        assertEquals(
            "<|im_start|>assistant\n<think>\n\n</think>\n\n",
            LiteRtSessionPolicy.suppressTrailingThinkPrompt("<|im_start|>assistant\n", thinkTemplate, false)
        );
        // Template already emitted trailing <think>\n -> closes without doubling <think>.
        assertEquals(
            "<|im_start|>assistant\n<think>\n</think>\n\n",
            LiteRtSessionPolicy.suppressTrailingThinkPrompt("<|im_start|>assistant\n<think>\n", thinkTemplate, false)
        );
        // Template already emitted trailing <think> (no newline) -> closes cleanly.
        assertEquals(
            "<|im_start|>assistant\n<think>\n</think>\n\n",
            LiteRtSessionPolicy.suppressTrailingThinkPrompt("<|im_start|>assistant\n<think>", thinkTemplate, false)
        );
        // Template already closed think block -> untouched.
        assertEquals(
            "<|im_start|>assistant\n<think>\n\n</think>\n\n",
            LiteRtSessionPolicy.suppressTrailingThinkPrompt("<|im_start|>assistant\n<think>\n\n</think>\n\n", thinkTemplate, false)
        );
        // Prior turn had <think>...</think> in history, current turn is plain header -> still suppresses.
        String withPriorHistory = "<|im_start|>assistant\n<think>old</think>answer<|im_end|>\n<|im_start|>assistant\n";
        assertEquals(
            withPriorHistory + "<think>\n\n</think>\n\n",
            LiteRtSessionPolicy.suppressTrailingThinkPrompt(withPriorHistory, thinkTemplate, false)
        );
        // Thinking enabled or non-thinking template -> untouched.
        assertEquals(
            "<|im_start|>assistant\n",
            LiteRtSessionPolicy.suppressTrailingThinkPrompt("<|im_start|>assistant\n", thinkTemplate, true)
        );
        assertEquals(
            "<|im_start|>assistant\n",
            LiteRtSessionPolicy.suppressTrailingThinkPrompt("<|im_start|>assistant\n", "{{ bos_token }}", false)
        );
    }

    @Test
    public void buildsOrderedSpeculativeAndMultimodalInitFallbackLadders() {
        // GPU + speculative + vision: try MTP+GPU vision -> standard GPU+GPU vision -> GPU text + CPU vision.
        assertEquals(
            List.of(
                new LiteRtSessionPolicy.EngineInitAttempt(true, true),
                new LiteRtSessionPolicy.EngineInitAttempt(false, true),
                new LiteRtSessionPolicy.EngineInitAttempt(false, false)
            ),
            LiteRtSessionPolicy.engineInitAttempts("gpu", true, true)
        );

        // GPU + speculative + text-only: try MTP -> standard GPU.
        assertEquals(
            List.of(
                new LiteRtSessionPolicy.EngineInitAttempt(true, false),
                new LiteRtSessionPolicy.EngineInitAttempt(false, false)
            ),
            LiteRtSessionPolicy.engineInitAttempts("gpu", true, false)
        );

        // GPU without speculative + vision: try GPU vision -> CPU vision.
        assertEquals(
            List.of(
                new LiteRtSessionPolicy.EngineInitAttempt(false, true),
                new LiteRtSessionPolicy.EngineInitAttempt(false, false)
            ),
            LiteRtSessionPolicy.engineInitAttempts("gpu", false, true)
        );

        // NPU + speculative + vision: NPU text with CPU vision, with MTP retry.
        assertEquals(
            List.of(
                new LiteRtSessionPolicy.EngineInitAttempt(true, false),
                new LiteRtSessionPolicy.EngineInitAttempt(false, false)
            ),
            LiteRtSessionPolicy.engineInitAttempts("npu", true, true)
        );

        // CPU never enables speculative decoding or GPU vision.
        assertEquals(
            List.of(new LiteRtSessionPolicy.EngineInitAttempt(false, false)),
            LiteRtSessionPolicy.engineInitAttempts("cpu", true, true)
        );
    }

    @Test
    public void versionsPersistentCacheKeyByModelMetadataAndBuildFingerprint() {
        String prefix = LiteRtSessionPolicy.cacheDirPrefix("/models/gemma4.litertlm", "gpu");
        String v1 = LiteRtSessionPolicy.cacheDirKey("/models/gemma4.litertlm", "gpu", 3_660_000_000L, 1700000000L, "Xiaomi/aurora/15/OS2.0.1");
        String v1Again = LiteRtSessionPolicy.cacheDirKey("/models/gemma4.litertlm", "gpu", 3_660_000_000L, 1700000000L, "Xiaomi/aurora/15/OS2.0.1");
        String afterOta = LiteRtSessionPolicy.cacheDirKey("/models/gemma4.litertlm", "gpu", 3_660_000_000L, 1700000000L, "Xiaomi/aurora/15/OS2.0.2");
        String replacedModel = LiteRtSessionPolicy.cacheDirKey("/models/gemma4.litertlm", "gpu", 3_700_000_000L, 1700000500L, "Xiaomi/aurora/15/OS2.0.1");

        assertTrue(v1.startsWith(prefix));
        assertTrue(afterOta.startsWith(prefix));
        assertTrue(replacedModel.startsWith(prefix));
        assertEquals(v1, v1Again);
        assertNotEquals(v1, afterOta);
        assertNotEquals(v1, replacedModel);
    }

    @Test
    public void retriesSameBackendWithoutQuarantineOnlyOnCancelRestart() {
        assertTrue(LiteRtSessionPolicy.shouldRetrySameBackendWithoutQuarantine(LiteRtSessionPolicy.ERROR_PROCESS_RESTARTING));
        assertFalse(LiteRtSessionPolicy.shouldRetrySameBackendWithoutQuarantine("local_inference_process_crashed"));
        assertFalse(LiteRtSessionPolicy.shouldRetrySameBackendWithoutQuarantine("local_inference_cancelled"));
        assertFalse(LiteRtSessionPolicy.shouldRetrySameBackendWithoutQuarantine(null));
    }

    @Test
    public void preservesMultiTurnKvCacheWhenEphemeralMemoryBlocksAreInjected() {
        List<String> cachedTurns = List.of(
            LiteRtSessionPolicy.normalizeTurnKey(
                "user",
                "<relevant_long_term_memory>\n- Prefers green tea\n</relevant_long_term_memory>\n\nWhat should I drink?",
                ""
            ),
            LiteRtSessionPolicy.normalizeTurnKey("model", "Try sencha.", "")
        );
        // Turn 2 arrives with raw history (no memory tag) OR refreshed memory injection -> KV hit!
        List<String> rawHistory = List.of(
            LiteRtSessionPolicy.normalizeTurnKey("user", "What should I drink?", ""),
            LiteRtSessionPolicy.normalizeTurnKey("model", "Try sencha.", "")
        );
        List<String> reInjectedHistory = List.of(
            "user|<relevant_long_term_memory source=\"rust\">\n- Prefers oolong\n</relevant_long_term_memory>\n\nWhat should I drink?|",
            "model|Try sencha.|"
        );
        assertTrue(LiteRtSessionPolicy.canReuseConversation(
            "sess-mem", "Base prompt\n<relevant_long_term_memory>fact A</relevant_long_term_memory>", "", false, cachedTurns,
            "sess-mem", "Base prompt\n<relevant_long_term_memory>fact B</relevant_long_term_memory>", "", false, rawHistory
        ));
        assertTrue(LiteRtSessionPolicy.canReuseConversation(
            "sess-mem", "Base prompt", "", false, cachedTurns,
            "sess-mem", "Base prompt", "", false, reInjectedHistory
        ));

        // Actual user content edit MUST still invalidate the cached conversation!
        List<String> editedHistory = List.of(
            LiteRtSessionPolicy.normalizeTurnKey("user", "What should I eat?", ""),
            LiteRtSessionPolicy.normalizeTurnKey("model", "Try sencha.", "")
        );
        assertFalse(LiteRtSessionPolicy.canReuseConversation(
            "sess-mem", "Base prompt", "", false, cachedTurns,
            "sess-mem", "Base prompt", "", false, editedHistory
        ));
    }

    @Test
    public void batchesAdpfDecodeStepHintsAcrossWindowsAndTrailingTail() {
        LiteRtSessionPolicy.AdpfDecodeWindowTracker tracker = new LiteRtSessionPolicy.AdpfDecodeWindowTracker();
        long t0 = 1_000_000_000L;
        // First token establishes decode start (post-TTFT), emits no report yet.
        assertEquals(0L, tracker.onToken(t0));
        assertEquals(0L, tracker.onToken(t0 + 25_000_000L));
        assertEquals(0L, tracker.onToken(t0 + 50_000_000L));
        assertEquals(0L, tracker.onToken(t0 + 75_000_000L));
        // 4th decode token completes window (100ms total for 4 tokens).
        long window1 = tracker.onToken(t0 + 100_000_000L);
        assertEquals(100_000_000L, window1);
        assertEquals(1, tracker.getReportsEmitted());

        // Slow tokens trigger time-based report after >= 80ms with 2 tokens (scaled to 4-token target).
        assertEquals(0L, tracker.onToken(t0 + 145_000_000L));
        long window2 = tracker.onToken(t0 + 190_000_000L);
        assertEquals(180_000_000L, window2);
        assertEquals(2, tracker.getReportsEmitted());

        // Trailing 1-token partial window flushes on finish().
        assertEquals(0L, tracker.onToken(t0 + 220_000_000L));
        long tail = tracker.finish(t0 + 225_000_000L);
        assertEquals(140_000_000L, tail);
        assertEquals(3, tracker.getReportsEmitted());
        assertEquals(0L, tracker.finish(t0 + 230_000_000L));
    }
}
