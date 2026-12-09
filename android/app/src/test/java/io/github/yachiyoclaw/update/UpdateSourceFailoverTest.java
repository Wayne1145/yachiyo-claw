package io.github.yachiyoclaw.update;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import io.github.yachiyoclaw.download.DownloadTaskStore;
import io.github.yachiyoclaw.download.DownloadTransfer;
import java.io.BufferedReader;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Random;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.After;
import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

/**
 * End-to-end pure-JVM tests for YachiyoUpdateWorker's parallel CN mirror probing,
 * multi-thread HTTP Range transfer, corrupt/tampered mirror SHA-256 & signature rejection,
 * and automatic failover across mirrors to official GitHub.
 */
public class UpdateSourceFailoverTest {
    @Rule public TemporaryFolder folder = new TemporaryFolder();

    private final List<MockMirrorServer> servers = new ArrayList<>();
    private byte[] validPayload;
    private byte[] tamperedPayload;
    private String validSha256;

    @Before
    public void setUp() throws Exception {
        validPayload = new byte[256 * 1024];
        new Random(2026).nextBytes(validPayload);
        tamperedPayload = validPayload.clone();
        tamperedPayload[1024] ^= (byte) 0xFF;
        validSha256 = sha256(validPayload);
    }

    @After
    public void tearDown() {
        for (MockMirrorServer server : servers) {
            server.close();
        }
        servers.clear();
    }

    @Test
    public void ranksFastestRangeMirrorAheadOfNonRangeAndBrokenMirrors() throws Exception {
        MockMirrorServer broken = startServer(MockMirrorServer.Mode.HTTP_503, validPayload, 0);
        MockMirrorServer noRange = startServer(MockMirrorServer.Mode.HTTP_200_ONLY, validPayload, 10);
        MockMirrorServer slowRange = startServer(MockMirrorServer.Mode.RANGE_206, validPayload, 160);
        MockMirrorServer fastRange = startServer(MockMirrorServer.Mode.RANGE_206, validPayload, 5);
        MockMirrorServer directGithub = startServer(MockMirrorServer.Mode.RANGE_206, validPayload, 50);

        Map<String, MockMirrorServer> hostMap = new HashMap<>();
        hostMap.put("ghfast.top", broken);
        hostMap.put("gh-proxy.com", noRange);
        hostMap.put("ghproxy.net", slowRange);
        hostMap.put("gh.ddlc.top", fastRange);
        hostMap.put("github.com", directGithub);

        List<URL> candidates = Arrays.asList(
            new URL("https://ghfast.top/https://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.30/app.apk"),
            new URL("https://gh-proxy.com/https://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.30/app.apk"),
            new URL("https://ghproxy.net/https://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.30/app.apk"),
            new URL("https://gh.ddlc.top/https://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.30/app.apk"),
            new URL("https://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.30/app.apk")
        );

        List<URL> ranked = YachiyoUpdateWorker.rankCandidates(
            candidates,
            validPayload.length,
            routedOpener(hostMap),
            () -> false
        );

        assertEquals("gh.ddlc.top", ranked.get(0).getHost());
        assertEquals("github.com", ranked.get(1).getHost());
        assertEquals("ghproxy.net", ranked.get(2).getHost());
        assertEquals("gh-proxy.com", ranked.get(3).getHost());
    }

    @Test
    public void prioritizesOfficialGithubUnderActiveVpnOrProxyInParallelRace() throws Exception {
        MockMirrorServer fastMirror = startServer(MockMirrorServer.Mode.RANGE_206, validPayload, 5);
        MockMirrorServer officialGithub = startServer(MockMirrorServer.Mode.RANGE_206, validPayload, 45);
        MockMirrorServer slowMirror = startServer(MockMirrorServer.Mode.RANGE_206, validPayload, 160);

        Map<String, MockMirrorServer> hostMap = new HashMap<>();
        hostMap.put("ghfast.top", fastMirror);
        hostMap.put("gh-proxy.com", slowMirror);
        hostMap.put("github.com", officialGithub);

        List<URL> candidates = Arrays.asList(
            new URL("https://ghfast.top/https://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.32/app.apk"),
            new URL("https://gh-proxy.com/https://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.32/app.apk"),
            new URL("https://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.32/app.apk")
        );

        List<URL> rankedVpn = YachiyoUpdateWorker.rankCandidates(
            candidates,
            validPayload.length,
            true,
            routedOpener(hostMap),
            () -> false
        );

        assertEquals("github.com", rankedVpn.get(0).getHost());
        assertEquals("ghfast.top", rankedVpn.get(1).getHost());
        assertEquals("gh-proxy.com", rankedVpn.get(2).getHost());
    }

    @Test
    public void ranksBySustainedBodyThroughputOverLowTtfbThrottledMirror() throws Exception {
        MockMirrorServer throttledMirror = startServer(MockMirrorServer.Mode.RANGE_206, validPayload, 2, 160);
        MockMirrorServer fastOfficial = startServer(MockMirrorServer.Mode.RANGE_206, validPayload, 40, 0);

        Map<String, MockMirrorServer> hostMap = new HashMap<>();
        hostMap.put("ghfast.top", throttledMirror);
        hostMap.put("github.com", fastOfficial);

        List<URL> candidates = Arrays.asList(
            new URL("https://ghfast.top/https://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.32/app.apk"),
            new URL("https://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.32/app.apk")
        );

        List<URL> ranked = YachiyoUpdateWorker.rankCandidates(
            candidates,
            validPayload.length,
            false,
            routedOpener(hostMap),
            () -> false
        );

        assertEquals("github.com", ranked.get(0).getHost());
        assertEquals("ghfast.top", ranked.get(1).getHost());
    }

    @Test
    public void reusesCachedCdnUrlAndRefreshesAutomaticallyOn403() throws Exception {
        URL origin = new URL("https://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.32/app.apk");
        URL firstCdn = new URL("https://release-assets.githubusercontent.com/signed-v1/app.apk");
        URL secondCdn = new URL("https://release-assets.githubusercontent.com/signed-v2/app.apk");
        AtomicReference<URL> cache = new AtomicReference<>(firstCdn);
        AtomicInteger originHits = new AtomicInteger();
        AtomicInteger firstCdnHits = new AtomicInteger();
        AtomicInteger secondCdnHits = new AtomicInteger();

        YachiyoUpdateWorker.SourceResponseFactory opener = (candidate, start, end, resolvedFinalUrl) -> {
            if (candidate.equals(firstCdn)) {
                int hit = firstCdnHits.incrementAndGet();
                // First hit succeeds directly; second hit simulates expired signed URL (403).
                return mockMemoryResponse(hit == 1 ? 206 : 403, new byte[] { 1, 2, 3, 4 });
            }
            if (candidate.equals(origin)) {
                originHits.incrementAndGet();
                if (resolvedFinalUrl != null) resolvedFinalUrl.set(secondCdn);
                return mockMemoryResponse(206, new byte[] { 5, 6, 7, 8 });
            }
            if (candidate.equals(secondCdn)) {
                secondCdnHits.incrementAndGet();
                return mockMemoryResponse(206, new byte[] { 9, 10, 11, 12 });
            }
            throw new IOException("unexpected_url_" + candidate);
        };

        // 1. Direct hit uses cached firstCdn without hitting origin.
        try (DownloadTransfer.TransferResponse r1 = YachiyoUpdateWorker.openWithCachedDirectRefresh(origin, cache, 0, 3, opener)) {
            assertEquals(206, r1.statusCode());
        }
        assertEquals(0, originHits.get());
        assertEquals(1, firstCdnHits.get());

        // 2. Expired 403 triggers transparent origin refresh and updates cache to secondCdn.
        try (DownloadTransfer.TransferResponse r2 = YachiyoUpdateWorker.openWithCachedDirectRefresh(origin, cache, 4, 7, opener)) {
            assertEquals(206, r2.statusCode());
        }
        assertEquals(1, originHits.get());
        assertEquals(2, firstCdnHits.get());
        assertEquals(secondCdn, cache.get());

        // 3. Subsequent chunk hits refreshed secondCdn directly with zero extra origin 302s.
        try (DownloadTransfer.TransferResponse r3 = YachiyoUpdateWorker.openWithCachedDirectRefresh(origin, cache, 8, 11, opener)) {
            assertEquals(206, r3.statusCode());
        }
        assertEquals(1, originHits.get());
        assertEquals(1, secondCdnHits.get());
    }

    @Test
    public void appliesDifferentiatedThreadsAndSlidingWindowLowSpeedAndStallDetection() throws Exception {
        URL mirror = new URL("https://ghfast.top/https://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.32/app.apk");
        URL official = new URL("https://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.32/app.apk");
        assertEquals(3, YachiyoUpdateWorker.threadsForSource(mirror, 8, false));
        assertEquals(3, YachiyoUpdateWorker.threadsForSource(mirror, 8, true));
        assertEquals(2, YachiyoUpdateWorker.threadsForSource(mirror, 2, false));
        assertEquals(4, YachiyoUpdateWorker.threadsForSource(official, 8, false));
        assertEquals(6, YachiyoUpdateWorker.threadsForSource(official, 8, true));

        // 8-second sliding average catches chronically slow mirrors EVEN when a brief 500ms burst occurs.
        YachiyoUpdateWorker.SlidingSpeedWindow slow = new YachiyoUpdateWorker.SlidingSpeedWindow(0L, 0L, 8_000L);
        long bytes = 0L;
        for (long t = 1_000L; t <= 11_000L; t += 1_000L) {
            // 50 KB/s average, with one 300 KB spike at t=6s that previously would have reset slowSinceMs.
            bytes += (t == 6_000L) ? 300_000L : 50_000L;
            slow.record(t, bytes);
        }
        assertFalse("grace + 8s window must be honored", slow.shouldFailoverSlow(10_500L, 3_000L, 8_000L, 256L * 1024L));
        assertTrue("8s sliding average (~81 KB/s) must fail over below 256 KB/s despite spike",
            slow.shouldFailoverSlow(11_000L, 3_000L, 8_000L, 256L * 1024L));

        // Healthy 512 KB/s source must NOT fail over.
        YachiyoUpdateWorker.SlidingSpeedWindow fast = new YachiyoUpdateWorker.SlidingSpeedWindow(0L, 0L, 8_000L);
        for (long t = 1_000L; t <= 12_000L; t += 1_000L) {
            fast.record(t, t * 512L);
        }
        assertFalse(fast.shouldFailoverSlow(12_000L, 3_000L, 8_000L, 256L * 1024L));

        // Zero-byte stall watchdog trips independently at 8s.
        YachiyoUpdateWorker.SlidingSpeedWindow stalled = new YachiyoUpdateWorker.SlidingSpeedWindow(1_000L, 100_000L, 8_000L);
        stalled.record(2_000L, 200_000L);
        assertFalse(stalled.isZeroByteStalled(9_999L, 8_000L));
        assertTrue(stalled.isZeroByteStalled(10_000L, 8_000L));
    }

    @Test
    public void android11SupersededUpdateWorkerIsIgnoredWithoutRetryingOrCancellingSuccessor() {
        String taskId = "update-0.0.33-race-test";
        try {
            // Simulate initial worker claimed, then replaced by a live source switch worker UUID.
            DownloadTaskStore.claimActiveWorker(null, taskId, "worker-old");
            assertFalse(DownloadTaskStore.isSupersededWorker(null, taskId, "worker-old"));

            DownloadTaskStore.claimActiveWorker(null, taskId, "worker-new");
            assertTrue(DownloadTaskStore.isSupersededWorker(null, taskId, "worker-old"));
            assertFalse(DownloadTaskStore.isSupersededWorker(null, taskId, "worker-new"));

            // Android 11 (API 30) returns STOP_REASON_LEGACY_UNKNOWN (-1): superseded old worker MUST be
            // ignored cleanly instead of hitting retry and reverting status to queued / cancelling notifications.
            assertEquals(
                "ignore_superseded",
                YachiyoUpdateWorker.resolveFailureDisposition(
                    "downloading",
                    true,
                    DownloadTaskStore.STOP_REASON_LEGACY_UNKNOWN,
                    true
                )
            );
            assertEquals(
                "ignore_superseded",
                YachiyoUpdateWorker.resolveFailureDisposition(
                    "downloading",
                    false,
                    DownloadTaskStore.STOP_REASON_LEGACY_UNKNOWN,
                    true
                )
            );

            // Non-superseded Android 11 worker preempted by OS MUST still auto-retry.
            assertEquals(
                "retry",
                YachiyoUpdateWorker.resolveFailureDisposition(
                    "downloading",
                    true,
                    DownloadTaskStore.STOP_REASON_LEGACY_UNKNOWN,
                    false
                )
            );

            // Explicit user pause/cancel remains authoritative.
            assertEquals(
                "paused",
                YachiyoUpdateWorker.resolveFailureDisposition(
                    "paused",
                    true,
                    DownloadTaskStore.STOP_REASON_LEGACY_UNKNOWN,
                    false
                )
            );
            assertEquals(
                "cancelled",
                YachiyoUpdateWorker.resolveFailureDisposition(
                    "cancelled",
                    true,
                    DownloadTaskStore.STOP_REASON_LEGACY_UNKNOWN,
                    false
                )
            );
        } finally {
            DownloadTaskStore.releaseActiveWorker(null, taskId, "worker-new");
            DownloadTaskStore.releaseActiveWorker(null, taskId, "worker-old");
        }
    }

    private static DownloadTransfer.TransferResponse mockMemoryResponse(int status, byte[] body) {
        return new DownloadTransfer.TransferResponse() {
            @Override public int statusCode() { return status; }
            @Override public String header(String name) { return null; }
            @Override public long contentLength() { return body.length; }
            @Override public InputStream body() { return new ByteArrayInputStream(body); }
            @Override public void close() {}
        };
    }

    @Test
    public void rejectsTamperedMirrorBySha256AndFailsOverToHealthyMirror() throws Exception {
        MockMirrorServer tamperedMirror = startServer(MockMirrorServer.Mode.RANGE_206, tamperedPayload, 0);
        MockMirrorServer healthyMirror = startServer(MockMirrorServer.Mode.RANGE_206, validPayload, 0);

        Map<String, MockMirrorServer> hostMap = new HashMap<>();
        hostMap.put("ghfast.top", tamperedMirror);
        hostMap.put("gh-proxy.com", healthyMirror);

        List<URL> candidates = Arrays.asList(
            new URL("https://ghfast.top/https://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.30/app.apk"),
            new URL("https://gh-proxy.com/https://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.30/app.apk")
        );

        File partial = new File(folder.getRoot(), "update-0.0.30.apk.partial");
        List<String> triedHosts = new CopyOnWriteArrayList<>();

        URL winner = YachiyoUpdateWorker.downloadWithFailover(
            candidates,
            partial,
            validPayload.length,
            validSha256,
            4,
            1,
            0L,
            0L,
            0L,
            routedOpener(hostMap),
            new YachiyoUpdateWorker.SourceLifecycleListener() {
                @Override
                public void onSourceSelected(URL candidate, int attemptIndex, int totalCandidates) {
                    triedHosts.add(candidate.getHost());
                }

                @Override
                public void onProgress(long bytes, long total, long bytesPerSecond) {}
            },
            file -> {},
            () -> false
        );

        assertEquals("gh-proxy.com", winner.getHost());
        assertEquals(Arrays.asList("ghfast.top", "gh-proxy.com"), triedHosts);
        assertArrayEquals(validPayload, Files.readAllBytes(partial.toPath()));
    }

    @Test
    public void rejectsSignatureMismatchAndWipesPartialBeforeFailingOver() throws Exception {
        MockMirrorServer badSigMirror = startServer(MockMirrorServer.Mode.RANGE_206, validPayload, 0);
        MockMirrorServer goodSigDirect = startServer(MockMirrorServer.Mode.RANGE_206, validPayload, 0);

        Map<String, MockMirrorServer> hostMap = new HashMap<>();
        hostMap.put("ghfast.top", badSigMirror);
        hostMap.put("github.com", goodSigDirect);

        List<URL> candidates = Arrays.asList(
            new URL("https://ghfast.top/https://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.30/app.apk"),
            new URL("https://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.30/app.apk")
        );

        File partial = new File(folder.getRoot(), "update-sig.apk.partial");
        AtomicInteger validateCalls = new AtomicInteger(0);

        URL winner = YachiyoUpdateWorker.downloadWithFailover(
            candidates,
            partial,
            validPayload.length,
            validSha256,
            4,
            0,
            0L,
            0L,
            0L,
            routedOpener(hostMap),
            null,
            file -> {
                if (validateCalls.incrementAndGet() == 1) {
                    throw new SecurityException("update_signature_mismatch");
                }
            },
            () -> false
        );

        assertEquals("github.com", winner.getHost());
        assertEquals(2, validateCalls.get());
        assertTrue(partial.isFile());

        // When every candidate fails signature verification, no partial file may survive and SecurityException propagates.
        File rejectedPartial = new File(folder.getRoot(), "update-rejected.apk.partial");
        SecurityException thrown = assertThrows(SecurityException.class, () -> YachiyoUpdateWorker.downloadWithFailover(
            Collections.singletonList(candidates.get(1)),
            rejectedPartial,
            validPayload.length,
            validSha256,
            4,
            0,
            0L,
            0L,
            0L,
            routedOpener(hostMap),
            null,
            file -> { throw new SecurityException("update_signature_mismatch"); },
            () -> false
        ));
        assertEquals("update_signature_mismatch", thrown.getMessage());
        assertFalse(rejectedPartial.exists());
    }

    @Test
    public void failsOverSidecarFetchAcrossBrokenMirror() throws Exception {
        byte[] sidecarBytes = (validSha256 + "  yachiyo-claw-release.apk\n").getBytes(StandardCharsets.UTF_8);
        MockMirrorServer broken = startServer(MockMirrorServer.Mode.HTTP_503, sidecarBytes, 0);
        MockMirrorServer healthy = startServer(MockMirrorServer.Mode.HTTP_200_ONLY, sidecarBytes, 0);

        Map<String, MockMirrorServer> hostMap = new HashMap<>();
        hostMap.put("ghfast.top", broken);
        hostMap.put("gh-proxy.com", healthy);

        List<URL> sidecarCandidates = Arrays.asList(
            new URL("https://ghfast.top/https://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.30/app.apk.sha256"),
            new URL("https://gh-proxy.com/https://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.30/app.apk.sha256")
        );

        String resolved = YachiyoUpdateWorker.fetchSidecarDigest(sidecarCandidates, routedOpener(hostMap));
        assertEquals(validSha256, resolved);
    }

    @Test
    public void recoversWhenPoisonedMirrorDropsMidStreamBeforeOfficialFallback() throws Exception {
        MockMirrorServer poisonedDropMirror = startServer(MockMirrorServer.Mode.TRUNCATED_RANGE_206, tamperedPayload, 0);
        MockMirrorServer officialGithub = startServer(MockMirrorServer.Mode.RANGE_206, validPayload, 0);

        Map<String, MockMirrorServer> hostMap = new HashMap<>();
        hostMap.put("ghfast.top", poisonedDropMirror);
        hostMap.put("github.com", officialGithub);

        List<URL> candidates = Arrays.asList(
            new URL("https://ghfast.top/https://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.30/app.apk"),
            new URL("https://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.30/app.apk")
        );

        File partial = new File(folder.getRoot(), "update-poisoned-recovery.apk.partial");
        List<String> selectedOrder = new CopyOnWriteArrayList<>();

        URL winner = YachiyoUpdateWorker.downloadWithFailover(
            candidates,
            partial,
            validPayload.length,
            validSha256,
            4,
            0,
            0L,
            0L,
            0L,
            routedOpener(hostMap),
            new YachiyoUpdateWorker.SourceLifecycleListener() {
                @Override
                public void onSourceSelected(URL candidate, int attemptIndex, int totalCandidates) {
                    selectedOrder.add(candidate.getHost());
                }

                @Override
                public void onProgress(long bytes, long total, long bytesPerSecond) {}
            },
            file -> {},
            () -> false
        );

        assertEquals("github.com", winner.getHost());
        // Mirror wrote poisoned partial bytes and dropped -> official resumed poisoned partial, failed SHA-256,
        // discarded poisoned segments, and retried cleanly once from byte 0.
        assertEquals(Arrays.asList("ghfast.top", "github.com", "github.com"), selectedOrder);
        assertArrayEquals(validPayload, Files.readAllBytes(partial.toPath()));
    }

    @Test
    public void staleFastMirrorDoesNotFreezeUpdateWhenSlowerMirrorHasNewerVersion() throws Exception {
        List<URL> endpoints = Arrays.asList(
            new URL("https://ghfast.top/https://github.com/Wayne1145/yachiyo-claw/releases/latest/download/update-manifest.json"),
            new URL("https://gh-proxy.com/https://github.com/Wayne1145/yachiyo-claw/releases/latest/download/update-manifest.json"),
            new URL("https://ghproxy.net/https://github.com/Wayne1145/yachiyo-claw/releases/latest/download/update-manifest.json")
        );

        YachiyoUpdatePlugin.ReleaseFetchOutcome winner = YachiyoUpdatePlugin.raceManifestEndpoints(
            endpoints,
            "0.0.31",
            3_000L,
            350L,
            endpoint -> {
                String host = endpoint.getHost();
                if ("ghfast.top".equals(host)) {
                    Thread.sleep(5);
                    return new YachiyoUpdatePlugin.ReleaseFetchOutcome(false, "{\"tagName\":\"v0.0.31\"}", host, "v0.0.31", false, false);
                }
                if ("gh-proxy.com".equals(host)) {
                    Thread.sleep(60);
                    return new YachiyoUpdatePlugin.ReleaseFetchOutcome(false, "{\"tagName\":\"v0.0.32\"}", host, "v0.0.32", false, false);
                }
                Thread.sleep(130);
                return new YachiyoUpdatePlugin.ReleaseFetchOutcome(false, "{\"tagName\":\"v0.0.33\"}", host, "v0.0.33", false, false);
            }
        );

        assertEquals("v0.0.33", winner.tagName);
        assertEquals("ghproxy.net", winner.host);
        assertFalse(winner.needsOfficialCrossCheck);
    }

    @Test
    public void allStaleThirdPartyMirrorsRequireOfficialCrossCheck() throws Exception {
        List<URL> endpoints = Arrays.asList(
            new URL("https://ghfast.top/https://github.com/Wayne1145/yachiyo-claw/releases/latest/download/update-manifest.json"),
            new URL("https://gh-proxy.com/https://github.com/Wayne1145/yachiyo-claw/releases/latest/download/update-manifest.json"),
            new URL("https://github.com/Wayne1145/yachiyo-claw/releases/latest/download/update-manifest.json")
        );

        YachiyoUpdatePlugin.ReleaseFetchOutcome staleOnly = YachiyoUpdatePlugin.raceManifestEndpoints(
            endpoints,
            "0.0.31",
            2_000L,
            200L,
            endpoint -> {
                String host = endpoint.getHost();
                if ("github.com".equals(host)) throw new IOException("official_unreachable");
                return new YachiyoUpdatePlugin.ReleaseFetchOutcome(false, "{\"tagName\":\"v0.0.31\"}", host, "v0.0.31", false, false);
            }
        );

        assertEquals("v0.0.31", staleOnly.tagName);
        assertTrue(staleOnly.needsOfficialCrossCheck);

        // When official github.com itself confirms v0.0.31, no cross-check is needed.
        YachiyoUpdatePlugin.ReleaseFetchOutcome officialUpToDate = YachiyoUpdatePlugin.raceManifestEndpoints(
            endpoints,
            "0.0.31",
            2_000L,
            200L,
            endpoint -> {
                String host = endpoint.getHost();
                boolean official = "github.com".equals(host);
                return new YachiyoUpdatePlugin.ReleaseFetchOutcome(false, "{\"tagName\":\"v0.0.31\"}", host, "v0.0.31", official, false);
            }
        );

        assertEquals("v0.0.31", officialUpToDate.tagName);
        assertTrue(officialUpToDate.officialSource);
        assertFalse(officialUpToDate.needsOfficialCrossCheck);
    }

    @Test
    public void watchdogDisarmsAt100PercentSoSlowVerificationNeverGetsKilled() throws Exception {
        MockMirrorServer server = startServer(MockMirrorServer.Mode.RANGE_206, validPayload, 0);
        Map<String, MockMirrorServer> hostMap = new HashMap<>();
        hostMap.put("github.com", server);

        URL official = new URL("https://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.34/app.apk");
        File partial = new File(folder.getRoot(), "update-slow-verify.apk.partial");
        AtomicInteger cancelCount = new AtomicInteger(0);
        AtomicInteger cancelsDuringVerify = new AtomicInteger(-1);

        URL winner = YachiyoUpdateWorker.downloadWithFailoverDetailed(
            Collections.singletonList(new YachiyoUpdateWorker.RankedCandidate(official, null, Boolean.TRUE, 0L, true)),
            partial,
            validPayload.length,
            validSha256,
            4,
            0,
            false,
            0L,
            0L,
            0L,
            200L,
            (candidate, start, end, resolvedFinalUrl) ->
                DownloadTransfer.fromHttpUrlConnection(routedOpener(hostMap).open(candidate, start, end)),
            cancelCount::incrementAndGet,
            null,
            file -> {
                // Sleep past WATCHDOG_TICK_MS (500ms) and zeroByteStallMs (200ms) to simulate slow eMMC verify.
                Thread.sleep(750L);
                cancelsDuringVerify.set(cancelCount.get());
            },
            () -> false
        );

        assertEquals("github.com", winner.getHost());
        assertEquals("watchdog must not fire during post-transfer verification", 0, cancelsDuringVerify.get());
        assertArrayEquals(validPayload, Files.readAllBytes(partial.toPath()));
    }

    @Test
    public void finalSourceZeroByteStallRetriesOnceThenThrowsUpdateSourceStalled() throws Exception {
        URL official = new URL("https://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.34/app.apk");
        File partial = new File(folder.getRoot(), "update-final-stall.apk.partial");
        AtomicInteger selectedAttempts = new AtomicInteger(0);
        AtomicReference<CountDownLatch> currentGate = new AtomicReference<>();

        YachiyoUpdateWorker.SourceResponseFactory stallingOpener = (candidate, start, end, resolvedFinalUrl) -> {
            CountDownLatch gate = new CountDownLatch(1);
            currentGate.set(gate);
            return new DownloadTransfer.TransferResponse() {
                @Override public int statusCode() { return 206; }
                @Override public String header(String name) {
                    return "Content-Range".equalsIgnoreCase(name)
                        ? "bytes " + start + "-" + end + "/" + validPayload.length
                        : null;
                }
                @Override public long contentLength() { return end - start + 1L; }
                @Override public InputStream body() {
                    return new InputStream() {
                        @Override public int read() throws IOException {
                            try { gate.await(5, TimeUnit.SECONDS); } catch (InterruptedException ignored) {}
                            throw new IOException("canceled");
                        }
                        @Override public int read(byte[] b, int off, int len) throws IOException {
                            return read();
                        }
                    };
                }
                @Override public void close() { gate.countDown(); }
            };
        };

        IOException thrown = assertThrows(IOException.class, () -> YachiyoUpdateWorker.downloadWithFailoverDetailed(
            Collections.singletonList(new YachiyoUpdateWorker.RankedCandidate(official, null, Boolean.TRUE, 0L, true)),
            partial,
            validPayload.length,
            validSha256,
            1,
            0,
            false,
            0L,
            0L,
            0L,
            250L,
            stallingOpener,
            () -> {
                CountDownLatch gate = currentGate.get();
                if (gate != null) gate.countDown();
            },
            new YachiyoUpdateWorker.SourceLifecycleListener() {
                @Override public void onSourceSelected(URL candidate, int attemptIndex, int totalCandidates) {
                    selectedAttempts.incrementAndGet();
                }
                @Override public void onProgress(long bytes, long total, long bytesPerSecond) {}
            },
            file -> {},
            () -> false
        ));

        assertEquals("update_source_stalled", thrown.getMessage());
        assertEquals("final source must retry once before failing with update_source_stalled", 2, selectedAttempts.get());
    }

    @Test
    public void sidecarFetchHonorsStopSignalWithoutOpeningNetwork() throws Exception {
        List<URL> sidecarCandidates = Arrays.asList(
            new URL("https://ghfast.top/https://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.34/app.apk.sha256"),
            new URL("https://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.34/app.apk.sha256")
        );
        AtomicInteger opened = new AtomicInteger(0);
        YachiyoUpdateWorker.SourceConnectionFactory countingOpener = (candidate, start, end) -> {
            opened.incrementAndGet();
            throw new IOException("should_not_open");
        };

        InterruptedException err = assertThrows(
            InterruptedException.class,
            () -> YachiyoUpdateWorker.fetchSidecarDigest(sidecarCandidates, countingOpener, () -> true)
        );
        assertEquals("download_paused", err.getMessage());
        assertEquals(0, opened.get());
    }

    @Test
    public void cleanupStaleUpdatePartialsRemovesOlderVersionsWhilePreservingCurrentAndVerifiedApk() throws Exception {
        File dir = folder.newFolder("verified-updates");
        File oldPartial = new File(dir, "update-0.0.32.apk.partial");
        File oldPart = new File(dir, "update-0.0.32.apk.partial.part");
        File oldSegments = new File(dir, "update-0.0.32.apk.partial.segments");
        assertTrue(oldSegments.mkdirs());
        File oldData = new File(oldSegments, "data.part");
        Files.write(oldPartial.toPath(), new byte[] { 1, 2, 3 });
        Files.write(oldPart.toPath(), new byte[] { 4, 5, 6 });
        Files.write(oldData.toPath(), new byte[] { 7, 8, 9 });

        File currentPartial = new File(dir, "update-0.0.34.apk.partial");
        File currentSegments = new File(dir, "update-0.0.34.apk.partial.segments");
        assertTrue(currentSegments.mkdirs());
        File currentChunks = new File(currentSegments, "chunks.properties");
        File verifiedApk = new File(dir, "update-0.0.34.apk");
        Files.write(currentPartial.toPath(), new byte[] { 10, 11 });
        Files.write(currentChunks.toPath(), new byte[] { 12, 13 });
        Files.write(verifiedApk.toPath(), new byte[] { 14, 15 });

        YachiyoUpdateWorker.cleanupStaleUpdatePartials(dir, "0.0.34");

        assertFalse(oldPartial.exists());
        assertFalse(oldPart.exists());
        assertFalse(oldSegments.exists());
        assertTrue(currentPartial.isFile());
        assertTrue(currentChunks.isFile());
        assertTrue(verifiedApk.isFile());
    }

    @Test
    public void manifestRaceFastExitsOnMultiMirrorConsensusAndCancelsSlowOfficialCall() throws Exception {
        List<URL> endpoints = Arrays.asList(
            new URL("https://ghfast.top/https://github.com/Wayne1145/yachiyo-claw/releases/latest/download/update-manifest.json"),
            new URL("https://gh-proxy.com/https://github.com/Wayne1145/yachiyo-claw/releases/latest/download/update-manifest.json"),
            new URL("https://github.com/Wayne1145/yachiyo-claw/releases/latest/download/update-manifest.json")
        );
        AtomicInteger cancelInvoked = new AtomicInteger(0);
        long startNs = System.nanoTime();
        YachiyoUpdatePlugin.ReleaseFetchOutcome winner = YachiyoUpdatePlugin.raceManifestEndpoints(
            endpoints,
            "0.0.34",
            5_000L,
            200L,
            150L,
            endpoint -> {
                String host = endpoint.getHost();
                if ("github.com".equals(host)) {
                    Thread.sleep(10_000L);
                    return new YachiyoUpdatePlugin.ReleaseFetchOutcome(false, "{\"tagName\":\"v0.0.34\"}", host, "v0.0.34", true, false);
                }
                Thread.sleep("ghfast.top".equals(host) ? 5L : 15L);
                return new YachiyoUpdatePlugin.ReleaseFetchOutcome(false, "{\"tagName\":\"v0.0.34\"}", host, "v0.0.34", false, false);
            },
            cancelInvoked::incrementAndGet
        );
        long elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startNs);

        assertEquals("v0.0.34", winner.tagName);
        assertTrue(winner.needsOfficialCrossCheck);
        assertTrue("2-mirror consensus must fast-exit well before 5s hard deadline (was " + elapsedMs + "ms)", elapsedMs < 1_500L);
        assertTrue("slow official call must be cancelled in finally", cancelInvoked.get() >= 1);
    }

    private MockMirrorServer startServer(MockMirrorServer.Mode mode, byte[] body, long delayMs) throws Exception {
        return startServer(mode, body, delayMs, 0);
    }

    private MockMirrorServer startServer(MockMirrorServer.Mode mode, byte[] body, long delayMs, long bodyWriteDelayMs) throws Exception {
        MockMirrorServer server = new MockMirrorServer(mode, body, delayMs, bodyWriteDelayMs);
        servers.add(server);
        return server;
    }

    private static YachiyoUpdateWorker.SourceConnectionFactory routedOpener(Map<String, MockMirrorServer> hostMap) {
        return (candidate, start, end) -> {
            MockMirrorServer server = hostMap.get(candidate.getHost());
            if (server == null) throw new IOException("unknown_mock_host_" + candidate.getHost());
            URL local = new URL("http://127.0.0.1:" + server.port + "/asset");
            HttpURLConnection connection = (HttpURLConnection) local.openConnection();
            connection.setConnectTimeout(3_000);
            connection.setReadTimeout(3_000);
            if (start >= 0) connection.setRequestProperty("Range", "bytes=" + start + "-" + end);
            return connection;
        };
    }

    private static String sha256(byte[] bytes) throws Exception {
        byte[] digest = MessageDigest.getInstance("SHA-256").digest(bytes);
        StringBuilder out = new StringBuilder();
        for (byte item : digest) out.append(String.format("%02x", item));
        return out.toString();
    }

    private static final class MockMirrorServer {
        enum Mode { RANGE_206, TRUNCATED_RANGE_206, HTTP_200_ONLY, HTTP_503 }

        final int port;
        private final ServerSocket socket;
        private final Mode mode;
        private final byte[] body;
        private final long delayMs;
        private final long bodyWriteDelayMs;
        private volatile boolean closed = false;

        MockMirrorServer(Mode mode, byte[] body, long delayMs, long bodyWriteDelayMs) throws Exception {
            this.mode = mode;
            this.body = body;
            this.delayMs = delayMs;
            this.bodyWriteDelayMs = bodyWriteDelayMs;
            this.socket = new ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"));
            this.port = socket.getLocalPort();
            Thread accept = new Thread(this::acceptLoop, "mock-update-mirror-" + port);
            accept.setDaemon(true);
            accept.start();
        }

        private void acceptLoop() {
            while (!closed) {
                try {
                    Socket client = socket.accept();
                    Thread worker = new Thread(() -> handle(client), "mock-update-conn-" + port);
                    worker.setDaemon(true);
                    worker.start();
                } catch (IOException ignored) {
                    if (closed) return;
                }
            }
        }

        private void handle(Socket client) {
            try (Socket c = client;
                 BufferedReader reader = new BufferedReader(new InputStreamReader(c.getInputStream(), StandardCharsets.US_ASCII));
                 OutputStream out = c.getOutputStream()) {
                String requestLine = reader.readLine();
                if (requestLine == null) return;
                String rangeHeader = null;
                String line;
                while ((line = reader.readLine()) != null && !line.isEmpty()) {
                    if (line.regionMatches(true, 0, "Range:", 0, 6)) {
                        rangeHeader = line.substring(6).trim();
                    }
                }
                if (delayMs > 0) Thread.sleep(delayMs);

                if (mode == Mode.HTTP_503) {
                    writeResponse(out, "503 Service Unavailable", null, new byte[0], 0, 0, 0);
                    return;
                }
                if ((mode == Mode.RANGE_206 || mode == Mode.TRUNCATED_RANGE_206)
                    && rangeHeader != null && rangeHeader.startsWith("bytes=")) {
                    String[] bounds = rangeHeader.substring(6).split("-");
                    int start = Integer.parseInt(bounds[0]);
                    int end = bounds.length > 1 && !bounds[1].isEmpty() ? Integer.parseInt(bounds[1]) : body.length - 1;
                    end = Math.min(end, body.length - 1);
                    int length = Math.max(0, end - start + 1);
                    String contentRange = "bytes " + start + "-" + end + "/" + body.length;
                    if (mode == Mode.TRUNCATED_RANGE_206) {
                        if (start == 0) {
                            // Deliver a full poisoned first chunk (persisted to disk), then drop subsequent chunks.
                            writeResponse(out, "206 Partial Content", contentRange, body, start, length, bodyWriteDelayMs);
                        } else {
                            int partialLen = Math.max(2048, length / 2);
                            writeTruncatedResponse(out, "206 Partial Content", contentRange, body, start, length, Math.min(partialLen, length));
                        }
                        return;
                    }
                    writeResponse(out, "206 Partial Content", contentRange, body, start, length, bodyWriteDelayMs);
                    return;
                }
                writeResponse(out, "200 OK", null, body, 0, body.length, bodyWriteDelayMs);
            } catch (Exception ignored) {
            }
        }

        private static void writeTruncatedResponse(
            OutputStream out,
            String status,
            String contentRange,
            byte[] data,
            int offset,
            int declaredLength,
            int actualLength
        ) throws IOException {
            StringBuilder headers = new StringBuilder();
            headers.append("HTTP/1.1 ").append(status).append("\r\n");
            headers.append("Content-Length: ").append(declaredLength).append("\r\n");
            if (contentRange != null) {
                headers.append("Content-Range: ").append(contentRange).append("\r\n");
            }
            headers.append("Connection: close\r\n\r\n");
            out.write(headers.toString().getBytes(StandardCharsets.US_ASCII));
            if (actualLength > 0) out.write(data, offset, actualLength);
            out.flush();
        }

        private static void writeResponse(
            OutputStream out,
            String status,
            String contentRange,
            byte[] data,
            int offset,
            int length,
            long bodyWriteDelayMs
        ) throws IOException {
            StringBuilder headers = new StringBuilder();
            headers.append("HTTP/1.1 ").append(status).append("\r\n");
            headers.append("Content-Length: ").append(length).append("\r\n");
            if (contentRange != null) {
                headers.append("Content-Range: ").append(contentRange).append("\r\n");
            }
            headers.append("Connection: close\r\n\r\n");
            out.write(headers.toString().getBytes(StandardCharsets.US_ASCII));
            if (length > 0) {
                if (bodyWriteDelayMs > 0) {
                    int mid = Math.max(1, length / 2);
                    out.write(data, offset, mid);
                    out.flush();
                    try { Thread.sleep(bodyWriteDelayMs); } catch (InterruptedException ignored) {}
                    out.write(data, offset + mid, length - mid);
                } else {
                    out.write(data, offset, length);
                }
            }
            out.flush();
        }

        void close() {
            closed = true;
            try { socket.close(); } catch (IOException ignored) {}
        }
    }
}
