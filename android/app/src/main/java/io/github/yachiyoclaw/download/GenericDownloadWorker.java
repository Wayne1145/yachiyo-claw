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
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.Proxy;
import java.net.URI;
import java.net.URL;
import org.json.JSONObject;

/** Generic persistent transport used by plugin, Skill, theme, and other bounded app downloads. */
public final class GenericDownloadWorker extends Worker {
    static final String KEY_ID = "id";
    static final long MAX_BYTES = 512L * 1024L * 1024L;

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
            DownloadTransfer.StopSignal stopSignal = () -> isStopped() || DownloadTaskStore.shouldStop(getApplicationContext(), id);
            if (DownloadTransfer.reconcileStalePart(target, total, digest, stopSignal)) {
                DownloadTaskStore.updateGeneric(getApplicationContext(), id, kind, title, "downloading", total, total, 0, null);
            }
            if (stopSignal.stopped()) throw new InterruptedException("download_paused");
            try {
                transfer(id, kind, title, target, total, digest, requireAllowedUrl(getApplicationContext(), request.getString("url")));
            } catch (Exception primaryError) {
                String fallback = request.optString("fallbackUrl", "");
                if (fallback.isBlank() || isStopped() || DownloadTaskStore.shouldStop(getApplicationContext(), id)) throw primaryError;
                // The digest binds the mirrors to identical bytes. Keep verified-layout segments across network failures.
                if (digest.isBlank()) DownloadTransfer.discard(target);
                transfer(id, kind, title, target, total, digest, requireAllowedUrl(getApplicationContext(), fallback));
            }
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
            DownloadTaskStore.updateGeneric(getApplicationContext(), id, kind, title, status, bytes, total, 0, safe(error));
            DownloadTaskStore.releaseActiveWorker(getApplicationContext(), id, workerId);
            if ("cancelled".equals(status)) DownloadTaskStore.releaseGenericPayload(getApplicationContext(), id);
            if ("failed".equals(status)) DownloadNotifications.failed(getApplicationContext(), id, title);
            else DownloadNotifications.cancel(getApplicationContext(), id);
            return "failed".equals(status) ? Result.failure() : Result.success();
        }
    }

    private void transfer(String id, String kind, String title, File target, long total, String digest, URL source)
        throws Exception {
        DownloadTransfer.download(
            target,
            total,
            digest,
            YachiyoDownloadSettingsPlugin.threads(getApplicationContext()),
            YachiyoDownloadSettingsPlugin.retryCount(getApplicationContext()),
            (start, end) -> open(getApplicationContext(), source, "GET", start, end),
            (bytes, expected, speed) -> {
                DownloadTaskStore.updateGeneric(getApplicationContext(), id, kind, title, "downloading", bytes, expected, speed, null);
                DownloadNotifications.show(getApplicationContext(), id, title, bytes, expected, speed);
            },
            () -> isStopped() || DownloadTaskStore.shouldStop(getApplicationContext(), id)
        );
    }

    /**
     * Resolves a bounded public HTTPS resource using the exact redirect/proxy policy used by the
     * persistent worker. Keeping probing native avoids WebView CORS and compressed-length drift.
     */
    static ProbeResult probe(Context context, String value, long maximumBytes) throws Exception {
        if (maximumBytes <= 0 || maximumBytes > MAX_BYTES) throw new IllegalArgumentException("download_probe_limit_invalid");
        URL initial = requireAllowedUrl(context, value);
        HttpURLConnection head = null;
        try {
            head = open(context, initial, "HEAD", -1, -1);
            int status = head.getResponseCode();
            long length = head.getContentLengthLong();
            if (status >= 200 && status < 300 && length > 0) {
                return checkedProbe(head.getURL(), length, maximumBytes);
            }
        } finally {
            if (head != null) head.disconnect();
        }

        HttpURLConnection range = null;
        try {
            range = open(context, initial, "GET", 0, 0);
            int status = range.getResponseCode();
            if (status != HttpURLConnection.HTTP_PARTIAL && status != HttpURLConnection.HTTP_OK) {
                throw new IllegalStateException("download_probe_http_" + status);
            }
            long length = status == HttpURLConnection.HTTP_PARTIAL
                ? parseContentRangeTotal(range.getHeaderField("Content-Range"))
                : range.getContentLengthLong();
            return checkedProbe(range.getURL(), length, maximumBytes);
        } finally {
            if (range != null) range.disconnect();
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

    private static HttpURLConnection open(Context context, URL initial, String method, long start, long end) throws Exception {
        URL current = initial;
        for (int redirects = 0; redirects <= 5; redirects++) {
            Proxy activeProxy = YachiyoDownloadSettingsPlugin.resolveProxy(context, current);
            boolean proxied = activeProxy != null && activeProxy.type() != Proxy.Type.DIRECT;
            if (proxied) {
                requireHttpsSyntax(current.toString());
            } else {
                requirePublicHttps(current.toString(), YachiyoDownloadSettingsPlugin.isVpnTransportActive(context));
            }
            HttpURLConnection connection = YachiyoDownloadSettingsPlugin.openConnection(current, activeProxy);
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(20_000);
            connection.setReadTimeout(30_000);
            connection.setRequestMethod(method);
            connection.setRequestProperty("Accept-Encoding", "identity");
            connection.setRequestProperty("User-Agent", "Yachiyo-Claw-Android-Downloader");
            if (start >= 0) connection.setRequestProperty("Range", "bytes=" + start + "-" + end);
            int status = connection.getResponseCode();
            if (status >= 300 && status < 400) {
                String location = connection.getHeaderField("Location");
                connection.disconnect();
                if (location == null || location.isBlank()) throw new IllegalStateException("download_redirect_invalid");
                current = requireAllowedUrl(context, new URL(current, location.trim()).toString());
                continue;
            }
            return connection;
        }
        throw new IllegalStateException("download_redirect_limit");
    }

    static URL requireAllowedUrl(Context context, String value) throws Exception {
        URL url = requireHttpsSyntax(value);
        Proxy activeProxy = YachiyoDownloadSettingsPlugin.resolveProxy(context, url);
        if (activeProxy != null && activeProxy.type() != Proxy.Type.DIRECT) {
            return url;
        }
        return requirePublicHttps(value, YachiyoDownloadSettingsPlugin.isVpnTransportActive(context));
    }

    static URL requirePublicHttps(String value) throws Exception {
        return requirePublicHttps(value, false);
    }

    static URL requirePublicHttps(String value, boolean vpnActive) throws Exception {
        URL url = requireHttpsSyntax(value);
        URI uri = url.toURI();
        String host = uri.getHost();
        boolean allowFakeIp = !YachiyoDownloadSettingsPlugin.isIpLiteralHost(host);
        InetAddress[] addresses = InetAddress.getAllByName(host);
        if (addresses.length == 0) throw new IllegalArgumentException("download_host_unresolved");
        for (InetAddress address : addresses) {
            if (!isPublic(address, allowFakeIp, vpnActive)) {
                throw new IllegalArgumentException("download_host_private");
            }
        }
        return url;
    }

    static URL requireHttpsSyntax(String value) throws Exception {
        URI uri = new URI(value);
        if (!"https".equalsIgnoreCase(uri.getScheme()) || uri.getHost() == null || uri.getRawUserInfo() != null || uri.getRawFragment() != null) {
            throw new IllegalArgumentException("download_url_rejected");
        }
        int port = uri.getPort();
        if (port != -1 && port != 443) throw new IllegalArgumentException("download_url_port_rejected");
        return uri.toURL();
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
