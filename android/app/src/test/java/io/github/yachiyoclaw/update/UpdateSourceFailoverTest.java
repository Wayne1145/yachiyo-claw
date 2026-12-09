package io.github.yachiyoclaw.update;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.io.BufferedReader;
import java.io.File;
import java.io.IOException;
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
import java.util.concurrent.atomic.AtomicInteger;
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
        assertEquals("ghproxy.net", ranked.get(1).getHost());
        assertEquals("gh-proxy.com", ranked.get(2).getHost());
        assertEquals("github.com", ranked.get(3).getHost());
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

    private MockMirrorServer startServer(MockMirrorServer.Mode mode, byte[] body, long delayMs) throws Exception {
        MockMirrorServer server = new MockMirrorServer(mode, body, delayMs);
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
        private volatile boolean closed = false;

        MockMirrorServer(Mode mode, byte[] body, long delayMs) throws Exception {
            this.mode = mode;
            this.body = body;
            this.delayMs = delayMs;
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
                    writeResponse(out, "503 Service Unavailable", null, new byte[0], 0, 0);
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
                        int partialLen = Math.max(2048, length / 2);
                        writeTruncatedResponse(out, "206 Partial Content", contentRange, body, start, length, Math.min(partialLen, length));
                        return;
                    }
                    writeResponse(out, "206 Partial Content", contentRange, body, start, length);
                    return;
                }
                writeResponse(out, "200 OK", null, body, 0, body.length);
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

        private static void writeResponse(OutputStream out, String status, String contentRange, byte[] data, int offset, int length) throws IOException {
            StringBuilder headers = new StringBuilder();
            headers.append("HTTP/1.1 ").append(status).append("\r\n");
            headers.append("Content-Length: ").append(length).append("\r\n");
            if (contentRange != null) {
                headers.append("Content-Range: ").append(contentRange).append("\r\n");
            }
            headers.append("Connection: close\r\n\r\n");
            out.write(headers.toString().getBytes(StandardCharsets.US_ASCII));
            if (length > 0) out.write(data, offset, length);
            out.flush();
        }

        void close() {
            closed = true;
            try { socket.close(); } catch (IOException ignored) {}
        }
    }
}
