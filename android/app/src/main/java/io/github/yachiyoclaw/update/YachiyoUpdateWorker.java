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
import java.net.Proxy;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.CompletionService;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorCompletionService;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import okhttp3.Call;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;

/**
 * Persistent, multi-source accelerated APK transfer worker.
 * Races official GitHub alongside curated CN release mirrors using 256 KB / 1.5s real body throughput
 * probing, caches post-302 CDN direct URLs (auto-refreshing on 403/410), runs work-stealing chunked
 * {@link DownloadTransfer} with differentiated concurrency, enforces an 8s sliding-window low-speed
 * failover + 16s zero-byte stall watchdog, and requires mandatory SHA-256 + {@link UpdatePackageVerifier}
 * signing-lineage verification before promoting any APK.
 */
public final class YachiyoUpdateWorker extends Worker {
    static final String VERSION = "version", URL_KEY = "url", SIZE = "size", DIGEST = "digest", SIDECAR = "sidecar";
    static final String PREFER_MIRROR = "preferMirror";
    static final String SOURCE_MODE = "sourceMode";
    private static final String PREFS = YachiyoUpdatePlugin.PREFS;
    private static final String PREF_FILE = YachiyoUpdatePlugin.PREF_FILE;
    private static final String PREF_DIGEST = YachiyoUpdatePlugin.PREF_DIGEST;

    private static final int PROBE_CONNECT_TIMEOUT_MS = 4_500;
    private static final int PROBE_READ_TIMEOUT_MS = 5_000;
    private static final long PROBE_MAX_WAIT_MS = 5_000L;
    private static final long PROBE_FAST_GRACE_MS = 350L;
    static final long PROBE_BYTES = 256L * 1024L;
    static final long PROBE_BODY_TIME_CAP_MS = 1_500L;
    private static final long PROBE_SINGLE_STREAM_BYTES = 64L * 1024L;
    private static final long PROBE_SINGLE_STREAM_TIME_CAP_MS = 500L;
    private static final long PROBE_HIGH_SPEED_BPS = 1_536L * 1024L;
    private static final long PROBE_OFFICIAL_VPN_FAST_BPS = 512L * 1024L;
    private static final int TRANSFER_CONNECT_TIMEOUT_MS = 10_000;
    private static final int TRANSFER_READ_TIMEOUT_MS = 15_000;
    static final long LOW_SPEED_FLOOR_BPS = 256L * 1024L;
    static final long LOW_SPEED_WINDOW_MS = 8_000L;
    static final long LOW_SPEED_GRACE_MS = 3_000L;
    static final long ZERO_BYTE_STALL_MS = 16_000L;
    private static final long WATCHDOG_TICK_MS = 500L;
    private static final long STORAGE_HEADROOM_BYTES = 64L * 1024L * 1024L;
    static final int MIRROR_MAX_THREADS = 3;
    static final int OFFICIAL_DIRECT_MAX_THREADS = 4;
    static final int OFFICIAL_VPN_MAX_THREADS = 6;

    interface SourceConnectionFactory {
        HttpURLConnection open(URL candidate, long start, long end) throws Exception;
    }

    interface SourceResponseFactory {
        DownloadTransfer.TransferResponse open(
            URL candidate,
            long start,
            long end,
            AtomicReference<URL> resolvedFinalUrl
        ) throws Exception;
    }

    interface SourceLifecycleListener {
        void onSourceSelected(URL candidate, int attemptIndex, int totalCandidates);
        void onProgress(long bytes, long total, long bytesPerSecond) throws Exception;
    }

    interface PackageValidator {
        void verify(File file) throws Exception;
    }

    static final class RankedCandidate {
        final URL initialUrl;
        final URL resolvedDirectUrl;
        final Boolean supportsRange;
        final long throughputBps;
        final boolean officialSource;

        RankedCandidate(
            URL initialUrl,
            URL resolvedDirectUrl,
            Boolean supportsRange,
            long throughputBps,
            boolean officialSource
        ) {
            this.initialUrl = initialUrl;
            this.resolvedDirectUrl = resolvedDirectUrl;
            this.supportsRange = supportsRange;
            this.throughputBps = throughputBps;
            this.officialSource = officialSource;
        }
    }

    private static final class CandidateProbe {
        final URL url;
        final URL resolvedDirectUrl;
        final boolean reachable;
        final boolean supportsRange;
        final long throughputBps;
        final boolean officialSource;

        CandidateProbe(
            URL url,
            URL resolvedDirectUrl,
            boolean reachable,
            boolean supportsRange,
            long throughputBps,
            boolean officialSource
        ) {
            this.url = url;
            this.resolvedDirectUrl = resolvedDirectUrl;
            this.reachable = reachable;
            this.supportsRange = supportsRange;
            this.throughputBps = throughputBps;
            this.officialSource = officialSource;
        }
    }

    /**
     * Sliding-window throughput & zero-byte stall tracker.
     * Unlike instantaneous 500ms samples, an occasional burst cannot reset a chronically slow mirror,
     * and zero-byte hangs are caught independently by {@link #isZeroByteStalled(long, long)}.
     * Pure-JVM testable.
     */
    static final class SlidingSpeedWindow {
        private static final class Sample {
            final long atMs;
            final long totalBytes;

            Sample(long atMs, long totalBytes) {
                this.atMs = atMs;
                this.totalBytes = totalBytes;
            }
        }

        private final long startedAtMs;
        private final long windowMs;
        private final Deque<Sample> samples = new ArrayDeque<>();
        private long lastProgressAtMs;
        private long lastObservedBytes;

        SlidingSpeedWindow(long startedAtMs, long initialBytes, long windowMs) {
            this.startedAtMs = startedAtMs;
            this.windowMs = Math.max(1L, windowMs);
            this.lastProgressAtMs = startedAtMs;
            this.lastObservedBytes = Math.max(0L, initialBytes);
            this.samples.addLast(new Sample(startedAtMs, this.lastObservedBytes));
        }

        synchronized void record(long nowMs, long totalBytes) {
            long clamped = Math.max(0L, totalBytes);
            if (clamped > lastObservedBytes) {
                lastObservedBytes = clamped;
                lastProgressAtMs = nowMs;
            }
            samples.addLast(new Sample(nowMs, lastObservedBytes));
            prune(nowMs);
        }

        synchronized long averageBytesPerSecond(long nowMs) {
            prune(nowMs);
            Sample oldest = samples.peekFirst();
            if (oldest == null) return 0L;
            long spanMs = Math.max(1L, nowMs - oldest.atMs);
            long deltaBytes = Math.max(0L, lastObservedBytes - oldest.totalBytes);
            return (deltaBytes * 1000L) / spanMs;
        }

        synchronized boolean shouldFailoverSlow(long nowMs, long graceMs, long requiredWindowMs, long floorBps) {
            if (floorBps <= 0L) return false;
            long elapsed = nowMs - startedAtMs;
            long effectiveWindow = Math.max(1L, requiredWindowMs);
            if (elapsed < Math.max(0L, graceMs) + effectiveWindow) return false;
            prune(nowMs);
            Sample oldest = samples.peekFirst();
            if (oldest == null) return false;
            long spanMs = nowMs - oldest.atMs;
            if (spanMs < effectiveWindow) return false;
            long deltaBytes = Math.max(0L, lastObservedBytes - oldest.totalBytes);
            long avgBps = (deltaBytes * 1000L) / Math.max(1L, spanMs);
            return avgBps < floorBps;
        }

        synchronized boolean isZeroByteStalled(long nowMs, long stallTimeoutMs) {
            if (stallTimeoutMs <= 0L) return false;
            return (nowMs - lastProgressAtMs) >= stallTimeoutMs;
        }

        private void prune(long nowMs) {
            long cutoff = nowMs - windowMs;
            // Retain one sample at or just before the cutoff so the window span stays >= windowMs.
            while (samples.size() > 2) {
                Sample first = samples.pollFirst();
                Sample second = samples.peekFirst();
                if (second == null || second.atMs > cutoff) {
                    samples.addFirst(first);
                    break;
                }
            }
        }
    }

    public YachiyoUpdateWorker(@NonNull Context context, @NonNull WorkerParameters params) { super(context, params); }

    @NonNull @Override public Result doWork() {
        String version = getInputData().getString(VERSION);
        String taskId = "update-" + version;
        Context appContext = getApplicationContext();
        String workerId = getId().toString();
        try {
            URL canonicalApkUrl = UpdateDownloadPolicy.canonicalGithubReleaseUrl(getInputData().getString(URL_KEY));
            long size = getInputData().getLong(SIZE, 0);
            if (size <= 0 || size > UpdateDownloadPolicy.MAX_APK_BYTES) {
                throw new IllegalArgumentException("update_size_invalid");
            }
            // Confirm task is still active and not already superseded by a live source switch BEFORE
            // writing state or promoting FGS.
            if (isStopped() || DownloadTaskStore.shouldStop(appContext, taskId)) return Result.success();
            if (DownloadTaskStore.isSupersededWorker(appContext, taskId, workerId)) return Result.success();
            DownloadTaskStore.claimActiveWorker(appContext, taskId, workerId);

            String sourceMode = getInputData().getString(SOURCE_MODE);
            if (sourceMode == null || sourceMode.trim().isEmpty()) {
                sourceMode = YachiyoUpdatePlugin.configuredSourceMode(appContext);
            }
            boolean vpnActive = YachiyoDownloadSettingsPlugin.isVpnTransportActive(appContext);
            boolean vpnOrProxyActive = vpnActive || YachiyoDownloadSettingsPlugin.hasActiveProxy(appContext, canonicalApkUrl);
            boolean preferMirror = getInputData().getKeyValueMap().containsKey(PREFER_MIRROR)
                ? getInputData().getBoolean(PREFER_MIRROR, YachiyoUpdatePlugin.shouldPreferMirror(appContext))
                : YachiyoUpdatePlugin.shouldPreferMirror(appContext);
            // If user did not explicitly pin mirror/direct and VPN/proxy is active now, prefer official first.
            if ((sourceMode == null || sourceMode.isEmpty() || UpdateDownloadPolicy.SOURCE_MODE_AUTO.equals(sourceMode))
                && vpnOrProxyActive) {
                preferMirror = false;
            }

            File directory = new File(appContext.getFilesDir(), "verified-updates");
            if (!directory.isDirectory() && !directory.mkdirs()) {
                throw new IllegalStateException("update_storage_unavailable");
            }
            cleanupStaleUpdatePartials(directory, version);
            DownloadTransfer.StopSignal stopSignal = () ->
                isStopped()
                    || DownloadTaskStore.shouldStop(appContext, taskId)
                    || DownloadTaskStore.isSupersededWorker(appContext, taskId, workerId);

            String digest = UpdateDownloadPolicy.parseSha256(getInputData().getString(DIGEST));
            String sidecarValue = getInputData().getString(SIDECAR);
            if (digest == null) {
                List<URL> sidecarCandidates = UpdateDownloadPolicy.candidateUrls(sidecarValue, sourceMode, preferMirror, vpnOrProxyActive);
                Set<Call> sidecarCalls = ConcurrentHashMap.newKeySet();
                try {
                    digest = fetchSidecarDigestFromResponses(
                        sidecarCandidates,
                        (url, start, end, finalUrlRef) -> openResponse(
                            appContext,
                            url,
                            start,
                            end,
                            PROBE_CONNECT_TIMEOUT_MS,
                            PROBE_READ_TIMEOUT_MS,
                            vpnActive,
                            sidecarCalls,
                            finalUrlRef,
                            true
                        ),
                        stopSignal,
                        () -> cancelCalls(sidecarCalls)
                    );
                } finally {
                    cancelCalls(sidecarCalls);
                }
            }
            File partial = new File(directory, "update-" + version + ".apk.partial");
            final String expectedDigest = digest;
            boolean reconciledReady = DownloadTransfer.reconcileStalePart(partial, size, expectedDigest, stopSignal);
            if (reconciledReady) {
                try {
                    UpdatePackageVerifier.requireTrusted(appContext, partial);
                } catch (Exception verifyFailed) {
                    DownloadTransfer.discard(partial);
                    reconciledReady = false;
                }
            }
            if (!reconciledReady) {
                if (stopSignal.stopped()) throw new InterruptedException("download_paused");
                int threads = YachiyoDownloadSettingsPlugin.threads(appContext);
                ensureFreeSpace(directory, partial, size, threads);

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

                List<URL> initialCandidates = UpdateDownloadPolicy.candidateUrls(
                    canonicalApkUrl.toString(),
                    sourceMode,
                    preferMirror,
                    vpnOrProxyActive
                );
                Set<Call> probeCalls = ConcurrentHashMap.newKeySet();
                List<RankedCandidate> rankedCandidates;
                try {
                    rankedCandidates = rankCandidatesDetailed(
                        initialCandidates,
                        size,
                        vpnOrProxyActive,
                        (url, start, end, finalUrlRef) -> openResponse(
                            appContext,
                            url,
                            start,
                            end,
                            PROBE_CONNECT_TIMEOUT_MS,
                            PROBE_READ_TIMEOUT_MS,
                            vpnActive,
                            probeCalls,
                            finalUrlRef
                        ),
                        stopSignal
                    );
                } finally {
                    cancelCalls(probeCalls);
                }

                Set<Call> transferCalls = ConcurrentHashMap.newKeySet();
                downloadWithFailoverDetailed(
                    rankedCandidates,
                    partial,
                    size,
                    expectedDigest,
                    threads,
                    YachiyoDownloadSettingsPlugin.retryCount(appContext),
                    vpnOrProxyActive,
                    LOW_SPEED_FLOOR_BPS,
                    LOW_SPEED_WINDOW_MS,
                    LOW_SPEED_GRACE_MS,
                    ZERO_BYTE_STALL_MS,
                    (url, start, end, finalUrlRef) -> openResponse(
                        appContext,
                        url,
                        start,
                        end,
                        TRANSFER_CONNECT_TIMEOUT_MS,
                        TRANSFER_READ_TIMEOUT_MS,
                        vpnActive,
                        transferCalls,
                        finalUrlRef
                    ),
                    () -> cancelCalls(transferCalls),
                    new SourceLifecycleListener() {
                        @Override
                        public void onSourceSelected(URL candidate, int attemptIndex, int totalCandidates) {
                            if (!DownloadTaskStore.isSupersededWorker(appContext, taskId, workerId)) {
                                YachiyoUpdatePlugin.recordActiveTransferSource(appContext, candidate);
                            }
                        }

                        @Override
                        public void onProgress(long bytes, long total, long speed) {
                            if (DownloadTaskStore.isSupersededWorker(appContext, taskId, workerId)) return;
                            DownloadTaskStore.update(appContext, taskId, "update", "Yachiyo Claw " + version, "downloading", bytes, total, speed, null);
                            DownloadNotifications.show(appContext, taskId, "正在下载 Yachiyo Claw 更新", bytes, total, speed);
                        }
                    },
                    file -> UpdatePackageVerifier.requireTrusted(appContext, file),
                    stopSignal
                );
            }

            if (DownloadTaskStore.isSupersededWorker(appContext, taskId, workerId)) return Result.success();
            File verified = new File(directory, "update-" + version + ".apk");
            Files.move(partial.toPath(), verified.toPath(), StandardCopyOption.REPLACE_EXISTING);
            appContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                .putString(PREF_FILE, verified.getAbsolutePath())
                .putString(PREF_DIGEST, expectedDigest)
                .apply();
            DownloadTaskStore.update(appContext, taskId, "update", "Yachiyo Claw " + version, "completed", size, size, 0, null);
            DownloadTaskStore.releaseActiveWorker(appContext, taskId, workerId);
            DownloadNotifications.complete(appContext, taskId, "Yachiyo Claw " + version);
            return Result.success();
        } catch (Exception error) {
            String reason = safe(error);
            long size = getInputData().getLong(SIZE, 0);
            File partial = new File(new File(appContext.getFilesDir(), "verified-updates"), "update-" + version + ".apk.partial");
            boolean superseded = DownloadTaskStore.isSupersededWorker(appContext, taskId, workerId);
            String stored = DownloadTaskStore.status(appContext, taskId);
            int stopReason = DownloadTaskStore.stopReasonOf(this);
            String disposition = resolveFailureDisposition(stored, isStopped(), stopReason, superseded);
            if ("retry".equals(disposition)) {
                long bytes = DownloadTransfer.resumableBytes(partial, size);
                DownloadTaskStore.update(appContext, taskId, "update", "Yachiyo Claw " + version, "queued", bytes, size, 0, null);
                DownloadTaskStore.releaseActiveWorker(appContext, taskId, workerId);
                DownloadNotifications.cancel(appContext, taskId);
                return Result.retry();
            }
            if ("ignore_superseded".equals(disposition)) return Result.success();
            String status = disposition;
            long bytes = DownloadTransfer.resumableBytes(partial, size);
            if ("cancelled".equals(status)) {
                DownloadTransfer.discard(partial);
                bytes = 0;
            }
            String taskTitle = (version != null && !version.isBlank()) ? ("Yachiyo Claw " + version) : "Yachiyo Claw 更新";
            String storedError = "failed".equals(status) ? reason : null;
            DownloadTaskStore.update(appContext, taskId, "update", taskTitle, status, bytes, size, 0, storedError);
            DownloadTaskStore.releaseActiveWorker(appContext, taskId, workerId);
            if ("failed".equals(status)) DownloadNotifications.failed(appContext, taskId, taskTitle);
            else DownloadNotifications.cancel(appContext, taskId);
            return "failed".equals(status) ? Result.failure() : Result.success();
        }
    }

    /**
     * Removes abandoned cross-version {@code update-*.apk.partial*} files and segment directories
     * left behind when a newer version supersedes an older unfinished update. Pure-JVM testable.
     */
    static void cleanupStaleUpdatePartials(File directory, String currentVersion) {
        if (directory == null || !directory.isDirectory()) return;
        File[] entries = directory.listFiles();
        if (entries == null) return;
        String currentPrefix = (currentVersion != null && !currentVersion.isBlank())
            ? ("update-" + currentVersion + ".apk.partial")
            : "";
        Set<String> discardedBases = new LinkedHashSet<>();
        for (File entry : entries) {
            String name = entry.getName();
            if (!name.startsWith("update-") || !name.contains(".apk.partial")) continue;
            if (!currentPrefix.isEmpty() && name.startsWith(currentPrefix)) continue;
            int marker = name.indexOf(".apk.partial");
            String baseName = name.substring(0, marker + ".apk.partial".length());
            if (discardedBases.add(baseName)) {
                DownloadTransfer.discard(new File(directory, baseName));
            }
            if (entry.exists()) {
                deleteQuietly(entry);
            }
        }
    }

    private static void deleteQuietly(File file) {
        if (file.isDirectory()) {
            File[] children = file.listFiles();
            if (children != null) {
                for (File child : children) deleteQuietly(child);
            }
        }
        file.delete();
    }

    /**
     * Pure-JVM failure/stop disposition decision matching {@link io.github.yachiyoclaw.download.GenericDownloadWorker}.
     * Guarantees Android 11 (API 30) workers superseded by a live source switch are ignored cleanly
     * without reverting status to {@code queued} or cancelling the successor's foreground notification.
     */
    static String resolveFailureDisposition(
        String storedStatus,
        boolean workerStopped,
        int stopReason,
        boolean supersededByNewerWorker
    ) {
        if (DownloadTaskStore.shouldRetrySystemStop(storedStatus, workerStopped, stopReason, supersededByNewerWorker)) {
            return "retry";
        }
        if (DownloadTaskStore.shouldIgnoreReplacedWorker(storedStatus, workerStopped, stopReason, supersededByNewerWorker)
            || supersededByNewerWorker) {
            return "ignore_superseded";
        }
        if ("cancelled".equals(storedStatus)) return "cancelled";
        if ("paused".equals(storedStatus) || workerStopped) return "paused";
        return "failed";
    }

    /**
     * Differentiated per-source concurrency:
     * - Public CN mirrors are capped at 3 threads to avoid Nginx/Cloudflare 429 & limit_conn throttling.
     * - Official GitHub CDN uses up to 4 threads direct and up to 6 threads over VPN/proxy.
     */
    static int threadsForSource(URL candidate, int configuredThreads, boolean vpnOrProxyActive) {
        int clamped = Math.max(1, Math.min(64, configuredThreads));
        if (UpdateDownloadPolicy.SOURCE_MODE_MIRROR.equals(UpdateDownloadPolicy.sourceKindForUrl(candidate))) {
            return Math.min(clamped, MIRROR_MAX_THREADS);
        }
        int cap = vpnOrProxyActive ? OFFICIAL_VPN_MAX_THREADS : OFFICIAL_DIRECT_MAX_THREADS;
        return Math.min(clamped, cap);
    }

    static long requiredFreeBytes(long remainingBytes, long expectedSize, int threads) {
        long remaining = Math.max(0L, remainingBytes);
        // Chunked FileChannel transfer writes in-place and promotes via atomic rename (0 extra merge peak).
        long mergePeak = DownloadTransfer.mergePeakBytes(expectedSize, 1);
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
     * Races ALL candidates (mirrors AND official GitHub) concurrently by real 256 KB / 1.5s body throughput.
     * Pure-JVM testable.
     */
    static List<URL> rankCandidates(
        List<URL> candidates,
        long expectedSize,
        SourceConnectionFactory probeOpener,
        DownloadTransfer.StopSignal stop
    ) {
        return rankCandidates(candidates, expectedSize, false, probeOpener, stop);
    }

    static List<URL> rankCandidates(
        List<URL> candidates,
        long expectedSize,
        boolean vpnOrProxyActive,
        SourceConnectionFactory probeOpener,
        DownloadTransfer.StopSignal stop
    ) {
        List<RankedCandidate> detailed = rankCandidatesDetailed(
            candidates,
            expectedSize,
            vpnOrProxyActive,
            adaptConnectionFactory(probeOpener),
            stop
        );
        List<URL> urls = new ArrayList<>(detailed.size());
        for (RankedCandidate item : detailed) urls.add(item.initialUrl);
        return urls;
    }

    static List<RankedCandidate> rankCandidatesDetailed(
        List<URL> candidates,
        long expectedSize,
        boolean vpnOrProxyActive,
        SourceResponseFactory probeOpener,
        DownloadTransfer.StopSignal stop
    ) {
        if (candidates == null || candidates.isEmpty()) {
            return new ArrayList<>();
        }
        if (candidates.size() == 1 || (stop != null && stop.stopped())) {
            List<RankedCandidate> passthrough = new ArrayList<>(candidates.size());
            for (URL url : candidates) {
                passthrough.add(new RankedCandidate(url, null, null, 0L, isOfficialSource(url)));
            }
            return passthrough;
        }

        long probeEnd = Math.min(Math.max(0L, expectedSize - 1L), PROBE_BYTES - 1L);
        ExecutorService pool = Executors.newFixedThreadPool(Math.min(candidates.size(), 7), runnable -> {
            Thread thread = new Thread(runnable, "yachiyo-update-source-probe");
            thread.setDaemon(true);
            return thread;
        });
        CompletionService<CandidateProbe> completion = new ExecutorCompletionService<>(pool);
        List<Future<CandidateProbe>> futures = new ArrayList<>();
        List<CandidateProbe> results = new ArrayList<>();
        try {
            for (URL candidate : candidates) {
                futures.add(completion.submit(() -> probeCandidate(candidate, probeEnd, expectedSize, probeOpener, stop)));
            }
            long hardDeadline = System.currentTimeMillis() + PROBE_MAX_WAIT_MS;
            long fastWinnerAt = -1L;
            int completed = 0;
            while (completed < futures.size() && (stop == null || !stop.stopped())) {
                long now = System.currentTimeMillis();
                long remaining = hardDeadline - now;
                if (fastWinnerAt > 0L) {
                    remaining = Math.min(remaining, (fastWinnerAt + PROBE_FAST_GRACE_MS) - now);
                }
                if (remaining <= 0L) break;
                Future<CandidateProbe> next = completion.poll(remaining, TimeUnit.MILLISECONDS);
                if (next == null) break;
                completed++;
                try {
                    CandidateProbe probe = next.get();
                    results.add(probe);
                    if (probe.reachable && probe.supportsRange) {
                        boolean fastEnough = probe.throughputBps >= PROBE_HIGH_SPEED_BPS
                            || (vpnOrProxyActive && probe.officialSource && probe.throughputBps >= PROBE_OFFICIAL_VPN_FAST_BPS);
                        if (fastEnough && fastWinnerAt < 0L) {
                            fastWinnerAt = System.currentTimeMillis();
                        }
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

        rangeReady.sort((left, right) -> compareProbes(left, right, vpnOrProxyActive));
        singleStreamReady.sort((left, right) -> compareProbes(left, right, vpnOrProxyActive));

        List<RankedCandidate> ordered = new ArrayList<>();
        Set<URL> seen = new LinkedHashSet<>();
        for (CandidateProbe probe : rangeReady) {
            if (seen.add(probe.url)) {
                ordered.add(new RankedCandidate(probe.url, probe.resolvedDirectUrl, Boolean.TRUE, probe.throughputBps, probe.officialSource));
            }
        }
        for (CandidateProbe probe : singleStreamReady) {
            if (seen.add(probe.url)) {
                ordered.add(new RankedCandidate(probe.url, probe.resolvedDirectUrl, Boolean.FALSE, probe.throughputBps, probe.officialSource));
            }
        }
        // Any candidate that timed out / was cancelled before completing stays behind proven fast sources.
        for (URL candidate : candidates) {
            if (!seen.contains(candidate) && !failed.contains(candidate)) {
                seen.add(candidate);
                ordered.add(new RankedCandidate(candidate, null, null, 0L, isOfficialSource(candidate)));
            }
        }
        if (ordered.isEmpty()) {
            for (URL candidate : failed) {
                ordered.add(new RankedCandidate(candidate, null, null, 0L, isOfficialSource(candidate)));
            }
        }
        return ordered;
    }

    private static int compareProbes(CandidateProbe left, CandidateProbe right, boolean vpnOrProxyActive) {
        if (vpnOrProxyActive && left.officialSource != right.officialSource) {
            // Under active VPN/proxy, prefer official GitHub whenever it sustains healthy throughput
            // (>= LOW_SPEED_FLOOR_BPS) rather than routing mobile -> VPN -> public CN reverse proxy -> GitHub.
            if (left.officialSource && left.throughputBps >= LOW_SPEED_FLOOR_BPS) return -1;
            if (right.officialSource && right.throughputBps >= LOW_SPEED_FLOOR_BPS) return 1;
        }
        int byThroughput = Long.compare(right.throughputBps, left.throughputBps);
        if (byThroughput != 0) return byThroughput;
        return Boolean.compare(right.officialSource, left.officialSource);
    }

    private static boolean isOfficialSource(URL url) {
        return UpdateDownloadPolicy.SOURCE_MODE_DIRECT.equals(UpdateDownloadPolicy.sourceKindForUrl(url));
    }

    private static CandidateProbe probeCandidate(
        URL candidate,
        long probeEnd,
        long expectedSize,
        SourceResponseFactory probeOpener,
        DownloadTransfer.StopSignal stop
    ) {
        boolean official = isOfficialSource(candidate);
        long totalStartNs = System.nanoTime();
        AtomicReference<URL> resolvedFinalUrl = new AtomicReference<>();
        try {
            if (stop != null && stop.stopped()) {
                return new CandidateProbe(candidate, null, false, false, 0L, official);
            }
            try (DownloadTransfer.TransferResponse response = probeOpener.open(candidate, 0L, probeEnd, resolvedFinalUrl)) {
                int status = response.statusCode();
                URL cachedDirect = resolvedFinalUrl.get();
                if (cachedDirect != null && cachedDirect.equals(candidate)) {
                    cachedDirect = null;
                }
                if (status == HttpURLConnection.HTTP_PARTIAL) {
                    String contentRange = response.header("Content-Range");
                    String expectedRange = "bytes 0-" + probeEnd + "/" + expectedSize;
                    if (contentRange == null || !expectedRange.equalsIgnoreCase(contentRange.trim())) {
                        return new CandidateProbe(candidate, null, false, false, 0L, official);
                    }
                    long expectedBytes = probeEnd + 1L;
                    long received = 0L;
                    byte[] buffer = new byte[32 * 1024];
                    long bodyStartNs = System.nanoTime();
                    boolean hitTimeCap = false;
                    try (InputStream input = response.body()) {
                        int read;
                        while (received < expectedBytes && (read = input.read(buffer)) >= 0) {
                            if (stop != null && stop.stopped()) {
                                return new CandidateProbe(candidate, null, false, false, 0L, official);
                            }
                            received += read;
                            long bodyElapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - bodyStartNs);
                            if (bodyElapsedMs >= PROBE_BODY_TIME_CAP_MS && received >= 16_384L) {
                                hitTimeCap = true;
                                break;
                            }
                        }
                    }
                    if (!hitTimeCap && received != expectedBytes) {
                        return new CandidateProbe(candidate, null, false, false, 0L, official);
                    }
                    long bodyNs = Math.max(1L, System.nanoTime() - bodyStartNs);
                    long totalNs = Math.max(1L, System.nanoTime() - totalStartNs);
                    long throughputBps = computeProbeThroughputBps(received, bodyNs, totalNs);
                    return new CandidateProbe(candidate, cachedDirect, true, true, throughputBps, official);
                }
                if (status == HttpURLConnection.HTTP_OK) {
                    long contentLength = response.contentLength();
                    if (contentLength >= 0 && contentLength != expectedSize) {
                        return new CandidateProbe(candidate, null, false, false, 0L, official);
                    }
                    long sampleTarget = Math.min(expectedSize, PROBE_SINGLE_STREAM_BYTES);
                    long received = 0L;
                    byte[] buffer = new byte[16 * 1024];
                    long bodyStartNs = System.nanoTime();
                    try (InputStream input = response.body()) {
                        int read;
                        while (received < sampleTarget && (read = input.read(buffer)) >= 0) {
                            if (stop != null && stop.stopped()) {
                                return new CandidateProbe(candidate, null, false, false, 0L, official);
                            }
                            received += read;
                            if (TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - bodyStartNs) >= PROBE_SINGLE_STREAM_TIME_CAP_MS) {
                                break;
                            }
                        }
                    }
                    if (received <= 0L) {
                        return new CandidateProbe(candidate, null, false, false, 0L, official);
                    }
                    long bodyNs = Math.max(1L, System.nanoTime() - bodyStartNs);
                    long totalNs = Math.max(1L, System.nanoTime() - totalStartNs);
                    long throughputBps = computeProbeThroughputBps(received, bodyNs, totalNs);
                    return new CandidateProbe(candidate, cachedDirect, true, false, throughputBps, official);
                }
                return new CandidateProbe(candidate, null, false, false, 0L, official);
            }
        } catch (Exception ignored) {
            return new CandidateProbe(candidate, null, false, false, 0L, official);
        }
    }

    /**
     * Computes real sustained body throughput while retaining a mild 25% TTFB tie-breaker so
     * low-latency severely throttled proxies cannot beat high-bandwidth nodes, yet fast equal-bandwidth
     * nodes still prefer lower latency.
     */
    static long computeProbeThroughputBps(long receivedBytes, long bodyNs, long totalNs) {
        if (receivedBytes <= 0L) return 0L;
        long weightedNs = Math.max(1L, Math.max(bodyNs, 1L) + Math.max(totalNs, 1L) / 4L);
        return (receivedBytes * 1_000_000_000L) / weightedNs;
    }

    /**
     * Fetches the SHA-256 sidecar across candidate sources with automatic failover and cancellation support.
     * Pure-JVM testable.
     */
    static String fetchSidecarDigest(List<URL> candidates, SourceConnectionFactory opener) throws Exception {
        return fetchSidecarDigestFromResponses(candidates, adaptConnectionFactory(opener), null, null);
    }

    static String fetchSidecarDigest(
        List<URL> candidates,
        SourceConnectionFactory opener,
        DownloadTransfer.StopSignal stop
    ) throws Exception {
        return fetchSidecarDigestFromResponses(candidates, adaptConnectionFactory(opener), stop, null);
    }

    private static String fetchSidecarDigestFromResponses(
        List<URL> candidates,
        SourceResponseFactory opener,
        DownloadTransfer.StopSignal stop,
        Runnable cancelCalls
    ) throws Exception {
        Exception lastError = null;
        for (URL candidate : candidates) {
            if (stop != null && stop.stopped()) {
                if (cancelCalls != null) cancelCalls.run();
                throw new InterruptedException("download_paused");
            }
            try (DownloadTransfer.TransferResponse response = opener.open(candidate, -1L, -1L, null)) {
                int status = response.statusCode();
                if (status != HttpURLConnection.HTTP_OK) {
                    throw new IOException("update_http_" + status);
                }
                try (InputStream input = new BufferedInputStream(response.body());
                     ByteArrayOutputStream output = new ByteArrayOutputStream()) {
                    byte[] buffer = new byte[1024];
                    int read;
                    int total = 0;
                    while ((read = input.read(buffer)) >= 0) {
                        if (stop != null && stop.stopped()) {
                            if (cancelCalls != null) cancelCalls.run();
                            throw new InterruptedException("download_paused");
                        }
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
            } catch (InterruptedException interrupted) {
                throw interrupted;
            } catch (Exception error) {
                if (stop != null && stop.stopped()) throw new InterruptedException("download_paused");
                lastError = error;
            }
        }
        throw lastError != null ? lastError : new IllegalStateException("update_sidecar_invalid");
    }

    /**
     * Transfers and verifies the APK across ranked candidates with multi-thread chunked Range concurrency,
     * resumable chunk handoff across different thread counts/sources, sliding-window low-speed failover,
     * and strict discard-and-failover on integrity or signature failures. Pure-JVM testable.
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
        List<RankedCandidate> wrapped = new ArrayList<>();
        if (rankedCandidates != null) {
            for (URL url : rankedCandidates) {
                wrapped.add(new RankedCandidate(url, null, null, 0L, isOfficialSource(url)));
            }
        }
        return downloadWithFailoverDetailed(
            wrapped,
            partial,
            expectedSize,
            expectedSha256,
            threads,
            maxRetriesPerSource,
            false,
            lowSpeedFloorBps,
            lowSpeedWindowMs,
            lowSpeedGraceMs,
            0L,
            adaptConnectionFactory(opener),
            null,
            listener,
            validator,
            externalStop
        );
    }

    static URL downloadWithFailoverDetailed(
        List<RankedCandidate> rankedCandidates,
        File partial,
        long expectedSize,
        String expectedSha256,
        int threads,
        int maxRetriesPerSource,
        boolean vpnOrProxyActive,
        long lowSpeedFloorBps,
        long lowSpeedWindowMs,
        long lowSpeedGraceMs,
        long zeroByteStallMs,
        SourceResponseFactory opener,
        Runnable cancelActiveCalls,
        SourceLifecycleListener listener,
        PackageValidator validator,
        DownloadTransfer.StopSignal externalStop
    ) throws Exception {
        if (rankedCandidates == null || rankedCandidates.isEmpty()) {
            throw new IllegalArgumentException("update_url_not_allowed");
        }
        Exception lastError = null;
        boolean reusedUpstreamSegments = DownloadTransfer.resumableBytes(partial, expectedSize) > 0L;
        long chunkSize = DownloadTransfer.defaultChunkSize(expectedSize);

        for (int index = 0; index < rankedCandidates.size(); index++) {
            RankedCandidate candidate = rankedCandidates.get(index);
            boolean hasMoreSources = (index + 1) < rankedCandidates.size();
            boolean cleanRetryUsedForSource = false;
            boolean stallReconnectUsedForSource = false;
            AtomicReference<URL> cachedDirectUrl = new AtomicReference<>(candidate.resolvedDirectUrl);
            int sourceThreads = threadsForSource(candidate.initialUrl, threads, vpnOrProxyActive);

            while (true) {
                if (externalStop != null && externalStop.stopped()) throw new InterruptedException("download_paused");
                if (listener != null) listener.onSourceSelected(candidate.initialUrl, index, rankedCandidates.size());

                AtomicBoolean slowTriggered = new AtomicBoolean(false);
                AtomicBoolean stallTriggered = new AtomicBoolean(false);
                AtomicBoolean transferComplete = new AtomicBoolean(false);
                long sourceStartedAt = System.currentTimeMillis();
                long initialBytes = DownloadTransfer.resumableBytes(partial, expectedSize);
                SlidingSpeedWindow speedWindow = new SlidingSpeedWindow(
                    sourceStartedAt,
                    initialBytes,
                    lowSpeedWindowMs > 0L ? lowSpeedWindowMs : LOW_SPEED_WINDOW_MS
                );
                int retries = hasMoreSources ? Math.min(Math.max(0, maxRetriesPerSource), 2) : Math.max(0, maxRetriesPerSource);

                ScheduledExecutorService watchdog = null;
                boolean needWatchdog = zeroByteStallMs > 0L || (hasMoreSources && lowSpeedFloorBps > 0L);
                if (needWatchdog) {
                    watchdog = Executors.newSingleThreadScheduledExecutor(runnable -> {
                        Thread thread = new Thread(runnable, "yachiyo-update-watchdog");
                        thread.setDaemon(true);
                        return thread;
                    });
                    final ScheduledExecutorService watchdogRef = watchdog;
                    watchdog.scheduleAtFixedRate(() -> {
                        if (transferComplete.get()) {
                            watchdogRef.shutdownNow();
                            return;
                        }
                        if (externalStop != null && externalStop.stopped()) {
                            if (cancelActiveCalls != null) cancelActiveCalls.run();
                            return;
                        }
                        long now = System.currentTimeMillis();
                        if (hasMoreSources && speedWindow.shouldFailoverSlow(now, lowSpeedGraceMs, lowSpeedWindowMs, lowSpeedFloorBps)) {
                            if (!transferComplete.get() && slowTriggered.compareAndSet(false, true) && cancelActiveCalls != null) {
                                cancelActiveCalls.run();
                            }
                            return;
                        }
                        if (zeroByteStallMs > 0L && speedWindow.isZeroByteStalled(now, zeroByteStallMs)) {
                            if (!transferComplete.get() && stallTriggered.compareAndSet(false, true) && cancelActiveCalls != null) {
                                cancelActiveCalls.run();
                            }
                        }
                    }, WATCHDOG_TICK_MS, WATCHDOG_TICK_MS, TimeUnit.MILLISECONDS);
                }
                final ScheduledExecutorService activeWatchdog = watchdog;

                DownloadTransfer.ResponseFactory perSourceFactory = (start, end) ->
                    openWithCachedDirectRefresh(candidate.initialUrl, cachedDirectUrl, start, end, opener);

                try {
                    DownloadTransfer.download(
                        partial,
                        expectedSize,
                        expectedSha256,
                        sourceThreads,
                        retries,
                        chunkSize,
                        candidate.supportsRange,
                        perSourceFactory,
                        (bytes, total, speed) -> {
                            long now = System.currentTimeMillis();
                            speedWindow.record(now, bytes);
                            if (total > 0L && bytes >= total) {
                                // Stop transfer watchdog IMMEDIATELY once 100% network bytes arrive so slow
                                // eMMC fsync + SHA-256 + signing verification can never be killed as a stall.
                                if (transferComplete.compareAndSet(false, true) && activeWatchdog != null) {
                                    activeWatchdog.shutdownNow();
                                }
                            }
                            long reportedSpeed = speed > 0L ? speed : speedWindow.averageBytesPerSecond(now);
                            if (listener != null) listener.onProgress(bytes, total, reportedSpeed);
                            if (!transferComplete.get() && hasMoreSources && lowSpeedFloorBps > 0L && bytes < total
                                && speedWindow.shouldFailoverSlow(now, lowSpeedGraceMs, lowSpeedWindowMs, lowSpeedFloorBps)) {
                                if (slowTriggered.compareAndSet(false, true) && cancelActiveCalls != null) {
                                    cancelActiveCalls.run();
                                }
                            }
                        },
                        () -> (externalStop != null && externalStop.stopped())
                            || (!transferComplete.get() && (slowTriggered.get() || stallTriggered.get())),
                        cancelActiveCalls
                    );
                    transferComplete.set(true);
                    if (activeWatchdog != null) activeWatchdog.shutdownNow();
                    if (validator != null) validator.verify(partial);
                    return candidate.initialUrl;
                } catch (Exception error) {
                    if (externalStop != null && externalStop.stopped()) throw error;
                    if (stallTriggered.get()) {
                        if (hasMoreSources) {
                            if (DownloadTransfer.resumableBytes(partial, expectedSize) > 0L) {
                                reusedUpstreamSegments = true;
                            }
                            lastError = new IOException("update_source_stalled");
                            break;
                        }
                        if (!stallReconnectUsedForSource) {
                            // Even on the final/direct source, recover once from a wedged TCP stream while keeping completed chunks.
                            stallReconnectUsedForSource = true;
                            cachedDirectUrl.set(null);
                            lastError = new IOException("update_source_stalled");
                            continue;
                        }
                        throw new IOException("update_source_stalled");
                    }
                    if (slowTriggered.get()) {
                        if (hasMoreSources) {
                            if (DownloadTransfer.resumableBytes(partial, expectedSize) > 0L) {
                                reusedUpstreamSegments = true;
                            }
                            lastError = new IOException("update_source_slow");
                            break;
                        }
                        throw new IOException("update_source_slow");
                    }
                    if (error instanceof SecurityException || "update_version_not_newer".equals(error.getMessage())) {
                        DownloadTransfer.discard(partial);
                        boolean hadUntrustedSegments = reusedUpstreamSegments;
                        reusedUpstreamSegments = false;
                        lastError = error;
                        if (!hasMoreSources && hadUntrustedSegments && !cleanRetryUsedForSource) {
                            cleanRetryUsedForSource = true;
                            cachedDirectUrl.set(null);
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
                } finally {
                    if (watchdog != null) watchdog.shutdownNow();
                    if (cancelActiveCalls != null) cancelActiveCalls.run();
                }
            }
        }
        throw lastError != null ? lastError : new IOException("update_download_failed");
    }

    /**
     * Reuses a cached post-302 CDN URL to avoid hammering {@code github.com} / mirrors with repeated
     * redirects across parallel chunk workers. If the signed CDN URL expires (HTTP 403/410/404),
     * clears the cache and transparently refreshes once from {@code initialUrl}.
     */
    static DownloadTransfer.TransferResponse openWithCachedDirectRefresh(
        URL initialUrl,
        AtomicReference<URL> cachedDirectUrl,
        long start,
        long end,
        SourceResponseFactory opener
    ) throws Exception {
        URL direct = cachedDirectUrl == null ? null : cachedDirectUrl.get();
        if (direct != null) {
            try {
                DownloadTransfer.TransferResponse directResponse = opener.open(direct, start, end, null);
                int status = directResponse.statusCode();
                if (status == HttpURLConnection.HTTP_FORBIDDEN
                    || status == HttpURLConnection.HTTP_GONE
                    || status == HttpURLConnection.HTTP_NOT_FOUND) {
                    directResponse.close();
                    cachedDirectUrl.compareAndSet(direct, null);
                } else {
                    return directResponse;
                }
            } catch (IOException networkError) {
                cachedDirectUrl.compareAndSet(direct, null);
            }
        }
        AtomicReference<URL> resolved = new AtomicReference<>();
        DownloadTransfer.TransferResponse originResponse = opener.open(initialUrl, start, end, resolved);
        int status = originResponse.statusCode();
        if (cachedDirectUrl != null && (status == HttpURLConnection.HTTP_OK || status == HttpURLConnection.HTTP_PARTIAL)) {
            URL fresh = resolved.get();
            if (fresh != null && !fresh.equals(initialUrl)) {
                cachedDirectUrl.set(fresh);
            }
        }
        return originResponse;
    }

    private static SourceResponseFactory adaptConnectionFactory(SourceConnectionFactory factory) {
        return (candidate, start, end, resolvedFinalUrl) -> {
            HttpURLConnection connection = factory.open(candidate, start, end);
            if (resolvedFinalUrl != null && connection.getURL() != null) {
                resolvedFinalUrl.set(connection.getURL());
            }
            return DownloadTransfer.fromHttpUrlConnection(connection);
        };
    }

    private static DownloadTransfer.TransferResponse openResponse(
        Context appContext,
        URL initial,
        long start,
        long end,
        int connectTimeoutMs,
        int readTimeoutMs,
        boolean vpnActive,
        Set<Call> trackedCalls,
        AtomicReference<URL> resolvedFinalUrl
    ) throws Exception {
        return openResponse(appContext, initial, start, end, connectTimeoutMs, readTimeoutMs, vpnActive, trackedCalls, resolvedFinalUrl, false);
    }

    private static DownloadTransfer.TransferResponse openResponse(
        Context appContext,
        URL initial,
        long start,
        long end,
        int connectTimeoutMs,
        int readTimeoutMs,
        boolean vpnActive,
        Set<Call> trackedCalls,
        AtomicReference<URL> resolvedFinalUrl,
        boolean manifestStrictRedirect
    ) throws Exception {
        URL current = initial;
        for (int redirects = 0; redirects <= UpdateDownloadPolicy.MAX_REDIRECTS; redirects++) {
            if (manifestStrictRedirect) {
                UpdateDownloadPolicy.requireAllowedManifestRedirect(current);
            } else {
                UpdateDownloadPolicy.requireAllowedRedirect(current);
            }
            OkHttpClient client = YachiyoUpdatePlugin.httpClientFor(
                appContext,
                current,
                connectTimeoutMs,
                readTimeoutMs,
                vpnActive
            );
            Request.Builder requestBuilder = new Request.Builder()
                .url(current)
                .header("Accept-Encoding", "identity")
                .header("User-Agent", "Yachiyo-Claw-Android-Updater");
            if (start >= 0L) {
                requestBuilder.header("Range", "bytes=" + start + "-" + end);
            }
            Call call = client.newCall(requestBuilder.build());
            if (trackedCalls != null) trackedCalls.add(call);
            Response response;
            try {
                response = call.execute();
            } catch (Exception failure) {
                if (trackedCalls != null) trackedCalls.remove(call);
                throw failure;
            }
            int status = response.code();
            if (status >= 300 && status < 400) {
                String location = response.header("Location");
                response.close();
                if (trackedCalls != null) trackedCalls.remove(call);
                current = UpdateDownloadPolicy.resolveRedirectUrl(current, location);
                continue;
            }
            if (resolvedFinalUrl != null) {
                resolvedFinalUrl.set(current);
            }
            return new OkHttpTransferResponse(response, call, trackedCalls);
        }
        throw new IllegalStateException("update_redirect_limit");
    }

    private static final class OkHttpTransferResponse implements DownloadTransfer.TransferResponse {
        private final Response response;
        private final Call call;
        private final Set<Call> trackedCalls;

        OkHttpTransferResponse(Response response, Call call, Set<Call> trackedCalls) {
            this.response = response;
            this.call = call;
            this.trackedCalls = trackedCalls;
        }

        @Override public int statusCode() { return response.code(); }
        @Override public String header(String name) { return response.header(name); }

        @Override
        public long contentLength() {
            ResponseBody body = response.body();
            if (body != null && body.contentLength() >= 0L) return body.contentLength();
            String header = response.header("Content-Length");
            if (header == null) return -1L;
            try { return Long.parseLong(header.trim()); } catch (NumberFormatException ignored) { return -1L; }
        }

        @Override
        public InputStream body() throws Exception {
            ResponseBody body = response.body();
            if (body == null) throw new IOException("update_empty_body");
            return body.byteStream();
        }

        @Override
        public void close() {
            try { response.close(); } finally {
                if (trackedCalls != null) trackedCalls.remove(call);
            }
        }
    }

    private static void cancelCalls(Set<Call> calls) {
        if (calls == null || calls.isEmpty()) return;
        for (Call call : calls) {
            try { call.cancel(); } catch (Exception ignored) {}
        }
        calls.clear();
    }

    static Proxy resolveProxy(Context context, URL targetUrl) {
        return YachiyoDownloadSettingsPlugin.resolveProxy(context, targetUrl);
    }

    static Proxy resolveProxy(String value) {
        Proxy parsed = YachiyoDownloadSettingsPlugin.parseExplicitProxy(value);
        return parsed == null ? Proxy.NO_PROXY : parsed;
    }

    private static String safe(Exception error) {
        String value = error.getMessage();
        return value != null && value.matches("[A-Za-z0-9._-]{1,120}") ? value : "update_download_failed";
    }
}
