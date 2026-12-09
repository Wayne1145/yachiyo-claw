package io.github.yachiyoclaw.update;

import android.content.Context;
import android.os.StatFs;
import androidx.annotation.NonNull;
import androidx.work.Worker;
import androidx.work.WorkerParameters;
import io.github.yachiyoclaw.download.DownloadNotifications;
import io.github.yachiyoclaw.download.DownloadTaskStore;
import io.github.yachiyoclaw.download.DownloadTransfer;
import io.github.yachiyoclaw.download.YachiyoDownloadSettingsPlugin;
import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.InetSocketAddress;
import java.net.Proxy;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.CompletionService;
import java.util.concurrent.ExecutorCompletionService;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Persistent, multi-mirror accelerated APK transfer worker.
 * Probes curated CN GitHub release mirrors in parallel to pick the fastest HTTP Range-capable node,
 * transfers via multi-thread {@link DownloadTransfer} with resumable segments, automatically fails
 * over on error, slow throughput stall, or integrity/signature mismatch, and requires mandatory
 * SHA-256 + {@link UpdatePackageVerifier} validation before promoting any APK.
 */
public final class YachiyoUpdateWorker extends Worker {
    static final String VERSION = "version", URL_KEY = "url", SIZE = "size", DIGEST = "digest", SIDECAR = "sidecar";
    static final String PREFER_MIRROR = "preferMirror";
    private static final String PREFS = YachiyoUpdatePlugin.PREFS;
    private static final String PREF_FILE = YachiyoUpdatePlugin.PREF_FILE;
    private static final String PREF_DIGEST = YachiyoUpdatePlugin.PREF_DIGEST;

    private static final int PROBE_CONNECT_TIMEOUT_MS = 4_500;
    private static final int PROBE_READ_TIMEOUT_MS = 5_000;
    private static final long PROBE_MAX_WAIT_MS = 5_000L;
    private static final long PROBE_FAST_GRACE_MS = 600L;
    private static final long PROBE_BYTES = 32L * 1024L;
    private static final int TRANSFER_CONNECT_TIMEOUT_MS = 10_000;
    private static final int TRANSFER_READ_TIMEOUT_MS = 15_000;
    private static final long LOW_SPEED_FLOOR_BPS = 64L * 1024L;
    private static final long LOW_SPEED_WINDOW_MS = 10_000L;
    private static final long LOW_SPEED_GRACE_MS = 4_000L;
    private static final long STORAGE_HEADROOM_BYTES = 64L * 1024L * 1024L;

    interface SourceConnectionFactory {
        HttpURLConnection open(URL candidate, long start, long end) throws Exception;
    }

    interface SourceLifecycleListener {
        void onSourceSelected(URL candidate, int attemptIndex, int totalCandidates);
        void onProgress(long bytes, long total, long bytesPerSecond) throws Exception;
    }

    interface PackageValidator {
        void verify(File file) throws Exception;
    }

    private static final class CandidateProbe {
        final URL url;
        final boolean reachable;
        final boolean supportsRange;
        final long elapsedMs;

        CandidateProbe(URL url, boolean reachable, boolean supportsRange, long elapsedMs) {
            this.url = url;
            this.reachable = reachable;
            this.supportsRange = supportsRange;
            this.elapsedMs = elapsedMs;
        }
    }

    public YachiyoUpdateWorker(@NonNull Context context, @NonNull WorkerParameters params) { super(context, params); }

    @NonNull @Override public Result doWork() {
        String version = getInputData().getString(VERSION);
        String taskId = "update-" + version;
        Context appContext = getApplicationContext();
        try {
            URL canonicalApkUrl = UpdateDownloadPolicy.canonicalGithubReleaseUrl(getInputData().getString(URL_KEY));
            long size = getInputData().getLong(SIZE, 0);
            if (size <= 0 || size > UpdateDownloadPolicy.MAX_APK_BYTES) {
                throw new IllegalArgumentException("update_size_invalid");
            }
            boolean preferMirror = getInputData().getKeyValueMap().containsKey(PREFER_MIRROR)
                ? getInputData().getBoolean(PREFER_MIRROR, YachiyoUpdatePlugin.shouldPreferMirror(appContext))
                : YachiyoUpdatePlugin.shouldPreferMirror(appContext);

            String digest = UpdateDownloadPolicy.parseSha256(getInputData().getString(DIGEST));
            String sidecarValue = getInputData().getString(SIDECAR);
            if (digest == null) {
                List<URL> sidecarCandidates = UpdateDownloadPolicy.candidateUrls(sidecarValue, preferMirror);
                digest = fetchSidecarDigest(sidecarCandidates, (url, start, end) ->
                    open(url, start, end, PROBE_CONNECT_TIMEOUT_MS, PROBE_READ_TIMEOUT_MS));
            }
            File directory = new File(appContext.getFilesDir(), "verified-updates");
            if (!directory.isDirectory() && !directory.mkdirs()) {
                throw new IllegalStateException("update_storage_unavailable");
            }
            File partial = new File(directory, "update-" + version + ".apk.partial");
            final String expectedDigest = digest;
            boolean reconciledReady = DownloadTransfer.reconcileStalePart(partial, size, expectedDigest);
            if (reconciledReady) {
                try {
                    UpdatePackageVerifier.requireTrusted(appContext, partial);
                } catch (Exception verifyFailed) {
                    DownloadTransfer.discard(partial);
                    reconciledReady = false;
                }
            }
            if (!reconciledReady) {
                int threads = YachiyoDownloadSettingsPlugin.threads(appContext);
                ensureFreeSpace(directory, partial, size, threads);

                DownloadTransfer.StopSignal stopSignal = () -> isStopped() || DownloadTaskStore.shouldStop(appContext, taskId);
                long existing = DownloadTransfer.resumableBytes(partial, size);
                DownloadTaskStore.update(appContext, taskId, "update", "Yachiyo Claw " + version, "downloading", existing, size, 0, null);
                DownloadNotifications.promoteForeground(
                    this,
                    appContext,
                    taskId,
                    "正在下载 Yachiyo Claw 更新",
                    existing,
                    size
                );

                List<URL> initialCandidates = UpdateDownloadPolicy.candidateUrls(canonicalApkUrl.toString(), preferMirror);
                List<URL> rankedCandidates = rankCandidates(
                    initialCandidates,
                    size,
                    (url, start, end) -> open(url, start, end, PROBE_CONNECT_TIMEOUT_MS, PROBE_READ_TIMEOUT_MS),
                    stopSignal
                );

                downloadWithFailover(
                    rankedCandidates,
                    partial,
                    size,
                    expectedDigest,
                    threads,
                    YachiyoDownloadSettingsPlugin.retryCount(appContext),
                    LOW_SPEED_FLOOR_BPS,
                    LOW_SPEED_WINDOW_MS,
                    LOW_SPEED_GRACE_MS,
                    (url, start, end) -> open(url, start, end, TRANSFER_CONNECT_TIMEOUT_MS, TRANSFER_READ_TIMEOUT_MS),
                    new SourceLifecycleListener() {
                        @Override
                        public void onSourceSelected(URL candidate, int attemptIndex, int totalCandidates) {
                            YachiyoUpdatePlugin.recordActiveTransferSource(appContext, candidate);
                        }

                        @Override
                        public void onProgress(long bytes, long total, long speed) {
                            DownloadTaskStore.update(appContext, taskId, "update", "Yachiyo Claw " + version, "downloading", bytes, total, speed, null);
                            DownloadNotifications.show(appContext, taskId, "正在下载 Yachiyo Claw 更新", bytes, total, speed);
                        }
                    },
                    file -> UpdatePackageVerifier.requireTrusted(appContext, file),
                    stopSignal
                );
            }

            File verified = new File(directory, "update-" + version + ".apk");
            Files.move(partial.toPath(), verified.toPath(), StandardCopyOption.REPLACE_EXISTING);
            appContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                .putString(PREF_FILE, verified.getAbsolutePath())
                .putString(PREF_DIGEST, expectedDigest)
                .apply();
            DownloadTaskStore.update(appContext, taskId, "update", "Yachiyo Claw " + version, "completed", size, size, 0, null);
            DownloadNotifications.complete(appContext, taskId, "Yachiyo Claw " + version);
            return Result.success();
        } catch (Exception error) {
            String reason = safe(error);
            long size = getInputData().getLong(SIZE, 0);
            File partial = new File(new File(appContext.getFilesDir(), "verified-updates"), "update-" + version + ".apk.partial");
            String stored = DownloadTaskStore.status(appContext, taskId);
            int stopReason = DownloadTaskStore.stopReasonOf(this);
            if (DownloadTaskStore.shouldRetrySystemStop(stored, isStopped(), stopReason)) {
                long bytes = DownloadTransfer.resumableBytes(partial, size);
                DownloadTaskStore.update(appContext, taskId, "update", "Yachiyo Claw " + version, "queued", bytes, size, 0, null);
                DownloadNotifications.cancel(appContext, taskId);
                return Result.retry();
            }
            if (DownloadTaskStore.shouldIgnoreReplacedWorker(stored, isStopped(), stopReason)) return Result.success();
            String status = "cancelled".equals(stored) ? "cancelled" : ("paused".equals(stored) || isStopped() ? "paused" : "failed");
            long bytes = DownloadTransfer.resumableBytes(partial, size);
            if ("cancelled".equals(status)) {
                DownloadTransfer.discard(partial);
                bytes = 0;
            }
            DownloadTaskStore.update(appContext, taskId, "update", "Yachiyo Claw 更新", status, bytes, size, 0, reason);
            if ("failed".equals(status)) DownloadNotifications.failed(appContext, taskId, "Yachiyo Claw 更新");
            else DownloadNotifications.cancel(appContext, taskId);
            return "failed".equals(status) ? Result.failure() : Result.success();
        }
    }

    static long requiredFreeBytes(long remainingBytes, long expectedSize, int threads) {
        long remaining = Math.max(0L, remainingBytes);
        long mergePeak = DownloadTransfer.mergePeakBytes(expectedSize, threads);
        return remaining + mergePeak + STORAGE_HEADROOM_BYTES;
    }

    private static void ensureFreeSpace(File directory, File partial, long expectedSize, int threads) {
        long remaining = DownloadTransfer.remainingBytes(partial, expectedSize);
        long required = requiredFreeBytes(remaining, expectedSize, threads);
        long available = new StatFs(directory.getAbsolutePath()).getAvailableBytes();
        if (available < required) {
            throw new IllegalStateException("update_storage_unavailable");
        }
    }

    /**
     * Probes CN mirror candidates concurrently to identify the fastest HTTP 206 Range-capable node,
     * while preserving official GitHub as an automatic fallback at the tail of the returned list.
     * Pure-JVM testable.
     */
    static List<URL> rankCandidates(
        List<URL> candidates,
        long expectedSize,
        SourceConnectionFactory probeOpener,
        DownloadTransfer.StopSignal stop
    ) {
        if (candidates == null || candidates.size() <= 1 || stop.stopped()) {
            return candidates == null ? new ArrayList<>() : new ArrayList<>(candidates);
        }
        List<URL> mirrorCandidates = new ArrayList<>();
        List<URL> directCandidates = new ArrayList<>();
        for (URL url : candidates) {
            if (UpdateDownloadPolicy.SOURCE_MODE_MIRROR.equals(UpdateDownloadPolicy.sourceKindForUrl(url))) {
                mirrorCandidates.add(url);
            } else {
                directCandidates.add(url);
            }
        }
        if (mirrorCandidates.isEmpty()) {
            return new ArrayList<>(candidates);
        }

        long probeEnd = Math.min(Math.max(0L, expectedSize - 1L), PROBE_BYTES - 1L);
        ExecutorService pool = Executors.newFixedThreadPool(Math.min(mirrorCandidates.size(), 5), runnable -> {
            Thread thread = new Thread(runnable, "yachiyo-update-mirror-probe");
            thread.setDaemon(true);
            return thread;
        });
        CompletionService<CandidateProbe> completion = new ExecutorCompletionService<>(pool);
        List<Future<CandidateProbe>> futures = new ArrayList<>();
        List<CandidateProbe> results = new ArrayList<>();
        try {
            for (URL candidate : mirrorCandidates) {
                futures.add(completion.submit(() -> probeCandidate(candidate, probeEnd, expectedSize, probeOpener, stop)));
            }
            long hardDeadline = System.currentTimeMillis() + PROBE_MAX_WAIT_MS;
            long fastRangeFoundAt = -1L;
            int rangeHits = 0;
            int completed = 0;
            while (completed < futures.size() && !stop.stopped()) {
                long now = System.currentTimeMillis();
                long remaining = hardDeadline - now;
                if (fastRangeFoundAt > 0) {
                    remaining = Math.min(remaining, (fastRangeFoundAt + PROBE_FAST_GRACE_MS) - now);
                }
                if (remaining <= 0) break;
                Future<CandidateProbe> next = completion.poll(remaining, TimeUnit.MILLISECONDS);
                if (next == null) break;
                completed++;
                try {
                    CandidateProbe probe = next.get();
                    results.add(probe);
                    if (probe.reachable && probe.supportsRange) {
                        rangeHits++;
                        if (fastRangeFoundAt < 0) fastRangeFoundAt = System.currentTimeMillis();
                        if (rangeHits >= 2) break;
                    }
                } catch (Exception ignored) {}
            }
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        } finally {
            for (Future<CandidateProbe> future : futures) future.cancel(true);
            pool.shutdownNow();
        }

        List<CandidateProbe> rangeReady = new ArrayList<>();
        List<CandidateProbe> singleStreamReady = new ArrayList<>();
        Set<URL> failed = new LinkedHashSet<>();
        for (CandidateProbe probe : results) {
            if (probe.reachable && probe.supportsRange) rangeReady.add(probe);
            else if (probe.reachable) singleStreamReady.add(probe);
            else failed.add(probe.url);
        }
        rangeReady.sort(Comparator.comparingLong(probe -> probe.elapsedMs));
        singleStreamReady.sort(Comparator.comparingLong(probe -> probe.elapsedMs));

        Set<URL> ordered = new LinkedHashSet<>();
        for (CandidateProbe probe : rangeReady) ordered.add(probe.url);
        for (CandidateProbe probe : singleStreamReady) ordered.add(probe.url);
        // Any mirror that was cancelled early (neither succeeded nor failed) stays ahead of direct GitHub.
        for (URL mirror : mirrorCandidates) {
            if (!ordered.contains(mirror) && !failed.contains(mirror)) ordered.add(mirror);
        }
        ordered.addAll(directCandidates);
        // Keep probe-failed mirrors only if no other candidate exists at all.
        if (ordered.isEmpty()) ordered.addAll(failed);
        return new ArrayList<>(ordered);
    }

    private static CandidateProbe probeCandidate(
        URL candidate,
        long probeEnd,
        long expectedSize,
        SourceConnectionFactory probeOpener,
        DownloadTransfer.StopSignal stop
    ) {
        long startedAt = System.nanoTime();
        HttpURLConnection connection = null;
        try {
            if (stop.stopped()) return new CandidateProbe(candidate, false, false, Long.MAX_VALUE);
            connection = probeOpener.open(candidate, 0L, probeEnd);
            int status = connection.getResponseCode();
            if (status == HttpURLConnection.HTTP_PARTIAL) {
                String contentRange = connection.getHeaderField("Content-Range");
                String expectedRange = "bytes 0-" + probeEnd + "/" + expectedSize;
                if (contentRange == null || !expectedRange.equalsIgnoreCase(contentRange.trim())) {
                    return new CandidateProbe(candidate, false, false, Long.MAX_VALUE);
                }
                long expectedBytes = probeEnd + 1L;
                long received = 0L;
                byte[] buffer = new byte[8192];
                try (InputStream input = connection.getInputStream()) {
                    int read;
                    while (received < expectedBytes && (read = input.read(buffer)) >= 0) {
                        if (stop.stopped()) return new CandidateProbe(candidate, false, false, Long.MAX_VALUE);
                        received += read;
                    }
                }
                if (received != expectedBytes) {
                    return new CandidateProbe(candidate, false, false, Long.MAX_VALUE);
                }
                long elapsedMs = Math.max(1L, TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startedAt));
                return new CandidateProbe(candidate, true, true, elapsedMs);
            }
            if (status == HttpURLConnection.HTTP_OK) {
                long contentLength = connection.getContentLengthLong();
                if (contentLength >= 0 && contentLength != expectedSize) {
                    return new CandidateProbe(candidate, false, false, Long.MAX_VALUE);
                }
                long elapsedMs = Math.max(1L, TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startedAt));
                return new CandidateProbe(candidate, true, false, elapsedMs);
            }
            return new CandidateProbe(candidate, false, false, Long.MAX_VALUE);
        } catch (Exception ignored) {
            return new CandidateProbe(candidate, false, false, Long.MAX_VALUE);
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    /**
     * Fetches the SHA-256 sidecar across candidate sources with automatic failover.
     * Pure-JVM testable.
     */
    static String fetchSidecarDigest(List<URL> candidates, SourceConnectionFactory opener) throws Exception {
        Exception lastError = null;
        for (URL candidate : candidates) {
            HttpURLConnection connection = null;
            try {
                connection = opener.open(candidate, -1L, -1L);
                int status = connection.getResponseCode();
                if (status != HttpURLConnection.HTTP_OK) {
                    throw new IOException("update_http_" + status);
                }
                try (InputStream input = new BufferedInputStream(connection.getInputStream());
                     ByteArrayOutputStream output = new ByteArrayOutputStream()) {
                    byte[] buffer = new byte[1024];
                    int read;
                    int total = 0;
                    while ((read = input.read(buffer)) >= 0) {
                        total += read;
                        if (total > UpdateDownloadPolicy.MAX_SIDECAR_BYTES) {
                            throw new IllegalStateException("update_sidecar_too_large");
                        }
                        output.write(buffer, 0, read);
                    }
                    String result = UpdateDownloadPolicy.parseSha256(output.toString(StandardCharsets.UTF_8));
                    if (result == null) throw new IllegalStateException("update_sidecar_invalid");
                    return result;
                }
            } catch (Exception error) {
                lastError = error;
            } finally {
                if (connection != null) connection.disconnect();
            }
        }
        throw lastError != null ? lastError : new IllegalStateException("update_sidecar_invalid");
    }

    /**
     * Transfers and verifies the APK across ranked candidates with multi-thread Range concurrency,
     * resumable segment handoff on slow/broken mirrors, and strict discard-and-failover on integrity
     * or signature failures. Pure-JVM testable.
     */
    static URL downloadWithFailover(
        List<URL> rankedCandidates,
        File partial,
        long expectedSize,
        String expectedSha256,
        int threads,
        int maxRetriesPerSource,
        long lowSpeedFloorBps,
        long lowSpeedWindowMs,
        long lowSpeedGraceMs,
        SourceConnectionFactory opener,
        SourceLifecycleListener listener,
        PackageValidator validator,
        DownloadTransfer.StopSignal externalStop
    ) throws Exception {
        if (rankedCandidates == null || rankedCandidates.isEmpty()) {
            throw new IllegalArgumentException("update_url_not_allowed");
        }
        Exception lastError = null;
        boolean reusedUpstreamSegments = DownloadTransfer.resumableBytes(partial, expectedSize) > 0L;
        for (int index = 0; index < rankedCandidates.size(); index++) {
            URL candidate = rankedCandidates.get(index);
            boolean hasMoreSources = (index + 1) < rankedCandidates.size();
            boolean cleanRetryUsedForSource = false;

            while (true) {
                if (externalStop.stopped()) throw new InterruptedException("download_paused");
                if (listener != null) listener.onSourceSelected(candidate, index, rankedCandidates.size());

                AtomicBoolean slowTriggered = new AtomicBoolean(false);
                long sourceStartedAt = System.currentTimeMillis();
                AtomicLong slowSinceMs = new AtomicLong(-1L);
                int retries = hasMoreSources ? Math.min(Math.max(0, maxRetriesPerSource), 1) : Math.max(0, maxRetriesPerSource);

                try {
                    DownloadTransfer.download(
                        partial,
                        expectedSize,
                        expectedSha256,
                        threads,
                        retries,
                        (start, end) -> opener.open(candidate, start, end),
                        (bytes, total, speed) -> {
                            if (listener != null) listener.onProgress(bytes, total, speed);
                            if (hasMoreSources && lowSpeedFloorBps > 0 && bytes < total) {
                                long now = System.currentTimeMillis();
                                if (now - sourceStartedAt >= lowSpeedGraceMs) {
                                    if (speed < lowSpeedFloorBps) {
                                        slowSinceMs.compareAndSet(-1L, now);
                                        if (now - slowSinceMs.get() >= lowSpeedWindowMs) {
                                            slowTriggered.set(true);
                                        }
                                    } else {
                                        slowSinceMs.set(-1L);
                                    }
                                }
                            }
                        },
                        () -> externalStop.stopped() || slowTriggered.get()
                    );
                    if (validator != null) validator.verify(partial);
                    return candidate;
                } catch (Exception error) {
                    if (externalStop.stopped()) throw error;
                    if (slowTriggered.get() && hasMoreSources) {
                        // Keep valid already-downloaded segments on disk so the next faster source resumes cleanly,
                        // and remember that upstream mirror segments are present in case integrity later fails.
                        if (DownloadTransfer.resumableBytes(partial, expectedSize) > 0L) {
                            reusedUpstreamSegments = true;
                        }
                        lastError = error;
                        break;
                    }
                    if (error instanceof SecurityException) {
                        // Corrupt or tampered bytes: wipe partial/segments immediately. If the tail/official source
                        // had reused segments left behind by an earlier mirror, give it one clean retry from byte 0.
                        DownloadTransfer.discard(partial);
                        boolean hadUntrustedSegments = reusedUpstreamSegments;
                        reusedUpstreamSegments = false;
                        lastError = error;
                        if (!hasMoreSources && hadUntrustedSegments && !cleanRetryUsedForSource) {
                            cleanRetryUsedForSource = true;
                            continue;
                        }
                        if (hasMoreSources) break;
                        throw error;
                    }
                    if ("update_version_not_newer".equals(error.getMessage())) {
                        DownloadTransfer.discard(partial);
                        boolean hadUntrustedSegments = reusedUpstreamSegments;
                        reusedUpstreamSegments = false;
                        lastError = error;
                        if (!hasMoreSources && hadUntrustedSegments && !cleanRetryUsedForSource) {
                            cleanRetryUsedForSource = true;
                            continue;
                        }
                        if (hasMoreSources) break;
                        throw error;
                    }
                    if (hasMoreSources && DownloadTransfer.resumableBytes(partial, expectedSize) > 0L) {
                        reusedUpstreamSegments = true;
                    }
                    lastError = error;
                    if (hasMoreSources) break;
                    throw error;
                }
            }
        }
        throw lastError != null ? lastError : new IOException("update_download_failed");
    }

    private HttpURLConnection open(URL initial, long start, long end, int connectTimeoutMs, int readTimeoutMs) throws Exception {
        URL current = initial;
        Proxy activeProxy = proxy();
        for (int redirects = 0; redirects <= UpdateDownloadPolicy.MAX_REDIRECTS; redirects++) {
            UpdateDownloadPolicy.requireAllowedRedirect(current);
            if (activeProxy == Proxy.NO_PROXY) UpdateDownloadPolicy.requirePublicHost(current);
            HttpURLConnection connection = (HttpURLConnection) current.openConnection(activeProxy);
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(connectTimeoutMs);
            connection.setReadTimeout(readTimeoutMs);
            connection.setRequestProperty("Accept-Encoding", "identity");
            connection.setRequestProperty("User-Agent", "Yachiyo-Claw-Android-Updater");
            if (start >= 0) connection.setRequestProperty("Range", "bytes=" + start + "-" + end);
            int status = connection.getResponseCode();
            if (status >= 300 && status < 400) {
                String location = connection.getHeaderField("Location");
                connection.disconnect();
                if (location == null || location.isEmpty()) throw new IllegalStateException("update_redirect_invalid");
                current = new URL(current, location);
                continue;
            }
            return connection;
        }
        throw new IllegalStateException("update_redirect_limit");
    }

    private Proxy proxy() {
        return resolveProxy(YachiyoDownloadSettingsPlugin.proxy(getApplicationContext()));
    }

    static Proxy resolveProxy(String value) {
        try {
            if (value == null || value.isBlank()) return Proxy.NO_PROXY;
            URL url = new URL(value);
            int port = url.getPort() > 0 ? url.getPort() : ("https".equalsIgnoreCase(url.getProtocol()) ? 443 : 80);
            return new Proxy(Proxy.Type.HTTP, new InetSocketAddress(url.getHost(), port));
        } catch (Exception ignored) {
            return Proxy.NO_PROXY;
        }
    }

    private static String safe(Exception error) {
        String value = error.getMessage();
        return value != null && value.matches("[A-Za-z0-9._-]{1,120}") ? value : "update_download_failed";
    }
}
