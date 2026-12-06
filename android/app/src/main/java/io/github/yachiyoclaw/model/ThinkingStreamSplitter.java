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
    static final String KIND_RESET = "reset";

    interface DeltaConsumer {
        void accept(String kind, String chunk);
    }

    record Result(String reasoning, String text) {}

    private static final int MAX_PRE_OPENED_BUFFER_CHARS = 65_536;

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
    private final StringBuilder emittedBeforeFirstTag = new StringBuilder();
    private boolean inThinking;
    private boolean sawAnyTag;
    private boolean emittedVisibleBeforeFirstTag = false;
    private boolean preOpenedTrackingOverflow = false;
    private boolean trimNextReasoningLeadingNewline;
    private boolean trimNextVisibleLeading = false;
    private int suppressedThinkingChars = 0;
    private int suppressedThinkingChunks = 0;

    ThinkingStreamSplitter(boolean emitReasoning) {
        this(emitReasoning, false);
    }

    ThinkingStreamSplitter(boolean emitReasoning, boolean startsPreOpened) {
        this.emitReasoning = emitReasoning;
        this.inThinking = startsPreOpened;
        this.sawAnyTag = startsPreOpened;
        this.trimNextReasoningLeadingNewline = startsPreOpened;
    }

    int suppressedThinkingChars() {
        return suppressedThinkingChars;
    }

    int suppressedThinkingChunks() {
        return suppressedThinkingChunks;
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
        return split(raw, emitReasoning, false);
    }

    static Result split(String raw, boolean emitReasoning, boolean forceStartsPreOpened) {
        if (raw == null || raw.isEmpty()) return new Result("", "");
        String lower = asciiLower(raw);
        TagMatch earliestOpen = findEarliestTag(lower, OPEN_TAGS);
        TagMatch earliestClose = findEarliestTag(lower, CLOSE_TAGS);
        // Handle DeepSeek-R1 / QwQ templates that pre-open <think> at the end of the prompt
        // so output starts immediately with reasoning followed by an orphan </think> or <channel|>.
        boolean startsPreOpened = forceStartsPreOpened
            || (earliestClose != null && (earliestOpen == null || earliestClose.index < earliestOpen.index));
        StringBuilder reasoning = new StringBuilder();
        StringBuilder text = new StringBuilder();
        ThinkingStreamSplitter splitter = new ThinkingStreamSplitter(emitReasoning, startsPreOpened);
        DeltaConsumer collector = (kind, chunk) -> {
            if (KIND_RESET.equals(kind)) {
                reasoning.setLength(0);
                text.setLength(0);
            } else if (StreamDeltaBatcher.KIND_REASONING.equals(kind)) {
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
                    if (!sawAnyTag && !preOpenedTrackingOverflow) {
                        // First tag ever seen is a closing tag: this output came from a pre-opened
                        // thinking template (e.g. DeepSeek-R1 / QwQ). Reset any prematurely streamed
                        // visible text and reclassify it cleanly as reasoning.
                        sawAnyTag = true;
                        String inlinePrefix = orphanClose.index > 0 ? current.substring(0, orphanClose.index) : "";
                        String recovered = emittedBeforeFirstTag.toString() + inlinePrefix;
                        emittedBeforeFirstTag.setLength(0);
                        if (emittedVisibleBeforeFirstTag) {
                            emittedVisibleBeforeFirstTag = false;
                            consumer.accept(KIND_RESET, "");
                        }
                        trimNextReasoningLeadingNewline = true;
                        emitReasoningChunk(recovered, consumer);
                        trimNextReasoningLeadingNewline = false;
                    } else {
                        // Stray closing tag after a prior block: preserve visible prefix and strip raw tag.
                        if (orphanClose.index > 0) {
                            emitVisible(current.substring(0, orphanClose.index), consumer);
                        }
                    }
                    buffer.delete(0, orphanClose.index + orphanClose.length);
                    trimNextVisibleLeading = true;
                    continue;
                }
                if (open != null) {
                    sawAnyTag = true;
                    emittedBeforeFirstTag.setLength(0);
                    emittedVisibleBeforeFirstTag = false;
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
        if (value.isEmpty()) return;
        if (emitReasoning) {
            consumer.accept(StreamDeltaBatcher.KIND_REASONING, value);
        } else {
            suppressedThinkingChars += value.length();
            suppressedThinkingChunks++;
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
            if (!sawAnyTag && !preOpenedTrackingOverflow) {
                if (emittedBeforeFirstTag.length() + value.length() <= MAX_PRE_OPENED_BUFFER_CHARS) {
                    emittedBeforeFirstTag.append(value);
                } else {
                    emittedBeforeFirstTag.setLength(0);
                    preOpenedTrackingOverflow = true;
                }
                emittedVisibleBeforeFirstTag = true;
            }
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
