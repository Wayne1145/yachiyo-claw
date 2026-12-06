package io.github.yachiyoclaw.model;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.util.ArrayList;
import java.util.List;
import org.junit.Test;

public final class StreamDeltaBatcherTest {
    private record Emitted(String kind, String chunk) {}

    @Test
    public void flushesFirstReasoningAndFirstTextImmediatelyWithoutInterleaving() {
        List<Emitted> emitted = new ArrayList<>();
        StreamDeltaBatcher batcher = new StreamDeltaBatcher((kind, chunk) -> emitted.add(new Emitted(kind, chunk)), 12L, 48);

        // First reasoning chunk flushes immediately (0ms overhead).
        batcher.append(StreamDeltaBatcher.KIND_REASONING, "Think ", 100L);
        assertEquals(List.of(new Emitted("reasoning", "Think ")), emitted);

        // Subsequent small reasoning chunks coalesce inside the 12ms window.
        batcher.append(StreamDeltaBatcher.KIND_REASONING, "step 1", 102L);
        batcher.append(StreamDeltaBatcher.KIND_REASONING, " step 2", 104L);
        assertEquals(1, emitted.size());

        // Switching to text flushes pending reasoning BEFORE emitting first text immediately.
        batcher.append(StreamDeltaBatcher.KIND_TEXT, "Answer", 106L);
        assertEquals(
            List.of(
                new Emitted("reasoning", "Think "),
                new Emitted("reasoning", "step 1 step 2"),
                new Emitted("text", "Answer")
            ),
            emitted
        );
    }

    @Test
    public void coalescesByIntervalAndCharThresholdAndFlushesTail() {
        List<Emitted> emitted = new ArrayList<>();
        StreamDeltaBatcher batcher = new StreamDeltaBatcher((kind, chunk) -> emitted.add(new Emitted(kind, chunk)), 12L, 10);

        batcher.append(StreamDeltaBatcher.KIND_TEXT, "A", 1000L); // first text -> immediate
        batcher.append(StreamDeltaBatcher.KIND_TEXT, "bc", 1002L);
        batcher.append(StreamDeltaBatcher.KIND_TEXT, "de", 1005L);
        assertEquals(1, emitted.size());

        // Interval reached (1012 - 1000 >= 12) -> flush coalesced batch.
        batcher.append(StreamDeltaBatcher.KIND_TEXT, "f", 1012L);
        assertEquals(2, emitted.size());
        assertEquals("bcdef", emitted.get(1).chunk());

        // Char threshold reached (>= 10) within 2ms -> flush immediately.
        batcher.append(StreamDeltaBatcher.KIND_TEXT, "1234567890", 1014L);
        assertEquals(3, emitted.size());
        assertEquals("1234567890", emitted.get(2).chunk());

        // Residual tail waits until explicit flush().
        batcher.append(StreamDeltaBatcher.KIND_TEXT, "end", 1015L);
        assertEquals(3, emitted.size());
        batcher.flush(1016L);
        assertEquals(4, emitted.size());
        assertEquals("end", emitted.get(3).chunk());
    }

    @Test
    public void splitsOversizedChunksWithoutBreakingUtf16SurrogatePairs() {
        List<Emitted> emitted = new ArrayList<>();
        StreamDeltaBatcher batcher = new StreamDeltaBatcher((kind, chunk) -> emitted.add(new Emitted(kind, chunk)));

        StringBuilder payload = new StringBuilder(StreamDeltaBatcher.MAX_CHUNK_CHARS + 16);
        for (int i = 0; i < StreamDeltaBatcher.MAX_CHUNK_CHARS - 1; i++) {
            payload.append('x');
        }
        // Place a surrogate pair straddling the MAX_CHUNK_CHARS boundary.
        payload.append("\uD83D\uDE00tail");
        String expected = payload.toString();

        batcher.append(StreamDeltaBatcher.KIND_TEXT, expected, 50L);

        assertEquals(2, emitted.size());
        String first = emitted.get(0).chunk();
        String second = emitted.get(1).chunk();
        assertTrue(first.length() <= StreamDeltaBatcher.MAX_CHUNK_CHARS);
        assertFalse(Character.isHighSurrogate(first.charAt(first.length() - 1)));
        assertFalse(Character.isLowSurrogate(second.charAt(0)));
        assertEquals(expected, first + second);
    }

    @Test
    public void ignoresEmptyChunksAndNormalizesUnknownKindsToText() {
        List<Emitted> emitted = new ArrayList<>();
        StreamDeltaBatcher batcher = new StreamDeltaBatcher((kind, chunk) -> emitted.add(new Emitted(kind, chunk)));

        batcher.append(StreamDeltaBatcher.KIND_TEXT, null, 1L);
        batcher.append(StreamDeltaBatcher.KIND_TEXT, "", 2L);
        batcher.flush(3L);
        assertTrue(emitted.isEmpty());

        batcher.append("custom", "hello", 4L);
        assertEquals(List.of(new Emitted(StreamDeltaBatcher.KIND_TEXT, "hello")), emitted);
    }
}
