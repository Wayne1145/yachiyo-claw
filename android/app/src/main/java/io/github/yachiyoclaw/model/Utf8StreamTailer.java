package io.github.yachiyoclaw.model;

import java.io.Closeable;
import java.io.File;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;

/**
 * Tails a growing UTF-8 stream file without splitting multi-byte characters (CJK/emoji) across
 * read boundaries and handles file truncation cleanly on retries.
 */
final class Utf8StreamTailer implements Closeable {
    private static final int MAX_READ_BYTES = 256 * 1024;
    private long offset = 0L;
    private byte[] carry = new byte[0];
    private boolean truncated = false;
    private RandomAccessFile reader;
    private File openedFile;

    boolean consumeTruncated() {
        boolean result = truncated;
        truncated = false;
        return result;
    }

    String readAvailable(File streamFile) {
        if (streamFile == null || !streamFile.isFile()) return "";
        long length = streamFile.length();
        if (length <= 0L) return "";
        if (length < offset) {
            // The isolated service truncated/recreated the stream file on a fresh attempt or reset.
            reset();
            truncated = true;
        }
        if (length <= offset) return "";
        try {
            RandomAccessFile handle = ensureOpen(streamFile);
            handle.seek(offset);
            int toRead = (int) Math.min(length - offset, MAX_READ_BYTES);
            byte[] buffer = new byte[toRead];
            int read = handle.read(buffer);
            if (read <= 0) return "";
            offset += read;
            return decodeCompleteUtf8(buffer, read);
        } catch (Exception ignored) {
            closeReaderOnly();
            return "";
        }
    }

    String drainFinal(File streamFile) {
        StringBuilder drained = new StringBuilder();
        for (int pass = 0; pass < 32; pass++) {
            String next = readAvailable(streamFile);
            if (next.isEmpty()) break;
            drained.append(next);
        }
        if (carry.length > 0) {
            drained.append(new String(carry, StandardCharsets.UTF_8));
            carry = new byte[0];
        }
        close();
        return drained.toString();
    }

    private String decodeCompleteUtf8(byte[] fresh, int freshLen) {
        byte[] combined;
        int totalLen;
        if (carry.length == 0) {
            combined = fresh;
            totalLen = freshLen;
        } else {
            totalLen = carry.length + freshLen;
            combined = new byte[totalLen];
            System.arraycopy(carry, 0, combined, 0, carry.length);
            System.arraycopy(fresh, 0, combined, carry.length, freshLen);
        }
        int completeLen = completeUtf8PrefixLength(combined, totalLen);
        if (completeLen < totalLen) {
            carry = Arrays.copyOfRange(combined, completeLen, totalLen);
        } else {
            carry = new byte[0];
        }
        return completeLen == 0 ? "" : new String(combined, 0, completeLen, StandardCharsets.UTF_8);
    }

    static int completeUtf8PrefixLength(byte[] bytes, int length) {
        if (length <= 0) return 0;
        int last = bytes[length - 1] & 0xFF;
        if ((last & 0x80) == 0) return length;

        // Walk back over continuation bytes (10xxxxxx), at most 3 bytes.
        int index = length - 1;
        int continuations = 0;
        while (index > 0 && continuations < 3 && (bytes[index] & 0xC0) == 0x80) {
            index--;
            continuations++;
        }
        int lead = bytes[index] & 0xFF;
        int expectedLen;
        if ((lead & 0xE0) == 0xC0) expectedLen = 2;
        else if ((lead & 0xF0) == 0xE0) expectedLen = 3;
        else if ((lead & 0xF8) == 0xF0) expectedLen = 4;
        else return length; // Stray continuation or invalid byte; do not hold it forever.

        int available = length - index;
        return available < expectedLen ? index : length;
    }

    private RandomAccessFile ensureOpen(File streamFile) throws IOException {
        if (reader != null && streamFile.equals(openedFile)) return reader;
        closeReaderOnly();
        reader = new RandomAccessFile(streamFile, "r");
        openedFile = streamFile;
        return reader;
    }

    private void reset() {
        closeReaderOnly();
        offset = 0L;
        carry = new byte[0];
    }

    private void closeReaderOnly() {
        if (reader != null) {
            try { reader.close(); } catch (IOException ignored) {}
            reader = null;
            openedFile = null;
        }
    }

    @Override
    public void close() {
        closeReaderOnly();
    }
}
