package io.github.yachiyoclaw.download;

import android.content.Context;
import androidx.annotation.NonNull;
import androidx.work.Data;
import androidx.work.ExistingWorkPolicy;
import androidx.work.OneTimeWorkRequest;
import androidx.work.WorkManager;
import androidx.work.Worker;
import androidx.work.WorkerParameters;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.Proxy;
import java.net.URI;
import java.net.URL;
import java.net.UnknownHostException;
import java.util.List;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import okhttp3.Call;
import okhttp3.ConnectionPool;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;
import org.json.JSONObject;

/**
 * Generic persistent transport used by plugin, Skill, theme, and other bounded app downloads.
 * Uses OkHttp 4.12 with a zero-TOCTOU custom {@code Dns} on direct/TUN connections and strict
 * host-literal SSRF filtering across both direct and proxied hops.
 */
public final class GenericDownloadWorker extends Worker {
    static final String KEY_ID = "id";
    static final long MAX_BYTES = 512L * 1024L * 1024L;
    private static final int CONNECT_TIMEOUT_MS = 20_000;
    private static final int READ_TIMEOUT_MS = 30_000;

    private static final OkHttpClient SHARED_HTTP_CLIENT = new OkHttpClient.Builder()
        .connectionPool(new ConnectionPool(8, 2, TimeUnit.MINUTES))
        .followRedirects(false)
        .followSslRedirects(false)
        .retryOnConnectionFailure(true)
        .build();

    public GenericDownloadWorker(@NonNull Context context, @NonNull WorkerParameters params) {
        super(context, params);
    }

    static String workName(String id) { return "yachiyo-download-" + id; }

    static File artifact(Context context, String id) {
        return new File(new File(context.getFilesDir(), "download-cache/generic"), id + ".bin");
    }

    static void enqueue(Context context, String id) {
        enqueue(context, id, ExistingWorkPolicy.REPLACE);
    }

    static void enqueue(Context context, String id, ExistingWorkPolicy policy) {
        OneTimeWorkRequest request = new OneTimeWorkRequest.Builder(GenericDownloadWorker.class)
            .setInputData(new Data.Builder().putString(KEY_ID, id).build())
            .setConstraints(YachiyoDownloadSettingsPlugin.constraints(context))
            .addTag("yachiyo-generic-download")
            .build();
        if (policy == ExistingWorkPolicy.REPLACE) {
            DownloadTaskStore.claimActiveWorker(context, id, request.getId().toString());
        }
        WorkManager.getInstance(context).enqueueUniqueWork(workName(id), policy, request);
    }

    /** Replaces active workers so newly saved WorkManager network constraints take effect now. */
    static void reapplyActiveDownloadConstraints(Context context) {
        org.json.JSONArray tasks = DownloadTaskStore.list(context);
        for (int index = 0; index < tasks.length(); index++) {
            JSONObject task = tasks.optJSONObject(index);
            if (task == null) continue;
            String id = task.optString("id", "");
            String status = task.optString("status", "");
            if (("queued".equals(status) || "downloading".equals(status))
                && GenericDownloadStore.get(context, id) != null) {
                enqueue(context, id);
            }
        }
    }

    @NonNull @Override public Result doWork() {
        String id = getInputData().getString(KEY_ID);
        JSONObject request = id == null ? null : GenericDownloadStore.get(getApplicationContext(), id);
        if (request == null) {
            if (id != null) {
                JSONObject task = DownloadTaskStore.get(getApplicationContext(), id);
                DownloadTransfer.discard(artifact(getApplicationContext(), id));
                if (task != null) {
                    DownloadTaskStore.update(
                        getApplicationContext(), id, task.optString("kind", "resource"),
                        task.optString("title", "Download"), "failed", 0,
                        task.optLong("bytesTotal", 0), 0, "download_request_missing"
                    );
                    DownloadTaskStore.releaseGenericPayload(getApplicationContext(), id);
                }
            }
            return Result.failure();
        }
        String kind = request.optString("kind", "resource");
        String title = request.optString("title", "下载任务");
        long total = request.optLong("expectedSize", 0);
        String digest = request.optString("expectedSha256", "");
        File target = artifact(getApplicationContext(), id);
        String workerId = getId().toString();
        try {
            if (total <= 0 || total > MAX_BYTES) throw new IllegalArgumentException("download_size_invalid");
            // 1. Confirm task is still active and not superseded BEFORE updating state or promoting FGS.
            if (isStopped() || DownloadTaskStore.shouldStop(getApplicationContext(), id)) return Result.success();
            if (DownloadTaskStore.isSupersededWorker(getApplicationContext(), id, workerId)) return Result.success();
            File parent = target.getParentFile();
            if (parent != null && !parent.isDirectory() && !parent.mkdirs()) throw new IllegalStateException("download_storage_unavailable");
            DownloadTaskStore.claimActiveWorker(getApplicationContext(), id, workerId);
            long existing = DownloadTransfer.resumableBytes(target, total);
            DownloadTaskStore.updateGeneric(getApplicationContext(), id, kind, title, "downloading", existing, total, 0, null);
            // 2. Promote FGS before potentially slow SHA-256 stale-part verification.
            DownloadNotifications.promoteForeground(this, getApplicationContext(), id, title, existing, total);
            // 3. Reconcile stale .part abortably before starting network transfer.
            DownloadTransfer.StopSignal stopSignal = () ->
                isStopped()
                    || DownloadTaskStore.shouldStop(getApplicationContext(), id)
                    || DownloadTaskStore.isSupersededWorker(getApplicationContext(), id, workerId);
            if (DownloadTransfer.reconcileStalePart(target, total, digest, stopSignal)) {
                DownloadTaskStore.updateGeneric(getApplicationContext(), id, kind, title, "downloading", total, total, 0, null);
            }
            if (stopSignal.stopped()) throw new InterruptedException("download_paused");
            try {
                transfer(id, kind, title, target, total, digest, requireHttpsSyntax(request.getString("url")), stopSignal);
            } catch (Exception primaryError) {
                String fallback = request.optString("fallbackUrl", "");
                if (fallback.isBlank() || stopSignal.stopped()) throw primaryError;
                // The digest binds the mirrors to identical bytes. Keep verified-layout segments across network failures.
                if (digest.isBlank()) DownloadTransfer.discard(target);
                transfer(id, kind, title, target, total, digest, requireHttpsSyntax(fallback), stopSignal);
            }
            if (DownloadTaskStore.isSupersededWorker(getApplicationContext(), id, workerId)) return Result.success();
            DownloadTaskStore.updateGeneric(getApplicationContext(), id, kind, title, "completed", total, total, 0, null);
            DownloadTaskStore.releaseActiveWorker(getApplicationContext(), id, workerId);
            DownloadNotifications.complete(getApplicationContext(), id, title);
            io.github.yachiyoclaw.sandbox.UbuntuInstallWorker.onDownloadCompleted(getApplicationContext(), id);
            return Result.success();
        } catch (Exception error) {
            boolean superseded = DownloadTaskStore.isSupersededWorker(getApplicationContext(), id, workerId);
            String stored = DownloadTaskStore.status(getApplicationContext(), id);
            int stopReason = DownloadTaskStore.stopReasonOf(this);
            // Check recoverable OS stops (timeout/quota/network constraint) BEFORE replaced-worker
            // suppression, while respecting workerId replacement on Android 11.
            if (DownloadTaskStore.shouldRetrySystemStop(stored, isStopped(), stopReason, superseded)) {
                long bytes = DownloadTransfer.resumableBytes(target, total);
                DownloadTaskStore.updateGeneric(getApplicationContext(), id, kind, title, "queued", bytes, total, 0, null);
                DownloadTaskStore.releaseActiveWorker(getApplicationContext(), id, workerId);
                DownloadNotifications.cancel(getApplicationContext(), id);
                return Result.retry();
            }
            if (DownloadTaskStore.shouldIgnoreReplacedWorker(stored, isStopped(), stopReason, superseded)) return Result.success();
            if (superseded) return Result.success();
            String status = "paused".equals(stored) || "cancelled".equals(stored) ? stored : (isStopped() ? "paused" : "failed");
            long bytes = DownloadTransfer.resumableBytes(target, total);
            if ("cancelled".equals(status)) {
                DownloadTransfer.discard(target);
                GenericDownloadStore.remove(getApplicationContext(), id);
                bytes = 0;
            }
            String storedError = "failed".equals(status) ? safe(error) : null;
            DownloadTaskStore.updateGeneric(getApplicationContext(), id, kind, title, status, bytes, total, 0, storedError);
            DownloadTaskStore.releaseActiveWorker(getApplicationContext(), id, workerId);
            if ("cancelled".equals(status)) DownloadTaskStore.releaseGenericPayload(getApplicationContext(), id);
            if ("failed".equals(status)) DownloadNotifications.failed(getApplicationContext(), id, title);
            else DownloadNotifications.cancel(getApplicationContext(), id);
            return "failed".equals(status) ? Result.failure() : Result.success();
        }
    }

    private void transfer(
        String id,
        String kind,
        String title,
        File target,
        long total,
        String digest,
        URL source,
        DownloadTransfer.StopSignal stopSignal
    ) throws Exception {
        Set<Call> activeCalls = ConcurrentHashMap.newKeySet();
        try {
            DownloadTransfer.download(
                target,
                total,
                digest,
                YachiyoDownloadSettingsPlugin.threads(getApplicationContext()),
                YachiyoDownloadSettingsPlugin.retryCount(getApplicationContext()),
                DownloadTransfer.defaultChunkSize(total),
                null,
                (start, end) -> openResponse(getApplicationContext(), source, "GET", start, end, activeCalls, null),
                (bytes, expected, speed) -> {
                    DownloadTaskStore.updateGeneric(getApplicationContext(), id, kind, title, "downloading", bytes, expected, speed, null);
                    DownloadNotifications.show(getApplicationContext(), id, title, bytes, expected, speed);
                },
                stopSignal,
                () -> cancelCalls(activeCalls)
            );
        } finally {
            cancelCalls(activeCalls);
        }
    }

    /**
     * Resolves a bounded public HTTPS resource using the exact OkHttp redirect/proxy/DNS policy used
     * by the persistent worker. Keeping probing native avoids WebView CORS and compressed-length drift.
     */
    static ProbeResult probe(Context context, String value, long maximumBytes) throws Exception {
        if (maximumBytes <= 0 || maximumBytes > MAX_BYTES) throw new IllegalArgumentException("download_probe_limit_invalid");
        URL initial = requireHttpsSyntax(value);
        AtomicReference<URL> finalUrlRef = new AtomicReference<>(initial);
        try (DownloadTransfer.TransferResponse head = openResponse(context, initial, "HEAD", -1, -1, null, finalUrlRef)) {
            int status = head.statusCode();
            long length = head.contentLength();
            if (status >= 200 && status < 300 && length > 0) {
                return checkedProbe(finalUrlRef.get(), length, maximumBytes);
            }
        }

        finalUrlRef.set(initial);
        try (DownloadTransfer.TransferResponse range = openResponse(context, initial, "GET", 0, 0, null, finalUrlRef)) {
            int status = range.statusCode();
            if (status != HttpURLConnection.HTTP_PARTIAL && status != HttpURLConnection.HTTP_OK) {
                throw new IllegalStateException("download_probe_http_" + status);
            }
            long length = status == HttpURLConnection.HTTP_PARTIAL
                ? parseContentRangeTotal(range.header("Content-Range"))
                : range.contentLength();
            return checkedProbe(finalUrlRef.get(), length, maximumBytes);
        }
    }

    static long parseContentRangeTotal(String value) {
        if (value == null) throw new IllegalStateException("download_probe_range_invalid");
        java.util.regex.Matcher matcher = java.util.regex.Pattern
            .compile("^bytes\\s+\\d+-\\d+/(\\d+)$", java.util.regex.Pattern.CASE_INSENSITIVE)
            .matcher(value.trim());
        if (!matcher.matches()) throw new IllegalStateException("download_probe_range_invalid");
        try {
            long total = Long.parseLong(matcher.group(1));
            if (total <= 0) throw new IllegalStateException("download_probe_size_invalid");
            return total;
        } catch (NumberFormatException error) {
            throw new IllegalStateException("download_probe_size_invalid", error);
        }
    }

    private static ProbeResult checkedProbe(URL finalUrl, long length, long maximumBytes) {
        if (length <= 0 || length > maximumBytes) throw new IllegalStateException("download_probe_size_invalid");
        return new ProbeResult(finalUrl.toString(), length);
    }

    private static OkHttpClient httpClientFor(Context context, URL targetUrl, boolean vpnActive) {
        Proxy activeProxy = YachiyoDownloadSettingsPlugin.resolveProxy(context, targetUrl);
        boolean proxied = activeProxy != null && activeProxy.type() != Proxy.Type.DIRECT;
        OkHttpClient.Builder builder = SHARED_HTTP_CLIENT.newBuilder()
            .connectTimeout(CONNECT_TIMEOUT_MS, TimeUnit.MILLISECONDS)
            .readTimeout(READ_TIMEOUT_MS, TimeUnit.MILLISECONDS);
        if (proxied) {
            builder.proxy(activeProxy);
        } else {
            builder.dns(hostname -> resolveAllowedAddresses(hostname, vpnActive));
        }
        return builder.build();
    }

    private static DownloadTransfer.TransferResponse openResponse(
        Context context,
        URL initial,
        String method,
        long start,
        long end,
        Set<Call> trackedCalls,
        AtomicReference<URL> resolvedFinalUrl
    ) throws Exception {
        URL current = requireHttpsSyntax(initial.toString());
        boolean vpnActive = YachiyoDownloadSettingsPlugin.isVpnTransportActive(context);
        for (int redirects = 0; redirects <= 5; redirects++) {
            current = requireHttpsSyntax(current.toString());
            OkHttpClient client = httpClientFor(context, current, vpnActive);
            Request.Builder requestBuilder = new Request.Builder()
                .url(current)
                .method(method, null)
                .header("Accept-Encoding", "identity")
                .header("User-Agent", "Yachiyo-Claw-Android-Downloader");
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
                if (location == null || location.isBlank()) throw new IllegalStateException("download_redirect_invalid");
                current = requireHttpsSyntax(new URL(current, location.trim()).toString());
                continue;
            }
            if (resolvedFinalUrl != null) resolvedFinalUrl.set(current);
            return new OkHttpTransferResponse(response, call, trackedCalls);
        }
        throw new IllegalStateException("download_redirect_limit");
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
            if (body == null) throw new IOException("download_empty_body");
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

    /**
     * Validates HTTPS syntax and strictly forbids IP literals and local/intranet hostnames
     * ({@code localhost}, {@code .local}, {@code .internal}, {@code .lan}, {@code .arpa}) across
     * BOTH direct and proxied transports (including every 302 redirect hop).
     */
    static URL requireHttpsSyntax(String value) throws Exception {
        URI uri = new URI(value);
        if (!"https".equalsIgnoreCase(uri.getScheme())
            || uri.getHost() == null
            || uri.getRawUserInfo() != null
            || uri.getRawFragment() != null) {
            throw new IllegalArgumentException("download_url_rejected");
        }
        int port = uri.getPort();
        if (port != -1 && port != 443) throw new IllegalArgumentException("download_url_port_rejected");
        if (YachiyoDownloadSettingsPlugin.isForbiddenHostLiteral(uri.getHost())) {
            throw new IllegalArgumentException("download_host_private");
        }
        return uri.toURL();
    }

    static URL requirePublicHttps(String value) throws Exception {
        return requirePublicHttps(value, false);
    }

    static URL requirePublicHttps(String value, boolean vpnActive) throws Exception {
        URL url = requireHttpsSyntax(value);
        resolveAllowedAddresses(url.getHost(), vpnActive);
        return url;
    }

    /** Zero-TOCTOU DNS lookup filter for OkHttp {@code Dns}: filters out blocked IPs and rejects only if none remain. */
    static List<InetAddress> resolveAllowedAddresses(String host, boolean vpnActive) throws UnknownHostException {
        if (YachiyoDownloadSettingsPlugin.isForbiddenHostLiteral(host)) {
            throw new IllegalArgumentException("download_host_private");
        }
        InetAddress[] addresses = InetAddress.getAllByName(host);
        return filterAllowedAddresses(host, addresses, vpnActive);
    }

    /** Pure-JVM testable DNS result filter for generic downloads. */
    static List<InetAddress> filterAllowedAddresses(String host, InetAddress[] addresses, boolean vpnActive) {
        if (YachiyoDownloadSettingsPlugin.isForbiddenHostLiteral(host)) {
            throw new IllegalArgumentException("download_host_private");
        }
        if (addresses == null || addresses.length == 0) {
            throw new IllegalArgumentException("download_host_unresolved");
        }
        List<InetAddress> allowed = YachiyoDownloadSettingsPlugin.filterAllowedAddresses(addresses, true, vpnActive);
        if (allowed.isEmpty()) {
            throw new IllegalArgumentException("download_host_private");
        }
        return allowed;
    }

    static boolean isPublic(InetAddress address, boolean allowFakeIp, boolean vpnActive) {
        return !YachiyoDownloadSettingsPlugin.isBlockedResolvedAddress(address, allowFakeIp, vpnActive);
    }

    private static String safe(Exception error) {
        String value = error.getMessage();
        return value != null && value.matches("[A-Za-z0-9._-]{1,120}") ? value : "download_failed";
    }

    record ProbeResult(String url, long size) {}
}
