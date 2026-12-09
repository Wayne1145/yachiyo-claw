package io.github.yachiyoclaw.download;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.RandomAccessFile;
import java.net.HttpURLConnection;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.security.DigestInputStream;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.BitSet;
import java.util.Base64;
import java.util.List;
import java.util.Properties;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicLongArray;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.locks.ReentrantLock;

/**
 * Shared ranged transfer engine. URL and redirect validation remain owned by each caller.
 * The engine is intentionally free of Android {@code Context}: the desired thread count is passed
 * in so the core is unit-testable against a plain local HTTP server.
 */
public final class DownloadTransfer {
    private static final int BUFFER = 128 * 1024;
    private static final int PLAN_SCHEMA = 1;
    private static final int CHUNK_PLAN_SCHEMA = 2;
    private static final String PLAN_FILE = "plan.properties";
    private static final String PLAN_TEMP_FILE = "plan.properties.tmp";
    private static final String CHUNK_PLAN_FILE = "chunks.properties";
    private static final String CHUNK_PLAN_TEMP_FILE = "chunks.properties.tmp";
    private static final String CHUNK_DATA_FILE = "data.part";
    static final long MIN_SEGMENT = 4L * 1024L * 1024L;
    public static final long DEFAULT_CHUNK_SIZE = 2L * 1024L * 1024L;
    /**
     * App-wide cap on segment transfers that are actively streaming at once, so several download
     * tasks cannot each open {@code maxThreads} sockets and starve the network. Each segment holds
     * exactly one permit only while it streams, so a task never deadlocks waiting on itself.
     */
    private static final Semaphore GLOBAL_SEGMENTS = new Semaphore(64, true);
    private static final ConcurrentHashMap<String, ReentrantLock> TARGET_LOCKS = new ConcurrentHashMap<>();

    public interface ConnectionFactory { HttpURLConnection open(long start, long end) throws Exception; }
    public interface ProgressListener { void onProgress(long transferred, long total, long bytesPerSecond) throws Exception; }
    public interface StopSignal { boolean stopped(); }

    /** Transport-agnostic HTTP response handle supporting both {@link HttpURLConnection} and OkHttp. */
    public interface TransferResponse extends AutoCloseable {
        int statusCode() throws Exception;
        String header(String name);
        long contentLength();
        InputStream body() throws Exception;
        @Override void close();
    }

    public interface ResponseFactory {
        TransferResponse open(long start, long end) throws Exception;
    }

    public static TransferResponse fromHttpUrlConnection(HttpURLConnection connection) {
        return new TransferResponse() {
            @Override public int statusCode() throws Exception { return connection.getResponseCode(); }
            @Override public String header(String name) { return connection.getHeaderField(name); }
            @Override public long contentLength() { return connection.getContentLengthLong(); }
            @Override public InputStream body() throws Exception { return connection.getInputStream(); }
            @Override public void close() { connection.disconnect(); }
        };
    }

    /** Chooses a thread-independent chunk size so changing concurrency or failover sources preserves all completed chunks. */
    public static long defaultChunkSize(long expectedSize) {
        if (expectedSize >= 8L * 1024L * 1024L) return DEFAULT_CHUNK_SIZE;
        if (expectedSize >= 1L * 1024L * 1024L) return 512L * 1024L;
        return 64L * 1024L;
    }

    private DownloadTransfer() {}

    /** Parallel segment count for a size given the caller's desired thread count. Pure and testable. */
    static int planSegments(long expectedSize, int maxThreads, long minSegment) {
        int desired = Math.max(1, Math.min(64, maxThreads));
        int bySize = (int) Math.max(1L, expectedSize / Math.max(1L, minSegment));
        return Math.max(1, Math.min(desired, bySize));
    }

    public static void download(
        File target,
        long expectedSize,
        String expectedSha256,
        int maxThreads,
        ConnectionFactory connections,
        ProgressListener progress,
        StopSignal stop
    ) throws Exception {
        download(target, expectedSize, expectedSha256, maxThreads, 0, MIN_SEGMENT, connections, progress, stop);
    }

    /** Production entrypoint with the user's configured retry count. */
    public static void download(
        File target,
        long expectedSize,
        String expectedSha256,
        int maxThreads,
        int maxRetries,
        ConnectionFactory connections,
        ProgressListener progress,
        StopSignal stop
    ) throws Exception {
        download(target, expectedSize, expectedSha256, maxThreads, maxRetries, MIN_SEGMENT, connections, progress, stop);
    }

    // Package-private overload lets unit tests force multiple segments on small fixtures.
    static void download(
        File target,
        long expectedSize,
        String expectedSha256,
        int maxThreads,
        long minSegment,
        ConnectionFactory connections,
        ProgressListener progress,
        StopSignal stop
    ) throws Exception {
        download(target, expectedSize, expectedSha256, maxThreads, 0, minSegment, connections, progress, stop);
    }

    // Package-private overload lets tests exercise retry behavior without multi-megabyte fixtures.
    static void download(
        File target,
        long expectedSize,
        String expectedSha256,
        int maxThreads,
        int maxRetries,
        long minSegment,
        ConnectionFactory connections,
        ProgressListener progress,
        StopSignal stop
    ) throws Exception {
        String targetKey = target.getCanonicalPath();
        ReentrantLock targetLock = TARGET_LOCKS.computeIfAbsent(targetKey, ignored -> new ReentrantLock(true));
        targetLock.lockInterruptibly();
        try {
            downloadLocked(target, expectedSize, expectedSha256, maxThreads, maxRetries, minSegment, connections, progress, stop);
        } finally {
            targetLock.unlock();
        }
    }

    /**
     * Fixed-chunk positioned {@link FileChannel} transfer with dynamic work-stealing and optional
     * pre-probed {@code rangeSupportKnown}. Because chunk boundaries depend only on {@code expectedSize}
     * and {@code chunkSize} (never {@code maxThreads}), switching between mirrors and official GitHub
     * with different thread counts preserves 100% of completed chunks with zero final merge copy I/O.
     */
    public static void download(
        File target,
        long expectedSize,
        String expectedSha256,
        int maxThreads,
        int maxRetries,
        long chunkSize,
        Boolean rangeSupportKnown,
        ResponseFactory responses,
        ProgressListener progress,
        StopSignal stop
    ) throws Exception {
        download(target, expectedSize, expectedSha256, maxThreads, maxRetries, chunkSize, rangeSupportKnown, responses, progress, stop, null);
    }

    /**
     * Chunked transfer overload with an {@code onAbort} hook invoked immediately when any worker
     * records a fatal error or exits early, so active OkHttp sockets cancel without waiting for read timeouts.
     */
    public static void download(
        File target,
        long expectedSize,
        String expectedSha256,
        int maxThreads,
        int maxRetries,
        long chunkSize,
        Boolean rangeSupportKnown,
        ResponseFactory responses,
        ProgressListener progress,
        StopSignal stop,
        Runnable onAbort
    ) throws Exception {
        String targetKey = target.getCanonicalPath();
        ReentrantLock targetLock = TARGET_LOCKS.computeIfAbsent(targetKey, ignored -> new ReentrantLock(true));
        targetLock.lockInterruptibly();
        try {
            downloadChunkedLocked(
                target,
                expectedSize,
                expectedSha256,
                maxThreads,
                maxRetries,
                chunkSize,
                rangeSupportKnown,
                responses,
                progress,
                stop,
                onAbort
            );
        } finally {
            targetLock.unlock();
        }
    }

    /** Convenience chunked overload accepting a standard {@link ConnectionFactory}. */
    public static void download(
        File target,
        long expectedSize,
        String expectedSha256,
        int maxThreads,
        int maxRetries,
        long chunkSize,
        Boolean rangeSupportKnown,
        ConnectionFactory connections,
        ProgressListener progress,
        StopSignal stop
    ) throws Exception {
        ResponseFactory adapted = (start, end) -> fromHttpUrlConnection(connections.open(start, end));
        download(
            target,
            expectedSize,
            expectedSha256,
            maxThreads,
            maxRetries,
            chunkSize,
            rangeSupportKnown,
            adapted,
            progress,
            stop,
            null
        );
    }

    private static void downloadChunkedLocked(
        File target,
        long expectedSize,
        String expectedSha256,
        int maxThreads,
        int maxRetries,
        long requestedChunkSize,
        Boolean rangeSupportKnown,
        ResponseFactory responses,
        ProgressListener progress,
        StopSignal stop,
        Runnable onAbort
    ) throws Exception {
        if (expectedSize <= 0) throw new IllegalArgumentException("download_size_required");
        if (stop != null && stop.stopped()) throw new InterruptedException("download_paused");
        File parent = target.getParentFile();
        if (parent != null) parent.mkdirs();
        if (reconcileStalePartLocked(target, expectedSize, expectedSha256, stop)) {
            reportProgress(progress, expectedSize, expectedSize, 0);
            return;
        }
        if (stop != null && stop.stopped()) throw new InterruptedException("download_paused");

        int threads = Math.max(1, Math.min(64, maxThreads));
        int retries = Math.max(0, Math.min(16, maxRetries));
        long chunkSize = requestedChunkSize > 0 ? requestedChunkSize : defaultChunkSize(expectedSize);
        File segmentDirectory = new File(target.getPath() + ".segments");

        boolean supportsRange;
        if (rangeSupportKnown != null) {
            supportsRange = rangeSupportKnown;
        } else if (expectedSize > chunkSize) {
            // Preserve chunked Range resume even when maxThreads == 1.
            supportsRange = supportsRanges(responses, expectedSize, retries, stop);
        } else {
            supportsRange = false;
        }

        if (!supportsRange) {
            transferSingleStreamDirect(target, segmentDirectory, expectedSize, expectedSha256, retries, responses, progress, stop);
            return;
        }

        int chunkCount = (int) ((expectedSize + chunkSize - 1L) / chunkSize);
        File dataPart = new File(segmentDirectory, CHUNK_DATA_FILE);
        BitSet completed = prepareChunkDirectory(segmentDirectory, dataPart, expectedSize, chunkSize, chunkCount);

        ConcurrentLinkedQueue<Integer> queue = new ConcurrentLinkedQueue<>();
        long alreadyBytes = 0L;
        for (int index = 0; index < chunkCount; index++) {
            long len = chunkLength(index, chunkSize, expectedSize);
            if (completed.get(index)) {
                alreadyBytes += len;
            } else {
                queue.add(index);
            }
        }

        AtomicLong transferred = new AtomicLong(alreadyBytes);
        AtomicLong lastBytes = new AtomicLong(alreadyBytes);
        AtomicLong lastAt = new AtomicLong(System.currentTimeMillis());
        Object planLock = new Object();
        AtomicReference<Exception> fatalError = new AtomicReference<>();
        reportProgress(progress, alreadyBytes, expectedSize, 0);

        if (!queue.isEmpty()) {
            int workerCount = Math.min(threads, queue.size());
            ExecutorService executor = Executors.newFixedThreadPool(workerCount, runnable -> {
                Thread thread = new Thread(runnable, "yachiyo-chunk-worker");
                thread.setDaemon(true);
                return thread;
            });
            List<Future<Void>> futures = new ArrayList<>();
            AtomicBoolean planClosed = new AtomicBoolean(false);
            try (RandomAccessFile raf = new RandomAccessFile(dataPart, "rw");
                 FileChannel channel = raf.getChannel()) {
                try {
                    for (int worker = 0; worker < workerCount; worker++) {
                        futures.add(executor.submit((Callable<Void>) () -> {
                            byte[] buffer = new byte[BUFFER];
                            while (true) {
                                if (fatalError.get() != null || planClosed.get() || Thread.currentThread().isInterrupted()) return null;
                                if (stop != null && stop.stopped()) throw new InterruptedException("download_paused");
                                Integer nextChunk = queue.poll();
                                if (nextChunk == null) return null;
                                try {
                                    boolean chunkDone = transferChunkWithRetry(
                                        nextChunk,
                                        chunkSize,
                                        expectedSize,
                                        channel,
                                        buffer,
                                        responses,
                                        progress,
                                        stop,
                                        transferred,
                                        lastBytes,
                                        lastAt,
                                        retries,
                                        fatalError,
                                        planClosed
                                    );
                                    if (!chunkDone) return null;
                                    synchronized (planLock) {
                                        if (planClosed.get()
                                            || fatalError.get() != null
                                            || Thread.currentThread().isInterrupted()
                                            || (stop != null && stop.stopped())) {
                                            return null;
                                        }
                                        completed.set(nextChunk);
                                        writeChunkPlan(segmentDirectory, expectedSize, chunkSize, completed);
                                    }
                                } catch (Exception failure) {
                                    if (fatalError.compareAndSet(null, failure) && onAbort != null) {
                                        onAbort.run();
                                    }
                                    throw failure;
                                }
                            }
                        }));
                    }
                    for (Future<Void> future : futures) {
                        try {
                            future.get();
                        } catch (ExecutionException error) {
                            Throwable cause = error.getCause();
                            throw cause instanceof Exception ? (Exception) cause : error;
                        }
                    }
                    if (fatalError.get() != null) throw fatalError.get();
                    // Signal 100% network transfer completion BEFORE slow eMMC fsync + SHA-256 verification
                    // so transfer stall watchdogs shut down cleanly and never kill verification.
                    reportProgress(progress, expectedSize, expectedSize, 0);
                    channel.force(false);
                } finally {
                    synchronized (planLock) {
                        planClosed.set(true);
                    }
                    if (fatalError.get() != null && onAbort != null) {
                        onAbort.run();
                    }
                    for (Future<Void> future : futures) if (!future.isDone()) future.cancel(true);
                    executor.shutdownNow();
                    try {
                        executor.awaitTermination(2L, TimeUnit.SECONDS);
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                    }
                }
            }
        } else {
            reportProgress(progress, expectedSize, expectedSize, 0);
        }

        if (fatalError.get() != null) throw fatalError.get();
        if (stop != null && stop.stopped()) throw new InterruptedException("download_paused");
        finalizeChunkedData(target, segmentDirectory, dataPart, expectedSize, expectedSha256, stop);
        reportProgress(progress, expectedSize, expectedSize, 0);
    }

    private static boolean transferChunkWithRetry(
        int chunkIndex,
        long chunkSize,
        long expectedSize,
        FileChannel channel,
        byte[] buffer,
        ResponseFactory responses,
        ProgressListener progress,
        StopSignal stop,
        AtomicLong transferred,
        AtomicLong lastBytes,
        AtomicLong lastAt,
        int maxRetries,
        AtomicReference<Exception> fatalError,
        AtomicBoolean planClosed
    ) throws Exception {
        int attempt = 0;
        while (true) {
            long accounted = 0L;
            try {
                if (fatalError.get() != null || planClosed.get() || Thread.currentThread().isInterrupted()) return false;
                if (stop != null && stop.stopped()) throw new InterruptedException("download_paused");
                long start = (long) chunkIndex * chunkSize;
                long end = Math.min(expectedSize - 1L, start + chunkSize - 1L);
                long expectedLen = end - start + 1L;
                GLOBAL_SEGMENTS.acquire();
                try (TransferResponse response = responses.open(start, end)) {
                    int status = response.statusCode();
                    if (status == HttpURLConnection.HTTP_OK && start == 0L && expectedLen == expectedSize) {
                        long contentLength = response.contentLength();
                        if (contentLength >= 0 && contentLength != expectedSize) {
                            throw new IllegalStateException("download_size_mismatch");
                        }
                    } else if (status != HttpURLConnection.HTTP_PARTIAL) {
                        throw new IllegalStateException(
                            status == HttpURLConnection.HTTP_OK ? "download_range_unsupported" : "download_http_" + status
                        );
                    } else {
                        validatePartialResponse(response, start, end, expectedSize);
                    }
                    try (InputStream input = response.body()) {
                        long offset = start;
                        int read;
                        while ((read = input.read(buffer)) >= 0) {
                            if (stop != null && stop.stopped()) throw new InterruptedException("download_paused");
                            if (fatalError.get() != null || planClosed.get() || Thread.currentThread().isInterrupted()) {
                                if (accounted > 0L) {
                                    transferred.addAndGet(-accounted);
                                    accounted = 0L;
                                }
                                return false;
                            }
                            if (read == 0) continue;
                            if (accounted + read > expectedLen) {
                                throw new IllegalStateException("download_size_mismatch");
                            }
                            writeFully(channel, buffer, read, offset);
                            offset += read;
                            accounted += read;
                            long current = transferred.addAndGet(read);
                            long now = System.currentTimeMillis();
                            long previousAt = lastAt.get();
                            if (now - previousAt >= 500 && lastAt.compareAndSet(previousAt, now)) {
                                long previousBytes = lastBytes.getAndSet(current);
                                reportProgress(
                                    progress,
                                    current,
                                    expectedSize,
                                    Math.max(0, (current - previousBytes) * 1000 / Math.max(1, now - previousAt))
                                );
                            }
                        }
                    }
                    if (fatalError.get() != null || planClosed.get() || Thread.currentThread().isInterrupted()) {
                        if (accounted > 0L) {
                            transferred.addAndGet(-accounted);
                            accounted = 0L;
                        }
                        return false;
                    }
                    if (accounted != expectedLen) {
                        throw new IllegalStateException("download_size_mismatch");
                    }
                    return true;
                } finally {
                    GLOBAL_SEGMENTS.release();
                }
            } catch (Exception error) {
                if (accounted > 0L) {
                    transferred.addAndGet(-accounted);
                }
                if (fatalError.get() != null || planClosed.get() || !isRetryable(error, attempt, maxRetries, stop)) {
                    throw error;
                }
                attempt++;
                Thread.sleep(Math.min(4_000L, 250L << Math.min(attempt - 1, 4)));
            }
        }
    }

    private static void transferSingleStreamDirect(
        File target,
        File segmentDirectory,
        long expectedSize,
        String expectedSha256,
        int maxRetries,
        ResponseFactory responses,
        ProgressListener progress,
        StopSignal stop
    ) throws Exception {
        if (!segmentDirectory.isDirectory() && !segmentDirectory.mkdirs()) {
            throw new IllegalStateException("download_segment_storage_unavailable");
        }
        File dataPart = new File(segmentDirectory, CHUNK_DATA_FILE);
        int attempt = 0;
        while (true) {
            if (stop != null && stop.stopped()) throw new InterruptedException("download_paused");
            try {
                GLOBAL_SEGMENTS.acquire();
                try (TransferResponse response = responses.open(0L, expectedSize - 1L)) {
                    int status = response.statusCode();
                    if (status == HttpURLConnection.HTTP_PARTIAL) {
                        validatePartialResponse(response, 0L, expectedSize - 1L, expectedSize);
                    } else if (status == HttpURLConnection.HTTP_OK) {
                        long contentLength = response.contentLength();
                        if (contentLength >= 0 && contentLength != expectedSize) {
                            throw new IllegalStateException("download_size_mismatch");
                        }
                    } else {
                        throw new IllegalStateException("download_http_" + status);
                    }
                    // Confirmed single-stream fallback: drop any stale chunk plan right before truncating data.part.
                    new File(segmentDirectory, CHUNK_PLAN_FILE).delete();
                    new File(segmentDirectory, CHUNK_PLAN_TEMP_FILE).delete();
                    long written = 0L;
                    long lastBytes = 0L;
                    long lastAt = System.currentTimeMillis();
                    reportProgress(progress, 0L, expectedSize, 0L);
                    try (InputStream input = response.body();
                         FileOutputStream output = new FileOutputStream(dataPart, false)) {
                        byte[] buffer = new byte[BUFFER];
                        int read;
                        while ((read = input.read(buffer)) >= 0) {
                            if (stop != null && stop.stopped()) throw new InterruptedException("download_paused");
                            if (read == 0) continue;
                            if (written + read > expectedSize) {
                                throw new IllegalStateException("download_size_mismatch");
                            }
                            output.write(buffer, 0, read);
                            written += read;
                            long now = System.currentTimeMillis();
                            if (now - lastAt >= 500) {
                                reportProgress(progress, written, expectedSize, Math.max(0, (written - lastBytes) * 1000 / Math.max(1, now - lastAt)));
                                lastBytes = written;
                                lastAt = now;
                            }
                        }
                        if (written != expectedSize) {
                            throw new IllegalStateException("download_size_mismatch");
                        }
                        // Signal 100% network bytes complete before fsync + SHA-256 verification.
                        reportProgress(progress, expectedSize, expectedSize, 0L);
                        output.getFD().sync();
                    }
                } finally {
                    GLOBAL_SEGMENTS.release();
                }
                break;
            } catch (Exception error) {
                if (!isRetryable(error, attempt, maxRetries, stop)) throw error;
                attempt++;
                Thread.sleep(Math.min(4_000L, 250L << Math.min(attempt - 1, 4)));
            }
        }
        finalizeChunkedData(target, segmentDirectory, dataPart, expectedSize, expectedSha256, stop);
        reportProgress(progress, expectedSize, expectedSize, 0L);
    }

    private static void finalizeChunkedData(
        File target,
        File segmentDirectory,
        File dataPart,
        long expectedSize,
        String expectedSha256,
        StopSignal stop
    ) throws Exception {
        boolean verified = dataPart.isFile() && dataPart.length() == expectedSize && verify(dataPart, expectedSha256, stop);
        if (!verified) {
            deleteRecursively(segmentDirectory);
            throw new SecurityException("download_integrity_failed");
        }
        Files.move(dataPart.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING);
        deleteRecursively(segmentDirectory);
    }

    private static void writeFully(FileChannel channel, byte[] data, int length, long position) throws IOException {
        ByteBuffer buf = ByteBuffer.wrap(data, 0, length);
        long pos = position;
        while (buf.hasRemaining()) {
            int written = channel.write(buf, pos);
            if (written <= 0) throw new IOException("download_disk_write_stalled");
            pos += written;
        }
    }

    private static long chunkLength(int chunkIndex, long chunkSize, long expectedSize) {
        long start = (long) chunkIndex * chunkSize;
        return Math.min(chunkSize, Math.max(0L, expectedSize - start));
    }

    private static final class ChunkPlan {
        final long expectedSize;
        final long chunkSize;
        final BitSet completed;

        ChunkPlan(long expectedSize, long chunkSize, BitSet completed) {
            this.expectedSize = expectedSize;
            this.chunkSize = chunkSize;
            this.completed = completed;
        }
    }

    private static BitSet prepareChunkDirectory(
        File directory,
        File dataPart,
        long expectedSize,
        long chunkSize,
        int chunkCount
    ) throws Exception {
        ChunkPlan stored = readChunkPlan(directory);
        boolean reusable = stored != null
            && stored.expectedSize == expectedSize
            && stored.chunkSize == chunkSize
            && dataPart.isFile()
            && dataPart.length() <= expectedSize;
        BitSet completed;
        if (reusable) {
            completed = stored.completed;
            long fileLen = dataPart.length();
            for (int i = completed.nextSetBit(0); i >= 0; i = completed.nextSetBit(i + 1)) {
                long endExclusive = Math.min(expectedSize, ((long) i + 1L) * chunkSize);
                if (i >= chunkCount || fileLen < endExclusive) {
                    completed.clear(i);
                }
            }
        } else {
            if (directory.exists()) deleteRecursively(directory);
            if (!directory.isDirectory() && !directory.mkdirs()) {
                throw new IllegalStateException("download_segment_storage_unavailable");
            }
            completed = new BitSet(chunkCount);
        }
        writeChunkPlan(directory, expectedSize, chunkSize, completed);
        return completed;
    }

    private static ChunkPlan readChunkPlan(File directory) {
        File file = new File(directory, CHUNK_PLAN_FILE);
        if (!file.isFile()) return null;
        Properties values = new Properties();
        try (FileInputStream input = new FileInputStream(file)) {
            values.load(input);
            if (Integer.parseInt(values.getProperty("schema", "0")) != CHUNK_PLAN_SCHEMA) return null;
            long expectedSize = Long.parseLong(values.getProperty("expectedSize", "0"));
            long chunkSize = Long.parseLong(values.getProperty("chunkSize", "0"));
            if (expectedSize <= 0 || chunkSize <= 0) return null;
            String encoded = values.getProperty("completed", "");
            BitSet completed = encoded.isEmpty() ? new BitSet() : BitSet.valueOf(Base64.getDecoder().decode(encoded));
            return new ChunkPlan(expectedSize, chunkSize, completed);
        } catch (Exception ignored) {
            return null;
        }
    }

    private static void writeChunkPlan(File directory, long expectedSize, long chunkSize, BitSet completed) throws Exception {
        Properties values = new Properties();
        values.setProperty("schema", Integer.toString(CHUNK_PLAN_SCHEMA));
        values.setProperty("expectedSize", Long.toString(expectedSize));
        values.setProperty("chunkSize", Long.toString(chunkSize));
        values.setProperty("completed", Base64.getEncoder().encodeToString(completed.toByteArray()));
        File temporary = new File(directory, CHUNK_PLAN_TEMP_FILE);
        File destination = new File(directory, CHUNK_PLAN_FILE);
        try (FileOutputStream output = new FileOutputStream(temporary, false)) {
            values.store(output, "Yachiyo Claw chunked resumable plan");
        }
        try {
            Files.move(temporary.toPath(), destination.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
        } catch (AtomicMoveNotSupportedException ignored) {
            Files.move(temporary.toPath(), destination.toPath(), StandardCopyOption.REPLACE_EXISTING);
        }
    }

    private static boolean supportsRanges(ResponseFactory responses, long expectedSize, int maxRetries, StopSignal stop) throws Exception {
        int attempt = 0;
        while (true) {
            if (stop != null && stop.stopped()) throw new InterruptedException("download_paused");
            try (TransferResponse probe = responses.open(0, 0)) {
                int status = probe.statusCode();
                if (status == HttpURLConnection.HTTP_PARTIAL) {
                    validatePartialResponse(probe, 0, 0, expectedSize);
                    return true;
                }
                if (status == HttpURLConnection.HTTP_OK) return false;
                throw new IllegalStateException("download_http_" + status);
            } catch (Exception error) {
                if (!isRetryable(error, attempt, maxRetries, stop)) throw error;
                attempt++;
                Thread.sleep(Math.min(4_000L, 250L << Math.min(attempt - 1, 4)));
            }
        }
    }

    private static void validatePartialResponse(TransferResponse response, long start, long end, long expectedSize) {
        String value = response.header("Content-Range");
        String expected = "bytes " + start + "-" + end + "/" + expectedSize;
        if (value == null || !expected.equalsIgnoreCase(value.trim())) throw new IllegalStateException("download_range_mismatch");
        long contentLength = response.contentLength();
        if (contentLength >= 0 && contentLength != end - start + 1) throw new IllegalStateException("download_range_mismatch");
    }

    private static void downloadLocked(
        File target,
        long expectedSize,
        String expectedSha256,
        int maxThreads,
        int maxRetries,
        long minSegment,
        ConnectionFactory connections,
        ProgressListener progress,
        StopSignal stop
    ) throws Exception {
        if (expectedSize <= 0) throw new IllegalArgumentException("download_size_required");
        if (stop != null && stop.stopped()) throw new InterruptedException("download_paused");
        File parent = target.getParentFile();
        if (parent != null) parent.mkdirs();
        if (reconcileStalePartLocked(target, expectedSize, expectedSha256, stop)) {
            reportProgress(progress, expectedSize, expectedSize, 0);
            return;
        }
        if (stop != null && stop.stopped()) throw new InterruptedException("download_paused");
        int segments = planSegments(expectedSize, maxThreads, minSegment);
        if (segments > 1) {
            if (!supportsRanges(connections, expectedSize, Math.max(0, Math.min(16, maxRetries)), stop)) segments = 1;
        }
        final int segmentCount = segments;
        File segmentDirectory = new File(target.getPath() + ".segments");
        prepareSegmentDirectory(segmentDirectory, expectedSize, segmentCount);
        long[] initialLengths = existingSegmentLengths(segmentDirectory, segmentCount, expectedSize);
        AtomicLongArray accountedLengths = new AtomicLongArray(initialLengths);
        AtomicLong transferred = new AtomicLong(sum(initialLengths));
        AtomicLong lastBytes = new AtomicLong(transferred.get());
        AtomicLong lastAt = new AtomicLong(System.currentTimeMillis());
        reportProgress(progress, transferred.get(), expectedSize, 0);
        ExecutorService executor = Executors.newFixedThreadPool(segmentCount);
        List<Future<Void>> futures = new ArrayList<>();
        try {
            for (int index = 0; index < segmentCount; index++) {
                final int segment = index;
                futures.add(executor.submit((Callable<Void>) () -> transferSegment(
                    segment, segmentCount, expectedSize, segmentDirectory, connections, progress, stop,
                    transferred, accountedLengths, lastBytes, lastAt, Math.max(0, Math.min(16, maxRetries)))));
            }
            for (Future<Void> future : futures) {
                try {
                    future.get();
                } catch (ExecutionException error) {
                    Throwable cause = error.getCause();
                    throw cause instanceof Exception ? (Exception) cause : error;
                }
            }
        } finally {
            for (Future<Void> future : futures) if (!future.isDone()) future.cancel(true);
            executor.shutdownNow();
        }
        try {
            mergeAndVerify(target, segmentDirectory, segmentCount, expectedSize, expectedSha256);
        } catch (SecurityException integrity) {
            // Corrupt content will just re-fail on resume; drop the segments so a retry re-downloads cleanly.
            deleteRecursively(segmentDirectory);
            throw integrity;
        }
        deleteRecursively(segmentDirectory);
        reportProgress(progress, expectedSize, expectedSize, 0);
    }

    private static Void transferSegment(
        int segment,
        int segmentCount,
        long expectedSize,
        File segmentDirectory,
        ConnectionFactory connections,
        ProgressListener progress,
        StopSignal stop,
        AtomicLong transferred,
        AtomicLongArray accountedLengths,
        AtomicLong lastBytes,
        AtomicLong lastAt,
        int maxRetries
    ) throws Exception {
        int attempt = 0;
        while (true) {
            try {
                return transferSegmentOnce(
                    segment, segmentCount, expectedSize, segmentDirectory, connections, progress, stop,
                    transferred, accountedLengths, lastBytes, lastAt);
            } catch (Exception error) {
                if (!isRetryable(error, attempt, maxRetries, stop)) throw error;
                attempt++;
                Thread.sleep(Math.min(4_000L, 250L << Math.min(attempt - 1, 4)));
            }
        }
    }

    private static Void transferSegmentOnce(
        int segment,
        int segmentCount,
        long expectedSize,
        File segmentDirectory,
        ConnectionFactory connections,
        ProgressListener progress,
        StopSignal stop,
        AtomicLong transferred,
        AtomicLongArray accountedLengths,
        AtomicLong lastBytes,
        AtomicLong lastAt
    ) throws Exception {
        long baseStart = expectedSize * segment / segmentCount;
        long end = expectedSize * (segment + 1) / segmentCount - 1;
        File part = new File(segmentDirectory, String.format("%03d.part", segment));
        long expected = end - baseStart + 1;
        long existing = part.isFile() ? part.length() : 0;
        if (existing > expected) {
            if (!part.delete()) throw new IllegalStateException("download_segment_reset_failed");
            existing = 0;
        }
        reconcileProgress(segment, existing, transferred, accountedLengths);
        if (existing == expected) return null;
        if (stop.stopped()) throw new InterruptedException("download_paused");
        GLOBAL_SEGMENTS.acquire();
        try {
            long start = baseStart + existing;
            boolean append = existing > 0;
            HttpURLConnection connection = connections.open(start, end);
            try {
                int status = connection.getResponseCode();
                if (segmentCount == 1 && status == HttpURLConnection.HTTP_OK) {
                    // Server ignored Range and is streaming the whole file: restart the sole segment from 0.
                    long contentLength = connection.getContentLengthLong();
                    if (contentLength >= 0 && contentLength != expectedSize) throw new IllegalStateException("download_size_mismatch");
                    if (append) {
                        reconcileProgress(segment, 0, transferred, accountedLengths);
                        append = false;
                    }
                } else if (status != HttpURLConnection.HTTP_PARTIAL) {
                    throw new IllegalStateException(status == HttpURLConnection.HTTP_OK ? "download_range_unsupported" : "download_http_" + status);
                } else {
                    validatePartialResponse(connection, start, end, expectedSize);
                }
                try (InputStream input = connection.getInputStream();
                     FileOutputStream output = new FileOutputStream(part, append)) {
                    byte[] buffer = new byte[BUFFER];
                    long written = append ? existing : 0;
                    int read;
                    while ((read = input.read(buffer)) >= 0) {
                        if (stop.stopped()) throw new InterruptedException("download_paused");
                        if (read == 0) continue;
                        if (written + read > expected) {
                            throw new IllegalStateException("download_size_mismatch");
                        }
                        output.write(buffer, 0, read);
                        written += read;
                        accountedLengths.addAndGet(segment, read);
                        long current = transferred.addAndGet(read);
                        long now = System.currentTimeMillis();
                        long previousAt = lastAt.get();
                        if (now - previousAt >= 500 && lastAt.compareAndSet(previousAt, now)) {
                            long previousBytes = lastBytes.getAndSet(current);
                            reportProgress(progress, current, expectedSize, Math.max(0, (current - previousBytes) * 1000 / Math.max(1, now - previousAt)));
                        }
                    }
                    if (written == expected) output.getFD().sync();
                }
            } finally { connection.disconnect(); }
            if (part.length() != expected) throw new IllegalStateException("download_size_mismatch");
            return null;
        } finally {
            GLOBAL_SEGMENTS.release();
        }
    }

    static boolean isRetryable(Exception error, int attempt, int maxRetries, StopSignal stop) {
        if (attempt >= maxRetries
            || (stop != null && stop.stopped())
            || error instanceof InterruptedException
            || error instanceof SecurityException
            || error instanceof IllegalArgumentException) {
            return false;
        }
        String message = error.getMessage();
        if (message == null) return error instanceof java.io.IOException;
        if (message.equals("download_range_unsupported") || message.equals("download_range_mismatch")
            || message.equals("download_paused") || message.startsWith("download_segment_")) {
            return false;
        }
        if (message.startsWith("download_http_")) {
            try {
                int status = Integer.parseInt(message.substring("download_http_".length()));
                return status == 408 || status == 425 || status == 429 || status >= 500;
            } catch (NumberFormatException ignored) {
                return false;
            }
        }
        return true;
    }

    private static boolean supportsRanges(ConnectionFactory connections, long expectedSize, int maxRetries, StopSignal stop) throws Exception {
        int attempt = 0;
        while (true) {
            if (stop.stopped()) throw new InterruptedException("download_paused");
            HttpURLConnection probe = null;
            try {
                probe = connections.open(0, 0);
                int status = probe.getResponseCode();
                if (status == HttpURLConnection.HTTP_PARTIAL) {
                    validatePartialResponse(probe, 0, 0, expectedSize);
                    return true;
                }
                if (status == HttpURLConnection.HTTP_OK) return false;
                throw new IllegalStateException("download_http_" + status);
            } catch (Exception error) {
                if (!isRetryable(error, attempt, maxRetries, stop)) throw error;
                attempt++;
                Thread.sleep(Math.min(4_000L, 250L << Math.min(attempt - 1, 4)));
            } finally {
                if (probe != null) probe.disconnect();
            }
        }
    }

    private static void mergeAndVerify(File target, File segmentDirectory, int segmentCount, long expectedSize, String expectedSha256) throws Exception {
        for (int index = 0; index < segmentCount; index++) {
            File part = new File(segmentDirectory, String.format("%03d.part", index));
            long expected = expectedSize * (index + 1) / segmentCount - expectedSize * index / segmentCount;
            if (!part.isFile() || part.length() != expected) throw new SecurityException("download_integrity_failed");
        }
        File temporary = new File(target.getPath() + ".part");
        if (temporary.exists()) temporary.delete();

        File firstPart = new File(segmentDirectory, String.format("%03d.part", 0));
        // Move segment 0 into place with O(1) rename so peak extra disk drops from 2x file size
        // to 0 bytes (single segment) or at most 1 segment (multi-segment) while deleting each
        // consumed segment immediately after it is appended and hashed in a single pass.
        Files.move(firstPart.toPath(), temporary.toPath(), StandardCopyOption.REPLACE_EXISTING);

        boolean checkHash = expectedSha256 != null && !expectedSha256.isBlank();
        MessageDigest digest = checkHash ? MessageDigest.getInstance("SHA-256") : null;
        byte[] buffer = new byte[BUFFER];
        try {
            if (digest != null) {
                try (FileInputStream firstIn = new FileInputStream(temporary)) {
                    int read;
                    while ((read = firstIn.read(buffer)) >= 0) {
                        if (read > 0) digest.update(buffer, 0, read);
                    }
                }
            }
            if (segmentCount > 1) {
                try (RandomAccessFile output = new RandomAccessFile(temporary, "rw")) {
                    output.seek(temporary.length());
                    for (int index = 1; index < segmentCount; index++) {
                        File part = new File(segmentDirectory, String.format("%03d.part", index));
                        try (FileInputStream input = new FileInputStream(part)) {
                            int read;
                            while ((read = input.read(buffer)) >= 0) {
                                if (read > 0) {
                                    output.write(buffer, 0, read);
                                    if (digest != null) digest.update(buffer, 0, read);
                                }
                            }
                        }
                        part.delete();
                    }
                    output.getFD().sync();
                }
            }
        } catch (Exception error) {
            temporary.delete();
            throw error;
        }

        boolean hashOk = !checkHash || MessageDigest.isEqual(
            hex(digest.digest()).getBytes(java.nio.charset.StandardCharsets.US_ASCII),
            expectedSha256.toLowerCase().getBytes(java.nio.charset.StandardCharsets.US_ASCII)
        );
        if (temporary.length() != expectedSize || !hashOk) {
            temporary.delete();
            throw new SecurityException("download_integrity_failed");
        }
        Files.move(temporary.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING);
    }

    private static long[] existingSegmentLengths(File directory, int segments, long size) {
        long[] lengths = new long[segments];
        for (int index = 0; index < segments; index++) {
            long expected = size * (index + 1) / segments - size * index / segments;
            File part = new File(directory, String.format("%03d.part", index));
            lengths[index] = Math.min(expected, part.isFile() ? Math.max(0, part.length()) : 0);
        }
        return lengths;
    }

    /** Best-effort byte count for displaying progress after a worker was stopped or restarted. */
    public static long resumableBytes(File target, long expectedSize) {
        if (target.isFile() && target.length() == expectedSize) return expectedSize;
        File directory = new File(target.getPath() + ".segments");
        ChunkPlan chunkPlan = readChunkPlan(directory);
        if (chunkPlan != null && chunkPlan.expectedSize == expectedSize) {
            File dataPart = new File(directory, CHUNK_DATA_FILE);
            if (dataPart.isFile()) {
                long fileLen = dataPart.length();
                int chunkCount = (int) ((expectedSize + chunkPlan.chunkSize - 1L) / chunkPlan.chunkSize);
                long bytes = 0L;
                for (int i = chunkPlan.completed.nextSetBit(0); i >= 0 && i < chunkCount; i = chunkPlan.completed.nextSetBit(i + 1)) {
                    long endExclusive = Math.min(expectedSize, ((long) i + 1L) * chunkPlan.chunkSize);
                    if (fileLen >= endExclusive) {
                        bytes += chunkLength(i, chunkPlan.chunkSize, expectedSize);
                    }
                }
                return clamp(bytes, 0, expectedSize);
            }
        }
        SegmentPlan plan = readSegmentPlan(directory);
        if (plan == null || plan.expectedSize != expectedSize || !validFragmentLayout(directory, plan.segments, expectedSize)) {
            return target.isFile() ? clamp(target.length(), 0, expectedSize) : 0;
        }
        return clamp(sum(existingSegmentLengths(directory, plan.segments, expectedSize)), 0, expectedSize);
    }

    /**
     * Reconciles a leftover {@code target.part} from an interrupted merge before free-space checks
     * run. If {@code target} (or {@code target.part}) already matches {@code expectedSize} and
     * {@code expectedSha256}, it is promoted atomically and {@code true} is returned; otherwise
     * any corrupt/truncated orphan {@code .part} is deleted immediately so disk space is reclaimed
     * before {@code StatFs} checks run.
     */
    public static boolean reconcileStalePart(File target, long expectedSize, String expectedSha256) {
        return reconcileStalePart(target, expectedSize, expectedSha256, null);
    }

    /**
     * Abortable overload of {@link #reconcileStalePart(File, long, String)}. Polls {@code stop}
     * inside the SHA-256 verification loop so cancelling or pausing a multi-gigabyte download
     * aborts promptly without promoting the file or deleting an unverified {@code .part}.
     */
    public static boolean reconcileStalePart(File target, long expectedSize, String expectedSha256, StopSignal stop) {
        if (target == null || expectedSize <= 0) return false;
        if (stop != null && stop.stopped()) return false;
        String targetKey;
        try {
            targetKey = target.getCanonicalPath();
        } catch (Exception ignored) {
            targetKey = target.getAbsolutePath();
        }
        ReentrantLock targetLock = TARGET_LOCKS.computeIfAbsent(targetKey, ignored -> new ReentrantLock(true));
        try {
            targetLock.lockInterruptibly();
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return false;
        }
        try {
            if (stop != null && stop.stopped()) return false;
            return reconcileStalePartLocked(target, expectedSize, expectedSha256, stop);
        } finally {
            targetLock.unlock();
        }
    }

    private static boolean reconcileStalePartLocked(
        File target,
        long expectedSize,
        String expectedSha256,
        StopSignal stop
    ) {
        if (target == null || expectedSize <= 0) return false;
        if (stop != null && stop.stopped()) return false;
        File stalePart = new File(target.getPath() + ".part");
        File segments = new File(target.getPath() + ".segments");
        if (target.isFile() && target.length() == expectedSize) {
            try {
                if (verify(target, expectedSha256, stop)) {
                    if (stop != null && stop.stopped()) return false;
                    deleteRecursively(stalePart);
                    deleteRecursively(segments);
                    return true;
                }
            } catch (InterruptedException interrupted) {
                return false;
            } catch (Exception ignored) {
                // Fall through to stalePart check or fresh transfer.
            }
        }
        if (stalePart.exists()) {
            if (stalePart.isFile() && stalePart.length() == expectedSize) {
                try {
                    if (verify(stalePart, expectedSha256, stop)) {
                        if (stop != null && stop.stopped()) return false;
                        File parent = target.getParentFile();
                        if (parent != null) parent.mkdirs();
                        Files.move(stalePart.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING);
                        deleteRecursively(segments);
                        return true;
                    }
                } catch (InterruptedException interrupted) {
                    // Aborted mid-hash (pause/cancel): neither promote nor delete the in-flight part.
                    return false;
                } catch (Exception ignored) {
                    return false;
                }
            }
            if (stop != null && stop.stopped()) return false;
            deleteRecursively(stalePart);
        }
        return false;
    }

    /** Remaining bytes on disk that still need to be transferred for {@code target}. */
    public static long remainingBytes(File target, long expectedSize) {
        if (expectedSize <= 0) return 0;
        return Math.max(0L, expectedSize - resumableBytes(target, expectedSize));
    }

    /**
     * Peak extra disk bytes needed while incrementally merging a single artifact into place:
     * 0 for single-segment transfers, or at most one segment ({@code artifactSize / threads}).
     */
    public static long mergePeakBytes(long artifactSize, int maxThreads) {
        if (artifactSize <= 0) return 0L;
        int normalizedThreads = Math.max(1, maxThreads);
        return normalizedThreads <= 1 ? 0L : artifactSize / normalizedThreads;
    }

    /** Removes a published file and every resumable fragment, serialized via {@link #TARGET_LOCKS}. */
    public static void discard(File target) {
        if (target == null) return;
        String targetKey;
        try {
            targetKey = target.getCanonicalPath();
        } catch (Exception ignored) {
            targetKey = target.getAbsolutePath();
        }
        ReentrantLock targetLock = TARGET_LOCKS.computeIfAbsent(targetKey, ignored -> new ReentrantLock(true));
        targetLock.lock();
        try {
            deleteRecursively(new File(target.getPath() + ".segments"));
            deleteRecursively(new File(target.getPath() + ".part"));
            deleteRecursively(target);
        } finally {
            targetLock.unlock();
        }
    }

    public static boolean verify(File file, String expected) throws Exception {
        return verify(file, expected, null);
    }

    public static boolean verify(File file, String expected, StopSignal stop) throws Exception {
        if (stop != null && stop.stopped()) throw new InterruptedException("download_paused");
        if (expected == null || expected.isBlank()) return true;
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        try (DigestInputStream input = new DigestInputStream(new FileInputStream(file), digest)) {
            byte[] buffer = new byte[BUFFER];
            while (input.read(buffer) >= 0) {
                if (stop != null && stop.stopped()) throw new InterruptedException("download_paused");
            }
        }
        return MessageDigest.isEqual(hex(digest.digest()).getBytes(java.nio.charset.StandardCharsets.US_ASCII), expected.toLowerCase().getBytes(java.nio.charset.StandardCharsets.US_ASCII));
    }

    private static String hex(byte[] bytes) { StringBuilder result = new StringBuilder(); for (byte value : bytes) result.append(String.format("%02x", value)); return result.toString(); }
    private static void deleteRecursively(File file) { if (file.isDirectory()) { File[] children = file.listFiles(); if (children != null) for (File child : children) deleteRecursively(child); } file.delete(); }

    private static void prepareSegmentDirectory(File directory, long expectedSize, int segments) throws Exception {
        SegmentPlan stored = readSegmentPlan(directory);
        boolean reusable = stored != null
            && stored.expectedSize == expectedSize
            && stored.segments == segments
            && validFragmentLayout(directory, segments, expectedSize);
        if (!reusable && stored == null) reusable = validLegacySingleSegment(directory, segments, expectedSize);
        if (!reusable && directory.exists()) deleteRecursively(directory);
        if (!directory.isDirectory() && !directory.mkdirs()) throw new IllegalStateException("download_segment_storage_unavailable");
        writeSegmentPlan(directory, expectedSize, segments);
    }

    private static boolean validLegacySingleSegment(File directory, int segments, long expectedSize) {
        if (!directory.isDirectory() || segments != 1) return false;
        File[] parts = directory.listFiles((ignored, name) -> name.endsWith(".part"));
        return parts != null && parts.length == 1 && "000.part".equals(parts[0].getName()) && parts[0].length() <= expectedSize;
    }

    private static boolean validFragmentLayout(File directory, int segments, long expectedSize) {
        if (!directory.isDirectory() || segments < 1 || segments > 64) return false;
        File[] parts = directory.listFiles((ignored, name) -> name.endsWith(".part"));
        if (parts == null) return false;
        for (File part : parts) {
            String name = part.getName();
            if (!name.matches("\\d{3}\\.part")) return false;
            int index;
            try { index = Integer.parseInt(name.substring(0, 3)); }
            catch (NumberFormatException ignored) { return false; }
            if (index < 0 || index >= segments) return false;
            long expected = expectedSize * (index + 1) / segments - expectedSize * index / segments;
            if (part.length() < 0 || part.length() > expected) return false;
        }
        return true;
    }

    private static final class SegmentPlan {
        final long expectedSize;
        final int segments;
        SegmentPlan(long expectedSize, int segments) {
            this.expectedSize = expectedSize;
            this.segments = segments;
        }
    }

    private static SegmentPlan readSegmentPlan(File directory) {
        File file = new File(directory, PLAN_FILE);
        if (!file.isFile()) return null;
        Properties values = new Properties();
        try (FileInputStream input = new FileInputStream(file)) {
            values.load(input);
            if (Integer.parseInt(values.getProperty("schema", "0")) != PLAN_SCHEMA) return null;
            long expectedSize = Long.parseLong(values.getProperty("expectedSize", "0"));
            int segments = Integer.parseInt(values.getProperty("segments", "0"));
            if (expectedSize <= 0 || segments < 1 || segments > 64) return null;
            return new SegmentPlan(expectedSize, segments);
        } catch (Exception ignored) {
            return null;
        }
    }

    private static void writeSegmentPlan(File directory, long expectedSize, int segments) throws Exception {
        Properties values = new Properties();
        values.setProperty("schema", Integer.toString(PLAN_SCHEMA));
        values.setProperty("expectedSize", Long.toString(expectedSize));
        values.setProperty("segments", Integer.toString(segments));
        File temporary = new File(directory, PLAN_TEMP_FILE);
        File destination = new File(directory, PLAN_FILE);
        try (FileOutputStream output = new FileOutputStream(temporary, false)) {
            values.store(output, "Yachiyo Claw resumable download plan");
            output.getFD().sync();
        }
        try {
            Files.move(temporary.toPath(), destination.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
        } catch (AtomicMoveNotSupportedException ignored) {
            Files.move(temporary.toPath(), destination.toPath(), StandardCopyOption.REPLACE_EXISTING);
        }
    }

    private static void validatePartialResponse(HttpURLConnection connection, long start, long end, long expectedSize) {
        String value = connection.getHeaderField("Content-Range");
        String expected = "bytes " + start + "-" + end + "/" + expectedSize;
        if (value == null || !expected.equalsIgnoreCase(value.trim())) throw new IllegalStateException("download_range_mismatch");
        long contentLength = connection.getContentLengthLong();
        if (contentLength >= 0 && contentLength != end - start + 1) throw new IllegalStateException("download_range_mismatch");
    }

    private static void reconcileProgress(int segment, long actualLength, AtomicLong transferred, AtomicLongArray accountedLengths) {
        long previous = accountedLengths.getAndSet(segment, actualLength);
        if (previous != actualLength) transferred.addAndGet(actualLength - previous);
    }

    private static void reportProgress(ProgressListener progress, long transferred, long total, long bytesPerSecond) throws Exception {
        progress.onProgress(clamp(transferred, 0, total), Math.max(0, total), Math.max(0, bytesPerSecond));
    }

    private static long sum(long[] values) {
        long total = 0;
        for (long value : values) total += Math.max(0, value);
        return total;
    }

    private static long clamp(long value, long minimum, long maximum) {
        return Math.max(minimum, Math.min(Math.max(minimum, maximum), value));
    }
}
