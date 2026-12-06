package io.github.yachiyoclaw.model;

/**
 * Coalesces high-frequency text and reasoning token deltas before crossing Android Binder IPC.
 * Always flushes the very first chunk of each stream kind immediately for zero TTFT overhead,
 * flushes on kind transitions so reasoning and answer text never interleave, and caps single
 * emissions well below Binder's transaction ceiling.
 */
final class StreamDeltaBatcher {
    static final String KIND_TEXT = "text";
    static final String KIND_REASONING = "reasoning";
    static final long DEFAULT_FLUSH_INTERVAL_MS = 12L;
    static final int DEFAULT_FLUSH_CHARS = 48;
    static final int MAX_CHUNK_CHARS = 32 * 1024;

    interface Sink {
        void emit(String kind, String chunk);
    }

    private final Sink sink;
    private final long flushIntervalMs;
    private final int flushChars;
    private final StringBuilder pending = new StringBuilder();
    private String pendingKind = null;
    private boolean firstTextFlushed = false;
    private boolean firstReasoningFlushed = false;
    private long lastFlushMs = 0L;

    StreamDeltaBatcher(Sink sink) {
        this(sink, DEFAULT_FLUSH_INTERVAL_MS, DEFAULT_FLUSH_CHARS);
    }

    StreamDeltaBatcher(Sink sink, long flushIntervalMs, int flushChars) {
        this.sink = sink;
        this.flushIntervalMs = Math.max(1L, flushIntervalMs);
        this.flushChars = Math.max(1, flushChars);
    }

    synchronized void append(String kind, String chunk, long nowMs) {
        if (chunk == null || chunk.isEmpty()) return;
        String normalizedKind = KIND_REASONING.equals(kind) ? KIND_REASONING : KIND_TEXT;
        if (pendingKind != null && !pendingKind.equals(normalizedKind) && pending.length() > 0) {
            emitPending(nowMs);
        }
        pendingKind = normalizedKind;
        pending.append(chunk);

        boolean isFirst = KIND_REASONING.equals(normalizedKind) ? !firstReasoningFlushed : !firstTextFlushed;
        if (isFirst || pending.length() >= flushChars || nowMs - lastFlushMs >= flushIntervalMs) {
            emitPending(nowMs);
        }
    }

    synchronized void flush(long nowMs) {
        if (pending.length() > 0 && pendingKind != null) {
            emitPending(nowMs);
        }
    }

    private void emitPending(long nowMs) {
        String kind = pendingKind;
        String text = pending.toString();
        pending.setLength(0);
        if (KIND_REASONING.equals(kind)) firstReasoningFlushed = true;
        else firstTextFlushed = true;
        lastFlushMs = nowMs;

        int offset = 0;
        while (offset < text.length()) {
            int end = Math.min(text.length(), offset + MAX_CHUNK_CHARS);
            // Avoid splitting a UTF-16 surrogate pair across Binder chunks.
            if (end < text.length() && Character.isHighSurrogate(text.charAt(end - 1))) {
                end = Math.max(offset + 1, end - 1);
            }
            sink.emit(kind, text.substring(offset, end));
            offset = end;
        }
    }
}
