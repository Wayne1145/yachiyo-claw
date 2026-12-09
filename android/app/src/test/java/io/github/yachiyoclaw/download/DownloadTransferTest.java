package io.github.yachiyoclaw.download;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Properties;
import java.util.Random;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import org.junit.After;
import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

/**
 * Exercises the shared ranged transfer engine against a real local HTTP server:
 * segment planning, 206 concurrency, resume of partial segments, 200 fallback,
 * integrity/size mismatch handling, and cancel-then-resume.
 */
public class DownloadTransferTest {
    @Rule public TemporaryFolder folder = new TemporaryFolder();

    private RangeServer server;
    private byte[] payload;
    private String sha;

    private final DownloadTransfer.ProgressListener noProgress = (a, b, c) -> {};
    private final DownloadTransfer.StopSignal noStop = () -> false;

    @Before public void setUp() throws Exception {
        payload = new byte[1_000_000];
        new Random(42).nextBytes(payload);
        sha = sha256(payload);
        server = new RangeServer(payload);
    }

    @After public void tearDown() { if (server != null) server.stop(); }

    @Test public void retriesConnectionFailureDuringInitialRangeProbe() throws Exception {
        AtomicInteger probes = new AtomicInteger();
        DownloadTransfer.ConnectionFactory delegate = factory();
        DownloadTransfer.ConnectionFactory flaky = (start, end) -> {
            if (start == 0 && end == 0 && probes.getAndIncrement() == 0) throw new IOException("connection reset");
            return delegate.open(start, end);
        };
        File target = new File(folder.getRoot(), "recovered-probe.bin");
        DownloadTransfer.download(target, payload.length, sha, 4, 1, 100_000L, flaky, noProgress, noStop);
        assertEquals(2, probes.get());
        assertArrayEquals(payload, Files.readAllBytes(target.toPath()));
    }

    private DownloadTransfer.ConnectionFactory factory() {
        return (start, end) -> {
            HttpURLConnection c = (HttpURLConnection) new URL(server.url).openConnection();
            c.setConnectTimeout(5000);
            c.setReadTimeout(5000);
            if (start >= 0) c.setRequestProperty("Range", "bytes=" + start + "-" + end);
            return c;
        };
    }

    // --- segment planning (pure) ---

    @Test public void planSegmentsRespectsBoundsAndSize() {
        assertEquals(1, DownloadTransfer.planSegments(1000, 8, DownloadTransfer.MIN_SEGMENT)); // tiny file -> 1
        assertEquals(1, DownloadTransfer.planSegments(1_000_000, 1, 100_000));                 // 1 thread
        assertEquals(8, DownloadTransfer.planSegments(1_000_000, 8, 100_000));                 // size allows 10, capped by threads
        assertEquals(10, DownloadTransfer.planSegments(1_000_000, 64, 100_000));               // capped by size (10)
        assertEquals(64, DownloadTransfer.planSegments(1_000_000, 64, 10_000));                // capped by 64
        assertEquals(64, DownloadTransfer.planSegments(10_000_000, 999, 10_000));              // hard 64 ceiling
        assertEquals(1, DownloadTransfer.planSegments(1_000_000, 0, 100_000));                 // clamp <1 -> 1
    }

    // --- happy paths across thread counts ---

    @Test public void multiSegmentDownloadSucceeds() throws Exception {
        File target = new File(folder.getRoot(), "multi.bin");
        DownloadTransfer.download(target, payload.length, sha, 8, 100_000, factory(), noProgress, noStop);
        assertArrayEquals(payload, Files.readAllBytes(target.toPath()));
        assertFalse(new File(target.getPath() + ".segments").exists());
    }

    @Test public void singleThreadDownloadSucceeds() throws Exception {
        File target = new File(folder.getRoot(), "single.bin");
        DownloadTransfer.download(target, payload.length, sha, 1, DownloadTransfer.MIN_SEGMENT, factory(), noProgress, noStop);
        assertArrayEquals(payload, Files.readAllBytes(target.toPath()));
    }

    @Test public void sixtyFourSegmentDownloadSucceeds() throws Exception {
        File target = new File(folder.getRoot(), "many.bin");
        DownloadTransfer.download(target, payload.length, sha, 64, 10_000, factory(), noProgress, noStop);
        assertArrayEquals(payload, Files.readAllBytes(target.toPath()));
    }

    // --- 200 fallback when the server ignores Range ---

    @Test public void fallsBackToSingleStreamWhenRangeUnsupported() throws Exception {
        server.supportRange = false;
        File target = new File(folder.getRoot(), "norange.bin");
        DownloadTransfer.download(target, payload.length, sha, 8, 100_000, factory(), noProgress, noStop);
        assertArrayEquals(payload, Files.readAllBytes(target.toPath()));
    }

    // --- integrity + size guards ---

    @Test public void shaMismatchFailsAndCleansUp() {
        File target = new File(folder.getRoot(), "bad-sha.bin");
        String wrong = sha.substring(0, sha.length() - 1) + (sha.endsWith("0") ? "1" : "0");
        assertThrows(SecurityException.class, () ->
            DownloadTransfer.download(target, payload.length, wrong, 8, 100_000, factory(), noProgress, noStop));
        assertFalse("verified file must not be published", target.exists());
        assertFalse("corrupt segments dropped for a clean retry", new File(target.getPath() + ".segments").exists());
        assertFalse(new File(target.getPath() + ".part").exists());
    }

    @Test public void sizeLargerThanSourceFails() {
        File target = new File(folder.getRoot(), "short.bin");
        assertThrows(Exception.class, () ->
            DownloadTransfer.download(target, payload.length + 4096, sha, 8, 100_000, factory(), noProgress, noStop));
        assertFalse(target.exists());
    }

    @Test public void oversizedStreamWithoutContentLengthFailsFastWithoutUnboundedWrite() {
        server.supportRange = false;
        server.omitContentLength = true;
        File target = new File(folder.getRoot(), "oversized.bin");
        long expectedSize = 128_000L;
        IllegalStateException error = assertThrows(IllegalStateException.class, () ->
            DownloadTransfer.download(target, expectedSize, "", 1, 0, 100_000, factory(), noProgress, noStop));
        assertEquals("download_size_mismatch", error.getMessage());
        assertFalse("oversized stream must not publish target", target.exists());
        File part = new File(new File(target.getPath() + ".segments"), "000.part");
        assertTrue("segment file must never exceed expectedSize", !part.exists() || part.length() <= expectedSize);
    }

    // --- resume behaviour ---

    @Test public void resumesFromPreexistingPartialSegments() throws Exception {
        File target = new File(folder.getRoot(), "resume.bin");
        int threads = 8;
        long minSegment = 100_000;
        int segments = DownloadTransfer.planSegments(payload.length, threads, minSegment);
        File segDir = new File(target.getPath() + ".segments");
        assertTrue(segDir.mkdirs());
        writePlan(segDir, payload.length, segments);
        // Pre-seed the first half of every segment so only the remainder should transfer.
        for (int seg = 0; seg < segments; seg++) {
            long baseStart = (long) payload.length * seg / segments;
            long end = (long) payload.length * (seg + 1) / segments - 1;
            int expected = (int) (end - baseStart + 1);
            int half = expected / 2;
            byte[] slice = new byte[half];
            System.arraycopy(payload, (int) baseStart, slice, 0, half);
            Files.write(new File(segDir, String.format("%03d.part", seg)).toPath(), slice);
        }
        server.servedBytes.set(0);
        DownloadTransfer.download(target, payload.length, sha, threads, minSegment, factory(), noProgress, noStop);
        assertArrayEquals(payload, Files.readAllBytes(target.toPath()));
        assertTrue("resume should transfer far less than the whole file",
            server.servedBytes.get() < payload.length);
    }

    @Test public void changedSegmentPlanDropsIncompatibleFragmentsWithoutSha() throws Exception {
        File target = new File(folder.getRoot(), "changed-plan.bin");
        File segDir = new File(target.getPath() + ".segments");
        assertTrue(segDir.mkdirs());
        int oldSegments = 8;
        writePlan(segDir, payload.length, oldSegments);
        for (int segment = 0; segment < oldSegments; segment++) {
            int start = payload.length * segment / oldSegments;
            int end = payload.length * (segment + 1) / oldSegments;
            byte[] slice = new byte[end - start];
            System.arraycopy(payload, start, slice, 0, slice.length);
            Files.write(new File(segDir, String.format("%03d.part", segment)).toPath(), slice);
        }

        server.servedBytes.set(0);
        DownloadTransfer.download(target, payload.length, "", 4, 100_000, factory(), noProgress, noStop);

        assertArrayEquals("new boundaries must never reuse fragments from the old plan", payload, Files.readAllBytes(target.toPath()));
        assertTrue("incompatible fragments must be rebuilt instead of accepted by length", server.servedBytes.get() >= payload.length);
    }

    @Test public void retryProgressNeverExceedsExpectedSize() throws Exception {
        File target = new File(folder.getRoot(), "retry-progress.bin");
        server.truncatedResponses.set(1);
        List<Long> reported = Collections.synchronizedList(new ArrayList<>());
        DownloadTransfer.download(
            target,
            payload.length,
            sha,
            4,
            2,
            100_000,
            factory(),
            (transferred, total, speed) -> reported.add(transferred),
            noStop
        );
        assertArrayEquals(payload, Files.readAllBytes(target.toPath()));
        assertTrue(reported.stream().allMatch(value -> value >= 0 && value <= payload.length));
        assertEquals(payload.length, (long) reported.get(reported.size() - 1));
    }

    @Test public void concurrentWorkersForSameTargetAreSerialized() throws Exception {
        File target = new File(folder.getRoot(), "same-target.bin");
        CountDownLatch start = new CountDownLatch(1);
        ExecutorService executor = Executors.newFixedThreadPool(2);
        try {
            Future<?> first = executor.submit(() -> runDownloadAfter(start, target));
            Future<?> second = executor.submit(() -> runDownloadAfter(start, target));
            start.countDown();
            first.get(10, TimeUnit.SECONDS);
            second.get(10, TimeUnit.SECONDS);
        } finally {
            executor.shutdownNow();
        }
        assertArrayEquals(payload, Files.readAllBytes(target.toPath()));
        assertTrue("the second worker must reuse the published file instead of racing the first", server.servedBytes.get() <= payload.length + 1);
    }

    @Test public void cancelPreservesSegmentsThenResumesToCompletion() throws Exception {
        // Single large segment so the stop signal can trip mid-stream.
        payload = new byte[4_000_000];
        new Random(7).nextBytes(payload);
        sha = sha256(payload);
        server.stop();
        server = new RangeServer(payload);
        File target = new File(folder.getRoot(), "cancel.bin");

        File segDir = new File(target.getPath() + ".segments");
        File part = new File(segDir, "000.part");
        DownloadTransfer.StopSignal stopSoon = () -> part.isFile() && part.length() > 0;
        assertThrows(Exception.class, () ->
            DownloadTransfer.download(target, payload.length, sha, 1, 8L * 1024 * 1024, factory(), noProgress, stopSoon));

        assertTrue("paused segments must be preserved for resume", segDir.isDirectory());
        assertTrue(part.isFile());
        assertTrue("some bytes should already be on disk", part.length() > 0);
        assertTrue(part.length() < payload.length);
        assertFalse("no half-verified file should be published", target.exists());

        DownloadTransfer.download(target, payload.length, sha, 1, 8L * 1024 * 1024, factory(), noProgress, noStop);
        assertArrayEquals(payload, Files.readAllBytes(target.toPath()));
    }

    @Test public void alreadyCompleteFileIsNotRedownloaded() throws Exception {
        File target = new File(folder.getRoot(), "done.bin");
        Files.write(target.toPath(), payload);
        server.servedBytes.set(0);
        DownloadTransfer.download(target, payload.length, sha, 8, 100_000, factory(), noProgress, noStop);
        assertEquals("verified existing file must skip the network", 0, server.servedBytes.get());
        assertArrayEquals(payload, Files.readAllBytes(target.toPath()));
    }

    @Test public void retriesTransientServerFailureThenResumes() throws Exception {
        File target = new File(folder.getRoot(), "retry.bin");
        server.forcedFailures.set(1);
        DownloadTransfer.download(target, payload.length, sha, 4, 2, 100_000, factory(), noProgress, noStop);
        assertArrayEquals(payload, Files.readAllBytes(target.toPath()));
        assertTrue("the configured retry path must have been exercised", server.requests.get() > 4);
    }

    @Test public void recoversValidStalePartFileWithoutRedownloadingAndPurgesCorruptPartBeforeStart() throws Exception {
        File validTarget = new File(folder.getRoot(), "recover-valid.bin");
        File validPart = new File(validTarget.getPath() + ".part");
        Files.write(validPart.toPath(), payload);
        server.servedBytes.set(0);
        DownloadTransfer.download(validTarget, payload.length, sha, 4, 100_000, factory(), noProgress, noStop);
        assertEquals("verified stale .part must promote atomically with zero network bytes", 0, server.servedBytes.get());
        assertArrayEquals(payload, Files.readAllBytes(validTarget.toPath()));
        assertFalse(validPart.exists());

        File corruptTarget = new File(folder.getRoot(), "recover-corrupt.bin");
        File corruptPart = new File(corruptTarget.getPath() + ".part");
        Files.write(corruptPart.toPath(), new byte[1024]);
        DownloadTransfer.download(corruptTarget, payload.length, sha, 4, 100_000, factory(), noProgress, noStop);
        assertArrayEquals(payload, Files.readAllBytes(corruptTarget.toPath()));
        assertFalse(corruptPart.exists());
    }

    @Test public void reconcileStalePartPromotesVerifiedPartAndReclaimsOrphanSpaceBeforeFreeSpaceCheck() throws Exception {
        // 1. Complete verified .part left after crash right before final rename -> promoted immediately & remainingBytes == 0.
        File validTarget = new File(folder.getRoot(), "reconcile-valid.bin");
        File validPart = new File(validTarget.getPath() + ".part");
        File validSegments = new File(validTarget.getPath() + ".segments");
        assertTrue(validSegments.mkdirs());
        Files.write(new File(validSegments, "000.part").toPath(), new byte[32]);
        Files.write(validPart.toPath(), payload);

        assertTrue(DownloadTransfer.reconcileStalePart(validTarget, payload.length, sha));
        assertTrue(validTarget.isFile());
        assertArrayEquals(payload, Files.readAllBytes(validTarget.toPath()));
        assertFalse("promoted .part must no longer occupy space", validPart.exists());
        assertFalse("leftover .segments must be cleaned up on promotion", validSegments.exists());
        assertEquals(0L, DownloadTransfer.remainingBytes(validTarget, payload.length));

        // 2. Truncated orphan .part from mid-merge crash -> deleted immediately to free space before StatFs.
        File truncatedTarget = new File(folder.getRoot(), "reconcile-truncated.bin");
        File truncatedPart = new File(truncatedTarget.getPath() + ".part");
        Files.write(truncatedPart.toPath(), new byte[4096]);

        assertFalse(DownloadTransfer.reconcileStalePart(truncatedTarget, payload.length, sha));
        assertFalse("truncated orphan .part must be deleted before StatFs check", truncatedPart.exists());
        assertFalse(truncatedTarget.exists());
        assertEquals(payload.length, DownloadTransfer.remainingBytes(truncatedTarget, payload.length));

        // 3. Full-size .part with wrong SHA-256 -> rejected and deleted immediately.
        File tamperedTarget = new File(folder.getRoot(), "reconcile-tampered.bin");
        File tamperedPart = new File(tamperedTarget.getPath() + ".part");
        byte[] tampered = payload.clone();
        tampered[0] ^= 0x55;
        Files.write(tamperedPart.toPath(), tampered);

        assertFalse(DownloadTransfer.reconcileStalePart(tamperedTarget, payload.length, sha));
        assertFalse("tampered .part must be deleted before StatFs check", tamperedPart.exists());
        assertFalse(tamperedTarget.exists());

        // 4. Already-published target with stray .part -> keeps target and removes stray .part.
        File publishedTarget = new File(folder.getRoot(), "reconcile-published.bin");
        File strayPart = new File(publishedTarget.getPath() + ".part");
        Files.write(publishedTarget.toPath(), payload);
        Files.write(strayPart.toPath(), new byte[128]);

        assertTrue(DownloadTransfer.reconcileStalePart(publishedTarget, payload.length, sha));
        assertFalse("stray .part alongside valid target must be removed", strayPart.exists());
        assertArrayEquals(payload, Files.readAllBytes(publishedTarget.toPath()));

        // 5. Merge peak scales with full artifact size / threads (not remaining / threads).
        assertEquals(0L, DownloadTransfer.mergePeakBytes(4_000_000_000L, 1));
        assertEquals(500_000_000L, DownloadTransfer.mergePeakBytes(4_000_000_000L, 8));
        assertEquals(0L, DownloadTransfer.mergePeakBytes(0L, 8));
    }

    @Test public void reconcileStalePartHonorsStopSignalWithoutPromotingOrDeletingDuringHash() throws Exception {
        File target = new File(folder.getRoot(), "reconcile-abortable.bin");
        File part = new File(target.getPath() + ".part");
        Files.write(part.toPath(), payload);

        // 1. Already stopped before hashing starts -> neither promotes nor deletes .part.
        assertFalse(DownloadTransfer.reconcileStalePart(target, payload.length, sha, () -> true));
        assertFalse("stopped worker must not promote .part", target.exists());
        assertTrue("stopped worker must preserve .part for pause/cancel cleanup", part.isFile());

        // 2. Stops mid-hash (after first 256 KB buffer chunk of 1 MB payload) -> aborts cleanly.
        AtomicInteger checks = new AtomicInteger();
        DownloadTransfer.StopSignal stopMidHash = () -> checks.incrementAndGet() >= 4;
        assertFalse(DownloadTransfer.reconcileStalePart(target, payload.length, sha, stopMidHash));
        assertFalse("mid-hash abort must not promote .part", target.exists());
        assertTrue("mid-hash abort must not delete unverified .part", part.isFile());

        // 3. Running normally once resumed -> verifies and promotes atomically.
        assertTrue(DownloadTransfer.reconcileStalePart(target, payload.length, sha, noStop));
        assertTrue(target.isFile());
        assertFalse(part.exists());
        assertArrayEquals(payload, Files.readAllBytes(target.toPath()));
    }

    @Test public void chunkedTransferSkipsZeroZeroProbeAndPreservesChunksAcrossThreadCountChanges() throws Exception {
        File target = new File(folder.getRoot(), "chunked-handoff.bin");
        long chunkSize = 128L * 1024L;
        AtomicInteger zeroZeroProbes = new AtomicInteger();
        DownloadTransfer.ConnectionFactory delegate = factory();
        DownloadTransfer.ConnectionFactory trackingFactory = (start, end) -> {
            if (start == 0L && end == 0L) zeroZeroProbes.incrementAndGet();
            return delegate.open(start, end);
        };

        // Phase 1: Start with 3 threads (mirror cap) and stop deterministically once >= 2 chunks are persisted.
        DownloadTransfer.StopSignal stopAfterPart = () -> DownloadTransfer.resumableBytes(target, payload.length) >= 2L * chunkSize;
        assertThrows(Exception.class, () -> DownloadTransfer.download(
            target,
            payload.length,
            sha,
            3,
            0,
            chunkSize,
            Boolean.TRUE,
            trackingFactory,
            noProgress,
            stopAfterPart
        ));
        assertEquals("pre-probed rangeSupportKnown=TRUE must skip Range 0-0 probe", 0, zeroZeroProbes.get());
        long resumableAfterPhase1 = DownloadTransfer.resumableBytes(target, payload.length);
        assertTrue("completed chunks must be tracked for resume", resumableAfterPhase1 >= chunkSize);

        // Phase 2: Switch to 6 threads (official VPN cap) and verify completed chunks are NOT re-downloaded.
        server.servedBytes.set(0);
        DownloadTransfer.download(
            target,
            payload.length,
            sha,
            6,
            0,
            chunkSize,
            Boolean.TRUE,
            trackingFactory,
            noProgress,
            noStop
        );
        assertEquals(0, zeroZeroProbes.get());
        assertArrayEquals(payload, Files.readAllBytes(target.toPath()));
        assertTrue(
            "switching from 3 to 6 threads must reuse completed chunks instead of restarting from 0",
            server.servedBytes.get() <= payload.length - resumableAfterPhase1
        );
    }

    @Test public void fatalChunkFailureNeverMarksAbortedSiblingChunksCompleted() throws Exception {
        File target = new File(folder.getRoot(), "fatal-sibling-guard.bin");
        long chunkSize = 128L * 1024L;
        CountDownLatch slowSiblingsStarted = new CountDownLatch(2);
        CountDownLatch releaseSlowSiblings = new CountDownLatch(1);
        DownloadTransfer.ResponseFactory faultyFactory = (start, end) -> {
            int chunkIdx = (int) (start / chunkSize);
            if (chunkIdx == 0) {
                // Chunk 0 completes cleanly.
                return sliceResponse(206, start, end, payload.length, payload, null, null);
            }
            if (chunkIdx == 1) {
                // Wait until sibling chunks 2 & 3 are mid-stream, then fail fatally (non-retryable 404).
                slowSiblingsStarted.await(5, TimeUnit.SECONDS);
                return new DownloadTransfer.TransferResponse() {
                    @Override public int statusCode() { return 404; }
                    @Override public String header(String name) { return null; }
                    @Override public long contentLength() { return 0; }
                    @Override public InputStream body() { return new java.io.ByteArrayInputStream(new byte[0]); }
                    @Override public void close() {}
                };
            }
            // Sibling chunks 2 & 3 write only a partial slice, then pause until fatalError triggers abort.
            return sliceResponse(206, start, end, payload.length, payload, slowSiblingsStarted, releaseSlowSiblings);
        };

        assertThrows(Exception.class, () -> DownloadTransfer.download(
            target,
            payload.length,
            sha,
            4,
            0,
            chunkSize,
            Boolean.TRUE,
            faultyFactory,
            noProgress,
            noStop
        ));
        releaseSlowSiblings.countDown();

        // Only genuinely finished chunk(s) (e.g. chunk 0) may be recorded as completed; aborted partial
        // sibling chunks MUST NOT be marked completed in chunks.properties.
        long resumable = DownloadTransfer.resumableBytes(target, payload.length);
        assertTrue("aborted partial sibling chunks must not inflate resumableBytes", resumable <= chunkSize);

        // Resuming from a healthy server must download all incomplete/aborted chunks and pass SHA-256 cleanly.
        DownloadTransfer.download(
            target,
            payload.length,
            sha,
            4,
            0,
            chunkSize,
            Boolean.TRUE,
            factory(),
            noProgress,
            noStop
        );
        assertArrayEquals(payload, Files.readAllBytes(target.toPath()));
    }

    @Test public void isRetryableRejectsNonRetryableArgumentAndSecurityErrors() {
        assertFalse(DownloadTransfer.isRetryable(new IllegalArgumentException("download_host_private"), 0, 3, noStop));
        assertFalse(DownloadTransfer.isRetryable(new SecurityException("download_integrity_failed"), 0, 3, noStop));
        assertFalse(DownloadTransfer.isRetryable(new InterruptedException("download_paused"), 0, 3, noStop));
        assertTrue(DownloadTransfer.isRetryable(new IOException("connection reset"), 0, 3, noStop));
    }

    @Test public void singleThreadChunkedTransferStillProbesRangeAndResumesAcrossPause() throws Exception {
        File target = new File(folder.getRoot(), "single-thread-chunked.bin");
        long chunkSize = 128L * 1024L;
        DownloadTransfer.StopSignal stopAfterTwoChunks =
            () -> DownloadTransfer.resumableBytes(target, payload.length) >= 2L * chunkSize;

        assertThrows(Exception.class, () -> DownloadTransfer.download(
            target,
            payload.length,
            sha,
            1,
            0,
            chunkSize,
            null,
            factory(),
            noProgress,
            stopAfterTwoChunks
        ));
        File chunkPlan = new File(new File(target.getPath() + ".segments"), "chunks.properties");
        assertTrue("1-thread chunked download must persist chunks.properties for Range resume", chunkPlan.isFile());
        long resumableAfterStop = DownloadTransfer.resumableBytes(target, payload.length);
        assertTrue(resumableAfterStop >= 2L * chunkSize);

        server.servedBytes.set(0);
        DownloadTransfer.download(
            target,
            payload.length,
            sha,
            1,
            0,
            chunkSize,
            null,
            factory(),
            noProgress,
            noStop
        );
        assertArrayEquals(payload, Files.readAllBytes(target.toPath()));
        assertTrue(
            "1-thread resume must skip already-completed chunks",
            server.servedBytes.get() <= payload.length - resumableAfterStop + 1L
        );
    }

    @Test public void singleStreamFallbackClearsStaleChunkPlanBeforeTruncating() throws Exception {
        File target = new File(folder.getRoot(), "fallback-clears-plan.bin");
        long chunkSize = 128L * 1024L;
        DownloadTransfer.StopSignal stopAfterTwoChunks =
            () -> DownloadTransfer.resumableBytes(target, payload.length) >= 2L * chunkSize;

        assertThrows(Exception.class, () -> DownloadTransfer.download(
            target,
            payload.length,
            sha,
            2,
            0,
            chunkSize,
            Boolean.TRUE,
            factory(),
            noProgress,
            stopAfterTwoChunks
        ));
        File chunkPlan = new File(new File(target.getPath() + ".segments"), "chunks.properties");
        assertTrue(chunkPlan.isFile());

        // Now force single-stream 200 fallback and abort early once stream starts writing.
        server.supportRange = false;
        File dataPart = new File(new File(target.getPath() + ".segments"), "data.part");
        DownloadTransfer.StopSignal stopMidSingleStream = () -> !chunkPlan.exists() && dataPart.isFile();
        assertThrows(Exception.class, () -> DownloadTransfer.download(
            target,
            payload.length,
            sha,
            2,
            0,
            chunkSize,
            Boolean.FALSE,
            factory(),
            noProgress,
            stopMidSingleStream
        ));
        assertFalse("stale chunks.properties must be deleted before truncating data.part", chunkPlan.exists());
        assertEquals(0L, DownloadTransfer.resumableBytes(target, payload.length));

        DownloadTransfer.download(
            target,
            payload.length,
            sha,
            2,
            0,
            chunkSize,
            Boolean.FALSE,
            factory(),
            noProgress,
            noStop
        );
        assertArrayEquals(payload, Files.readAllBytes(target.toPath()));
    }

    @Test public void onAbortRunsImmediatelyOnFatalErrorAndDiscardCleansArtifacts() throws Exception {
        File target = new File(folder.getRoot(), "on-abort-fatal.bin");
        long chunkSize = 128L * 1024L;
        AtomicInteger abortCount = new AtomicInteger(0);
        DownloadTransfer.ResponseFactory failingFactory = (start, end) -> new DownloadTransfer.TransferResponse() {
            @Override public int statusCode() { return 404; }
            @Override public String header(String name) { return null; }
            @Override public long contentLength() { return 0L; }
            @Override public InputStream body() { return new java.io.ByteArrayInputStream(new byte[0]); }
            @Override public void close() {}
        };

        assertThrows(Exception.class, () -> DownloadTransfer.download(
            target,
            payload.length,
            sha,
            3,
            0,
            chunkSize,
            Boolean.TRUE,
            failingFactory,
            noProgress,
            noStop,
            abortCount::incrementAndGet
        ));
        assertTrue("onAbort must fire immediately on fatal chunk error", abortCount.get() >= 1);

        DownloadTransfer.discard(target);
        assertFalse(new File(target.getPath() + ".segments").exists());
        assertFalse(new File(target.getPath() + ".part").exists());
        assertFalse(target.exists());
    }

    private static DownloadTransfer.TransferResponse sliceResponse(
        int status,
        long start,
        long end,
        int total,
        byte[] data,
        CountDownLatch onHalfway,
        CountDownLatch gateAfterHalfway
    ) {
        int len = (int) (end - start + 1L);
        String contentRange = "bytes " + start + "-" + end + "/" + total;
        return new DownloadTransfer.TransferResponse() {
            @Override public int statusCode() { return status; }
            @Override public String header(String name) {
                return "Content-Range".equalsIgnoreCase(name) ? contentRange : null;
            }
            @Override public long contentLength() { return len; }
            @Override public InputStream body() {
                if (onHalfway == null) {
                    return new java.io.ByteArrayInputStream(data, (int) start, len);
                }
                return new InputStream() {
                    private int cursor = 0;
                    private boolean paused = false;

                    @Override public int read() throws IOException {
                        byte[] single = new byte[1];
                        int n = read(single, 0, 1);
                        return n <= 0 ? -1 : (single[0] & 0xFF);
                    }

                    @Override public int read(byte[] b, int off, int reqLen) throws IOException {
                        if (cursor >= len) return -1;
                        if (!paused) {
                            paused = true;
                            int firstSlice = Math.min(Math.min(reqLen, 4096), len - cursor);
                            System.arraycopy(data, (int) start + cursor, b, off, firstSlice);
                            cursor += firstSlice;
                            onHalfway.countDown();
                            return firstSlice;
                        }
                        if (gateAfterHalfway != null) {
                            try { gateAfterHalfway.await(500, TimeUnit.MILLISECONDS); }
                            catch (InterruptedException interrupted) {
                                Thread.currentThread().interrupt();
                                throw new IOException("interrupted", interrupted);
                            }
                        }
                        int slice = Math.min(Math.min(reqLen, 4096), len - cursor);
                        System.arraycopy(data, (int) start + cursor, b, off, slice);
                        cursor += slice;
                        return slice;
                    }
                };
            }
            @Override public void close() {}
        };
    }

    // --- helpers ---

    private static String sha256(byte[] data) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        StringBuilder result = new StringBuilder();
        for (byte b : digest.digest(data)) result.append(String.format("%02x", b));
        return result.toString();
    }

    private void runDownloadAfter(CountDownLatch start, File target) {
        try {
            start.await();
            DownloadTransfer.download(target, payload.length, sha, 4, 100_000, factory(), noProgress, noStop);
        } catch (Exception error) {
            throw new RuntimeException(error);
        }
    }

    private static void writePlan(File directory, long expectedSize, int segments) throws Exception {
        Properties values = new Properties();
        values.setProperty("schema", "1");
        values.setProperty("expectedSize", Long.toString(expectedSize));
        values.setProperty("segments", Integer.toString(segments));
        try (OutputStream output = Files.newOutputStream(new File(directory, "plan.properties").toPath())) {
            values.store(output, "test plan");
        }
    }

    /**
     * Minimal Range-aware static file server built on a raw {@link ServerSocket} so it works under the
     * Android unit-test bootclasspath (which excludes {@code com.sun.net.httpserver}).
     */
    static final class RangeServer {
        private final ServerSocket socket;
        private final byte[] payload;
        final String url;
        volatile boolean supportRange = true;
        volatile boolean omitContentLength = false;
        final AtomicLong servedBytes = new AtomicLong();
        final AtomicInteger forcedFailures = new AtomicInteger();
        final AtomicInteger truncatedResponses = new AtomicInteger();
        final AtomicInteger requests = new AtomicInteger();
        private volatile boolean running = true;

        RangeServer(byte[] payload) throws IOException {
            this.payload = payload;
            socket = new ServerSocket();
            socket.setReuseAddress(true);
            socket.bind(new InetSocketAddress("127.0.0.1", 0));
            url = "http://127.0.0.1:" + socket.getLocalPort() + "/file";
            Thread acceptor = new Thread(this::acceptLoop, "range-server");
            acceptor.setDaemon(true);
            acceptor.start();
        }

        void stop() {
            running = false;
            try { socket.close(); } catch (IOException ignored) {}
        }

        private void acceptLoop() {
            while (running) {
                try {
                    Socket client = socket.accept();
                    Thread worker = new Thread(() -> handle(client));
                    worker.setDaemon(true);
                    worker.start();
                } catch (IOException e) {
                    if (!running) return;
                }
            }
        }

        private void handle(Socket client) {
            try (Socket c = client) {
                requests.incrementAndGet();
                InputStream in = c.getInputStream();
                OutputStream out = c.getOutputStream();
                if (readLine(in) == null) return; // request line
                String range = null;
                String header;
                while ((header = readLine(in)) != null && !header.isEmpty()) {
                    int idx = header.indexOf(':');
                    if (idx > 0 && header.substring(0, idx).trim().equalsIgnoreCase("Range")) range = header.substring(idx + 1).trim();
                }
                if (forcedFailures.getAndUpdate((value) -> Math.max(0, value - 1)) > 0) {
                    out.write("HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".getBytes(StandardCharsets.US_ASCII));
                    out.flush();
                    return;
                }
                boolean partial = supportRange && range != null;
                int start = 0;
                int endInclusive = payload.length - 1;
                int code = 200;
                String reason = "OK";
                if (partial) {
                    long[] r = parseRange(range);
                    start = (int) Math.max(0, r[0]);
                    endInclusive = (int) Math.min(r[1], payload.length - 1);
                    code = 206;
                    reason = "Partial Content";
                }
                int len = Math.max(0, endInclusive - start + 1);
                StringBuilder head = new StringBuilder();
                head.append("HTTP/1.1 ").append(code).append(' ').append(reason).append("\r\n");
                if (!omitContentLength) {
                    head.append("Content-Length: ").append(len).append("\r\n");
                }
                if (partial) head.append("Content-Range: bytes ").append(start).append('-').append(endInclusive).append('/').append(payload.length).append("\r\n");
                head.append("Accept-Ranges: bytes\r\n");
                head.append("Connection: close\r\n\r\n");
                out.write(head.toString().getBytes(StandardCharsets.US_ASCII));
                if (len > 0) {
                    boolean truncate = len > 1 && truncatedResponses.getAndUpdate((value) -> Math.max(0, value - 1)) > 0;
                    int sent = truncate ? Math.max(1, len / 2) : len;
                    out.write(payload, start, sent);
                    servedBytes.addAndGet(sent);
                }
                out.flush();
            } catch (Exception ignored) {
                // Client disconnects on cancel/probe are expected.
            }
        }

        private static String readLine(InputStream in) throws IOException {
            ByteArrayOutputStream buffer = new ByteArrayOutputStream();
            int ch;
            while ((ch = in.read()) != -1 && ch != '\n') buffer.write(ch);
            if (ch == -1 && buffer.size() == 0) return null;
            String line = buffer.toString("US-ASCII");
            return line.endsWith("\r") ? line.substring(0, line.length() - 1) : line;
        }

        private static long[] parseRange(String header) {
            String value = header.substring(header.indexOf('=') + 1);
            String[] parts = value.split("-", -1);
            long start = Long.parseLong(parts[0].trim());
            long end = parts.length > 1 && !parts[1].trim().isEmpty() ? Long.parseLong(parts[1].trim()) : Long.MAX_VALUE;
            return new long[]{start, end};
        }
    }
}
