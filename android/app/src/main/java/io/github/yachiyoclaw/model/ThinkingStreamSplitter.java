package io.github.yachiyoclaw.model;

import java.util.Locale;

/**
 * Streaming and batch state machine that separates thinking blocks
 * ({@code <think>...</think>} and Gemma 4 {@code <|thought>...<thought|>})
 * from visible assistant text so raw reasoning tags never leak into chat bubbles.
 */
final class ThinkingStreamSplitter {
    interface DeltaConsumer {
        void accept(String kind, String chunk);
    }

    record Result(String reasoning, String text) {}

    private static final String[] OPEN_TAGS = {
        "<think>",
        "<|thought|>",
        "<|thought>",
    };

    private static final String[] CLOSE_TAGS = {
        "</think>",
        "</|thought|>",
        "<thought|>",
    };

    private static final int MAX_OPEN_LEN = maxLength(OPEN_TAGS);
    private static final int MAX_CLOSE_LEN = maxLength(CLOSE_TAGS);

    private final boolean emitReasoning;
    private final StringBuilder buffer = new StringBuilder();
    private boolean inThinking = false;
    private boolean trimNextVisibleLeading = false;

    ThinkingStreamSplitter(boolean emitReasoning) {
        this.emitReasoning = emitReasoning;
    }

    void push(String chunk, DeltaConsumer consumer) {
        if (chunk == null || chunk.isEmpty()) return;
        buffer.append(chunk);
        drain(false, consumer);
    }

    void finish(DeltaConsumer consumer) {
        drain(true, consumer);
    }

    static Result split(String raw, boolean emitReasoning) {
        if (raw == null || raw.isEmpty()) return new Result("", "");
        StringBuilder reasoning = new StringBuilder();
        StringBuilder text = new StringBuilder();
        ThinkingStreamSplitter splitter = new ThinkingStreamSplitter(emitReasoning);
        DeltaConsumer collector = (kind, chunk) -> {
            if (StreamDeltaBatcher.KIND_REASONING.equals(kind)) {
                reasoning.append(chunk);
            } else {
                text.append(chunk);
            }
        };
        splitter.push(raw, collector);
        splitter.finish(collector);
        return new Result(reasoning.toString(), text.toString());
    }

    private void drain(boolean eof, DeltaConsumer consumer) {
        while (buffer.length() > 0) {
            String current = buffer.toString();
            String lower = current.toLowerCase(Locale.ROOT);
            if (!inThinking) {
                TagMatch open = findEarliestTag(lower, OPEN_TAGS);
                if (open != null) {
                    if (open.index > 0) {
                        emitVisible(current.substring(0, open.index), consumer);
                    }
                    buffer.delete(0, open.index + open.length);
                    inThinking = true;
                    continue;
                }
                int holdBack = eof ? 0 : partialSuffixLength(lower, OPEN_TAGS, MAX_OPEN_LEN);
                int emitLen = current.length() - holdBack;
                if (emitLen <= 0) return;
                emitVisible(current.substring(0, emitLen), consumer);
                buffer.delete(0, emitLen);
                if (holdBack > 0) return;
            } else {
                TagMatch close = findEarliestTag(lower, CLOSE_TAGS);
                if (close != null) {
                    if (close.index > 0 && emitReasoning) {
                        consumer.accept(StreamDeltaBatcher.KIND_REASONING, current.substring(0, close.index));
                    }
                    buffer.delete(0, close.index + close.length);
                    inThinking = false;
                    trimNextVisibleLeading = true;
                    continue;
                }
                int holdBack = eof ? 0 : partialSuffixLength(lower, CLOSE_TAGS, MAX_CLOSE_LEN);
                int emitLen = current.length() - holdBack;
                if (emitLen <= 0) return;
                if (emitReasoning) {
                    consumer.accept(StreamDeltaBatcher.KIND_REASONING, current.substring(0, emitLen));
                }
                buffer.delete(0, emitLen);
                if (holdBack > 0) return;
            }
        }
    }

    private void emitVisible(String chunk, DeltaConsumer consumer) {
        if (chunk.isEmpty()) return;
        String value = chunk;
        if (trimNextVisibleLeading) {
            int idx = 0;
            while (idx < value.length() && Character.isWhitespace(value.charAt(idx))) {
                idx++;
            }
            if (idx == value.length()) {
                return;
            }
            value = value.substring(idx);
            trimNextVisibleLeading = false;
        }
        if (!value.isEmpty()) {
            consumer.accept(StreamDeltaBatcher.KIND_TEXT, value);
        }
    }

    private record TagMatch(int index, int length) {}

    private static TagMatch findEarliestTag(String lower, String[] tags) {
        int bestIdx = -1;
        int bestLen = 0;
        for (String tag : tags) {
            int idx = lower.indexOf(tag);
            if (idx >= 0 && (bestIdx < 0 || idx < bestIdx || (idx == bestIdx && tag.length() > bestLen))) {
                bestIdx = idx;
                bestLen = tag.length();
            }
        }
        return bestIdx >= 0 ? new TagMatch(bestIdx, bestLen) : null;
    }

    private static int partialSuffixLength(String lower, String[] tags, int maxTagLen) {
        int limit = Math.min(lower.length(), maxTagLen - 1);
        for (int len = limit; len >= 1; len--) {
            String suffix = lower.substring(lower.length() - len);
            for (String tag : tags) {
                if (tag.startsWith(suffix)) return len;
            }
        }
        return 0;
    }

    private static int maxLength(String[] tags) {
        int max = 0;
        for (String tag : tags) {
            if (tag.length() > max) max = tag.length();
        }
        return max;
    }
}
