package io.github.yachiyoclaw.update;

import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import androidx.core.content.FileProvider;
import androidx.work.Constraints;
import androidx.work.Data;
import androidx.work.ExistingWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.WorkManager;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import io.github.yachiyoclaw.NativeCallValues;
import io.github.yachiyoclaw.download.DownloadTaskStore;
import io.github.yachiyoclaw.download.DownloadTransfer;
import io.github.yachiyoclaw.download.YachiyoDownloadSettingsPlugin;
import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.Proxy;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TimeZone;
import java.util.concurrent.CompletionService;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorCompletionService;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.TimeUnit;
import okhttp3.Call;
import okhttp3.ConnectionPool;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Front-end control surface for the persistent, WorkManager-backed APK updater.
 * Release checks race official and CN-mirror endpoints with ABI-aware slim APK selection;
 * multi-mirror parallel probing, ranged multi-thread transfer, digest verification, and
 * signing-lineage verification live in {@link YachiyoUpdateWorker} and {@link UpdatePackageVerifier}.
 */
@CapacitorPlugin(name = "YachiyoUpdate")
public final class YachiyoUpdatePlugin extends Plugin {
    static final String PREFS = "yachiyo-update";
    static final String PREF_FILE = "verified-file";
    static final String PREF_DIGEST = "verified-digest";
    static final String PREF_PENDING_VERSION = "pending-version";
    static final String PREF_PENDING_URL = "pending-url";
    static final String PREF_PENDING_SIZE = "pending-size";
    static final String PREF_PENDING_DIGEST = "pending-digest";
    static final String PREF_PENDING_SIDECAR = "pending-sidecar";
    static final String PREF_PENDING_WIFI_ONLY = "pending-wifi-only";
    static final String PREF_ACTIVE_SOURCE_KIND = "active-source-kind";
    static final String PREF_ACTIVE_SOURCE_HOST = "active-source-host";
    static final String PREF_SOURCE_MODE = "source-mode";

    private static final String DOWNLOAD_PREF_GITHUB_MIRROR = "githubMirror";
    private static final String DOWNLOAD_PREF_REGION_INITIALIZED = "regionInitialized";
    private static final String DOWNLOAD_PREF_DETECTED_COUNTRY = "detectedCountry";
    private static final String APK_MIME = "application/vnd.android.package-archive";
    private static final String UPDATE_DIR = "verified-updates";
    private static final int RELEASE_CHECK_CONNECT_TIMEOUT_MS = 6_000;
    private static final int RELEASE_CHECK_READ_TIMEOUT_MS = 8_000;
    private static final long RELEASE_CHECK_TOTAL_WAIT_MS = 12_000L;
    private static final int MANIFEST_CONNECT_TIMEOUT_MS = 5_000;
    private static final int MANIFEST_READ_TIMEOUT_MS = 6_000;
    private static final long MANIFEST_TOTAL_WAIT_MS = 9_000L;
    private static final long MANIFEST_NEWER_GRACE_MS = 700L;
    static final long MANIFEST_CONSENSUS_GRACE_MS = 2_000L;
    static final int MANIFEST_CONSENSUS_MIN_MIRRORS = 2;
    private static final int OFFICIAL_PROBE_CONNECT_TIMEOUT_MS = 2_500;
    private static final int OFFICIAL_PROBE_READ_TIMEOUT_MS = 3_000;
    private static final long OFFICIAL_PROBE_TOTAL_WAIT_MS = 3_500L;

    /**
     * Shared OkHttp 4.12 transport client providing HTTP/2 multiplexing, TLS 1.3 session resumption,
     * and connection pool reuse across release checks, probes, and chunked APK transfers.
     */
    private static final OkHttpClient SHARED_HTTP_CLIENT = new OkHttpClient.Builder()
        .connectionPool(new ConnectionPool(12, 2, TimeUnit.MINUTES))
        .followRedirects(false)
        .followSslRedirects(false)
        .retryOnConnectionFailure(true)
        .build();

    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final ExecutorService metadataExecutor = Executors.newCachedThreadPool(runnable -> {
        Thread thread = new Thread(runnable, "yachiyo-update-release-check");
        thread.setDaemon(true);
        return thread;
    });
    private volatile VerifiedApkSnapshot verifiedApkCache = null;

    /** Pure-JVM cache entry avoiding redundant 150MB+ SHA-256 re-hashing on frequent getDownloadStatus polls. */
    static final class VerifiedApkSnapshot {
        final String canonicalPath;
        final long size;
        final long lastModified;
        final String expectedDigest;
        final long installedVersionCode;

        VerifiedApkSnapshot(String canonicalPath, long size, long lastModified, String expectedDigest, long installedVersionCode) {
            this.canonicalPath = canonicalPath;
            this.size = size;
            this.lastModified = lastModified;
            this.expectedDigest = expectedDigest;
            this.installedVersionCode = installedVersionCode;
        }

        boolean matches(String path, long size, long lastModified, String digest, long installedVersionCode) {
            return canonicalPath != null
                && canonicalPath.equals(path)
                && this.size == size
                && this.lastModified == lastModified
                && expectedDigest != null
                && expectedDigest.equalsIgnoreCase(digest)
                && this.installedVersionCode == installedVersionCode;
        }
    }

    static String workName(String version) { return "yachiyo-update-" + version; }

    /**
     * Derives a lightweight OkHttpClient sharing {@link #SHARED_HTTP_CLIENT}'s connection pool.
     * When a custom or system proxy is active, delegates DNS resolution to the proxy; otherwise
     * attaches a zero-TOCTOU custom {@code Dns} enforcing {@link UpdateDownloadPolicy}'s SSRF + Fake-IP policy.
     */
    static OkHttpClient httpClientFor(
        Context context,
        URL targetUrl,
        int connectTimeoutMs,
        int readTimeoutMs,
        boolean vpnActive
    ) {
        Proxy activeProxy = YachiyoDownloadSettingsPlugin.resolveProxy(context, targetUrl);
        boolean proxied = activeProxy != null && activeProxy.type() != Proxy.Type.DIRECT;
        OkHttpClient.Builder builder = SHARED_HTTP_CLIENT.newBuilder()
            .connectTimeout(connectTimeoutMs, TimeUnit.MILLISECONDS)
            .readTimeout(readTimeoutMs, TimeUnit.MILLISECONDS);
        if (proxied) {
            builder.proxy(activeProxy);
        } else {
            builder.dns(hostname -> UpdateDownloadPolicy.resolveAllowedAddresses(hostname, vpnActive));
        }
        return builder.build();
    }

    static String configuredSourceMode(Context context) {
        if (context == null) return "";
        String saved = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(PREF_SOURCE_MODE, "");
        if (saved == null) return "";
        String trimmed = saved.trim().toLowerCase(Locale.ROOT);
        if (UpdateDownloadPolicy.SOURCE_MODE_AUTO.equals(trimmed)
            || UpdateDownloadPolicy.SOURCE_MODE_MIRROR.equals(trimmed)
            || UpdateDownloadPolicy.SOURCE_MODE_DIRECT.equals(trimmed)) {
            return trimmed;
        }
        return "";
    }

    static boolean isVpnOrProxyActive(Context context) {
        if (context == null) return false;
        if (YachiyoDownloadSettingsPlugin.isVpnTransportActive(context)) return true;
        try {
            return YachiyoDownloadSettingsPlugin.hasActiveProxy(context, new URL(UpdateDownloadPolicy.LATEST_RELEASE_API_URL));
        } catch (Exception ignored) {
            return false;
        }
    }

    /** Resolves whether the updater should accelerate via Mainland China mirrors. */
    static boolean shouldPreferMirror(Context context) {
        SharedPreferences downloadPrefs = YachiyoDownloadSettingsPlugin.preferences(context);
        boolean githubMirror = downloadPrefs.getBoolean(DOWNLOAD_PREF_GITHUB_MIRROR, false);
        boolean regionInitialized = downloadPrefs.getBoolean(DOWNLOAD_PREF_REGION_INITIALIZED, false);
        String detectedCountry = downloadPrefs.getString(DOWNLOAD_PREF_DETECTED_COUNTRY, "");
        String configured = configuredSourceMode(context);
        String explicitForPolicy = UpdateDownloadPolicy.SOURCE_MODE_AUTO.equals(configured) || configured.isEmpty()
            ? null
            : configured;
        boolean vpnOrProxyActive = isVpnOrProxyActive(context);
        return UpdateDownloadPolicy.resolvePreferMirror(
            explicitForPolicy,
            githubMirror,
            regionInitialized,
            detectedCountry,
            Locale.getDefault(),
            TimeZone.getDefault(),
            vpnOrProxyActive
        );
    }

    static String activeSourceMode(Context context) {
        String configured = configuredSourceMode(context);
        return configured.isEmpty() ? UpdateDownloadPolicy.SOURCE_MODE_AUTO : configured;
    }

    /** Keeps updater source routing in sync when the user explicitly toggles GitHub Mirror in Download Settings. */
    public static void syncFromGlobalGithubMirror(Context context, boolean githubMirror) {
        if (context == null) return;
        String nextMode = githubMirror ? UpdateDownloadPolicy.SOURCE_MODE_AUTO : UpdateDownloadPolicy.SOURCE_MODE_DIRECT;
        boolean preferMirror = githubMirror && !isVpnOrProxyActive(context);
        String effectiveKind = preferMirror
            ? UpdateDownloadPolicy.SOURCE_MODE_MIRROR
            : UpdateDownloadPolicy.SOURCE_MODE_DIRECT;
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putString(PREF_SOURCE_MODE, nextMode)
            .putString(PREF_ACTIVE_SOURCE_KIND, effectiveKind)
            .putString(PREF_ACTIVE_SOURCE_HOST, UpdateDownloadPolicy.SOURCE_MODE_DIRECT.equals(effectiveKind) ? UpdateDownloadPolicy.GITHUB_HOST : "")
            .apply();
        reapplyActiveDownloadConstraints(context);
    }

    static boolean requiresUnmeteredNetwork(boolean taskWifiOnly, boolean globalWifiOnly) {
        return taskWifiOnly || globalWifiOnly;
    }

    static void recordActiveTransferSource(Context context, URL candidate) {
        String kind = UpdateDownloadPolicy.sourceKindForUrl(candidate);
        String host = UpdateDownloadPolicy.sourceHostForUrl(candidate);
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putString(PREF_ACTIVE_SOURCE_KIND, kind)
            .putString(PREF_ACTIVE_SOURCE_HOST, host)
            .apply();
    }

    private static void persistDownloadSourcePreference(Context context, String mode) {
        if (UpdateDownloadPolicy.SOURCE_MODE_AUTO.equals(mode)) {
            boolean preferMirror = shouldPreferMirrorForAuto(context);
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                .putString(PREF_SOURCE_MODE, UpdateDownloadPolicy.SOURCE_MODE_AUTO)
                .putString(PREF_ACTIVE_SOURCE_KIND, preferMirror ? UpdateDownloadPolicy.SOURCE_MODE_MIRROR : UpdateDownloadPolicy.SOURCE_MODE_DIRECT)
                .putString(PREF_ACTIVE_SOURCE_HOST, preferMirror ? "" : UpdateDownloadPolicy.GITHUB_HOST)
                .apply();
            return;
        }
        boolean mirror = UpdateDownloadPolicy.SOURCE_MODE_MIRROR.equals(mode);
        YachiyoDownloadSettingsPlugin.preferences(context).edit()
            .putBoolean(DOWNLOAD_PREF_GITHUB_MIRROR, mirror)
            .putBoolean(DOWNLOAD_PREF_REGION_INITIALIZED, true)
            .commit();
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putString(PREF_SOURCE_MODE, mode)
            .putString(PREF_ACTIVE_SOURCE_KIND, mode)
            .putString(PREF_ACTIVE_SOURCE_HOST, mirror ? "" : UpdateDownloadPolicy.GITHUB_HOST)
            .apply();
    }

    private static boolean shouldPreferMirrorForAuto(Context context) {
        SharedPreferences downloadPrefs = YachiyoDownloadSettingsPlugin.preferences(context);
        return UpdateDownloadPolicy.resolvePreferMirror(
            null,
            downloadPrefs.getBoolean(DOWNLOAD_PREF_GITHUB_MIRROR, false),
            downloadPrefs.getBoolean(DOWNLOAD_PREF_REGION_INITIALIZED, false),
            downloadPrefs.getString(DOWNLOAD_PREF_DETECTED_COUNTRY, ""),
            Locale.getDefault(),
            TimeZone.getDefault(),
            isVpnOrProxyActive(context)
        );
    }

    @PluginMethod
    public void getDownloadSource(PluginCall call) {
        Context context = getContext();
        String mode = activeSourceMode(context);
        boolean preferMirror = shouldPreferMirror(context);
        String effectiveKind = preferMirror
            ? UpdateDownloadPolicy.SOURCE_MODE_MIRROR
            : UpdateDownloadPolicy.SOURCE_MODE_DIRECT;
        SharedPreferences prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String activeKind = prefs.getString(PREF_ACTIVE_SOURCE_KIND, effectiveKind);
        String activeHost = prefs.getString(PREF_ACTIVE_SOURCE_HOST, "");
        JSArray mirrors = new JSArray();
        for (String host : UpdateDownloadPolicy.GITHUB_MIRROR_HOSTS) mirrors.put(host);
        JSObject result = new JSObject();
        result.put("mode", mode)
            .put("effectiveMode", effectiveKind)
            .put("githubMirror", preferMirror)
            .put("vpnActive", YachiyoDownloadSettingsPlugin.isVpnTransportActive(context))
            .put("activeSourceKind", activeKind == null || activeKind.isEmpty() ? effectiveKind : activeKind)
            .put("activeSourceHost", activeHost == null ? "" : activeHost)
            .put("availableMirrors", mirrors);
        call.resolve(result);
    }

    @PluginMethod
    public void setDownloadSource(PluginCall call) {
        try {
            String mode = UpdateDownloadPolicy.normalizeSourceMode(call.getString("mode"));
            Context context = getContext();
            persistDownloadSourcePreference(context, mode);
            boolean preferMirror = shouldPreferMirror(context);
            String effectiveKind = preferMirror
                ? UpdateDownloadPolicy.SOURCE_MODE_MIRROR
                : UpdateDownloadPolicy.SOURCE_MODE_DIRECT;
            boolean switchedActiveDownload = false;
            String pendingVersion = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                .getString(PREF_PENDING_VERSION, "");
            if (pendingVersion != null && !pendingVersion.isEmpty()) {
                String status = DownloadTaskStore.status(context, "update-" + pendingVersion);
                if ("queued".equals(status) || "downloading".equals(status)) {
                    enqueuePersistedUpdate(context, pendingVersion);
                    switchedActiveDownload = true;
                }
            }
            JSObject result = new JSObject();
            result.put("mode", mode)
                .put("effectiveMode", effectiveKind)
                .put("githubMirror", preferMirror)
                .put("switchedActiveDownload", switchedActiveDownload)
                .put("activeSourceKind", effectiveKind)
                .put("activeSourceHost", UpdateDownloadPolicy.SOURCE_MODE_DIRECT.equals(effectiveKind) ? UpdateDownloadPolicy.GITHUB_HOST : "");
            call.resolve(result);
        } catch (Exception error) {
            call.reject(fixedReason(error, "update_source_mode_invalid"));
        }
    }

    /**
     * Checks releases natively: in direct mode queries ONLY official {@code api.github.com};
     * in auto/mirror mode races static {@code update-manifest.json} (prioritizing official GitHub
     * when VPN/proxy is active) with official {@code api.github.com} authoritative cross-check.
     */
    @PluginMethod
    public void checkLatestRelease(PluginCall call) {
        if (metadataExecutor.isShutdown()) {
            call.reject("update_plugin_disposed");
            return;
        }
        final Context appContext = getContext().getApplicationContext();
        final String requestedVersion = call.getString("currentVersion", "");
        try {
            metadataExecutor.execute(() -> {
                try {
                    String currentVersion = resolveInstalledVersion(appContext, requestedVersion);
                    long installedVersionCode = resolveInstalledVersionCode(appContext);
                    String primaryAbi = resolvePrimaryAbi();
                    String configuredMode = configuredSourceMode(appContext);
                    boolean directOnly = UpdateDownloadPolicy.SOURCE_MODE_DIRECT.equals(configuredMode);
                    boolean vpnActive = YachiyoDownloadSettingsPlugin.isVpnTransportActive(appContext);
                    boolean vpnOrProxyActive = isVpnOrProxyActive(appContext);
                    boolean preferMirror = shouldPreferMirror(appContext);
                    String reportedMode = configuredMode.isEmpty() ? UpdateDownloadPolicy.SOURCE_MODE_AUTO : configuredMode;

                    ReleaseFetchOutcome staleMirrorFallback = null;
                    if (!directOnly && (preferMirror || vpnOrProxyActive)) {
                        List<URL> manifestUrls = UpdateDownloadPolicy.manifestCandidateUrls(preferMirror, vpnOrProxyActive);
                        URL officialApiUrl = new URL(UpdateDownloadPolicy.LATEST_RELEASE_API_URL);
                        Set<Call> parallelApiCalls = ConcurrentHashMap.newKeySet();
                        long raceStartedAt = System.currentTimeMillis();
                        // Probe official api.github.com in parallel with a short timeout during round 1 so
                        // CN up-to-date checks avoid a 15-21s two-stage serial stall while still allowing
                        // reachable official GitHub to override stale mirrors.
                        Future<ReleaseFetchOutcome> parallelOfficialApi = metadataExecutor.submit(() ->
                            fetchSingleReleaseEndpoint(
                                appContext,
                                officialApiUrl,
                                vpnActive,
                                OFFICIAL_PROBE_CONNECT_TIMEOUT_MS,
                                OFFICIAL_PROBE_READ_TIMEOUT_MS,
                                parallelApiCalls
                            )
                        );
                        try {
                            ReleaseFetchOutcome manifestOutcome = tryFetchLatestManifestJson(appContext, manifestUrls, currentVersion, vpnActive);
                            if (manifestOutcome != null && !manifestOutcome.notFound) {
                                if (!manifestOutcome.needsOfficialCrossCheck) {
                                    JSObject response = buildManifestReleaseCheckResponse(
                                        manifestOutcome.body,
                                        currentVersion,
                                        installedVersionCode,
                                        primaryAbi,
                                        reportedMode,
                                        manifestOutcome.host
                                    );
                                    call.resolve(response);
                                    return;
                                }
                                staleMirrorFallback = manifestOutcome;
                                long remainingProbeMs = Math.max(
                                    250L,
                                    OFFICIAL_PROBE_TOTAL_WAIT_MS - (System.currentTimeMillis() - raceStartedAt)
                                );
                                try {
                                    ReleaseFetchOutcome officialOutcome = parallelOfficialApi.get(remainingProbeMs, TimeUnit.MILLISECONDS);
                                    if (officialOutcome != null && !officialOutcome.notFound) {
                                        JSObject response = buildReleaseCheckResponse(
                                            officialOutcome.body,
                                            currentVersion,
                                            primaryAbi,
                                            reportedMode,
                                            officialOutcome.host
                                        );
                                        call.resolve(response);
                                        return;
                                    }
                                } catch (Exception ignored) {
                                    // Official API unreachable/timed out; fall back to multi-mirror manifest immediately.
                                }
                                JSObject fallbackResponse = buildManifestReleaseCheckResponse(
                                    staleMirrorFallback.body,
                                    currentVersion,
                                    installedVersionCode,
                                    primaryAbi,
                                    reportedMode,
                                    staleMirrorFallback.host
                                );
                                call.resolve(fallbackResponse);
                                return;
                            }
                            // Manifest unavailable on all mirrors; try already-in-flight official API result first.
                            try {
                                ReleaseFetchOutcome officialOutcome = parallelOfficialApi.get(
                                    Math.max(500L, OFFICIAL_PROBE_TOTAL_WAIT_MS - (System.currentTimeMillis() - raceStartedAt)),
                                    TimeUnit.MILLISECONDS
                                );
                                if (officialOutcome != null) {
                                    resolveApiOutcome(call, officialOutcome, currentVersion, primaryAbi, reportedMode);
                                    return;
                                }
                            } catch (Exception ignored) {}
                        } finally {
                            cancelCalls(parallelApiCalls);
                            parallelOfficialApi.cancel(true);
                        }
                    }

                    List<URL> endpoints = UpdateDownloadPolicy.releaseApiCandidateUrls(preferMirror);
                    ReleaseFetchOutcome outcome = fetchLatestReleaseJson(appContext, endpoints, vpnActive);
                    resolveApiOutcome(call, outcome, currentVersion, primaryAbi, reportedMode);
                } catch (Exception error) {
                    call.reject(fixedReason(error, "update_check_failed"));
                }
            });
        } catch (RejectedExecutionException rejected) {
            call.reject("update_plugin_disposed");
        }
    }

    private static void resolveApiOutcome(
        PluginCall call,
        ReleaseFetchOutcome outcome,
        String currentVersion,
        String primaryAbi,
        String reportedMode
    ) throws Exception {
        if (outcome.notFound) {
            JSObject upToDate = new JSObject();
            upToDate.put("available", false)
                .put("upToDate", true)
                .put("currentVersion", currentVersion)
                .put("primaryAbi", primaryAbi)
                .put("sourceMode", reportedMode)
                .put("metadataHost", outcome.host);
            call.resolve(upToDate);
            return;
        }
        JSObject response = buildReleaseCheckResponse(
            outcome.body,
            currentVersion,
            primaryAbi,
            reportedMode,
            outcome.host
        );
        call.resolve(response);
    }

    private static String resolveInstalledVersion(Context context, String fallback) {
        try {
            android.content.pm.PackageInfo info = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            if (info != null && info.versionName != null && !info.versionName.trim().isEmpty()) {
                return info.versionName.trim();
            }
        } catch (Exception ignored) {}
        return fallback == null ? "" : fallback.trim();
    }

    private static long resolveInstalledVersionCode(Context context) {
        try {
            android.content.pm.PackageInfo info = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            if (info != null) return info.getLongVersionCode();
        } catch (Exception ignored) {}
        return 0L;
    }

    private static String resolvePrimaryAbi() {
        String[] abis = Build.SUPPORTED_ABIS;
        if (abis != null && abis.length > 0 && abis[0] != null && !abis[0].trim().isEmpty()) {
            return abis[0].trim();
        }
        return "arm64-v8a";
    }

    interface ManifestFetcher {
        ReleaseFetchOutcome fetch(URL endpoint) throws Exception;
    }

    static final class ReleaseFetchOutcome {
        final boolean notFound;
        final String body;
        final String host;
        final String tagName;
        final boolean officialSource;
        final boolean needsOfficialCrossCheck;

        ReleaseFetchOutcome(boolean notFound, String body, String host) {
            this(notFound, body, host, "", UpdateDownloadPolicy.GITHUB_HOST.equals(host), false);
        }

        ReleaseFetchOutcome(
            boolean notFound,
            String body,
            String host,
            String tagName,
            boolean officialSource,
            boolean needsOfficialCrossCheck
        ) {
            this.notFound = notFound;
            this.body = body;
            this.host = host;
            this.tagName = tagName == null ? "" : tagName;
            this.officialSource = officialSource;
            this.needsOfficialCrossCheck = needsOfficialCrossCheck;
        }

        ReleaseFetchOutcome withCrossCheckRequired() {
            return new ReleaseFetchOutcome(notFound, body, host, tagName, officialSource, true);
        }
    }

    private ReleaseFetchOutcome fetchLatestReleaseJson(Context context, List<URL> endpoints, boolean vpnActive) throws Exception {
        ExecutorService racePool = Executors.newFixedThreadPool(Math.min(endpoints.size(), 8), runnable -> {
            Thread thread = new Thread(runnable, "yachiyo-update-api-race");
            thread.setDaemon(true);
            return thread;
        });
        CompletionService<ReleaseFetchOutcome> completion = new ExecutorCompletionService<>(racePool);
        List<Future<ReleaseFetchOutcome>> futures = new ArrayList<>();
        Set<Call> trackedCalls = ConcurrentHashMap.newKeySet();
        try {
            for (URL endpoint : endpoints) {
                futures.add(completion.submit(() -> fetchSingleReleaseEndpoint(
                    context,
                    endpoint,
                    vpnActive,
                    RELEASE_CHECK_CONNECT_TIMEOUT_MS,
                    RELEASE_CHECK_READ_TIMEOUT_MS,
                    trackedCalls
                )));
            }
            long deadline = System.currentTimeMillis() + RELEASE_CHECK_TOTAL_WAIT_MS;
            Exception lastError = null;
            int completed = 0;
            while (completed < futures.size()) {
                long remaining = deadline - System.currentTimeMillis();
                if (remaining <= 0) break;
                Future<ReleaseFetchOutcome> ready = completion.poll(remaining, TimeUnit.MILLISECONDS);
                if (ready == null) break;
                completed++;
                try {
                    ReleaseFetchOutcome outcome = ready.get();
                    if (!outcome.notFound) {
                        return outcome;
                    }
                    if (UpdateDownloadPolicy.GITHUB_HOST.equals(outcome.host)) {
                        return outcome;
                    }
                } catch (Exception failure) {
                    Throwable cause = failure.getCause();
                    lastError = cause instanceof Exception ? (Exception) cause : failure;
                }
            }
            throw lastError != null ? lastError : new IOException("update_check_timeout");
        } finally {
            cancelCalls(trackedCalls);
            for (Future<ReleaseFetchOutcome> future : futures) future.cancel(true);
            racePool.shutdownNow();
        }
    }

    private ReleaseFetchOutcome tryFetchLatestManifestJson(
        Context context,
        List<URL> endpoints,
        String currentVersion,
        boolean vpnActive
    ) {
        Set<Call> trackedCalls = ConcurrentHashMap.newKeySet();
        return raceManifestEndpoints(
            endpoints,
            currentVersion,
            MANIFEST_TOTAL_WAIT_MS,
            MANIFEST_NEWER_GRACE_MS,
            MANIFEST_CONSENSUS_GRACE_MS,
            endpoint -> fetchSingleManifestEndpoint(context, endpoint, vpnActive, trackedCalls),
            () -> cancelCalls(trackedCalls)
        );
    }

    /**
     * Races static manifest endpoints without allowing a stale third-party CDN mirror to prematurely
     * terminate the race and freeze updates. Collects the highest valid semver during a short grace
     * window once a newer version is observed; if only stale/non-newer third-party mirrors reply,
     * flags the result for an authoritative official {@code api.github.com} cross-check.
     * Pure-JVM testable.
     */
    static ReleaseFetchOutcome raceManifestEndpoints(
        List<URL> endpoints,
        String currentVersion,
        long totalWaitMs,
        long newerGraceMs,
        ManifestFetcher fetcher
    ) {
        return raceManifestEndpoints(endpoints, currentVersion, totalWaitMs, newerGraceMs, MANIFEST_CONSENSUS_GRACE_MS, fetcher, null);
    }

    static ReleaseFetchOutcome raceManifestEndpoints(
        List<URL> endpoints,
        String currentVersion,
        long totalWaitMs,
        long newerGraceMs,
        long consensusGraceMs,
        ManifestFetcher fetcher,
        Runnable cancelActiveCalls
    ) {
        if (endpoints == null || endpoints.isEmpty()) return null;
        ExecutorService racePool = Executors.newFixedThreadPool(Math.min(endpoints.size(), 8), runnable -> {
            Thread thread = new Thread(runnable, "yachiyo-update-manifest-race");
            thread.setDaemon(true);
            return thread;
        });
        CompletionService<ReleaseFetchOutcome> completion = new ExecutorCompletionService<>(racePool);
        List<Future<ReleaseFetchOutcome>> futures = new ArrayList<>();
        try {
            for (URL endpoint : endpoints) {
                futures.add(completion.submit(() -> fetcher.fetch(endpoint)));
            }
            long hardDeadline = System.currentTimeMillis() + Math.max(1L, totalWaitMs);
            long firstNewerAt = -1L;
            long consensusReachedAt = -1L;
            ReleaseFetchOutcome bestNewer = null;
            ReleaseFetchOutcome bestAny = null;
            Map<String, Set<String>> mirrorHostsByTag = new HashMap<>();
            int completed = 0;
            while (completed < futures.size()) {
                long now = System.currentTimeMillis();
                long remaining = hardDeadline - now;
                if (bestNewer != null) {
                    if (bestNewer.officialSource) break;
                    if (firstNewerAt > 0) {
                        remaining = Math.min(remaining, (firstNewerAt + Math.max(0L, newerGraceMs)) - now);
                    }
                } else if (consensusReachedAt > 0 && consensusGraceMs >= 0L) {
                    remaining = Math.min(remaining, (consensusReachedAt + consensusGraceMs) - now);
                }
                if (remaining <= 0) break;
                Future<ReleaseFetchOutcome> ready = completion.poll(remaining, TimeUnit.MILLISECONDS);
                if (ready == null) break;
                completed++;
                try {
                    ReleaseFetchOutcome outcome = ready.get();
                    if (outcome == null || outcome.notFound) continue;
                    bestAny = pickFresherOutcome(bestAny, outcome);
                    if (UpdateDownloadPolicy.isNewerVersion(currentVersion, outcome.tagName)) {
                        if (firstNewerAt < 0) firstNewerAt = System.currentTimeMillis();
                        bestNewer = pickFresherOutcome(bestNewer, outcome);
                        if (bestNewer.officialSource) break;
                    } else if (outcome.officialSource && bestNewer == null) {
                        // Official GitHub manifest itself confirms no newer release is published.
                        return outcome;
                    } else if (!outcome.officialSource && !outcome.tagName.isEmpty()) {
                        Set<String> hosts = mirrorHostsByTag.computeIfAbsent(outcome.tagName, ignored -> new HashSet<>());
                        if (outcome.host != null && !outcome.host.isEmpty()) hosts.add(outcome.host);
                        if (consensusReachedAt < 0 && hosts.size() >= MANIFEST_CONSENSUS_MIN_MIRRORS) {
                            consensusReachedAt = System.currentTimeMillis();
                        }
                    }
                } catch (Exception ignored) {}
            }
            if (bestNewer != null) return bestNewer;
            if (bestAny != null) {
                return bestAny.officialSource ? bestAny : bestAny.withCrossCheckRequired();
            }
            return null;
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return null;
        } finally {
            if (cancelActiveCalls != null) cancelActiveCalls.run();
            for (Future<ReleaseFetchOutcome> future : futures) future.cancel(true);
            racePool.shutdownNow();
        }
    }

    private static void cancelCalls(Set<Call> calls) {
        if (calls == null || calls.isEmpty()) return;
        for (Call call : calls) {
            try { call.cancel(); } catch (Exception ignored) {}
        }
        calls.clear();
    }

    private static ReleaseFetchOutcome pickFresherOutcome(ReleaseFetchOutcome currentBest, ReleaseFetchOutcome candidate) {
        if (currentBest == null) return candidate;
        int cmp = UpdateDownloadPolicy.compareVersions(candidate.tagName, currentBest.tagName);
        if (cmp > 0) return candidate;
        if (cmp == 0 && candidate.officialSource && !currentBest.officialSource) return candidate;
        return currentBest;
    }

    private static ReleaseFetchOutcome fetchSingleManifestEndpoint(
        Context context,
        URL initial,
        boolean vpnActive,
        Set<Call> trackedCalls
    ) throws Exception {
        URL current = initial;
        for (int redirects = 0; redirects <= UpdateDownloadPolicy.MAX_REDIRECTS; redirects++) {
            UpdateDownloadPolicy.requireAllowedManifestRedirect(current);
            OkHttpClient client = httpClientFor(context, current, MANIFEST_CONNECT_TIMEOUT_MS, MANIFEST_READ_TIMEOUT_MS, vpnActive);
            Request request = new Request.Builder()
                .url(current)
                .header("Accept", "application/json")
                .header("Accept-Encoding", "identity")
                .header("User-Agent", "Yachiyo-Claw-Android-Updater")
                .build();
            Call call = client.newCall(request);
            if (trackedCalls != null) trackedCalls.add(call);
            try (Response response = call.execute()) {
                int status = response.code();
                if (status >= 300 && status < 400) {
                    String location = response.header("Location");
                    current = UpdateDownloadPolicy.resolveRedirectUrl(current, location);
                    continue;
                }
                if (status != HttpURLConnection.HTTP_OK) {
                    throw new IOException("update_manifest_http_" + status);
                }
                ResponseBody responseBody = response.body();
                if (responseBody == null) throw new IllegalStateException("update_manifest_invalid");
                try (InputStream input = responseBody.byteStream();
                     ByteArrayOutputStream output = new ByteArrayOutputStream()) {
                    byte[] buffer = new byte[8192];
                    int read;
                    int total = 0;
                    while ((read = input.read(buffer)) >= 0) {
                        total += read;
                        if (total > UpdateDownloadPolicy.MAX_RELEASE_JSON_BYTES) {
                            throw new IllegalStateException("update_release_json_too_large");
                        }
                        output.write(buffer, 0, read);
                    }
                    String body = output.toString(StandardCharsets.UTF_8);
                    JSONObject parsed = new JSONObject(body);
                    String manifestTag = parsed.optString("tagName", "").trim();
                    JSONArray manifestAssets = parsed.optJSONArray("assets");
                    if (parsed.optInt("schemaVersion", 0) != UpdateDownloadPolicy.MANIFEST_SCHEMA_VERSION
                        || manifestTag.isEmpty()
                        || manifestAssets == null
                        || manifestAssets.length() == 0) {
                        throw new IllegalStateException("update_manifest_invalid");
                    }
                    UpdateDownloadPolicy.safeVersion(manifestTag);
                    boolean hasTagBoundAsset = false;
                    for (int i = 0; i < manifestAssets.length(); i++) {
                        JSONObject item = manifestAssets.optJSONObject(i);
                        if (item == null) continue;
                        String assetName = item.optString("name", "").trim();
                        String canonicalUrl = item.optString("canonicalUrl", "").trim();
                        String sha256 = UpdateDownloadPolicy.parseSha256(item.isNull("sha256") ? null : item.optString("sha256", null));
                        if (sha256 != null && UpdateDownloadPolicy.isTagBoundReleaseAssetUrl(canonicalUrl, manifestTag, assetName)) {
                            hasTagBoundAsset = true;
                            break;
                        }
                    }
                    if (!hasTagBoundAsset) {
                        throw new IllegalStateException("update_manifest_invalid");
                    }
                    String sourceHost = UpdateDownloadPolicy.sourceHostForUrl(initial);
                    return new ReleaseFetchOutcome(
                        false,
                        body,
                        sourceHost,
                        manifestTag,
                        UpdateDownloadPolicy.GITHUB_HOST.equals(sourceHost),
                        false
                    );
                }
            } finally {
                if (trackedCalls != null) trackedCalls.remove(call);
            }
        }
        throw new IllegalStateException("update_redirect_limit");
    }

    private static ReleaseFetchOutcome fetchSingleReleaseEndpoint(
        Context context,
        URL initial,
        boolean vpnActive,
        int connectTimeoutMs,
        int readTimeoutMs,
        Set<Call> trackedCalls
    ) throws Exception {
        URL current = initial;
        for (int redirects = 0; redirects <= UpdateDownloadPolicy.MAX_REDIRECTS; redirects++) {
            UpdateDownloadPolicy.requireAllowedReleaseApiUrl(current);
            OkHttpClient client = httpClientFor(context, current, connectTimeoutMs, readTimeoutMs, vpnActive);
            Request request = new Request.Builder()
                .url(current)
                .header("Accept", "application/vnd.github+json")
                .header("Accept-Encoding", "identity")
                .header("User-Agent", "Yachiyo-Claw-Android-Updater")
                .build();
            Call call = client.newCall(request);
            if (trackedCalls != null) trackedCalls.add(call);
            try (Response response = call.execute()) {
                int status = response.code();
                if (status >= 300 && status < 400) {
                    String location = response.header("Location");
                    current = UpdateDownloadPolicy.resolveRedirectUrl(current, location);
                    continue;
                }
                if (status == HttpURLConnection.HTTP_NOT_FOUND) {
                    return new ReleaseFetchOutcome(true, "", UpdateDownloadPolicy.sourceHostForUrl(initial));
                }
                if (status != HttpURLConnection.HTTP_OK) {
                    throw new IOException("github_release_http_" + status);
                }
                ResponseBody responseBody = response.body();
                if (responseBody == null) throw new IllegalStateException("update_release_json_invalid");
                try (InputStream input = responseBody.byteStream();
                     ByteArrayOutputStream output = new ByteArrayOutputStream()) {
                    byte[] buffer = new byte[8192];
                    int read;
                    int total = 0;
                    while ((read = input.read(buffer)) >= 0) {
                        total += read;
                        if (total > UpdateDownloadPolicy.MAX_RELEASE_JSON_BYTES) {
                            throw new IllegalStateException("update_release_json_too_large");
                        }
                        output.write(buffer, 0, read);
                    }
                    String body = output.toString(StandardCharsets.UTF_8);
                    // Ensure mirror did not return an HTML error page with HTTP 200.
                    JSONObject parsed = new JSONObject(body);
                    if (!parsed.has("tag_name")) {
                        throw new IllegalStateException("update_release_json_invalid");
                    }
                    return new ReleaseFetchOutcome(false, body, UpdateDownloadPolicy.sourceHostForUrl(initial));
                }
            } finally {
                if (trackedCalls != null) trackedCalls.remove(call);
            }
        }
        throw new IllegalStateException("update_redirect_limit");
    }

    private static JSObject buildReleaseCheckResponse(
        String jsonBody,
        String currentVersion,
        String primaryAbi,
        String sourceMode,
        String metadataHost
    ) throws Exception {
        JSONObject release = new JSONObject(jsonBody);
        JSObject base = new JSObject();
        base.put("currentVersion", currentVersion)
            .put("primaryAbi", primaryAbi)
            .put("sourceMode", sourceMode)
            .put("metadataHost", metadataHost);

        boolean draft = release.optBoolean("draft", false);
        boolean prerelease = release.optBoolean("prerelease", false);
        String tagName = release.optString("tag_name", "").trim();
        if (draft || prerelease || tagName.isEmpty() || !UpdateDownloadPolicy.isNewerVersion(currentVersion, tagName)) {
            return base.put("available", false).put("upToDate", true);
        }

        JSONArray rawAssets = release.optJSONArray("assets");
        List<UpdateDownloadPolicy.ReleaseAsset> assets = new ArrayList<>();
        if (rawAssets != null) {
            for (int i = 0; i < rawAssets.length(); i++) {
                JSONObject item = rawAssets.optJSONObject(i);
                if (item == null) continue;
                assets.add(new UpdateDownloadPolicy.ReleaseAsset(
                    item.optString("name", ""),
                    item.optString("browser_download_url", ""),
                    item.optLong("size", 0L),
                    item.isNull("digest") ? null : item.optString("digest", null)
                ));
            }
        }

        List<UpdateDownloadPolicy.VerifiedApkAsset> verified =
            UpdateDownloadPolicy.selectVerifiedApkAssets(assets, primaryAbi, tagName);
        if (verified.isEmpty()) {
            return base.put("available", false).put("upToDate", true);
        }

        UpdateDownloadPolicy.VerifiedApkAsset chosen = verified.get(0);
        String normalizedVersion = UpdateDownloadPolicy.safeVersion(UpdateDownloadPolicy.normalizeVersionTag(tagName));
        String title = release.optString("name", "").trim();
        if (title.isEmpty()) title = tagName;
        String notes = release.optString("body", "").trim();
        String releaseUrl = UpdateDownloadPolicy.sanitizeReleasePageUrl(release.optString("html_url", ""));

        JSArray variantsArray = new JSArray();
        for (UpdateDownloadPolicy.VerifiedApkAsset variant : verified) {
            variantsArray.put(toApkJsObject(variant));
        }

        base.put("available", true)
            .put("upToDate", false)
            .put("version", normalizedVersion)
            .put("tag", tagName)
            .put("title", title)
            .put("notes", notes)
            .put("releaseUrl", releaseUrl)
            .put("apk", toApkJsObject(chosen))
            .put("variants", variantsArray);
        return base;
    }

    private static JSObject buildManifestReleaseCheckResponse(
        String jsonBody,
        String currentVersion,
        long installedVersionCode,
        String primaryAbi,
        String sourceMode,
        String metadataHost
    ) throws Exception {
        JSONObject manifest = new JSONObject(jsonBody);
        JSObject base = new JSObject();
        base.put("currentVersion", currentVersion)
            .put("primaryAbi", primaryAbi)
            .put("sourceMode", sourceMode)
            .put("metadataHost", metadataHost);

        if (manifest.optInt("schemaVersion", 0) != UpdateDownloadPolicy.MANIFEST_SCHEMA_VERSION) {
            throw new IllegalStateException("update_manifest_invalid");
        }
        String tagName = manifest.optString("tagName", "").trim();
        String manifestVersion = manifest.optString("version", "").trim();
        long manifestVersionCode = manifest.optLong("versionCode", 0L);
        if (tagName.isEmpty() || !UpdateDownloadPolicy.isNewerVersion(currentVersion, tagName)) {
            return base.put("available", false).put("upToDate", true);
        }
        String normalizedTagVersion = UpdateDownloadPolicy.safeVersion(UpdateDownloadPolicy.normalizeVersionTag(tagName));
        if (!manifestVersion.isEmpty() && !normalizedTagVersion.equals(UpdateDownloadPolicy.normalizeVersionTag(manifestVersion))) {
            return base.put("available", false).put("upToDate", true);
        }
        if (installedVersionCode > 0L && manifestVersionCode > 0L && manifestVersionCode <= installedVersionCode) {
            return base.put("available", false).put("upToDate", true);
        }

        JSONArray rawAssets = manifest.optJSONArray("assets");
        List<UpdateDownloadPolicy.ReleaseAsset> assets = new ArrayList<>();
        if (rawAssets != null) {
            for (int i = 0; i < rawAssets.length(); i++) {
                JSONObject item = rawAssets.optJSONObject(i);
                if (item == null) continue;
                assets.add(new UpdateDownloadPolicy.ReleaseAsset(
                    item.optString("name", ""),
                    item.optString("canonicalUrl", ""),
                    item.optLong("size", 0L),
                    item.isNull("sha256") ? null : item.optString("sha256", null),
                    item.isNull("sha256SidecarUrl") ? null : item.optString("sha256SidecarUrl", null)
                ));
            }
        }

        List<UpdateDownloadPolicy.VerifiedApkAsset> verified =
            UpdateDownloadPolicy.selectVerifiedApkAssets(assets, primaryAbi, tagName);
        if (verified.isEmpty()) {
            return base.put("available", false).put("upToDate", true);
        }

        UpdateDownloadPolicy.VerifiedApkAsset chosen = verified.get(0);
        String notes = manifest.optString("notes", "").trim();
        String releaseUrl = UpdateDownloadPolicy.sanitizeReleasePageUrl(manifest.optString("releasePageUrl", ""));

        JSArray variantsArray = new JSArray();
        for (UpdateDownloadPolicy.VerifiedApkAsset variant : verified) {
            variantsArray.put(toApkJsObject(variant));
        }

        base.put("available", true)
            .put("upToDate", false)
            .put("version", normalizedTagVersion)
            .put("tag", tagName)
            .put("title", "Yachiyo Claw " + normalizedTagVersion)
            .put("notes", notes)
            .put("releaseUrl", releaseUrl)
            .put("apk", toApkJsObject(chosen))
            .put("variants", variantsArray);
        return base;
    }

    private static JSObject toApkJsObject(UpdateDownloadPolicy.VerifiedApkAsset asset) {
        JSObject apk = new JSObject();
        apk.put("name", asset.name)
            .put("url", asset.canonicalUrl)
            .put("size", asset.size)
            .put("abi", asset.abi)
            .put("isSlim", asset.slim);
        if (asset.sha256 != null) apk.put("sha256", asset.sha256);
        if (asset.sha256SidecarUrl != null) apk.put("sha256SidecarUrl", asset.sha256SidecarUrl);
        return apk;
    }

    @PluginMethod
    public void downloadUpdate(PluginCall call) {
        final String version;
        final URL canonicalApkUrl;
        final URL canonicalSidecarUrl;
        final String providedDigest;
        final long expectedSize = Math.max(0L, NativeCallValues.getLong(call, "size", 0L));
        final boolean taskWifiOnly = Boolean.TRUE.equals(call.getBoolean("wifiOnly", false));
        try {
            version = UpdateDownloadPolicy.safeVersion(call.getString("version"));
            String requestedMode = call.getString("sourceMode");
            if (requestedMode != null && !requestedMode.trim().isEmpty()) {
                // Validate syntax only: NEVER overwrite persisted auto/mirror/direct preference on download click.
                UpdateDownloadPolicy.normalizeSourceMode(requestedMode);
            }
            // Persist the canonical official GitHub release URL so the worker can probe & fail over
            // across CN mirrors and official GitHub dynamically, and honor live source switches.
            canonicalApkUrl = UpdateDownloadPolicy.canonicalGithubReleaseUrl(call.getString("url"));
            providedDigest = UpdateDownloadPolicy.parseSha256(call.getString("sha256"));
            String sidecar = call.getString("sha256SidecarUrl");
            canonicalSidecarUrl = sidecar == null || sidecar.trim().isEmpty()
                ? null
                : UpdateDownloadPolicy.canonicalGithubReleaseUrl(sidecar);
            if (providedDigest == null && canonicalSidecarUrl == null) {
                throw new IllegalArgumentException("update_digest_required");
            }
            if (expectedSize <= 0 || expectedSize > UpdateDownloadPolicy.MAX_APK_BYTES) {
                throw new IllegalArgumentException("update_size_invalid");
            }
        } catch (Exception error) {
            call.reject(fixedReason(error, "invalid_update_metadata"));
            return;
        }

        try {
            File ready = loadAndVerifyPersistedFile(true);
            if (ready.getName().equals("update-" + version + ".apk")) {
                JSObject event = new JSObject().put("version", version);
                notifyListeners("downloaded", event, true);
                call.resolve(event);
                return;
            }
        } catch (Exception ignored) {}

        clearVerifiedUpdateIfDifferent(version);
        persistPendingUpdate(version, canonicalApkUrl, expectedSize, providedDigest, canonicalSidecarUrl, taskWifiOnly);
        File partial = new File(new File(getContext().getFilesDir(), UPDATE_DIR), "update-" + version + ".apk.partial");
        long resumable = DownloadTransfer.resumableBytes(partial, expectedSize);
        DownloadTaskStore.update(
            getContext(),
            "update-" + version,
            "update",
            "Yachiyo Claw " + version,
            "queued",
            resumable,
            expectedSize,
            0,
            null
        );
        enqueuePersistedUpdate(version);
        // The durable task owns the transfer. Resolving now avoids tying a long download to one
        // WebView bridge call; getDownloadStatus is the cross-process source of truth.
        call.resolve(new JSObject()
            .put("accepted", true)
            .put("version", version)
            .put("sourceMode", activeSourceMode(getContext())));
    }

    /** Lets the front-end restore the install prompt after a restart when a verified APK is already on disk. */
    @PluginMethod
    public void getDownloadStatus(PluginCall call) {
        if (executor.isShutdown()) {
            call.reject("update_plugin_disposed");
            return;
        }
        try {
            executor.execute(() -> {
                JSObject result = new JSObject();
                Context context = getContext();
                SharedPreferences prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
                String mode = activeSourceMode(context);
                String effectiveKind = shouldPreferMirror(context)
                    ? UpdateDownloadPolicy.SOURCE_MODE_MIRROR
                    : UpdateDownloadPolicy.SOURCE_MODE_DIRECT;
                String activeKind = prefs.getString(PREF_ACTIVE_SOURCE_KIND, effectiveKind);
                String activeHost = prefs.getString(PREF_ACTIVE_SOURCE_HOST, "");
                result.put("sourceMode", mode)
                    .put("activeSourceKind", activeKind == null || activeKind.isEmpty() ? effectiveKind : activeKind)
                    .put("activeSourceHost", activeHost == null ? "" : activeHost);
                try {
                    File apk = loadAndVerifyPersistedFile(false);
                    String name = apk.getName();
                    String version = name.startsWith("update-") && name.endsWith(".apk")
                        ? name.substring(7, name.length() - 4)
                        : "";
                    result.put("ready", true).put("version", version).put("status", "completed").put("progress", 100);
                } catch (Exception ignored) {
                    clearUninstallableVerifiedUpdate();
                    String version = prefs.getString(PREF_PENDING_VERSION, "");
                    result.put("ready", false).put("version", version == null ? "" : version);
                    org.json.JSONObject task = version == null || version.isEmpty()
                        ? null
                        : DownloadTaskStore.get(context, "update-" + version);
                    if (task == null) {
                        result.put("status", "idle").put("progress", 0);
                    } else {
                        long bytes = task.optLong("bytesDownloaded", 0);
                        long total = task.optLong("bytesTotal", 0);
                        int progress = total > 0 ? (int) Math.min(100, bytes * 100 / total) : 0;
                        result.put("status", task.optString("status", "idle"))
                            .put("progress", progress)
                            .put("bytesDownloaded", bytes)
                            .put("bytesTotal", total)
                            .put("bytesPerSecond", task.optLong("bytesPerSecond", 0));
                        if (task.has("error")) result.put("error", task.optString("error"));
                    }
                }
                call.resolve(result);
            });
        } catch (RejectedExecutionException rejected) {
            call.reject("update_plugin_disposed");
        }
    }

    @PluginMethod
    public void pauseDownload(PluginCall call) { stopWork(call, "paused", false); }

    @PluginMethod
    public void resumeDownload(PluginCall call) {
        try {
            String version = UpdateDownloadPolicy.safeVersion(call.getString("version"));
            requirePendingVersion(version);
            DownloadTaskStore.transition(getContext(), "update-" + version, "queued");
            enqueuePersistedUpdate(version);
            call.resolve(new JSObject().put("accepted", true).put("version", version));
        } catch (Exception error) {
            call.reject(fixedReason(error, "update_resume_failed"));
        }
    }

    @PluginMethod
    public void cancelDownload(PluginCall call) { stopWork(call, "cancelled", true); }

    private void stopWork(PluginCall call, String status, boolean deletePartial) {
        try {
            String version = UpdateDownloadPolicy.safeVersion(call.getString("version"));
            String taskId = "update-" + version;
            org.json.JSONObject task = DownloadTaskStore.get(getContext(), taskId);
            long bytes = task == null ? 0 : task.optLong("bytesDownloaded", 0);
            long total = task == null ? 0 : task.optLong("bytesTotal", 0);
            DownloadTaskStore.update(getContext(), taskId, "update", "Yachiyo Claw " + version, status, bytes, total, 0, null);
            WorkManager.getInstance(getContext()).cancelUniqueWork(workName(version));
            if (deletePartial) deletePartial(version);
            call.resolve(new JSObject().put("accepted", true));
        } catch (Exception error) {
            call.reject(fixedReason(error, "update_control_failed"));
        }
    }

    private void deletePartial(String version) {
        File directory = new File(getContext().getFilesDir(), UPDATE_DIR);
        File partial = new File(directory, "update-" + version + ".apk.partial");
        DownloadTransfer.discard(partial);
    }

    private void persistPendingUpdate(
        String version,
        URL canonicalApkUrl,
        long size,
        String digest,
        URL canonicalSidecarUrl,
        boolean taskWifiOnly
    ) {
        String effectiveKind = shouldPreferMirror(getContext())
            ? UpdateDownloadPolicy.SOURCE_MODE_MIRROR
            : UpdateDownloadPolicy.SOURCE_MODE_DIRECT;
        getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putString(PREF_PENDING_VERSION, version)
            .putString(PREF_PENDING_URL, canonicalApkUrl.toString())
            .putLong(PREF_PENDING_SIZE, size)
            .putString(PREF_PENDING_DIGEST, digest)
            .putString(PREF_PENDING_SIDECAR, canonicalSidecarUrl == null ? "" : canonicalSidecarUrl.toString())
            .putBoolean(PREF_PENDING_WIFI_ONLY, taskWifiOnly)
            .putString(PREF_ACTIVE_SOURCE_KIND, effectiveKind)
            .putString(PREF_ACTIVE_SOURCE_HOST, UpdateDownloadPolicy.SOURCE_MODE_DIRECT.equals(effectiveKind) ? UpdateDownloadPolicy.GITHUB_HOST : "")
            .apply();
    }

    private void requirePendingVersion(String version) {
        requirePendingVersion(getContext(), version);
    }

    private static void requirePendingVersion(Context context, String version) {
        String pending = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(PREF_PENDING_VERSION, "");
        if (!version.equals(pending)) throw new IllegalStateException("update_metadata_missing");
    }

    private void enqueuePersistedUpdate(String version) {
        enqueuePersistedUpdate(getContext(), version);
    }

    private static void enqueuePersistedUpdate(Context context, String version) {
        requirePendingVersion(context, version);
        SharedPreferences prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String url = prefs.getString(PREF_PENDING_URL, "");
        long size = prefs.getLong(PREF_PENDING_SIZE, 0);
        String digest = prefs.getString(PREF_PENDING_DIGEST, null);
        String sidecar = prefs.getString(PREF_PENDING_SIDECAR, "");
        final String canonicalUrl;
        final String canonicalSidecar;
        try {
            canonicalUrl = UpdateDownloadPolicy.canonicalGithubReleaseUrl(url).toString();
            if (size <= 0 || size > UpdateDownloadPolicy.MAX_APK_BYTES) {
                throw new IllegalArgumentException("update_size_invalid");
            }
            if (UpdateDownloadPolicy.parseSha256(digest) == null && (sidecar == null || sidecar.isEmpty())) {
                throw new IllegalArgumentException("update_digest_required");
            }
            canonicalSidecar = sidecar == null || sidecar.isEmpty()
                ? null
                : UpdateDownloadPolicy.canonicalGithubReleaseUrl(sidecar).toString();
        } catch (Exception error) {
            throw new IllegalStateException(fixedReason(error, "invalid_update_metadata"));
        }
        boolean preferMirror = shouldPreferMirror(context);
        String sourceMode = configuredSourceMode(context);
        boolean taskWifiOnly = prefs.getBoolean(PREF_PENDING_WIFI_ONLY, false);
        boolean requireUnmetered = requiresUnmeteredNetwork(taskWifiOnly, YachiyoDownloadSettingsPlugin.wifiOnly(context));
        Constraints constraints = new Constraints.Builder()
            .setRequiredNetworkType(requireUnmetered ? NetworkType.UNMETERED : NetworkType.CONNECTED)
            .setRequiresStorageNotLow(true)
            .build();
        Data input = new Data.Builder()
            .putString(YachiyoUpdateWorker.VERSION, version)
            .putString(YachiyoUpdateWorker.URL_KEY, canonicalUrl)
            .putLong(YachiyoUpdateWorker.SIZE, size)
            .putString(YachiyoUpdateWorker.DIGEST, digest)
            .putString(YachiyoUpdateWorker.SIDECAR, canonicalSidecar)
            .putBoolean(YachiyoUpdateWorker.PREFER_MIRROR, preferMirror)
            .putString(YachiyoUpdateWorker.SOURCE_MODE, sourceMode)
            .build();
        OneTimeWorkRequest request = new OneTimeWorkRequest.Builder(YachiyoUpdateWorker.class)
            .setInputData(input)
            .setConstraints(constraints)
            .addTag("yachiyo-update")
            .build();
        // Claim active worker UUID before ExistingWorkPolicy.REPLACE so Android 11 (API 30) superseded
        // workers recognize replacement even when WorkManager stopReason is unavailable.
        DownloadTaskStore.claimActiveWorker(context, "update-" + version, request.getId().toString());
        WorkManager.getInstance(context).enqueueUniqueWork(workName(version), ExistingWorkPolicy.REPLACE, request);
    }

    /** Replaces an active APK worker so the latest global network constraint or mirror setting is applied. */
    public static void reapplyActiveDownloadConstraints(Context context) {
        String version = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(PREF_PENDING_VERSION, "");
        if (version == null || version.isEmpty()) return;
        String status = DownloadTaskStore.status(context, "update-" + version);
        if ("queued".equals(status) || "downloading".equals(status)) enqueuePersistedUpdate(context, version);
    }

    private void clearVerifiedUpdateIfDifferent(String version) {
        try {
            File verified = loadAndVerifyPersistedFile(false);
            if (verified.getName().equals("update-" + version + ".apk")) return;
            if (!verified.delete()) verified.deleteOnExit();
        } catch (Exception ignored) {}
        clearUninstallableVerifiedUpdate();
    }

    private void clearUninstallableVerifiedUpdate() {
        verifiedApkCache = null;
        SharedPreferences prefs = getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String path = prefs.getString(PREF_FILE, null);
        if (path != null) {
            try {
                File root = new File(getContext().getFilesDir(), UPDATE_DIR).getCanonicalFile();
                File apk = new File(path).getCanonicalFile();
                if (root.equals(apk.getParentFile()) && apk.isFile() && !apk.delete()) apk.deleteOnExit();
            } catch (Exception ignored) {}
        }
        String pendingVersion = prefs.getString(PREF_PENDING_VERSION, "");
        SharedPreferences.Editor editor = prefs.edit().remove(PREF_FILE).remove(PREF_DIGEST);
        if (pendingVersion != null && !pendingVersion.isEmpty()) {
            String status = DownloadTaskStore.status(getContext(), "update-" + pendingVersion);
            if ("completed".equals(status)) {
                DownloadTaskStore.remove(getContext(), "update-" + pendingVersion);
                editor.remove(PREF_PENDING_VERSION).remove(PREF_PENDING_URL).remove(PREF_PENDING_SIZE)
                    .remove(PREF_PENDING_DIGEST).remove(PREF_PENDING_SIDECAR).remove(PREF_PENDING_WIFI_ONLY);
            }
        }
        editor.apply();
    }

    @PluginMethod
    public void getInstallPermission(PluginCall call) {
        JSObject result = new JSObject();
        result.put("granted", getContext().getPackageManager().canRequestPackageInstalls());
        call.resolve(result);
    }

    @PluginMethod
    public void openInstallPermissionSettings(PluginCall call) {
        Intent intent = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + getContext().getPackageName()));
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            getContext().startActivity(intent);
            call.resolve();
            return;
        } catch (ActivityNotFoundException | SecurityException ignored) {}
        Intent fallback = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + getContext().getPackageName()));
        fallback.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            getContext().startActivity(fallback);
            call.resolve();
        } catch (ActivityNotFoundException | SecurityException error) {
            call.reject("update_permission_settings_unavailable");
        }
    }

    @PluginMethod
    public void installUpdate(PluginCall call) {
        if (!getContext().getPackageManager().canRequestPackageInstalls()) {
            JSObject result = new JSObject();
            result.put("permissionRequired", true);
            call.resolve(result);
            return;
        }
        if (executor.isShutdown()) {
            call.reject("update_install_failed");
            return;
        }
        try {
            executor.submit(() -> {
                try {
                    // loadAndVerifyPersistedFile(true) forces fresh SHA-256, signing lineage, and versionCode checks.
                    File apk = loadAndVerifyPersistedFile(true);
                    Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", apk);
                    Intent install = new Intent(Intent.ACTION_VIEW);
                    install.setDataAndType(uri, APK_MIME);
                    install.setClipData(ClipData.newRawUri("Yachiyo Claw update", uri));
                    install.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                    for (android.content.pm.ResolveInfo handler : getContext().getPackageManager().queryIntentActivities(install, 0)) {
                        getContext().grantUriPermission(
                            handler.activityInfo.packageName,
                            uri,
                            Intent.FLAG_GRANT_READ_URI_PERMISSION
                        );
                    }
                    // Android PackageManager performs the final package signature and signing-lineage verification.
                    try {
                        android.app.Activity activity = getActivity();
                        if (activity != null) activity.startActivity(install);
                        else getContext().startActivity(install);
                    } catch (ActivityNotFoundException | SecurityException launchError) {
                        call.reject("update_install_failed");
                        return;
                    }
                    JSObject result = new JSObject();
                    result.put("permissionRequired", false);
                    call.resolve(result);
                } catch (Exception error) {
                    call.reject(fixedReason(error, "update_install_failed"));
                }
            });
        } catch (RejectedExecutionException rejected) {
            call.reject("update_install_failed");
        }
    }

    /**
     * Resolves the persisted verified APK, re-checking its SHA-256 and that it lives inside the
     * app-private verified-updates directory. Status polls may hit the {@code (path, size, mtime)}
     * cache; installation ALWAYS passes {@code forceFullVerify = true}.
     */
    private File loadAndVerifyPersistedFile(boolean forceFullVerify) throws Exception {
        SharedPreferences prefs = getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String path = prefs.getString(PREF_FILE, null);
        String expected = UpdateDownloadPolicy.parseSha256(prefs.getString(PREF_DIGEST, null));
        File verifiedRoot = new File(getContext().getFilesDir(), UPDATE_DIR).getCanonicalFile();
        File apk = path == null ? null : new File(path).getCanonicalFile();
        if (apk == null || expected == null || !apk.isFile() || !apk.getParentFile().equals(verifiedRoot)) {
            verifiedApkCache = null;
            throw new IOException("verified_update_missing");
        }
        long size = apk.length();
        long mtime = apk.lastModified();
        long installedVersionCode = resolveInstalledVersionCode(getContext());
        if (!forceFullVerify) {
            VerifiedApkSnapshot cached = verifiedApkCache;
            if (cached != null && cached.matches(apk.getPath(), size, mtime, expected, installedVersionCode)) {
                return apk;
            }
        }
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        try (InputStream input = new BufferedInputStream(new FileInputStream(apk))) {
            byte[] buffer = new byte[64 * 1024];
            int read;
            while ((read = input.read(buffer)) != -1) digest.update(buffer, 0, read);
        }
        if (!MessageDigest.isEqual(hexBytes(expected), digest.digest())) {
            verifiedApkCache = null;
            throw new IOException("update_digest_mismatch");
        }
        // A verified package must still be newer than the app currently installed. This also
        // invalidates a previously downloaded APK immediately after a successful upgrade.
        UpdatePackageVerifier.requireTrusted(getContext(), apk);
        verifiedApkCache = new VerifiedApkSnapshot(apk.getPath(), size, mtime, expected, installedVersionCode);
        return apk;
    }

    private static byte[] hexBytes(String value) {
        byte[] result = new byte[value.length() / 2];
        for (int i = 0; i < result.length; i++) result[i] = (byte) Integer.parseInt(value.substring(i * 2, i * 2 + 2), 16);
        return result;
    }

    private static String fixedReason(Exception error, String fallback) {
        String message = error.getMessage();
        return message != null && message.matches("[a-z0-9_]{3,80}") ? message : fallback;
    }

    @Override
    protected void handleOnDestroy() {
        executor.shutdownNow();
        metadataExecutor.shutdownNow();
        super.handleOnDestroy();
    }
}
