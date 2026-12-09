package io.github.yachiyoclaw.model;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.Test;

public final class StreamChunkPipelineTest {
    @Test
    public void flushesFirstTokenImmediatelyThenCoalescesByTimeAndBytes() throws Exception {
        ByteArrayOutputStream sink = new ByteArrayOutputStream();
        AtomicInteger flushes = new AtomicInteger(0);
        OutputStream counting = new OutputStream() {
            @Override
            public void write(int value) {
                sink.write(value);
            }

            @Override
            public void write(byte[] bytes, int offset, int length) {
                sink.write(bytes, offset, length);
            }

            @Override
            public void flush() throws IOException {
                sink.flush();
                flushes.incrementAndGet();
            }

            @Override
            public void close() throws IOException {
                sink.close();
            }
        };

        try (StreamChunkWriter writer = new StreamChunkWriter(counting, 16L, 64)) {
            // Token 0 flushes immediately (zero TTFT batching delay).
            writer.append("Hi", 100L);
            assertEquals(1, flushes.get());

            // Rapid small tokens within 16ms and < 64 bytes stay coalesced.
            writer.append(" there", 104L);
            writer.append(", world", 108L);
            assertEquals(1, flushes.get());

            // Crossing the 16ms cadence triggers a flush.
            writer.append("!", 120L);
            assertEquals(2, flushes.get());

            // Crossing the 64-byte threshold triggers an immediate flush even within 16ms.
            writer.append("0123456789".repeat(7), 122L);
            assertEquals(3, flushes.get());

            writer.append(" tail", 125L);
            assertEquals(3, flushes.get());
        }
        // close() flushes the final buffered tail.
        assertEquals(4, flushes.get());
        assertEquals("Hi there, world!" + "0123456789".repeat(7) + " tail", sink.toString(StandardCharsets.UTF_8));
    }

    @Test
    public void utf8TailerPreservesSplitMultiByteCjkAndEmojiAcrossByteBoundaries() throws Exception {
        File streamFile = File.createTempFile("yachiyo-utf8-stream", ".stream");
        String expected = "你好世界🚀Gemma 4 速度起飞 café!";
        byte[] allBytes = expected.getBytes(StandardCharsets.UTF_8);
        try (Utf8StreamTailer tailer = new Utf8StreamTailer()) {
            StringBuilder assembled = new StringBuilder();
            // Write one byte at a time to force every multi-byte character to split across reads.
            try (FileOutputStream writer = new FileOutputStream(streamFile)) {
                for (byte value : allBytes) {
                    writer.write(value);
                    writer.flush();
                    assembled.append(tailer.readAvailable(streamFile));
                }
            }
            assembled.append(tailer.drainFinal(streamFile));
            assertEquals(expected, assembled.toString());
        } finally {
            streamFile.delete();
        }
    }

    @Test
    public void utf8TailerRecoversCleanlyAfterStreamTruncationOnRetry() throws Exception {
        File streamFile = File.createTempFile("yachiyo-utf8-retry", ".stream");
        try (Utf8StreamTailer tailer = new Utf8StreamTailer()) {
            try (FileOutputStream writer = new FileOutputStream(streamFile)) {
                writer.write("first attempt output that crashed".getBytes(StandardCharsets.UTF_8));
            }
            assertEquals("first attempt output that crashed", tailer.readAvailable(streamFile));

            // Simulate retry truncating the stream file to a shorter output.
            try (FileOutputStream writer = new FileOutputStream(streamFile, false)) {
                writer.write("retry ok".getBytes(StandardCharsets.UTF_8));
            }
            assertEquals("retry ok", tailer.drainFinal(streamFile));
            assertTrue(tailer.consumeTruncated());
            assertFalse(tailer.consumeTruncated());
        } finally {
            streamFile.delete();
        }
    }

    @Test
    public void streamChunkWriterResetTruncatesFileAndSignalsTailer() throws Exception {
        File streamFile = File.createTempFile("yachiyo-chunk-reset", ".stream");
        try (StreamChunkWriter writer = new StreamChunkWriter(streamFile);
             Utf8StreamTailer tailer = new Utf8StreamTailer()) {
            writer.append("premature thought leak", 10L);
            assertEquals("premature thought leak", tailer.readAvailable(streamFile));
            assertFalse(tailer.consumeTruncated());

            writer.reset();
            writer.append("clean reply", 20L);
            assertEquals("clean reply", tailer.readAvailable(streamFile));
            assertTrue(tailer.consumeTruncated());
        } finally {
            streamFile.delete();
        }
    }
}
