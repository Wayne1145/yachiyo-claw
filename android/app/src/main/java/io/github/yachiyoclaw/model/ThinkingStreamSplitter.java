package io.github.yachiyoclaw.model;

/**
 * Streaming and batch state machine that separates thinking blocks
 * ({@code <think>...</think>}, Gemma 4 official {@code <|channel>thought\n...<channel|>},
 * and {@code <|thought>...<thought|>}) from visible assistant text so raw reasoning tags
 * never leak into chat bubbles.
 *
 * Uses strict 1:1 ASCII-only lowercasing so multi-char Unicode case folding (e.g. U+0130)
 * can never shift substring offsets, and handles pre-opened thinking templates whose output
 * begins directly with reasoning followed by an orphan closing tag.
 */
final class ThinkingStreamSplitter {
    interface DeltaConsumer {
        void accept(String kind, String chunk);
    }

    record Result(String reasoning, String text) {}

    private static final String[] OPEN_TAGS = {
        "<|channel>thought",
        "<think>",
        "<|thought|>",
        "<|thought>",
    };

    private static final String[] CLOSE_TAGS = {
        "<channel|>",
        "</think>",
        "</|thought|>",
        "<thought|>",
    };

    private static final String[] ALL_TAGS = {
        "<|channel>thought",
        "<channel|>",
        "<think>",
        "</think>",
        "<|thought|>",
        "</|thought|>",
        "<|thought>",
        "<thought|>",
    };

    private static final int MAX_OPEN_LEN = maxLength(OPEN_TAGS);
    private static final int MAX_CLOSE_LEN = maxLength(CLOSE_TAGS);
    private static final int MAX_ALL_LEN = maxLength(ALL_TAGS);

    private final boolean emitReasoning;
    private final StringBuilder buffer = new StringBuilder();
    private boolean inThinking;
    private boolean trimNextReasoningLeadingNewline = false;
    private boolean trimNextVisibleLeading = false;

    ThinkingStreamSplitter(boolean emitReasoning) {
        this(emitReasoning, false);
    }

    ThinkingStreamSplitter(boolean emitReasoning, boolean initiallyThinking) {
        this.emitReasoning = emitReasoning;
        this.inThinking = initiallyThinking;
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
        String lower = asciiLower(raw);
        TagMatch earliestOpen = findEarliestTag(lower, OPEN_TAGS);
        TagMatch earliestClose = findEarliestTag(lower, CLOSE_TAGS);
        // Handle DeepSeek-R1 / QwQ templates that pre-open <think> at the end of the prompt
        // so output starts immediately with reasoning followed by an orphan </think> or <channel|>.
        boolean startsPreOpened = earliestClose != null
            && (earliestOpen == null || earliestClose.index < earliestOpen.index);
        StringBuilder reasoning = new StringBuilder();
        StringBuilder text = new StringBuilder();
        ThinkingStreamSplitter splitter = new ThinkingStreamSplitter(emitReasoning, startsPreOpened);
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
            String lower = asciiLower(current);
            if (!inThinking) {
                TagMatch open = findEarliestTag(lower, OPEN_TAGS);
                TagMatch orphanClose = findEarliestTag(lower, CLOSE_TAGS);
                if (orphanClose != null && (open == null || orphanClose.index < open.index)) {
                    // Stray closing tag from a pre-opened template: emit prior text if any and strip the raw tag.
                    if (orphanClose.index > 0) {
                        emitVisible(current.substring(0, orphanClose.index), consumer);
                    }
                    buffer.delete(0, orphanClose.index + orphanClose.length);
                    trimNextVisibleLeading = true;
                    continue;
                }
                if (open != null) {
                    if (open.index > 0) {
                        emitVisible(current.substring(0, open.index), consumer);
                    }
                    buffer.delete(0, open.index + open.length);
                    inThinking = true;
                    trimNextReasoningLeadingNewline = true;
                    continue;
                }
                int holdBack = eof ? 0 : partialSuffixLength(lower, ALL_TAGS, MAX_ALL_LEN);
                int emitLen = current.length() - holdBack;
                if (emitLen <= 0) return;
                emitVisible(current.substring(0, emitLen), consumer);
                buffer.delete(0, emitLen);
                if (holdBack > 0) return;
            } else {
                TagMatch close = findEarliestTag(lower, CLOSE_TAGS);
                if (close != null) {
                    if (close.index > 0) {
                        emitReasoningChunk(current.substring(0, close.index), consumer);
                    }
                    buffer.delete(0, close.index + close.length);
                    inThinking = false;
                    trimNextReasoningLeadingNewline = false;
                    trimNextVisibleLeading = true;
                    continue;
                }
                int holdBack = eof ? 0 : partialSuffixLength(lower, CLOSE_TAGS, MAX_CLOSE_LEN);
                int emitLen = current.length() - holdBack;
                if (emitLen <= 0) return;
                emitReasoningChunk(current.substring(0, emitLen), consumer);
                buffer.delete(0, emitLen);
                if (holdBack > 0) return;
            }
        }
    }

    private void emitReasoningChunk(String chunk, DeltaConsumer consumer) {
        if (chunk.isEmpty()) return;
        String value = chunk;
        if (trimNextReasoningLeadingNewline) {
            if (value.startsWith("\r\n")) {
                value = value.substring(2);
            } else if (value.charAt(0) == '\n' || value.charAt(0) == '\r') {
                value = value.substring(1);
            }
            trimNextReasoningLeadingNewline = false;
        }
        if (emitReasoning && !value.isEmpty()) {
            consumer.accept(StreamDeltaBatcher.KIND_REASONING, value);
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

    private static String asciiLower(String value) {
        char[] chars = value.toCharArray();
        for (int i = 0; i < chars.length; i++) {
            char ch = chars[i];
            if (ch >= 'A' && ch <= 'Z') {
                chars[i] = (char) (ch + 32);
            }
        }
        return new String(chars);
    }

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
