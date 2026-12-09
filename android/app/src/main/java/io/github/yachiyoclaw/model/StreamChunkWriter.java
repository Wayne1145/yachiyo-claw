package io.github.yachiyoclaw.model;

import java.io.BufferedOutputStream;
import java.io.Closeable;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;

/**
 * Coalesces high-frequency token writes to the IPC stream file while flushing the very first
 * visible chunk immediately so TTFT pays zero batching latency.
 */
final class StreamChunkWriter implements Closeable {
    static final long DEFAULT_FLUSH_INTERVAL_MS = 16L;
    static final int DEFAULT_FLUSH_BYTES = 64;

    private final File targetFile;
    private OutputStream output;
    private final long flushIntervalMs;
    private final int flushBytes;
    private boolean firstFlushed = false;
    private long lastFlushMs = 0L;
    private int pendingBytes = 0;

    StreamChunkWriter(File file) throws IOException {
        this(file, new BufferedOutputStream(new FileOutputStream(file), 8 * 1024), DEFAULT_FLUSH_INTERVAL_MS, DEFAULT_FLUSH_BYTES);
    }

    StreamChunkWriter(OutputStream output, long flushIntervalMs, int flushBytes) {
        this(null, output, flushIntervalMs, flushBytes);
    }

    private StreamChunkWriter(File targetFile, OutputStream output, long flushIntervalMs, int flushBytes) {
        this.targetFile = targetFile;
        this.output = output;
        this.flushIntervalMs = Math.max(1L, flushIntervalMs);
        this.flushBytes = Math.max(1, flushBytes);
    }

    void append(String chunk, long nowMs) throws IOException {
        if (chunk == null || chunk.isEmpty()) return;
        byte[] bytes = chunk.getBytes(StandardCharsets.UTF_8);
        output.write(bytes);
        pendingBytes += bytes.length;
        if (!firstFlushed) {
            output.flush();
            firstFlushed = true;
            lastFlushMs = nowMs;
            pendingBytes = 0;
            return;
        }
        if (pendingBytes >= flushBytes || nowMs - lastFlushMs >= flushIntervalMs) {
            output.flush();
            lastFlushMs = nowMs;
            pendingBytes = 0;
        }
    }

    void reset() throws IOException {
        pendingBytes = 0;
        firstFlushed = false;
        lastFlushMs = 0L;
        if (targetFile != null) {
            try {
                output.close();
            } catch (IOException ignored) {}
            output = new BufferedOutputStream(new FileOutputStream(targetFile, false), 8 * 1024);
        } else {
            output.flush();
        }
    }

    void flushNow() throws IOException {
        if (pendingBytes > 0) {
            output.flush();
            pendingBytes = 0;
        }
    }

    @Override
    public void close() throws IOException {
        try {
            flushNow();
        } finally {
            output.close();
        }
    }
}
