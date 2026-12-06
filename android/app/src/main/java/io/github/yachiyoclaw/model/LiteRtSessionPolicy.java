package io.github.yachiyoclaw.model;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Pattern;
import org.json.JSONObject;

/** Pure policy helpers for LiteRT-LM engine caching, persistent shader cache keys, and conversation reuse. */
final class LiteRtSessionPolicy {
    record EngineInitAttempt(boolean speculativeDecoding, boolean visionOnGpu) {}

    private static final Pattern EPHEMERAL_MEMORY_BLOCK_PATTERN = Pattern.compile(
        "<(?:relevant_long_term_memory|long_term_memory)(?:\\s[^>]*)?>.*?</(?:relevant_long_term_memory|long_term_memory)>",
        Pattern.DOTALL | Pattern.CASE_INSENSITIVE
    );
    private static final Pattern RELEVANT_MEMORY_BLOCK_PATTERN = Pattern.compile(
        "<relevant_long_term_memory(?:\\s[^>]*)?>.*?</relevant_long_term_memory>",
        Pattern.DOTALL | Pattern.CASE_INSENSITIVE
    );
    private static final Pattern MULTI_BLANK_LINES_PATTERN = Pattern.compile("\\n{3,}");

    /**
     * Batched ADPF decode step tracker for API 31+ PerformanceHintManager sessions.
     * Reports rolling 4-token decode windows (or >= 80ms cadence) so the OS scheduler receives
     * continuous frame-budget hints during long generations instead of a single post-turn sample.
     */
    static final class AdpfDecodeWindowTracker {
        static final int WINDOW_TOKENS = 4;
        static final long TOKEN_TARGET_NS = 33_333_333L;
        static final long WINDOW_TARGET_NS = TOKEN_TARGET_NS * WINDOW_TOKENS;
        static final long MIN_REPORT_INTERVAL_NS = 80_000_000L;
        static final long MIN_ACTUAL_NS = 1_000_000L;
        static final long MAX_ACTUAL_NS = 2_000_000_000L;

        private long windowStartNs = 0L;
        private int tokensInWindow = 0;
        private int reportsEmitted = 0;

        /** Records a decode token timestamp and returns a positive duration (ns) when a window should be reported. */
        long onToken(long nowNanos) {
            if (windowStartNs == 0L) {
                // Anchor right after TTFT so prefill latency does not skew decode-step hints.
                windowStartNs = nowNanos;
                tokensInWindow = 0;
                return 0L;
            }
            tokensInWindow++;
            long elapsed = nowNanos - windowStartNs;
            if (elapsed <= 0L) return 0L;
            if (tokensInWindow >= WINDOW_TOKENS || (tokensInWindow >= 2 && elapsed >= MIN_REPORT_INTERVAL_NS)) {
                long normalized = normalizeDuration(elapsed, tokensInWindow);
                windowStartNs = nowNanos;
                tokensInWindow = 0;
                reportsEmitted++;
                return normalized;
            }
            return 0L;
        }

        /** Flushes any remaining partial decode window at turn completion; returns 0 if nothing to report. */
        long finish(long nowNanos) {
            if (windowStartNs == 0L || tokensInWindow <= 0) {
                windowStartNs = 0L;
                tokensInWindow = 0;
                return 0L;
            }
            long elapsed = Math.max(1L, nowNanos - windowStartNs);
            long normalized = normalizeDuration(elapsed, tokensInWindow);
            windowStartNs = 0L;
            tokensInWindow = 0;
            reportsEmitted++;
            return normalized;
        }

        int getReportsEmitted() {
            return reportsEmitted;
        }

        private static long normalizeDuration(long elapsedNs, int tokenCount) {
            long scaled = (elapsedNs * WINDOW_TOKENS) / Math.max(1, tokenCount);
            if (scaled < MIN_ACTUAL_NS) return MIN_ACTUAL_NS;
            if (scaled > MAX_ACTUAL_NS) return MAX_ACTUAL_NS;
            return scaled;
        }
    }

    private LiteRtSessionPolicy() {}

    /**
     * Builds the ordered initialization ladder for a single LiteRT-LM backend candidate:
     * 1. GPU/NPU with MTP speculative decoding when the model bundle advertises support.
     * 2. GPU/NPU standard decode (falls back before abandoning hardware acceleration).
     * 3. GPU text LLM + CPU vision encoder when multimodal GPU vision init fails.
     */
    static List<EngineInitAttempt> engineInitAttempts(
        String backendCandidate,
        boolean supportsSpeculativeDecoding,
        boolean needsVision
    ) {
        String normalized = AccelerationPolicy.normalizeBackend(backendCandidate);
        List<EngineInitAttempt> attempts = new ArrayList<>();
        boolean isGpu = AccelerationPolicy.BACKEND_GPU.equals(normalized);
        boolean isNpu = AccelerationPolicy.BACKEND_NPU.equals(normalized);
        if ((isGpu || isNpu) && supportsSpeculativeDecoding) {
            attempts.add(new EngineInitAttempt(true, isGpu && needsVision));
        }
        attempts.add(new EngineInitAttempt(false, isGpu && needsVision));
        if (isGpu && needsVision) {
            attempts.add(new EngineInitAttempt(false, false));
        }
        return attempts;
    }

    static boolean canReuseEngine(
        String loadedPath,
        int loadedMaxNumTokens,
        String loadedRequestedBackend,
        String loadedActiveBackend,
        int loadedCpuThreads,
        boolean loadedVisionEnabled,
        boolean loadedAudioEnabled,
        String requestedPath,
        int requiredMaxNumTokens,
        String requestedBackend,
        int cpuThreads,
        boolean needsVision,
        boolean needsAudio
    ) {
        if (loadedPath == null || !loadedPath.equals(requestedPath)) return false;
        if (loadedMaxNumTokens < requiredMaxNumTokens) return false;
        if (loadedRequestedBackend == null || !loadedRequestedBackend.equals(requestedBackend)) return false;
        if ("CPU".equalsIgnoreCase(loadedActiveBackend) && loadedCpuThreads != cpuThreads) return false;
        if (needsVision && !loadedVisionEnabled) return false;
        if (needsAudio && !loadedAudioEnabled) return false;
        return true;
    }

    static boolean canReuseConversation(
        String cachedSessionId,
        String cachedSystemInstruction,
        String cachedToolsSignature,
        boolean cachedEnableThinking,
        List<String> cachedTurns,
        String sessionId,
        String systemInstruction,
        String toolsSignature,
        boolean enableThinking,
        List<String> incomingHistory
    ) {
        if (cachedTurns == null || incomingHistory == null) return false;
        String normCachedSession = normalizeSession(cachedSessionId);
        String normSession = normalizeSession(sessionId);
        if (!normCachedSession.equals(normSession)) return false;
        if (!stripRelevantMemoryBlocks(cachedSystemInstruction).equals(stripRelevantMemoryBlocks(systemInstruction))) {
            return false;
        }
        if (!safe(cachedToolsSignature).equals(safe(toolsSignature))) return false;
        if (cachedEnableThinking != enableThinking) return false;
        if (cachedTurns.size() != incomingHistory.size()) return false;
        for (int index = 0; index < cachedTurns.size(); index++) {
            String left = normalizeCachedTurnForComparison(cachedTurns.get(index));
            String right = normalizeCachedTurnForComparison(incomingHistory.get(index));
            if (!left.equals(right)) return false;
        }
        return true;
    }

    static String toolsSignature(JSONObject definitions) {
        if (definitions == null || definitions.length() == 0) return "";
        Map<String, String> entries = new LinkedHashMap<>();
        for (Iterator<String> keys = definitions.keys(); keys.hasNext();) {
            String name = keys.next();
            JSONObject def = definitions.optJSONObject(name);
            String body = def == null ? "" : (def.optString("description") + "|" + def.opt("inputSchema"));
            entries.put(name, body);
        }
        return toolsSignature(entries);
    }

    static String toolsSignature(Map<String, String> canonicalToolEntries) {
        if (canonicalToolEntries == null || canonicalToolEntries.isEmpty()) return "";
        List<String> names = new ArrayList<>(canonicalToolEntries.keySet());
        Collections.sort(names);
        StringBuilder canonical = new StringBuilder();
        for (String name : names) {
            canonical.append(name).append('=').append(safe(canonicalToolEntries.get(name))).append('\n');
        }
        return sha256Prefix(canonical.toString(), 24);
    }

    static final String ERROR_PROCESS_RESTARTING = "local_inference_process_restarting";

    static String cacheDirKey(String modelPath, String backendName) {
        String normalizedPath = modelPath == null ? "" : modelPath.trim();
        String normalizedBackend = AccelerationPolicy.normalizeBackend(backendName);
        return normalizedBackend + "-" + sha256Prefix(normalizedPath + "|" + normalizedBackend, 16);
    }

    static String cacheDirPrefix(String modelPath, String backendName) {
        String normalizedPath = modelPath == null ? "" : modelPath.trim();
        String normalizedBackend = AccelerationPolicy.normalizeBackend(backendName);
        return normalizedBackend + "-" + sha256Prefix(normalizedPath + "|" + normalizedBackend, 12) + "-";
    }

    /**
     * Includes model size/mtime and OS build fingerprint so Adreno/Mali OpenCL driver OTA updates
     * or replaced model files never deserialize stale binary shader/weight caches.
     */
    static String cacheDirKey(
        String modelPath,
        String backendName,
        long modelSizeBytes,
        long modelLastModifiedMs,
        String buildFingerprint
    ) {
        String fingerprint = buildFingerprint == null ? "" : buildFingerprint.trim();
        String revision = sha256Prefix(modelSizeBytes + "|" + modelLastModifiedMs + "|" + fingerprint, 8);
        return cacheDirPrefix(modelPath, backendName) + revision;
    }

    static boolean shouldRetrySameBackendWithoutQuarantine(String errorCode) {
        return ERROR_PROCESS_RESTARTING.equals(errorCode);
    }

    static boolean shouldRetainTurn(boolean hasContents, boolean hasToolCalls) {
        return hasContents || hasToolCalls;
    }

    static String canonicalToolCallSignature(String name, Map<String, ?> arguments) {
        String cleanName = safe(name).trim();
        if (arguments == null || arguments.isEmpty()) return cleanName + "()";
        return cleanName + "(" + canonicalValue(arguments) + ")";
    }

    private static String canonicalValue(Object value) {
        if (value == null) return "null";
        if (value instanceof Map<?, ?> map) {
            List<String> keys = new ArrayList<>();
            for (Object key : map.keySet()) if (key != null) keys.add(String.valueOf(key));
            Collections.sort(keys);
            StringBuilder out = new StringBuilder();
            for (int index = 0; index < keys.size(); index++) {
                if (index > 0) out.append(',');
                String key = keys.get(index);
                out.append(key).append('=').append(canonicalValue(map.get(key)));
            }
            return out.toString();
        }
        if (value instanceof List<?> list) {
            StringBuilder out = new StringBuilder("[");
            for (int index = 0; index < list.size(); index++) {
                if (index > 0) out.append(',');
                out.append(canonicalValue(list.get(index)));
            }
            return out.append(']').toString();
        }
        return String.valueOf(value);
    }

    static String suppressTrailingThinkPrompt(String formattedPrompt, String rawTemplate, boolean enableThinking) {
        String prompt = safe(formattedPrompt);
        if (enableThinking || rawTemplate == null) return prompt;
        boolean usesThink = rawTemplate.contains("enable_thinking") || rawTemplate.contains("<think>");
        if (!usesThink) return prompt;
        int end = prompt.length();
        while (end > 0 && Character.isWhitespace(prompt.charAt(end - 1))) end--;
        String trimmed = prompt.substring(0, end);
        if (trimmed.endsWith("</think>")) return prompt;
        if (trimmed.endsWith("<think>")) {
            return (!prompt.isEmpty() && prompt.charAt(prompt.length() - 1) == '\n')
                ? prompt + "</think>\n\n"
                : prompt + "\n</think>\n\n";
        }
        return prompt + "<think>\n\n</think>\n\n";
    }

    /**
     * Strips volatile per-turn long-term memory injection blocks so multi-turn KV-cache prefix
     * matching stays stable when fresh memories are injected on Turn 2+.
     */
    static String stripEphemeralMemoryBlocks(String text) {
        if (text == null || text.isEmpty()) return "";
        String normalized = text.replace("\r\n", "\n");
        if (!normalized.contains("<")) return normalized.trim();
        String stripped = EPHEMERAL_MEMORY_BLOCK_PATTERN.matcher(normalized).replaceAll("");
        stripped = MULTI_BLANK_LINES_PATTERN.matcher(stripped).replaceAll("\n\n");
        return stripped.trim();
    }

    private static String stripRelevantMemoryBlocks(String text) {
        if (text == null || text.isEmpty()) return "";
        String normalized = text.replace("\r\n", "\n");
        if (!normalized.contains("<")) return normalized;
        String stripped = RELEVANT_MEMORY_BLOCK_PATTERN.matcher(normalized).replaceAll("");
        stripped = MULTI_BLANK_LINES_PATTERN.matcher(stripped).replaceAll("\n\n");
        return stripped.trim();
    }

    private static String normalizeCachedTurnForComparison(String turnKey) {
        if (turnKey == null || turnKey.isEmpty()) return "";
        int firstBar = turnKey.indexOf('|');
        int lastBar = turnKey.lastIndexOf('|');
        if (firstBar >= 0 && lastBar > firstBar) {
            String role = turnKey.substring(0, firstBar).trim().toLowerCase(Locale.ROOT);
            String text = stripEphemeralMemoryBlocks(turnKey.substring(firstBar + 1, lastBar));
            String tools = turnKey.substring(lastBar + 1).trim();
            return role + "|" + text + "|" + tools;
        }
        return stripEphemeralMemoryBlocks(turnKey);
    }

    static String normalizeTurnKey(String role, String text, String toolSignature) {
        String cleanRole = role == null ? "" : role.trim().toLowerCase(Locale.ROOT);
        String cleanText = stripEphemeralMemoryBlocks(text);
        String cleanTools = toolSignature == null ? "" : toolSignature.trim();
        return cleanRole + "|" + cleanText + "|" + cleanTools;
    }

    static String sha256Prefix(String input, int hexChars) {
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] bytes = digest.digest((input == null ? "" : input).getBytes(StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder(bytes.length * 2);
            for (byte value : bytes) hex.append(String.format(Locale.ROOT, "%02x", value & 0xff));
            return hex.substring(0, Math.min(Math.max(1, hexChars), hex.length()));
        } catch (Exception error) {
            throw new IllegalStateException("litert_hash_failed", error);
        }
    }

    private static String normalizeSession(String sessionId) {
        return sessionId == null ? "" : sessionId.trim();
    }

    private static String safe(String value) {
        return value == null ? "" : value;
    }
}
