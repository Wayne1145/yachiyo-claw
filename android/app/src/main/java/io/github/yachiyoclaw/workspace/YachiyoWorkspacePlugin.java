package io.github.yachiyoclaw.workspace;

import android.app.Activity;
import android.content.Intent;
import android.content.UriPermission;
import android.net.Uri;
import android.provider.DocumentsContract;
import android.webkit.MimeTypeMap;
import androidx.activity.result.ActivityResult;
import androidx.core.content.FileProvider;
import androidx.documentfile.provider.DocumentFile;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.Deque;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;
import org.json.JSONObject;

@CapacitorPlugin(name = "YachiyoWorkspace")
public final class YachiyoWorkspacePlugin extends Plugin {
    private static final String PREFS = "yachiyo_workspace_v1";
    private static final String ACTIVE_URI = "active_uri";
    private static final String WORKSPACE_URI_PREFIX = "workspace_uri_";
    private static final String PROJECT_URI_PREFIX = "project_uri_";
    private static final String PREVIEW_PREFIX = "preview_";
    private static final String PREVIEW_TS_PREFIX = "preview_ts_";
    static final int MAX_PREVIEW_ENTRIES = 16;
    static final long PREVIEW_TTL_MS = 24L * 60L * 60L * 1000L;
    private static final int MAX_FILES = 20_000;
    private static final long MAX_TOTAL_BYTES = 4L * 1024L * 1024L * 1024L;
    private static final int BUFFER_SIZE = 64 * 1024;
    static final Set<String> SYNC_PRUNED_DIRS = Set.of(
        "node_modules", ".git", ".gradle", "dist", ".next", ".cache",
        "target", "__pycache__", ".venv", "venv", ".idea", ".cxx", ".nuxt", ".svelte-kit", "build"
    );
    private static final Map<String, String> EXTENSION_MIME_TYPES = Map.ofEntries(
        Map.entry("html", "text/html"),
        Map.entry("htm", "text/html"),
        Map.entry("css", "text/css"),
        Map.entry("scss", "text/x-scss"),
        Map.entry("js", "text/javascript"),
        Map.entry("mjs", "text/javascript"),
        Map.entry("cjs", "text/javascript"),
        Map.entry("jsx", "text/jsx"),
        Map.entry("ts", "text/typescript"),
        Map.entry("tsx", "text/tsx"),
        Map.entry("json", "application/json"),
        Map.entry("webmanifest", "application/manifest+json"),
        Map.entry("xml", "application/xml"),
        Map.entry("svg", "image/svg+xml"),
        Map.entry("md", "text/markdown"),
        Map.entry("txt", "text/plain"),
        Map.entry("py", "text/x-python"),
        Map.entry("kt", "text/x-kotlin"),
        Map.entry("kts", "text/x-kotlin"),
        Map.entry("java", "text/x-java-source"),
        Map.entry("gradle", "text/x-gradle"),
        Map.entry("sh", "text/x-shellscript"),
        Map.entry("bash", "text/x-shellscript"),
        Map.entry("yml", "text/yaml"),
        Map.entry("yaml", "text/yaml"),
        Map.entry("toml", "application/toml"),
        Map.entry("csv", "text/csv"),
        Map.entry("sql", "application/sql"),
        Map.entry("c", "text/x-c"),
        Map.entry("h", "text/x-c"),
        Map.entry("cpp", "text/x-c++src"),
        Map.entry("hpp", "text/x-c++hdr"),
        Map.entry("rs", "text/x-rust"),
        Map.entry("go", "text/x-go"),
        Map.entry("png", "image/png"),
        Map.entry("jpg", "image/jpeg"),
        Map.entry("jpeg", "image/jpeg"),
        Map.entry("gif", "image/gif"),
        Map.entry("webp", "image/webp"),
        Map.entry("ico", "image/x-icon"),
        Map.entry("bmp", "image/bmp"),
        Map.entry("avif", "image/avif"),
        Map.entry("pdf", "application/pdf"),
        Map.entry("zip", "application/zip"),
        Map.entry("wasm", "application/wasm"),
        Map.entry("apk", "application/vnd.android.package-archive"),
        Map.entry("woff", "font/woff"),
        Map.entry("woff2", "font/woff2"),
        Map.entry("ttf", "font/ttf"),
        Map.entry("otf", "font/otf"),
        Map.entry("mp3", "audio/mpeg"),
        Map.entry("wav", "audio/wav"),
        Map.entry("ogg", "audio/ogg"),
        Map.entry("mp4", "video/mp4"),
        Map.entry("webm", "video/webm")
    );
    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final ExecutorService probeExecutor = createBoundedProbeExecutor();
    private BackgroundBrowser backgroundBrowser;

    private static ExecutorService createBoundedProbeExecutor() {
        ThreadPoolExecutor pool = new ThreadPoolExecutor(
            1,
            4,
            30L,
            TimeUnit.SECONDS,
            new LinkedBlockingQueue<>(64)
        );
        pool.allowCoreThreadTimeOut(true);
        return pool;
    }

    @Override public void load() {
        backgroundBrowser = new BackgroundBrowser(getContext());
        prunePreviewPreferences(System.currentTimeMillis(), MAX_PREVIEW_ENTRIES);
    }

    @PluginMethod
    public void pickExternalWorkspace(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION |
            Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION | Intent.FLAG_GRANT_PREFIX_URI_PERMISSION);
        String previous = preferences().getString(ACTIVE_URI, null);
        if (previous != null) intent.putExtra(DocumentsContract.EXTRA_INITIAL_URI, Uri.parse(previous));
        startActivityForResult(call, intent, "workspacePicked");
    }

    @ActivityCallback
    private void workspacePicked(PluginCall call, ActivityResult result) {
        Intent data = result.getData();
        if (result.getResultCode() != Activity.RESULT_OK || data == null || data.getData() == null) {
            call.resolve(new JSObject().put("canceled", true));
            return;
        }
        Uri uri = data.getData();
        try {
            int flags = data.getFlags() & (Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
            if (flags == 0) throw new SecurityException("workspace_grant_missing");
            getContext().getContentResolver().takePersistableUriPermission(uri, flags);
            android.content.SharedPreferences.Editor editor = preferences().edit()
                .putString(ACTIVE_URI, uri.toString())
                .putString(WORKSPACE_URI_PREFIX + workspaceHash(uri.toString()), uri.toString());
            String projectId = call.getString("projectId", null);
            if (projectId != null && !projectId.trim().isEmpty()) {
                editor.putString(PROJECT_URI_PREFIX + projectId.trim(), uri.toString());
            }
            editor.apply();
            call.resolve(describe(uri).put("canceled", false));
        } catch (RuntimeException | IOException error) {
            call.reject(safeError(error, "workspace_grant_failed"));
        }
    }

    @PluginMethod
    public void getExternalWorkspace(PluginCall call) {
        Uri uri = resolveRequestedUri(call);
        if (uri == null) {
            call.resolve(new JSObject().put("available", false));
            return;
        }
        try {
            call.resolve(describe(uri).put("available", true));
        } catch (IOException error) {
            call.resolve(new JSObject().put("available", false).put("error", safeError(error, "workspace_unavailable")));
        }
    }

    @PluginMethod
    public void syncFromExternal(PluginCall call) {
        Uri uri = requireTargetUri(call);
        if (uri == null) return;
        executor.execute(() -> {
            try {
                File destination = workspaceFor(uri.toString());
                if (!destination.isDirectory() && !destination.mkdirs()) throw new IOException("workspace_internal_unavailable");
                Set<String> syncedPaths = new HashSet<>();
                CopyStats stats = copyFromTree(DocumentFile.fromTreeUri(getContext(), uri), destination, syncedPaths);
                writeSyncManifest(syncManifestFor(uri.toString()), syncedPaths);
                call.resolve(stats.toJs().put("success", true).put("workspaceKey", uri.toString()));
            } catch (Exception error) {
                call.resolve(new JSObject().put("success", false).put("error", safeError(error, "workspace_sync_in_failed")));
            }
        });
    }

    @PluginMethod
    public void syncToExternal(PluginCall call) {
        Uri uri = requireTargetUri(call);
        if (uri == null) return;
        executor.execute(() -> {
            try {
                File source = workspaceFor(uri.toString());
                if (!source.isDirectory()) throw new IOException("workspace_internal_unavailable");
                DocumentFile tree = DocumentFile.fromTreeUri(getContext(), uri);
                if (tree == null || !tree.canWrite()) throw new IOException("workspace_external_not_writable");
                File manifestFile = syncManifestFor(uri.toString());
                Set<String> previouslySynced = readSyncManifest(manifestFile);
                Set<String> nextSynced = new HashSet<>();
                CopyStats stats = copyToTree(source, tree, previouslySynced, nextSynced);
                writeSyncManifest(manifestFile, nextSynced);
                call.resolve(stats.toJs().put("success", true));
            } catch (Exception error) {
                call.resolve(new JSObject().put("success", false).put("error", safeError(error, "workspace_sync_out_failed")));
            }
        });
    }

    @PluginMethod
    public void exportZip(PluginCall call) {
        String requestedName = call.getString("name", "yachiyo-project.zip");
        Uri uri = requireTargetUri(call);
        if (uri == null) return;
        executor.execute(() -> {
            try {
                String name = sanitizeZipName(requestedName);
                File directory = new File(getContext().getCacheDir(), "workspace-exports");
                if (!directory.isDirectory() && !directory.mkdirs()) throw new IOException("workspace_export_unavailable");
                File zip = new File(directory, UUID.randomUUID() + "-" + name);
                createZip(workspaceFor(uri.toString()), zip);
                Uri contentUri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", zip);
                JSObject response = new JSObject().put("success", true).put("uri", contentUri.toString()).put("name", name).put("bytes", zip.length());
                if (call.getBoolean("share", false)) {
                    Intent share = new Intent(Intent.ACTION_SEND)
                        .setType("application/zip")
                        .putExtra(Intent.EXTRA_STREAM, contentUri)
                        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                    getActivity().startActivity(Intent.createChooser(share, "导出项目"));
                    response.put("shared", true);
                }
                call.resolve(response);
            } catch (Exception error) {
                call.resolve(new JSObject().put("success", false).put("error", safeError(error, "workspace_export_failed")));
            }
        });
    }

    @PluginMethod
    public void findAvailablePort(PluginCall call) {
        try {
            probeExecutor.execute(() -> {
                try (ServerSocket socket = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))) {
                    socket.setReuseAddress(true);
                    int port = socket.getLocalPort();
                    call.resolve(new JSObject().put("success", true).put("port", port));
                } catch (IOException error) {
                    call.resolve(new JSObject().put("success", false).put("error", safeError(error, "preview_port_unavailable")));
                }
            });
        } catch (RejectedExecutionException rejected) {
            call.resolve(new JSObject().put("success", false).put("error", "preview_probe_busy"));
        }
    }

    @PluginMethod
    public void waitForPreviewReady(PluginCall call) {
        int port = call.getInt("port", 0);
        String path = call.getString("path", "/");
        int timeoutMs = Math.max(1_000, Math.min(call.getInt("timeoutMs", 15_000), 45_000));
        if (port < 1 || port > 65_535 || path == null || !path.startsWith("/") || path.contains("\\") || path.contains("\0")) {
            call.resolve(new JSObject().put("ready", false).put("error", "preview_address_invalid"));
            return;
        }
        try {
            probeExecutor.execute(() -> {
                long deadline = System.currentTimeMillis() + timeoutMs;
                while (System.currentTimeMillis() < deadline) {
                    if (probeLocalPreview(port, path)) {
                        call.resolve(new JSObject().put("ready", true).put("port", port));
                        return;
                    }
                    try {
                        Thread.sleep(200);
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                        call.resolve(new JSObject().put("ready", false).put("error", "preview_interrupted"));
                        return;
                    }
                }
                call.resolve(new JSObject().put("ready", false).put("error", "preview_timeout"));
            });
        } catch (RejectedExecutionException rejected) {
            call.resolve(new JSObject().put("ready", false).put("error", "preview_probe_busy"));
        }
    }

    private static boolean probeLocalPreview(int port, String path) {
        try (Socket socket = new Socket()) {
            socket.connect(new InetSocketAddress("127.0.0.1", port), 350);
        } catch (IOException notListening) {
            return false;
        }
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) new URL("http://127.0.0.1:" + port + path).openConnection();
            connection.setRequestMethod("GET");
            connection.setConnectTimeout(400);
            connection.setReadTimeout(600);
            connection.setInstanceFollowRedirects(false);
            int status = connection.getResponseCode();
            return status >= 100 && status < 600;
        } catch (IOException ignored) {
            // Port accepted TCP; treat transient HTTP startup as not ready yet.
            return false;
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    @PluginMethod
    public void registerPreview(PluginCall call) {
        int port = call.getInt("port", 0);
        String path = call.getString("path", "/");
        if (port < 1 || port > 65_535 || path == null || !path.startsWith("/") || path.contains("\\") || path.contains("\0")) {
            call.reject("preview_address_invalid");
            return;
        }
        long nowMs = System.currentTimeMillis();
        String id = UUID.randomUUID().toString();
        String url = "http://127.0.0.1:" + port + path;
        android.content.SharedPreferences prefs = preferences();
        android.content.SharedPreferences.Editor editor = prefs.edit();
        collectExpiredPreviewRemovals(prefs, editor, nowMs, Math.max(0, MAX_PREVIEW_ENTRIES - 1));
        editor.putString(PREVIEW_PREFIX + id, url);
        editor.putLong(PREVIEW_TS_PREFIX + id, nowMs);
        editor.apply();
        call.resolve(new JSObject().put("success", true).put("id", id).put("url", url));
    }

    @PluginMethod
    public void openPreview(PluginCall call) {
        String id = call.getString("id", "");
        String url = preferences().getString(PREVIEW_PREFIX + id, null);
        if (!BrowserNavigationPolicy.isAllowed(url, true)) {
            call.reject("preview_not_found");
            return;
        }
        launchWebView(url, true);
        call.resolve(new JSObject().put("success", true).put("url", url));
    }

    private void prunePreviewPreferences(long nowMs, int maxRetained) {
        android.content.SharedPreferences prefs = preferences();
        android.content.SharedPreferences.Editor editor = prefs.edit();
        if (collectExpiredPreviewRemovals(prefs, editor, nowMs, maxRetained)) {
            editor.apply();
        }
    }

    private static boolean collectExpiredPreviewRemovals(
        android.content.SharedPreferences prefs,
        android.content.SharedPreferences.Editor editor,
        long nowMs,
        int maxRetained
    ) {
        Map<String, ?> all = prefs.getAll();
        if (all == null || all.isEmpty()) return false;
        boolean modified = false;
        List<Map.Entry<String, Long>> activeEntries = new ArrayList<>();
        Set<String> knownPreviewIds = new HashSet<>();
        for (String key : all.keySet()) {
            if (!key.startsWith(PREVIEW_PREFIX) || key.startsWith(PREVIEW_TS_PREFIX)) continue;
            String id = key.substring(PREVIEW_PREFIX.length());
            knownPreviewIds.add(id);
            Object rawTs = all.get(PREVIEW_TS_PREFIX + id);
            long ts = rawTs instanceof Number ? ((Number) rawTs).longValue() : 0L;
            if (ts <= 0L || (nowMs - ts) > PREVIEW_TTL_MS) {
                editor.remove(key);
                editor.remove(PREVIEW_TS_PREFIX + id);
                modified = true;
            } else {
                activeEntries.add(Map.entry(id, ts));
            }
        }
        for (String key : all.keySet()) {
            if (key.startsWith(PREVIEW_TS_PREFIX)) {
                String id = key.substring(PREVIEW_TS_PREFIX.length());
                if (!knownPreviewIds.contains(id)) {
                    editor.remove(key);
                    modified = true;
                }
            }
        }
        if (activeEntries.size() > maxRetained) {
            activeEntries.sort(Comparator.comparingLong(Map.Entry::getValue));
            int toDrop = activeEntries.size() - maxRetained;
            for (int index = 0; index < toDrop; index++) {
                String staleId = activeEntries.get(index).getKey();
                editor.remove(PREVIEW_PREFIX + staleId);
                editor.remove(PREVIEW_TS_PREFIX + staleId);
                modified = true;
            }
        }
        return modified;
    }

    @PluginMethod
    public void browserNavigate(PluginCall call) {
        String url = call.getString("url", "");
        if (!BrowserNavigationPolicy.isAllowed(url, false)) {
            call.resolve(new JSObject().put("success", false).put("error", "browser_url_not_allowed"));
            return;
        }
        backgroundBrowser.load(url, (value, error) -> {
            if (error != null) call.resolve(new JSObject().put("success", false).put("error", error));
            else call.resolve(new JSObject().put("success", true).put("url", url));
        });
    }

    @PluginMethod
    public void browserClick(PluginCall call) {
        String ref = call.getString("ref");
        String selector = call.getString("selector", "");
        evaluate(call, ControlledBrowserScripts.click(ref, selector), "browser_unavailable");
    }

    @PluginMethod
    public void browserType(PluginCall call) {
        String ref = call.getString("ref");
        String selector = call.getString("selector", "");
        String text = call.getString("text", "");
        evaluate(call, ControlledBrowserScripts.type(ref, selector, text), "browser_unavailable");
    }

    @PluginMethod
    public void browserSnapshot(PluginCall call) {
        evaluate(call, ControlledBrowserScripts.snapshotExpression(), "browser_unavailable");
    }

    @PluginMethod
    public void browserAction(PluginCall call) {
        String action = call.getString("action", "");
        String ref = call.getString("ref");
        String selector = call.getString("selector");
        String value = call.getString("value", "");
        if ("scroll".equals(action)) {
            evaluateWithSnapshot(call, ControlledBrowserScripts.scroll(ref, call.getString("direction", "down"), call.getInt("amount", 700)));
        } else if ("select".equals(action)) {
            evaluateWithSnapshot(call, ControlledBrowserScripts.select(ref, selector, value));
        } else if ("wait".equals(action)) {
            if (!backgroundBrowser.waitFor(ControlledBrowserScripts.waitCondition(ref, selector, value), call.getInt("timeoutMs", 8_000), (result, error) -> {
                if (error != null) call.resolve(new JSObject().put("success", false).put("error", error).put("value", result));
                else evaluate(call, ControlledBrowserScripts.snapshotExpression(), "browser_unavailable");
            })) call.resolve(new JSObject().put("success", false).put("error", "browser_unavailable"));
        } else if ("back".equals(action) || "forward".equals(action) || "reload".equals(action)) {
            if (!backgroundBrowser.history(action, (result, error) -> {
                if (error != null) call.resolve(new JSObject().put("success", false).put("error", error));
                else evaluate(call, ControlledBrowserScripts.snapshotExpression(), "browser_unavailable");
            })) call.resolve(new JSObject().put("success", false).put("error", "browser_unavailable"));
        } else call.resolve(new JSObject().put("success", false).put("error", "browser_action_invalid"));
    }

    private void evaluateWithSnapshot(PluginCall call, String actionScript) {
        if (!backgroundBrowser.evaluate(actionScript, (value, error) -> {
            if (error != null) call.resolve(new JSObject().put("success", false).put("error", error));
            else evaluate(call, ControlledBrowserScripts.snapshotExpression(), "browser_unavailable");
        })) call.resolve(new JSObject().put("success", false).put("error", "browser_unavailable"));
    }

    @PluginMethod
    public void browserScreenshot(PluginCall call) {
        if (!backgroundBrowser.screenshot((value, error) -> {
            if (error != null) call.resolve(new JSObject().put("success", false).put("error", error));
            else call.resolve(new JSObject().put("success", true).put("mimeType", "image/jpeg").put("base64", value));
        })) call.resolve(new JSObject().put("success", false).put("error", "browser_unavailable"));
    }

    private void evaluate(PluginCall call, String script, String unavailable) {
        if (!backgroundBrowser.evaluate(script, (value, error) -> {
            if (error != null) call.resolve(new JSObject().put("success", false).put("error", error));
            else call.resolve(new JSObject().put("success", true).put("value", value));
        })) call.resolve(new JSObject().put("success", false).put("error", unavailable));
    }

    private void launchWebView(String url, boolean previewOnly) {
        Intent intent = new Intent(getContext(), ControlledWebViewActivity.class)
            .putExtra(ControlledWebViewActivity.EXTRA_URL, url)
            .putExtra(ControlledWebViewActivity.EXTRA_PREVIEW_ONLY, previewOnly)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        getContext().startActivity(intent);
    }

    private android.content.SharedPreferences preferences() {
        return getContext().getSharedPreferences(PREFS, android.content.Context.MODE_PRIVATE);
    }

    private Uri resolveRequestedUri(PluginCall call) {
        String requestedKey = call.getString("workspaceKey", null);
        if (requestedKey != null && !requestedKey.trim().isEmpty()) {
            String key = requestedKey.trim();
            try {
                String stored = preferences().getString(WORKSPACE_URI_PREFIX + workspaceHash(key), null);
                if (stored != null) return Uri.parse(stored);
            } catch (IOException ignored) {
                // Fall through to persisted permission check.
            }
            if (key.startsWith("content://")) {
                Uri candidate = Uri.parse(key);
                if (hasPersistedPermission(candidate)) return candidate;
            }
            return null;
        }
        String projectId = call.getString("projectId", null);
        if (projectId != null && !projectId.trim().isEmpty()) {
            String stored = preferences().getString(PROJECT_URI_PREFIX + projectId.trim(), null);
            return stored == null ? null : Uri.parse(stored);
        }
        String value = preferences().getString(ACTIVE_URI, null);
        return value == null ? null : Uri.parse(value);
    }

    private boolean hasPersistedPermission(Uri target) {
        if (getContext() == null || getContext().getContentResolver() == null) return false;
        for (UriPermission permission : getContext().getContentResolver().getPersistedUriPermissions()) {
            if (target.equals(permission.getUri()) && (permission.isReadPermission() || permission.isWritePermission())) {
                return true;
            }
        }
        return false;
    }

    private Uri requireTargetUri(PluginCall call) {
        String requestedKey = call.getString("workspaceKey", null);
        String projectId = call.getString("projectId", null);
        boolean explicitTarget = (requestedKey != null && !requestedKey.trim().isEmpty())
            || (projectId != null && !projectId.trim().isEmpty());
        Uri uri = resolveRequestedUri(call);
        if (uri == null) {
            call.reject(explicitTarget ? "workspace_grant_mismatch" : "workspace_not_selected");
            return null;
        }
        return uri;
    }

    static String workspaceHash(String key) throws IOException {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(key.getBytes(StandardCharsets.UTF_8));
            StringBuilder id = new StringBuilder();
            for (int index = 0; index < 8; index++) id.append(String.format("%02x", digest[index]));
            return id.toString();
        } catch (java.security.GeneralSecurityException impossible) {
            throw new IOException("workspace_hash_unavailable", impossible);
        }
    }

    private JSObject describe(Uri uri) throws IOException {
        DocumentFile tree = DocumentFile.fromTreeUri(getContext(), uri);
        if (tree == null || !tree.exists()) throw new IOException("workspace_unavailable");
        return new JSObject()
            .put("uri", uri.toString())
            .put("workspaceKey", uri.toString())
            .put("displayName", tree.getName() == null ? "外部工作区" : tree.getName())
            .put("internalPath", workspaceFor(uri.toString()).getAbsolutePath())
            .put("canRead", tree.canRead())
            .put("canWrite", tree.canWrite());
    }

    private File workspaceFor(String key) throws IOException {
        return new File(getContext().getFilesDir(), "linux-sandbox/workspaces/" + workspaceHash(key));
    }

    private File syncManifestFor(String key) throws IOException {
        return new File(getContext().getFilesDir(), "linux-sandbox/workspaces/" + workspaceHash(key) + ".saf-manifest");
    }

    static Set<String> readSyncManifest(File manifestFile) {
        Set<String> tracked = new HashSet<>();
        if (manifestFile == null || !manifestFile.isFile()) return tracked;
        try {
            for (String line : Files.readAllLines(manifestFile.toPath(), StandardCharsets.UTF_8)) {
                String trimmed = line.trim();
                if (!trimmed.isEmpty()) tracked.add(trimmed);
            }
        } catch (IOException ignored) {
            // Fall back to conservative no-delete mode if manifest is unreadable.
        }
        return tracked;
    }

    static void writeSyncManifest(File manifestFile, Set<String> syncedPaths) {
        if (manifestFile == null) return;
        File parent = manifestFile.getParentFile();
        if (parent != null && !parent.isDirectory() && !parent.mkdirs()) return;
        List<String> sorted = new ArrayList<>(syncedPaths);
        sorted.sort(String::compareTo);
        StringBuilder out = new StringBuilder();
        for (String rel : sorted) out.append(rel).append('\n');
        File temp = new File(parent, "." + manifestFile.getName() + "." + UUID.randomUUID() + ".tmp");
        try {
            Files.write(temp.toPath(), out.toString().getBytes(StandardCharsets.UTF_8));
            Files.move(temp.toPath(), manifestFile.toPath(), StandardCopyOption.REPLACE_EXISTING);
        } catch (IOException ignored) {
            try { Files.deleteIfExists(temp.toPath()); } catch (IOException ignoredCleanup) {}
        }
    }

    private CopyStats copyFromTree(DocumentFile root, File destination, Set<String> syncedPaths) throws IOException {
        if (root == null || !root.isDirectory() || !root.canRead()) throw new IOException("workspace_external_not_readable");
        CopyStats stats = new CopyStats();
        copyFromTreeRecursive(root, destination, "", stats, syncedPaths);
        return stats;
    }

    /** Removes stale mirrored entries deleted externally so subsequent syncToExternal never resurrects them. */
    static void pruneMirrorEntries(File destination, Set<String> presentNames) {
        File[] localEntries = destination.listFiles();
        if (localEntries == null) return;
        for (File local : localEntries) {
            String name = local.getName();
            if (presentNames.contains(name) || name.endsWith(".yachiyo.tmp")) continue;
            if (local.isDirectory() && SYNC_PRUNED_DIRS.contains(name)) continue;
            deleteLocalTree(local);
        }
    }

    private static void deleteLocalTree(File node) {
        if (node == null || !node.exists()) return;
        if (!Files.isSymbolicLink(node.toPath()) && node.isDirectory()) {
            File[] children = node.listFiles();
            if (children != null) {
                for (File child : children) deleteLocalTree(child);
            }
        }
        try {
            Files.deleteIfExists(node.toPath());
        } catch (IOException ignored) {
            // Best-effort cleanup of stale mirror entry.
        }
    }

    private void copyFromTreeRecursive(
        DocumentFile source,
        File destination,
        String relPrefix,
        CopyStats stats,
        Set<String> syncedPaths
    ) throws IOException {
        if (!destination.isDirectory() && !destination.mkdirs()) throw new IOException("workspace_directory_create_failed");
        Set<String> presentNames = new HashSet<>();
        for (DocumentFile child : source.listFiles()) {
            String name = child.getName();
            int nameClass = classifySafEntryName(name);
            if (nameClass < 0) throw new IOException("workspace_entry_invalid");
            if (nameClass == 0) {
                stats.skipped += 1;
                continue;
            }
            if (child.isDirectory() && SYNC_PRUNED_DIRS.contains(name)) continue;
            presentNames.add(name);
            String relPath = relPrefix.isEmpty() ? name : relPrefix + "/" + name;
            File target = WorkspacePathPolicy.resolve(destination, name);
            stats.reserve(child.isFile() ? Math.max(0, child.length()) : 0);
            if (child.isDirectory()) {
                WorkspacePathPolicy.resolve(destination, name);
                syncedPaths.add(relPath);
                copyFromTreeRecursive(child, target, relPath, stats, syncedPaths);
            }
            else if (child.isFile()) {
                // Revalidate immediately before opening because the sandbox may be alive concurrently.
                target = WorkspacePathPolicy.resolve(destination, name);
                File parent = target.getParentFile();
                if (parent == null || Files.isSymbolicLink(parent.toPath()) || Files.isSymbolicLink(target.toPath())) {
                    throw new IOException("workspace_symlink_not_allowed");
                }
                InputStream rawInput = getContext().getContentResolver().openInputStream(child.getUri());
                if (rawInput == null) throw new IOException("workspace_file_open_failed");
                try (InputStream input = new BufferedInputStream(rawInput);
                     OutputStream output = new BufferedOutputStream(new FileOutputStream(target))) {
                    copy(input, output, stats);
                }
                syncedPaths.add(relPath);
            }
        }
        pruneMirrorEntries(destination, presentNames);
    }

    private CopyStats copyToTree(
        File source,
        DocumentFile destination,
        Set<String> previouslySynced,
        Set<String> nextSynced
    ) throws IOException {
        CopyStats stats = new CopyStats();
        copyToTreeRecursive(source, destination, "", stats, previouslySynced, nextSynced);
        return stats;
    }

    /**
     * Deletes only tracked files inside a removed directory and removes the directory itself only when empty,
     * ensuring untracked/hidden/pruned external files are never collateral damage.
     */
    interface SyncDeleteNode {
        String name();
        boolean isDirectory();
        List<SyncDeleteNode> children();
        boolean delete();
    }

    static boolean deleteTrackedSubtree(SyncDeleteNode node, String relPath, Set<String> previouslySynced) {
        if (node == null) return false;
        String name = node.name();
        if (!isSafeName(name)) return false;
        if (node.isDirectory()) {
            if (SYNC_PRUNED_DIRS.contains(name)) return false;
            boolean hasRemaining = false;
            for (SyncDeleteNode child : node.children()) {
                String childName = child.name();
                if (!isSafeName(childName)) {
                    hasRemaining = true;
                    continue;
                }
                String childRel = relPath + "/" + childName;
                if (child.isDirectory()) {
                    if (SYNC_PRUNED_DIRS.contains(childName) || !deleteTrackedSubtree(child, childRel, previouslySynced)) {
                        hasRemaining = true;
                    }
                } else if (previouslySynced.contains(childRel)) {
                    if (!child.delete()) hasRemaining = true;
                } else {
                    hasRemaining = true;
                }
            }
            if (!hasRemaining && previouslySynced.contains(relPath) && node.children().isEmpty()) {
                return node.delete();
            }
            return false;
        }
        if (previouslySynced.contains(relPath)) {
            return node.delete();
        }
        return false;
    }

    private static SyncDeleteNode asSyncDeleteNode(DocumentFile doc) {
        return new SyncDeleteNode() {
            @Override public String name() { return doc.getName(); }
            @Override public boolean isDirectory() { return doc.isDirectory(); }
            @Override public List<SyncDeleteNode> children() {
                DocumentFile[] raw = doc.listFiles();
                List<SyncDeleteNode> result = new ArrayList<>(raw.length);
                for (DocumentFile item : raw) result.add(asSyncDeleteNode(item));
                return result;
            }
            @Override public boolean delete() { return doc.delete(); }
        };
    }

    private void copyToTreeRecursive(
        File source,
        DocumentFile destination,
        String relPrefix,
        CopyStats stats,
        Set<String> previouslySynced,
        Set<String> nextSynced
    ) throws IOException {
        File[] entries = source.listFiles();
        if (entries == null) return;
        Map<String, List<DocumentFile>> existing = new HashMap<>();
        for (DocumentFile doc : destination.listFiles()) {
            String docName = doc.getName();
            if (docName != null && !docName.isEmpty()) {
                existing.computeIfAbsent(docName, unused -> new ArrayList<>()).add(doc);
            }
        }
        Set<String> presentNames = new HashSet<>();
        for (File child : entries) {
            String name = child.getName();
            if (Files.isSymbolicLink(child.toPath()) || !isSafeName(name) || name.endsWith(".yachiyo.tmp")) {
                stats.skipped += 1;
                continue;
            }
            if (child.isDirectory() && SYNC_PRUNED_DIRS.contains(name)) continue;
            String relPath = relPrefix.isEmpty() ? name : relPrefix + "/" + name;
            presentNames.add(name);
            stats.reserve(child.isFile() ? child.length() : 0);
            List<DocumentFile> matches = existing.get(name);
            if (child.isDirectory()) {
                DocumentFile next = matches != null && !matches.isEmpty() ? matches.get(0) : null;
                if (next != null && !next.isDirectory()) throw new IOException("workspace_destination_conflict");
                if (next == null) next = destination.createDirectory(name);
                if (next == null) throw new IOException("workspace_directory_create_failed");
                nextSynced.add(relPath);
                copyToTreeRecursive(child, next, relPath, stats, previouslySynced, nextSynced);
            } else if (child.isFile()) {
                DocumentFile target = matches != null && !matches.isEmpty() ? matches.get(0) : null;
                if (target != null && !target.isFile()) throw new IOException("workspace_destination_conflict");
                boolean createdNew = false;
                if (target == null) {
                    target = destination.createFile(mimeTypeForFileName(name), name);
                    createdNew = target != null;
                }
                if (target == null) throw new IOException("workspace_file_create_failed");
                try {
                    OutputStream rawOutput = getContext().getContentResolver().openOutputStream(target.getUri(), "wt");
                    if (rawOutput == null) throw new IOException("workspace_file_open_failed");
                    try (InputStream input = new BufferedInputStream(new FileInputStream(child));
                         OutputStream output = new BufferedOutputStream(rawOutput)) {
                        copy(input, output, stats);
                    }
                } catch (IOException | RuntimeException writeError) {
                    // Roll back newly created 0-byte SAF placeholder on write failure.
                    if (createdNew) {
                        try {
                            target.delete();
                        } catch (RuntimeException ignoredCleanup) {
                            // Best-effort cleanup of failed SAF placeholder.
                        }
                    }
                    throw writeError;
                }
                // Clean up stale duplicate same-name SAF file copies if present.
                if (matches != null && matches.size() > 1) {
                    for (int idx = 1; idx < matches.size(); idx += 1) {
                        DocumentFile duplicate = matches.get(idx);
                        if (duplicate.isFile()) {
                            try {
                                duplicate.delete();
                            } catch (RuntimeException ignoredDup) {
                                // Best-effort cleanup of duplicate SAF copy.
                            }
                        }
                    }
                }
                nextSynced.add(relPath);
            }
        }
        // Only remove external entries tracked in previouslySynced; for removed directories,
        // recurse and delete tracked files first so untracked/hidden/pruned external files survive.
        for (Map.Entry<String, List<DocumentFile>> entry : existing.entrySet()) {
            String existingName = entry.getKey();
            if (presentNames.contains(existingName) || !isSafeName(existingName)) continue;
            String relPath = relPrefix.isEmpty() ? existingName : relPrefix + "/" + existingName;
            if (!previouslySynced.contains(relPath)) continue;
            for (DocumentFile doc : entry.getValue()) {
                if (doc.isDirectory() && SYNC_PRUNED_DIRS.contains(existingName)) continue;
                deleteTrackedSubtree(asSyncDeleteNode(doc), relPath, previouslySynced);
            }
        }
    }

    static String mimeTypeForFileName(String fileName) {
        if (fileName == null || fileName.isEmpty()) return "application/x-unknown";
        int dot = fileName.lastIndexOf('.');
        if (dot > 0 && dot < fileName.length() - 1) {
            String ext = fileName.substring(dot + 1).toLowerCase(Locale.ROOT);
            MimeTypeMap map = MimeTypeMap.getSingleton();
            if (map != null) {
                String systemMime = map.getMimeTypeFromExtension(ext);
                if (systemMime != null && !systemMime.isEmpty() && !"application/octet-stream".equals(systemMime)) {
                    return systemMime;
                }
            }
            String mapped = EXTENSION_MIME_TYPES.get(ext);
            if (mapped != null) return mapped;
        }
        // Use an unregistered subtype rather than application/octet-stream so OEM SAF providers never append ".bin".
        return "application/x-unknown";
    }

    private static void createZip(File source, File outputFile) throws IOException {
        if (!source.isDirectory()) throw new IOException("workspace_internal_unavailable");
        int files = 0;
        long bytes = 0;
        try (ZipOutputStream zip = new ZipOutputStream(new BufferedOutputStream(new FileOutputStream(outputFile)))) {
            Deque<File> queue = new ArrayDeque<>();
            queue.add(source);
            String root = source.getCanonicalPath() + File.separator;
            while (!queue.isEmpty()) {
                File current = queue.removeFirst();
                File[] children = current.listFiles();
                if (children == null) continue;
                for (File child : children) {
                    if (Files.isSymbolicLink(child.toPath())) continue;
                    if (child.isDirectory() && SYNC_PRUNED_DIRS.contains(child.getName())) continue;
                    String canonical = child.getCanonicalPath();
                    if (!canonical.startsWith(root)) throw new IOException("workspace_path_traversal");
                    String relative = canonical.substring(root.length()).replace(File.separatorChar, '/');
                    if (child.isDirectory()) queue.addLast(child);
                    else if (child.isFile()) {
                        files += 1;
                        bytes += child.length();
                        if (files > MAX_FILES || bytes > MAX_TOTAL_BYTES) throw new IOException("workspace_export_limit_exceeded");
                        zip.putNextEntry(new ZipEntry(relative));
                        try (InputStream input = new BufferedInputStream(new FileInputStream(child))) { copyRaw(input, zip); }
                        zip.closeEntry();
                    }
                }
            }
        }
    }

    private static void copy(InputStream input, OutputStream output, CopyStats stats) throws IOException {
        byte[] buffer = new byte[BUFFER_SIZE];
        int read;
        while ((read = input.read(buffer)) >= 0) {
            output.write(buffer, 0, read);
            stats.transferred += read;
            if (stats.transferred > MAX_TOTAL_BYTES) throw new IOException("workspace_size_limit_exceeded");
        }
    }

    private static void copyRaw(InputStream input, OutputStream output) throws IOException {
        byte[] buffer = new byte[BUFFER_SIZE];
        int read;
        while ((read = input.read(buffer)) >= 0) output.write(buffer, 0, read);
    }

    /**
     * Classifies an incoming SAF child name:
     * -1 = path traversal / NUL injection (abort import),
     *  0 = null/empty/dot corrupt metadata entry (skip and count),
     *  1 = valid relative entry name.
     */
    static int classifySafEntryName(String name) {
        if (name == null || name.isEmpty() || ".".equals(name)) return 0;
        if ("..".equals(name) || name.indexOf('/') >= 0 || name.indexOf('\\') >= 0 || name.indexOf('\0') >= 0) {
            return -1;
        }
        return 1;
    }

    private static boolean isSafeName(String name) {
        return classifySafEntryName(name) > 0;
    }

    private static String sanitizeZipName(String value) {
        String name = value == null ? "yachiyo-project.zip" : value.replaceAll("[^A-Za-z0-9._-]", "_");
        if (name.isEmpty()) name = "yachiyo-project.zip";
        if (!name.toLowerCase(java.util.Locale.ROOT).endsWith(".zip")) name += ".zip";
        return name.length() > 96 ? name.substring(name.length() - 96) : name;
    }

    private static String safeError(Exception error, String fallback) {
        String message = error.getMessage();
        return message != null && message.matches("[A-Za-z0-9._-]{1,120}") ? message : fallback;
    }

    @Override protected void handleOnDestroy() {
        if (backgroundBrowser != null) backgroundBrowser.close();
        executor.shutdownNow();
        probeExecutor.shutdownNow();
        super.handleOnDestroy();
    }

    private static final class CopyStats {
        int files;
        int skipped;
        long expected;
        long transferred;

        void reserve(long bytes) throws IOException {
            files += 1;
            expected += bytes;
            if (files > MAX_FILES || expected > MAX_TOTAL_BYTES) throw new IOException("workspace_size_limit_exceeded");
        }

        JSObject toJs() {
            return new JSObject().put("files", files).put("bytes", transferred).put("skipped", skipped);
        }
    }
}
