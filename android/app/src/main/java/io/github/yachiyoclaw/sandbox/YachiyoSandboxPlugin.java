package io.github.yachiyoclaw.sandbox;

import android.net.ConnectivityManager;
import android.net.LinkProperties;
import android.net.Network;
import android.os.StatFs;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import io.github.yachiyoclaw.download.YachiyoDownloadSettingsPlugin;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.InetAddress;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.nio.file.FileVisitResult;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.SimpleFileVisitor;
import java.nio.file.StandardCopyOption;
import java.nio.file.attribute.BasicFileAttributes;
import java.security.MessageDigest;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.regex.Pattern;
import java.util.regex.PatternSyntaxException;
import org.json.JSONArray;

@CapacitorPlugin(name = "YachiyoSandbox")
public final class YachiyoSandboxPlugin extends Plugin {
    private static final long REQUIRED_FREE_BYTES = 768L * 1024L * 1024L;
    private static final long MAX_FILE_BYTES = 4L * 1024L * 1024L;
    private static final int MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
    private static final int MAX_WALK_ENTRIES = 20_000;
    private static final int BINARY_PROBE_BYTES = 8_192;
    static final Set<String> PRUNED_WALK_DIRS = Set.of(
        "node_modules", ".git", ".gradle", "dist", ".next", ".cache",
        "target", "__pycache__", ".venv", "venv", ".idea", ".cxx", ".nuxt", ".svelte-kit"
    );
    static final Set<String> APK_PRUNED_BUILD_DIRS = Set.of(
        "intermediates", "tmp", "generated", "kotlin", "caches", "reports", "test-results"
    );
    private static final String TOOLCHAIN_PACKAGES =
        "bash git python3 py3-pip nodejs npm openssh-client curl ca-certificates build-base";

    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    // Alpine commands may run for minutes. Ubuntu lifecycle requests must still answer plugin page polling.
    private final ExecutorService ubuntuExecutor = Executors.newSingleThreadExecutor();
    // Bounded background pool keeps synchronous file I/O off the Capacitor WebView bridge thread.
    private final ExecutorService fileExecutor = createBoundedFileExecutor();
    // Striped canonical-path mutex table prevents concurrent fileExecutor edit()/write()/delete() races without memory growth.
    private static final int PATH_LOCK_STRIPES = 64;
    private static final Object[] PATH_LOCKS = createPathLocks();
    // Serializes rootfs installation/init workspace checks against reset() across fileExecutor and executor pools.
    private final Object rootfsLifecycleLock = new Object();
    private final AtomicBoolean installRunning = new AtomicBoolean(false);
    private final AtomicReference<Process> activeProcess = new AtomicReference<>();
    private final AtomicReference<String> activeJobId = new AtomicReference<>();
    private volatile AlpineSandboxInstaller installer;
    private volatile UbuntuDistributionInstaller ubuntuInstaller;
    private volatile SandboxJobStore jobStore;
    private volatile File workspace;
    private volatile String state = "not_installed";
    private volatile String lastError;

    private static Object[] createPathLocks() {
        Object[] locks = new Object[PATH_LOCK_STRIPES];
        for (int i = 0; i < locks.length; i++) locks[i] = new Object();
        return locks;
    }

    private static Object lockForPath(File target) throws IOException {
        String canonical = target.getCanonicalPath();
        return PATH_LOCKS[Math.floorMod(canonical.hashCode(), PATH_LOCK_STRIPES)];
    }

    private static ExecutorService createBoundedFileExecutor() {
        ThreadPoolExecutor pool = new ThreadPoolExecutor(
            2,
            4,
            30L,
            TimeUnit.SECONDS,
            new LinkedBlockingQueue<>(128),
            new ThreadPoolExecutor.CallerRunsPolicy()
        );
        pool.allowCoreThreadTimeOut(true);
        return pool;
    }

    static void writeFileAtomically(File target, byte[] bytes, boolean createOnly) throws IOException {
        if (createOnly && Files.exists(target.toPath(), LinkOption.NOFOLLOW_LINKS)) {
            throw new IOException("sandbox_file_already_exists");
        }
        writeAtomically(target, bytes);
    }

    private static void writeAtomically(File target, byte[] bytes) throws IOException {
        File parent = target.getParentFile();
        if (parent == null || (!parent.isDirectory() && !parent.mkdirs())) {
            throw new IOException("sandbox_parent_unavailable");
        }
        File temporary = new File(parent, "." + target.getName() + "." + UUID.randomUUID() + ".yachiyo.tmp");
        boolean moved = false;
        try {
            try (FileOutputStream output = new FileOutputStream(temporary)) {
                output.write(bytes);
                output.getFD().sync();
            }
            Files.move(temporary.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING);
            moved = true;
        } finally {
            if (!moved) {
                try { Files.deleteIfExists(temporary.toPath()); } catch (IOException ignored) {}
            }
        }
    }

    @Override
    public void load() {
        SandboxDistribution.Spec distribution = SandboxDistribution.current(getContext().getApplicationInfo().nativeLibraryDir);
        if (distribution == null) {
            state = "unsupported";
            return;
        }
        installer = new AlpineSandboxInstaller(getContext(), distribution);
        UbuntuDistribution.Spec ubuntu = UbuntuDistribution.current(getContext().getApplicationInfo().nativeLibraryDir);
        if (ubuntu != null) ubuntuInstaller = new UbuntuDistributionInstaller(getContext(), ubuntu);
        jobStore = new SandboxJobStore(getContext());
        resumeUbuntuInstallation();
        workspace = new File(getContext().getFilesDir(), "linux-sandbox/workspaces/default");
        state = installer.isInstalled() ? (toolchainMarker().isFile() ? "ready" : "rootfs_ready") : "not_installed";
    }

    @Override protected void handleOnResume() {
        super.handleOnResume();
        resumeUbuntuInstallation();
    }

    private void resumeUbuntuInstallation() {
        if (ubuntuInstaller != null) ubuntuExecutor.execute(() -> {
            try { UbuntuInstallWorker.recover(getContext(), ubuntuInstaller, jobStore); }
            catch (Exception error) { UbuntuDistributionInstaller.recordInstallError(getContext(), error); }
        });
    }

    @PluginMethod
    public void checkAvailability(PluginCall call) {
        SandboxDistribution.Spec distribution = SandboxDistribution.current(getContext().getApplicationInfo().nativeLibraryDir);
        StatFs storage = new StatFs(getContext().getFilesDir().getAbsolutePath());
        boolean supported = distribution != null;
        boolean enoughStorage = storage.getAvailableBytes() >= REQUIRED_FREE_BYTES || (installer != null && installer.isInstalled());
        JSObject result = new JSObject();
        result.put("available", supported && enoughStorage);
        if (!supported) result.put("reason", "sandbox_abi_unsupported");
        else if (!enoughStorage) result.put("reason", "sandbox_storage_low");
        result.put("installed", installer != null && installer.isInstalled());
        result.put("state", state);
        call.resolve(result);
    }

    @PluginMethod
    public void status(PluginCall call) {
        JSObject result = new JSObject();
        result.put("state", state);
        result.put("installed", installer != null && installer.isInstalled());
        result.put("toolchainReady", toolchainMarker().isFile());
        result.put("androidToolchainReady", androidToolchainMarker().isFile());
        result.put("androidToolchainSupported", isAndroidSdkHostSupported());
        result.put("androidToolchainVariant", androidToolchainVariant());
        result.put("workingDirectory", workspace == null ? null : workspace.getAbsolutePath());
        result.put("platform", "android-proot-alpine");
        result.put("distribution", SandboxDistribution.VERSION);
        result.put("freeBytes", new StatFs(getContext().getFilesDir().getAbsolutePath()).getAvailableBytes());
        result.put("abi", runtimeAbi());
        if (lastError != null) result.put("error", lastError);
        call.resolve(result);
    }

    /** Returns the lifecycle of the optional official Ubuntu runtime without installing it. */
    @PluginMethod
    public void ubuntuStatus(PluginCall call) {
        if (ubuntuInstaller == null) {
            call.resolve(new JSObject().put("available", false).put("state", "unsupported"));
            return;
        }
        ubuntuExecutor.execute(() -> {
            try {
                UbuntuInstallWorker.Status status = UbuntuInstallWorker.status(getContext(), ubuntuInstaller, jobStore);
                JSObject result = new JSObject()
                    .put("available", true)
                    .put("runtimeId", UbuntuDistribution.RUNTIME_ID)
                    .put("version", UbuntuDistribution.VERSION)
                    .put("installed", ubuntuInstaller.isInstalled())
                    .put("ready", "ready".equals(status.state()))
                    .put("state", status.state())
                    .put("freeBytes", new StatFs(getContext().getFilesDir().getAbsolutePath()).getAvailableBytes())
                    .put("requiredFreeBytes", UbuntuDistributionInstaller.REQUIRED_FREE_BYTES)
                    .put("architecture", ubuntuInstaller.spec().dpkgArch());
                org.json.JSONObject task = ubuntuInstaller.downloadTask();
                if (task != null && !ubuntuInstaller.isInstalled() && !"not_downloaded".equals(status.state())) result.put("download", task);
                if (status.error() != null) result.put("error", status.error());
                if (status.jobId() != null) result.put("jobId", status.jobId());
                call.resolve(result);
            } catch (Exception error) { call.reject(safeError(error, "ubuntu_status_failed"), error); }
        });
    }

    /** Downloads, verifies, atomically extracts, then configures the full Ubuntu developer toolchain. */
    @PluginMethod
    public void installUbuntu(PluginCall call) {
        if (ubuntuInstaller == null) { call.reject("ubuntu_abi_unsupported"); return; }
        ubuntuExecutor.execute(() -> {
            try {
                UbuntuInstallWorker.Status status = UbuntuInstallWorker.request(getContext(), ubuntuInstaller, jobStore);
                JSObject result = new JSObject().put("accepted", true).put("state", status.state())
                    .put("downloadId", ubuntuInstaller.spec().downloadId());
                if (status.jobId() != null) result.put("jobId", status.jobId());
                call.resolve(result);
            } catch (Exception error) {
                call.reject(safeError(error, "ubuntu_install_failed"), error);
            }
        });
    }

    /** Starts an Ubuntu command for the trusted official plugin in its private workspace. */
    @PluginMethod
    public void startUbuntuPluginJob(PluginCall call) {
        String command = call.getString("command", "").trim();
        int timeout = Math.max(1_000, Math.min(call.getInt("timeout", 30_000), 86_400_000));
        try {
            String pluginId = requirePluginId(call.getString("pluginId", ""));
            if (!"ubuntu-runtime".equals(pluginId)) throw new IOException("ubuntu_plugin_identity_denied");
            if (command.isEmpty() || command.length() > 64 * 1024 || command.indexOf('\0') >= 0) throw new IOException("sandbox_command_invalid");
            if (ubuntuInstaller == null || !ubuntuInstaller.isReady()) throw new IOException("ubuntu_not_ready");
            File pluginWorkspace = pluginWorkspace(pluginId);
            if (!pluginWorkspace.isDirectory() && !pluginWorkspace.mkdirs()) throw new IOException("plugin_workspace_unavailable");
            String jobId = createJobId();
            jobStore.create(jobId, command, pluginWorkspace.getCanonicalPath(), timeout, System.currentTimeMillis(), UbuntuDistribution.RUNTIME_ID);
            YachiyoSandboxService.start(getContext(), jobId);
            call.resolve(new JSObject().put("accepted", true).put("jobId", jobId));
        } catch (Exception error) {
            call.reject(safeError(error, "ubuntu_job_start_failed"), error);
        }
    }

    @PluginMethod
    public void removeUbuntu(PluginCall call) {
        if (ubuntuInstaller == null) { call.reject("ubuntu_abi_unsupported"); return; }
        ubuntuExecutor.execute(() -> {
            try {
                UbuntuInstallWorker.remove(getContext(), ubuntuInstaller, jobStore);
                call.resolve(new JSObject().put("success", true));
            } catch (Exception error) {
                call.reject(safeError(error, "ubuntu_remove_failed"), error);
            }
        });
    }

    @PluginMethod
    public void install(PluginCall call) {
        if (installer == null) {
            call.reject("sandbox_abi_unsupported");
            return;
        }
        if (!installRunning.compareAndSet(false, true)) {
            call.reject("sandbox_install_in_progress");
            return;
        }
        executor.execute(() -> {
            try {
                ensureInstalled();
                call.resolve(statusObject());
            } catch (Exception error) {
                lastError = safeError(error, "sandbox_install_failed");
                state = "error";
                call.reject(lastError);
            } finally {
                installRunning.set(false);
            }
        });
    }

    @PluginMethod
    public void pauseDownload(PluginCall call) {
        SandboxDistribution.Spec distribution = SandboxDistribution.current(getContext().getApplicationInfo().nativeLibraryDir);
        if (distribution == null) { call.reject("sandbox_abi_unsupported"); return; }
        YachiyoSandboxDownloadWorker.pause(getContext(), distribution);
        call.resolve(new JSObject().put("accepted", true));
    }

    @PluginMethod
    public void cancelDownload(PluginCall call) {
        SandboxDistribution.Spec distribution = SandboxDistribution.current(getContext().getApplicationInfo().nativeLibraryDir);
        if (distribution == null) { call.reject("sandbox_abi_unsupported"); return; }
        YachiyoSandboxDownloadWorker.cancel(getContext(), distribution);
        call.resolve(new JSObject().put("accepted", true));
    }

    @PluginMethod
    public void resumeDownload(PluginCall call) {
        install(call);
    }

    @PluginMethod
    public void init(PluginCall call) {
        if (installer == null) {
            call.reject("sandbox_abi_unsupported");
            return;
        }
        String requested = call.getString("workingDirectory", "default");
        // Fast path: once rootfs is installed, workspace switching runs on fileExecutor so a long exec() never blocks IDE init.
        ExecutorService targetPool = installer.isInstalled() ? fileExecutor : executor;
        targetPool.execute(() -> {
            try {
                File targetWorkspace;
                synchronized (rootfsLifecycleLock) {
                    if (!installer.isInstalled()) {
                        ensureRootfsInstalled();
                    }
                    targetWorkspace = workspaceFor(requested);
                    if (!targetWorkspace.isDirectory() && !targetWorkspace.mkdirs()) {
                        throw new IOException("sandbox_workspace_unavailable");
                    }
                    workspace = targetWorkspace;
                }
                call.resolve(new JSObject().put("success", true).put("workingDirectory", targetWorkspace.getAbsolutePath()));
            } catch (Exception error) {
                call.resolve(new JSObject().put("success", false).put("error", safeError(error, "sandbox_init_failed")));
            }
        });
    }

    @PluginMethod
    public void exec(PluginCall call) {
        String command = call.getString("command", "").trim();
        int timeout = Math.max(1_000, Math.min(call.getInt("timeout", 120_000), 900_000));
        if (command.isEmpty() || command.length() > 64 * 1024 || command.indexOf('\0') >= 0) {
            call.reject("sandbox_command_invalid");
            return;
        }
        executor.execute(() -> {
            try {
                requireInstalled();
                File targetWorkspace = resolveCallWorkspace(call, true);
                String jobId = createJobId();
                jobStore.create(jobId, command, targetWorkspace.getCanonicalPath(), timeout, System.currentTimeMillis());
                activeJobId.set(jobId);
                YachiyoSandboxService.start(getContext(), jobId);
                CommandResult result = awaitJob(jobId, timeout + 10_000L);
                call.resolve(commandResult(result));
            } catch (Exception error) {
                call.resolve(new JSObject().put("stdout", "").put("stderr", safeError(error, "sandbox_exec_failed")).put("exitCode", 1));
            } finally {
                activeJobId.set(null);
            }
        });
    }

    @PluginMethod
    public void startBackground(PluginCall call) {
        String command = call.getString("command", "").trim();
        int timeout = Math.max(1_000, Math.min(call.getInt("timeout", 86_400_000), 86_400_000));
        if (command.isEmpty() || command.length() > 64 * 1024 || command.indexOf('\0') >= 0) {
            call.reject("sandbox_command_invalid");
            return;
        }
        try {
            requireInstalled();
            File targetWorkspace = resolveCallWorkspace(call, true);
            String jobId = createJobId();
            jobStore.create(jobId, command, targetWorkspace.getCanonicalPath(), timeout, System.currentTimeMillis());
            YachiyoSandboxService.start(getContext(), jobId);
            call.resolve(new JSObject().put("accepted", true).put("jobId", jobId));
        } catch (Exception error) {
            call.reject(safeError(error, "sandbox_background_start_failed"));
        }
    }

    /** Starts a third-party plugin command with only that plugin's private workspace mounted. */
    @PluginMethod
    public void startPluginJob(PluginCall call) {
        String command = call.getString("command", "").trim();
        int timeout = Math.max(1_000, Math.min(call.getInt("timeout", 30_000), 120_000));
        try {
            String pluginId = requirePluginId(call.getString("pluginId", ""));
            if (command.isEmpty() || command.length() > 8 * 1024 || command.indexOf('\0') >= 0) {
                throw new IOException("sandbox_command_invalid");
            }
            requireReady();
            File pluginWorkspace = pluginWorkspace(pluginId);
            if (!pluginWorkspace.isDirectory() && !pluginWorkspace.mkdirs()) {
                throw new IOException("plugin_workspace_unavailable");
            }
            String jobId = createJobId();
            jobStore.create(jobId, command, pluginWorkspace.getCanonicalPath(), timeout, System.currentTimeMillis());
            YachiyoSandboxService.start(getContext(), jobId);
            call.resolve(new JSObject().put("accepted", true).put("jobId", jobId));
        } catch (Exception error) {
            call.reject(safeError(error, "plugin_sandbox_start_failed"));
        }
    }

    @PluginMethod
    public void listJobs(PluginCall call) {
        fileExecutor.execute(() -> {
            try {
                jobStore.reconcile(System.currentTimeMillis());
                JSONArray jobs = new JSONArray();
                for (SandboxJobStore.Job job : jobStore.list()) jobs.put(job.publicJson());
                call.resolve(new JSObject().put("jobs", jobs));
            } catch (Exception error) {
                call.reject(safeError(error, "sandbox_jobs_unavailable"));
            }
        });
    }

    @PluginMethod
    public void queryJob(PluginCall call) {
        String id = call.getString("jobId", "");
        fileExecutor.execute(() -> {
            try {
                jobStore.reconcile(System.currentTimeMillis());
                SandboxJobStore.Job job = jobStore.get(id);
                if (job == null) throw new IOException("sandbox_job_not_found");
                call.resolve(JSObject.fromJSONObject(job.publicJson()));
            } catch (Exception error) {
                call.reject(safeError(error, "sandbox_job_query_failed"));
            }
        });
    }

    @PluginMethod
    public void readJobOutput(PluginCall call) {
        String id = call.getString("jobId", "");
        int stdoutOffset = Math.max(0, call.getInt("stdoutOffset", 0));
        int stderrOffset = Math.max(0, call.getInt("stderrOffset", 0));
        fileExecutor.execute(() -> {
            try {
                SandboxJobStore.Job job = jobStore.get(id);
                if (job == null) throw new IOException("sandbox_job_not_found");
                boolean stillActive = SandboxJobStore.STATE_QUEUED.equals(job.state)
                    || SandboxJobStore.STATE_RUNNING.equals(job.state);
                OutputSlice stdout = readSlice(jobStore.stdout(id), stdoutOffset, stillActive);
                OutputSlice stderr = readSlice(jobStore.stderr(id), stderrOffset, stillActive);
                call.resolve(new JSObject()
                    .put("stdout", stdout.text).put("stderr", stderr.text)
                    .put("stdoutOffset", stdout.nextOffset).put("stderrOffset", stderr.nextOffset));
            } catch (Exception error) {
                call.reject(safeError(error, "sandbox_job_output_failed"));
            }
        });
    }

    @PluginMethod
    public void stopJob(PluginCall call) {
        String id = call.getString("jobId", "");
        try {
            if (jobStore.get(id) == null) throw new IOException("sandbox_job_not_found");
            YachiyoSandboxService.stop(getContext(), id);
            call.resolve(new JSObject().put("accepted", true).put("jobId", id));
        } catch (Exception error) {
            call.reject(safeError(error, "sandbox_job_stop_failed"));
        }
    }

    @PluginMethod
    public void installAndroidToolchain(PluginCall call) {
        try {
            requireInstalled();
            if (!isAndroidSdkHostSupported()) {
                call.resolve(new JSObject().put("accepted", false).put("reason", "android_sdk_host_tools_unsupported"));
                return;
            }
            String requested = call.getString("workingDirectory", null);
            File targetWorkspace = workspaceFor(requested != null && !requested.trim().isEmpty() ? requested.trim() : "default");
            if (!targetWorkspace.isDirectory() && !targetWorkspace.mkdirs()) {
                throw new IOException("sandbox_workspace_unavailable");
            }
            String command = androidToolchainInstallCommand();
            String jobId = createJobId();
            jobStore.create(jobId, command, targetWorkspace.getCanonicalPath(), 3_600_000, System.currentTimeMillis());
            YachiyoSandboxService.start(getContext(), jobId);
            call.resolve(new JSObject().put("accepted", true).put("jobId", jobId));
        } catch (Exception error) {
            call.reject(safeError(error, "android_toolchain_install_failed"));
        }
    }

    @PluginMethod
    public void kill(PluginCall call) {
        String jobId = activeJobId.getAndSet(null);
        if (jobId != null) YachiyoSandboxService.stop(getContext(), jobId);
        Process process = activeProcess.getAndSet(null);
        if (process != null) killProcessTree(process);
        call.resolve(new JSObject().put("killed", process != null || jobId != null));
    }

    @PluginMethod
    public void read(PluginCall call) {
        String filePath = call.getString("filePath", "");
        fileExecutor.execute(() -> {
            try {
                File target = resolveWorkspace(call, filePath, false);
                if (!target.isFile() || Files.isSymbolicLink(target.toPath())) throw new IOException("sandbox_file_not_found");
                if (target.length() > MAX_FILE_BYTES) throw new IOException("sandbox_file_too_large");
                byte[] raw = Files.readAllBytes(target.toPath());
                if (isLikelyBinary(raw, raw.length)) throw new IOException("sandbox_binary_file");
                String content = new String(raw, StandardCharsets.UTF_8);
                call.resolve(new JSObject().put("success", true).put("content", content));
            } catch (Exception error) {
                call.resolve(fileError(error, "sandbox_read_failed"));
            }
        });
    }

    @PluginMethod
    public void write(PluginCall call) {
        String filePath = call.getString("filePath", "");
        String content = call.getString("content", "");
        boolean createOnly = Boolean.TRUE.equals(call.getBoolean("createOnly", false));
        fileExecutor.execute(() -> {
            try {
                File target = resolveWorkspace(call, filePath, true);
                byte[] bytes = content.getBytes(StandardCharsets.UTF_8);
                if (bytes.length > MAX_FILE_BYTES) throw new IOException("sandbox_file_too_large");
                synchronized (lockForPath(target)) {
                    writeFileAtomically(target, bytes, createOnly);
                }
                call.resolve(new JSObject().put("success", true));
            } catch (Exception error) {
                call.resolve(fileError(error, "sandbox_write_failed"));
            }
        });
    }

    @PluginMethod
    public void delete(PluginCall call) {
        String filePath = call.getString("filePath", "");
        fileExecutor.execute(() -> {
            try {
                File target = resolveWorkspace(call, filePath, false);
                synchronized (lockForPath(target)) {
                    if (!target.isFile() || Files.isSymbolicLink(target.toPath())) {
                        throw new IOException("sandbox_file_not_found");
                    }
                    Files.delete(target.toPath());
                }
                call.resolve(new JSObject().put("success", true));
            } catch (Exception error) {
                call.resolve(fileError(error, "sandbox_delete_failed"));
            }
        });
    }

    @PluginMethod
    public void readPluginFile(PluginCall call) {
        String rawPluginId = call.getString("pluginId", "");
        String filePath = call.getString("filePath", "");
        fileExecutor.execute(() -> {
            try {
                File target = resolvePluginWorkspace(requirePluginId(rawPluginId), filePath);
                if (!target.isFile() || Files.isSymbolicLink(target.toPath())) {
                    throw new IOException("sandbox_file_not_found");
                }
                if (target.length() > MAX_FILE_BYTES) throw new IOException("sandbox_file_too_large");
                call.resolve(new JSObject()
                    .put("success", true)
                    .put("content", new String(Files.readAllBytes(target.toPath()), StandardCharsets.UTF_8)));
            } catch (Exception error) {
                call.resolve(fileError(error, "plugin_sandbox_read_failed"));
            }
        });
    }

    @PluginMethod
    public void writePluginFile(PluginCall call) {
        String rawPluginId = call.getString("pluginId", "");
        String filePath = call.getString("filePath", "");
        String content = call.getString("content", "");
        fileExecutor.execute(() -> {
            try {
                File target = resolvePluginWorkspace(requirePluginId(rawPluginId), filePath);
                byte[] bytes = content.getBytes(StandardCharsets.UTF_8);
                if (bytes.length > MAX_FILE_BYTES) throw new IOException("sandbox_file_too_large");
                synchronized (lockForPath(target)) {
                    writeAtomically(target, bytes);
                }
                call.resolve(new JSObject().put("success", true));
            } catch (Exception error) {
                call.resolve(fileError(error, "plugin_sandbox_write_failed"));
            }
        });
    }

    /** Stops every job owned by a plugin and removes its private workspace during uninstall. */
    @PluginMethod
    public void cleanupPlugin(PluginCall call) {
        String rawPluginId = call.getString("pluginId", "");
        fileExecutor.execute(() -> {
            try {
                String pluginId = requirePluginId(rawPluginId);
                File target = pluginWorkspace(pluginId).getCanonicalFile();
                List<String> jobIds = SandboxJobStore.jobIdsForWorkspace(jobStore.list(), target.getCanonicalPath());
                for (String jobId : jobIds) YachiyoSandboxService.stop(getContext(), jobId);

                boolean removed = !target.exists();
                if (target.exists()) {
                    File quarantine = new File(target.getParentFile(), target.getName() + ".deleting-" + System.nanoTime());
                    try {
                        Files.move(target.toPath(), quarantine.toPath(), StandardCopyOption.ATOMIC_MOVE);
                    } catch (java.nio.file.AtomicMoveNotSupportedException ignored) {
                        Files.move(target.toPath(), quarantine.toPath());
                    }
                    deleteTree(quarantine);
                    removed = !quarantine.exists();
                }
                jobStore.removeJobs(jobIds);
                call.resolve(new JSObject()
                    .put("success", true)
                    .put("stoppedJobs", jobIds.size())
                    .put("removedWorkspace", removed));
            } catch (Exception error) {
                call.reject(safeError(error, "plugin_sandbox_cleanup_failed"));
            }
        });
    }

    /** Stops active jobs and removes the on-disk directory for a deleted coding project workspace (internal or SAF mirror). */
    @PluginMethod
    public void deleteWorkspace(PluginCall call) {
        String rawRequested = call.getString("workingDirectory", "");
        String requested = rawRequested == null ? "" : rawRequested.trim();
        boolean validCoding = requested.startsWith("coding:") && requested.length() <= 128;
        boolean validSafMirror = requested.startsWith("content://") && requested.length() <= 2048;
        if ((!validCoding && !validSafMirror) || requested.indexOf('\0') >= 0) {
            call.reject("sandbox_workspace_key_invalid");
            return;
        }
        // Isolate workspace deletion from long-running exec() on the single-thread command executor.
        fileExecutor.execute(() -> {
            try {
                File defaultRoot = workspaceFor("default").getCanonicalFile();
                File target = workspaceFor(requested).getCanonicalFile();
                if (target.equals(defaultRoot)) {
                    call.reject("sandbox_workspace_key_invalid");
                    return;
                }
                List<String> jobIds = jobStore == null
                    ? java.util.Collections.emptyList()
                    : SandboxJobStore.jobIdsForWorkspace(jobStore.list(), target.getCanonicalPath());
                for (String jobId : jobIds) YachiyoSandboxService.stop(getContext(), jobId);

                boolean removed = !target.exists();
                if (target.exists()) {
                    File quarantine = new File(target.getParentFile(), target.getName() + ".deleting-" + System.nanoTime());
                    try {
                        Files.move(target.toPath(), quarantine.toPath(), java.nio.file.StandardCopyOption.ATOMIC_MOVE);
                    } catch (java.nio.file.AtomicMoveNotSupportedException ignored) {
                        Files.move(target.toPath(), quarantine.toPath());
                    }
                    deleteTree(quarantine);
                    removed = !quarantine.exists();
                }
                File safManifest = new File(target.getParentFile(), target.getName() + ".saf-manifest");
                Files.deleteIfExists(safManifest.toPath());
                if (jobStore != null && !jobIds.isEmpty()) jobStore.removeJobs(jobIds);
                File currentWorkspace = workspace;
                if (currentWorkspace != null && currentWorkspace.getCanonicalFile().equals(target)) {
                    workspace = defaultRoot;
                }
                call.resolve(new JSObject()
                    .put("success", true)
                    .put("stoppedJobs", jobIds.size())
                    .put("removedWorkspace", removed));
            } catch (Exception error) {
                call.resolve(fileError(error, "sandbox_workspace_delete_failed"));
            }
        });
    }

    @PluginMethod
    public void edit(PluginCall call) {
        String filePath = call.getString("filePath", "");
        String search = call.getString("search", "");
        String replacement = call.getString("replace", "");
        fileExecutor.execute(() -> {
            try {
                File target = resolveWorkspace(call, filePath, false);
                if (search.isEmpty()) throw new IOException("sandbox_edit_search_empty");
                synchronized (lockForPath(target)) {
                    if (!target.isFile() || Files.isSymbolicLink(target.toPath()) || target.length() > MAX_FILE_BYTES) {
                        throw new IOException("sandbox_file_unavailable");
                    }
                    String content = new String(Files.readAllBytes(target.toPath()), StandardCharsets.UTF_8);
                    int first = content.indexOf(search);
                    if (first < 0) throw new IOException("sandbox_edit_match_missing");
                    if (content.indexOf(search, first + search.length()) >= 0) throw new IOException("sandbox_edit_match_not_unique");
                    String updated = content.substring(0, first) + replacement + content.substring(first + search.length());
                    byte[] updatedBytes = updated.getBytes(StandardCharsets.UTF_8);
                    if (updatedBytes.length > MAX_FILE_BYTES) throw new IOException("sandbox_file_too_large");
                    writeAtomically(target, updatedBytes);
                }
                call.resolve(new JSObject().put("success", true));
            } catch (Exception error) {
                call.resolve(fileError(error, "sandbox_edit_failed"));
            }
        });
    }

    @PluginMethod
    public void list(PluginCall call) {
        String dirPath = call.getString("dirPath", ".");
        fileExecutor.execute(() -> {
            try {
                File directory = resolveWorkspace(call, dirPath, false);
                if (!directory.isDirectory()) throw new IOException("sandbox_directory_not_found");
                StringBuilder output = new StringBuilder();
                File[] children = directory.listFiles();
                if (children != null) {
                    java.util.Arrays.sort(children, (left, right) -> left.getName().compareToIgnoreCase(right.getName()));
                    for (File child : children) {
                        if (output.length() >= MAX_OUTPUT_BYTES) break;
                        if (child.getName().endsWith(".yachiyo.tmp") || Files.isSymbolicLink(child.toPath())) continue;
                        output.append(child.isDirectory() ? "d" : "-")
                            .append('\t').append(child.length()).append('\t').append(child.getName()).append('\n');
                    }
                }
                call.resolve(new JSObject().put("success", true).put("content", output.toString()));
            } catch (Exception error) {
                call.resolve(fileError(error, "sandbox_list_failed"));
            }
        });
    }

    @PluginMethod
    public void grep(PluginCall call) {
        String patternText = call.getString("pattern", "");
        String include = call.getString("include");
        String dirPath = call.getString("dirPath", ".");
        fileExecutor.execute(() -> {
            try {
                if (patternText.length() > 4_096) throw new IOException("sandbox_pattern_too_large");
                Pattern pattern = Pattern.compile(patternText);
                Pattern includePattern = include == null || include.trim().isEmpty() ? null : globPattern(include);
                requireInstalled();
                File workspaceRoot = resolveCallWorkspace(call, false);
                File directory = SandboxPathPolicy.resolveWorkspace(workspaceRoot, dirPath);
                StringBuilder output = new StringBuilder();
                walkFiles(workspaceRoot, directory, false, (file, relative) -> {
                    if (includePattern != null && !includePattern.matcher(file.getName()).matches()) return;
                    if (file.length() > MAX_FILE_BYTES) return;
                    grepFileContent(file, relative, pattern, output);
                });
                call.resolve(new JSObject().put("success", true).put("content", output.toString()));
            } catch (PatternSyntaxException error) {
                call.resolve(fileError(new IOException("sandbox_pattern_invalid"), "sandbox_grep_failed"));
            } catch (Exception error) {
                call.resolve(fileError(error, "sandbox_grep_failed"));
            }
        });
    }

    /** Probes only the first 8 KiB (+1 sentinel byte for UTF-8 boundary detection) before full-file heap reads. */
    static boolean isBinaryFileHead(File file) throws IOException {
        byte[] head = new byte[BINARY_PROBE_BYTES + 1];
        int totalRead = 0;
        try (InputStream input = new FileInputStream(file)) {
            while (totalRead < head.length) {
                int read = input.read(head, totalRead, head.length - totalRead);
                if (read < 0) break;
                totalRead += read;
            }
        }
        return totalRead > 0 && isLikelyBinary(head, totalRead);
    }

    /** Skips binary or invalid-UTF-8 files cleanly instead of aborting workspace grep. */
    static void grepFileContent(File file, String relative, Pattern pattern, StringBuilder output) throws IOException {
        if (output.length() >= MAX_OUTPUT_BYTES || file.length() > MAX_FILE_BYTES) return;
        if (isBinaryFileHead(file)) return;
        byte[] raw = Files.readAllBytes(file.toPath());
        if (isLikelyBinary(raw, raw.length)) return;
        String text;
        try {
            text = StandardCharsets.UTF_8.newDecoder()
                .onMalformedInput(CodingErrorAction.REPORT)
                .onUnmappableCharacter(CodingErrorAction.REPORT)
                .decode(ByteBuffer.wrap(raw))
                .toString();
        } catch (CharacterCodingException ignoredBinary) {
            return;
        }
        String[] lines = text.split("\\r?\\n", -1);
        for (int index = 0; index < lines.length && output.length() < MAX_OUTPUT_BYTES; index++) {
            if (pattern.matcher(lines[index]).find()) {
                output.append(relative).append(':').append(index + 1).append(':').append(lines[index]).append('\n');
            }
        }
    }

    @PluginMethod
    public void find(PluginCall call) {
        String rawPattern = call.getString("pattern", "*");
        String dirPath = call.getString("dirPath", ".");
        fileExecutor.execute(() -> {
            try {
                boolean apkScan = rawPattern != null && rawPattern.toLowerCase(Locale.ROOT).endsWith(".apk");
                Pattern pattern = globPattern(rawPattern);
                requireInstalled();
                File workspaceRoot = resolveCallWorkspace(call, false);
                File directory = SandboxPathPolicy.resolveWorkspace(workspaceRoot, dirPath);
                StringBuilder output = new StringBuilder();
                walkFiles(workspaceRoot, directory, apkScan, (file, relative) -> {
                    if (pattern.matcher(file.getName()).matches() && output.length() < MAX_OUTPUT_BYTES) output.append(relative).append('\n');
                });
                call.resolve(new JSObject().put("success", true).put("content", output.toString()));
            } catch (Exception error) {
                call.resolve(fileError(error, "sandbox_find_failed"));
            }
        });
    }

    @PluginMethod
    public void reset(PluginCall call) {
        killProcess();
        executor.execute(() -> {
            try {
                synchronized (rootfsLifecycleLock) {
                    AlpineSandboxInstaller.deleteRecursively(installer.rootfsDirectory());
                    Files.deleteIfExists(toolchainMarker().toPath());
                    state = "not_installed";
                    lastError = null;
                }
                call.resolve(new JSObject().put("success", true));
            } catch (Exception error) {
                call.resolve(new JSObject().put("success", false).put("error", safeError(error, "sandbox_reset_failed")));
            }
        });
    }

    private void ensureInstalled() throws Exception {
        ensureRootfsInstalled();
        if (!toolchainMarker().isFile()) {
            state = "installing_toolchain";
            emitProgress("installing_toolchain", 0, 0, 0);
            File defaultWorkspace = workspaceFor("default");
            if (!defaultWorkspace.isDirectory() && !defaultWorkspace.mkdirs()) throw new IOException("sandbox_workspace_unavailable");
            workspace = defaultWorkspace;
            boolean useMirror = YachiyoDownloadSettingsPlugin.linuxMirror(getContext());
            CommandResult packages = runGuestCommand(
                linuxMirrorSetupCommand(useMirror) +
                    "apk update && apk add --no-cache " + TOOLCHAIN_PACKAGES + " && " +
                    developerRegistrySetupCommand(useMirror) +
                    "python3 --version && node --version && git --version",
                900_000
            );
            if (packages.exitCode != 0) throw new IOException("sandbox_toolchain_install_failed");
            if (!toolchainMarker().createNewFile()) throw new IOException("sandbox_toolchain_marker_failed");
        }
        state = "ready";
        emitProgress("ready", 100, 1, 1);
    }

    /**
     * Makes the bundled offline Alpine runtime usable without coupling every
     * Agent request to the optional network-installed developer toolchain.
     */
    private void ensureRootfsInstalled() throws Exception {
        synchronized (rootfsLifecycleLock) {
            lastError = null;
            if (!installer.isInstalled()) state = "installing";
            // install() is idempotent and always restores the small PRoot runtime
            // dependencies under code_cache, which Android may clear on an update.
            installer.install(this::emitProgress);
            state = toolchainMarker().isFile() ? "ready" : "rootfs_ready";
        }
    }

    private CommandResult runGuestCommand(String command, int timeoutMs) throws Exception {
        if (!installer.isInstalled()) throw new IOException("sandbox_not_installed");
        if (workspace == null) workspace = workspaceFor("default");
        if (!workspace.isDirectory() && !workspace.mkdirs()) throw new IOException("sandbox_workspace_unavailable");
        syncGuestDns();
        ProcessBuilder builder = SandboxProcessFactory.create(
            getContext(), installer.rootfsDirectory(), installer.runtimeDirectory(), workspace, command
        );
        Process process = builder.start();
        if (!activeProcess.compareAndSet(null, process)) {
            process.destroyForcibly();
            throw new IOException("sandbox_command_in_progress");
        }
        StreamCollector stdout = new StreamCollector(process.getInputStream());
        StreamCollector stderr = new StreamCollector(process.getErrorStream());
        Thread outThread = new Thread(stdout, "yachiyo-sandbox-stdout");
        Thread errThread = new Thread(stderr, "yachiyo-sandbox-stderr");
        outThread.start();
        errThread.start();
        try {
            boolean completed = process.waitFor(timeoutMs, TimeUnit.MILLISECONDS);
            if (!completed) {
                killProcessTree(process);
                process.waitFor(2, TimeUnit.SECONDS);
            }
            outThread.join(2_000);
            errThread.join(2_000);
            return new CommandResult(stdout.text(), stderr.text(), completed ? process.exitValue() : 124);
        } catch (InterruptedException interrupted) {
            killProcessTree(process);
            Thread.currentThread().interrupt();
            throw interrupted;
        } finally {
            activeProcess.compareAndSet(process, null);
        }
    }

    private void killProcessTree(Process process) {
        // Kill only this process's own tree. A global /proc scan previously
        // matched every PRoot on the device, so cancelling one Alpine exec
        // also killed unrelated Ubuntu builds and concurrent sandbox jobs.
        Integer pid = processIdOf(process);
        try {
            // Read the descendants before destroying the parent; otherwise the
            // kernel reparents them and the task's children can no longer be found.
            if (pid != null && process.isAlive()) killProcessTree(pid, new HashSet<>());
        } finally {
            process.destroyForcibly();
        }
    }

    private static Integer processIdOf(Process process) {
        try {
            java.lang.reflect.Field field = process.getClass().getDeclaredField("pid");
            field.setAccessible(true);
            Object value = field.get(process);
            if (value instanceof Number) return ((Number) value).intValue();
        } catch (Exception ignored) {
            // Fall through to the toString probe below.
        }
        java.util.regex.Matcher matcher = java.util.regex.Pattern.compile("pid=(\\d+)").matcher(process.toString());
        if (matcher.find()) {
            try {
                return Integer.parseInt(matcher.group(1));
            } catch (NumberFormatException ignored) {
                // No reliable pid; destroyForcibly in the caller still applies.
            }
        }
        return null;
    }

    private static void killProcessTree(int processId, Set<Integer> visited) {
        if (processId <= 0 || !visited.add(processId)) return;
        // PRoot traces its guest as a child; killing only the tracer can leave
        // that guest stopped forever and keep the sandbox slot occupied.
        Path childrenPath = new File(
            "/proc/" + processId + "/task/" + processId + "/children"
        ).toPath();
        try {
            String children = new String(Files.readAllBytes(childrenPath), StandardCharsets.US_ASCII).trim();
            if (!children.isEmpty()) {
                for (String value : children.split("\\s+")) {
                    try {
                        killProcessTree(Integer.parseInt(value), visited);
                    } catch (NumberFormatException ignored) {
                        // The proc entry may change while the process exits.
                    }
                }
            }
        } catch (IOException | SecurityException ignored) {
            // destroyForcibly below remains the fallback when proc is hidden.
        }
        android.os.Process.killProcess(processId);
    }

    private void syncGuestDns() throws Exception {
        GuestDns.sync(getContext(), installer.rootfsDirectory());
    }

    private File workspaceFor(String requested) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        byte[] hash = digest.digest((requested == null ? "default" : requested).getBytes(StandardCharsets.UTF_8));
        StringBuilder id = new StringBuilder();
        for (int index = 0; index < 8; index++) id.append(String.format("%02x", hash[index]));
        return new File(getContext().getFilesDir(), "linux-sandbox/workspaces/" + id);
    }

    private static String requirePluginId(String value) {
        String pluginId = value == null ? "" : value.trim();
        if (!pluginId.matches("^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$") || pluginId.length() > 100) {
            throw new IllegalArgumentException("plugin_id_invalid");
        }
        return pluginId;
    }

    private File pluginWorkspace(String pluginId) throws Exception {
        return workspaceFor("plugin:" + pluginId);
    }

    private File resolvePluginWorkspace(String pluginId, String path) throws Exception {
        requireReady();
        File root = pluginWorkspace(pluginId);
        if (!root.isDirectory() && !root.mkdirs()) throw new IOException("plugin_workspace_unavailable");
        return SandboxPathPolicy.resolveWorkspace(root, path);
    }

    private File resolveCallWorkspace(PluginCall call, boolean createIfMissing) throws Exception {
        String requested = call == null ? null : call.getString("workingDirectory", null);
        if (requested != null && !requested.trim().isEmpty()) {
            File target = workspaceFor(requested.trim());
            if (createIfMissing && !target.isDirectory() && !target.mkdirs()) {
                throw new IOException("sandbox_workspace_unavailable");
            }
            return target;
        }
        File current = workspace;
        if (current == null) {
            throw new IOException("sandbox_not_initialized");
        }
        if (createIfMissing && !current.isDirectory() && !current.mkdirs()) {
            throw new IOException("sandbox_workspace_unavailable");
        }
        return current;
    }

    private File resolveWorkspace(PluginCall call, String path, boolean createIfMissing) throws Exception {
        requireInstalled();
        File root = resolveCallWorkspace(call, createIfMissing);
        return SandboxPathPolicy.resolveWorkspace(root, path);
    }

    private void requireInstalled() throws IOException {
        if (installer == null || !installer.isInstalled()) throw new IOException("sandbox_not_ready");
    }

    private static void deleteTree(File root) throws IOException {
        if (!root.exists()) return;
        Files.walkFileTree(root.toPath(), new java.nio.file.SimpleFileVisitor<Path>() {
            @Override
            public java.nio.file.FileVisitResult visitFile(Path file, java.nio.file.attribute.BasicFileAttributes attrs)
                throws IOException {
                Files.deleteIfExists(file);
                return java.nio.file.FileVisitResult.CONTINUE;
            }

            @Override
            public java.nio.file.FileVisitResult postVisitDirectory(Path directory, IOException error)
                throws IOException {
                if (error != null) throw error;
                Files.deleteIfExists(directory);
                return java.nio.file.FileVisitResult.CONTINUE;
            }
        });
    }

    private void requireReady() throws IOException {
        if (installer == null || !installer.isInstalled()) throw new IOException("sandbox_not_ready");
        if (workspace == null) throw new IOException("sandbox_not_initialized");
    }

    private File toolchainMarker() {
        return new File(installer == null ? getContext().getFilesDir() : installer.rootfsDirectory(), ".yachiyo-toolchain-v1");
    }

    private File androidToolchainMarker() {
        return new File(installer == null ? getContext().getFilesDir() : installer.rootfsDirectory(), ".yachiyo-android-toolchain-v1");
    }

    private boolean isAndroidSdkHostSupported() {
        SandboxDistribution.Spec distribution = SandboxDistribution.current(getContext().getApplicationInfo().nativeLibraryDir);
        return distribution != null && ("x86_64".equals(distribution.alpineArch()) || "aarch64".equals(distribution.alpineArch()));
    }

    private String androidToolchainVariant() {
        SandboxDistribution.Spec distribution = SandboxDistribution.current(getContext().getApplicationInfo().nativeLibraryDir);
        if (distribution != null && "x86_64".equals(distribution.alpineArch())) return "x86_64-official";
        if (distribution != null && "aarch64".equals(distribution.alpineArch())) return "arm64-patched-aapt2";
        return "unsupported";
    }

    static String linuxMirrorSetupCommand(boolean enabled) {
        if (!enabled) return "";
        return "printf '%s\\n' " +
            "'https://mirrors.tuna.tsinghua.edu.cn/alpine/v3.24/main' " +
            "'https://mirrors.tuna.tsinghua.edu.cn/alpine/v3.24/community' > /etc/apk/repositories; ";
    }

    static String developerRegistrySetupCommand(boolean enabled) {
        if (!enabled) return "";
        return "mkdir -p /root/.config/pip; " +
            "printf '%s\\n' '[global]' 'index-url = https://pypi.tuna.tsinghua.edu.cn/simple' " +
            "'trusted-host = pypi.tuna.tsinghua.edu.cn' > /root/.config/pip/pip.conf; " +
            "npm config set registry https://registry.npmmirror.com; ";
    }

    private String androidToolchainInstallCommand() {
        boolean useLinuxMirror = YachiyoDownloadSettingsPlugin.linuxMirror(getContext());
        String commandlineTools = YachiyoDownloadSettingsPlugin.androidCommandlineToolsUrl(getContext());
        String commandlineToolsFallback = YachiyoDownloadSettingsPlugin.officialAndroidCommandlineToolsUrl();
        String commandlineToolsDownload = useLinuxMirror
            ? "wget -q -O commandlinetools.zip " + commandlineTools +
                " || wget -q -O commandlinetools.zip " + commandlineToolsFallback + "; "
            : "wget -q -O commandlinetools.zip " + commandlineTools + "; ";
        String aapt2 = YachiyoDownloadSettingsPlugin.mirrorGithubReleaseUrl(
            getContext(),
            "https://github.com/ReVanced/aapt2/releases/download/v1.0.0/aapt2-arm64-v8a"
        );
        return "set -eu; " + linuxMirrorSetupCommand(useLinuxMirror) +
            "apk add --no-cache openjdk21-jdk gradle android-tools gcompat libstdc++ wget unzip zip; " +
            "export ANDROID_HOME=/opt/android-sdk ANDROID_SDK_ROOT=/opt/android-sdk; " +
            "export PATH=$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/platform-tools:$PATH; " +
            "mkdir -p $ANDROID_HOME/cmdline-tools /root/.gradle; cd /tmp; " +
            commandlineToolsDownload +
            "rm -rf /opt/android-sdk/cmdline-tools/latest /tmp/cmdline-tools; unzip -q commandlinetools.zip; " +
            "mv /tmp/cmdline-tools $ANDROID_HOME/cmdline-tools/latest; " +
            "yes | sdkmanager --sdk_root=$ANDROID_HOME --licenses >/dev/null || true; " +
            "sdkmanager --sdk_root=$ANDROID_HOME 'platform-tools' 'platforms;android-35' 'build-tools;35.0.0'; " +
            "case \"$(uname -m)\" in aarch64|arm64) " +
            "wget -q -O /tmp/aapt2-arm64 " + aapt2 + "; " +
            "echo 'e5b5ff7f0d4f6ecd7fa5d05d77fed3f09f6f1bf80f078b8aada82bc578848561  /tmp/aapt2-arm64' | sha256sum -c -; " +
            "install -m 0755 /tmp/aapt2-arm64 $ANDROID_HOME/build-tools/35.0.0/aapt2; " +
            "printf '%s\\n' 'android.aapt2FromMavenOverride=/opt/android-sdk/build-tools/35.0.0/aapt2' >> /root/.gradle/gradle.properties;; esac; " +
            "java -version; gradle --version; sdkmanager --sdk_root=$ANDROID_HOME --list_installed; $ANDROID_HOME/build-tools/35.0.0/aapt2 version; " +
            "touch /.yachiyo-android-toolchain-v1";
    }

    private String createJobId() {
        return "job_" + java.util.UUID.randomUUID().toString().replace("-", "");
    }

    private CommandResult awaitJob(String id, long waitMs) throws Exception {
        long deadline = System.currentTimeMillis() + waitMs;
        while (System.currentTimeMillis() < deadline) {
            SandboxJobStore.Job job = jobStore.get(id);
            if (job == null) throw new IOException("sandbox_job_not_found");
            if (!SandboxJobStore.STATE_QUEUED.equals(job.state) && !SandboxJobStore.STATE_RUNNING.equals(job.state)) {
                String stdout = readSlice(jobStore.stdout(id), 0, false).text;
                String stderr = readSlice(jobStore.stderr(id), 0, false).text;
                int exitCode = job.exitCode == null ? 1 : job.exitCode;
                return new CommandResult(stdout, stderr, exitCode);
            }
            Thread.sleep(150);
        }
        YachiyoSandboxService.stop(getContext(), id);
        return new CommandResult("", "sandbox_job_wait_timeout", 124);
    }

    /** Trims any incomplete trailing multi-byte UTF-8 sequence so incremental log slices never emit U+FFFD mojibake. */
    static int utf8SafeLength(byte[] bytes, int total) {
        if (bytes == null || total <= 0) return 0;
        int len = Math.min(bytes.length, total);
        if ((bytes[len - 1] & 0x80) == 0) return len;
        int lead = len - 1;
        int minLead = Math.max(0, len - 4);
        while (lead > minLead && (bytes[lead] & 0xC0) == 0x80) {
            lead -= 1;
        }
        int first = bytes[lead] & 0xFF;
        int expectedLen;
        if ((first & 0xE0) == 0xC0) expectedLen = 2;
        else if ((first & 0xF0) == 0xE0) expectedLen = 3;
        else if ((first & 0xF8) == 0xF0) expectedLen = 4;
        else return len;
        return (len - lead) < expectedLen ? lead : len;
    }

    static OutputSlice readSlice(File file, int offset, boolean trimAtEof) throws Exception {
        if (!file.isFile()) return new OutputSlice("", offset);
        long length = file.length();
        int safeOffset = (int) Math.min(Math.max(0, offset), length);
        int amount = (int) Math.min(MAX_OUTPUT_BYTES, length - safeOffset);
        if (amount <= 0) return new OutputSlice("", safeOffset);
        byte[] bytes = new byte[amount];
        try (FileInputStream input = new FileInputStream(file)) {
            long skipped = input.skip(safeOffset);
            if (skipped != safeOffset) throw new IOException("sandbox_job_output_seek_failed");
            int total = 0;
            while (total < amount) {
                int read = input.read(bytes, total, amount - total);
                if (read < 0) break;
                total += read;
            }
            boolean hitChunkCap = (safeOffset + total) < length;
            int validLen = (hitChunkCap || trimAtEof) ? utf8SafeLength(bytes, total) : total;
            return new OutputSlice(new String(bytes, 0, validLen, StandardCharsets.UTF_8), safeOffset + validLen);
        }
    }

    private void emitProgress(String stage, int percent, long transferred, long total) {
        JSObject event = new JSObject();
        event.put("stage", stage);
        event.put("percent", percent);
        event.put("transferred", transferred);
        event.put("total", total);
        notifyListeners("progress", event);
    }

    private JSObject statusObject() {
        return new JSObject()
            .put("success", true)
            .put("state", state)
            .put("installed", installer.isInstalled())
            .put("toolchainReady", toolchainMarker().isFile())
            .put("androidToolchainReady", androidToolchainMarker().isFile())
            .put("androidToolchainSupported", isAndroidSdkHostSupported())
            .put("androidToolchainVariant", androidToolchainVariant())
            .put("workingDirectory", workspace == null ? null : workspace.getAbsolutePath())
            .put("platform", "android-proot-alpine")
            .put("distribution", SandboxDistribution.VERSION)
            .put("freeBytes", new StatFs(getContext().getFilesDir().getAbsolutePath()).getAvailableBytes())
            .put("abi", runtimeAbi());
    }

    private String runtimeAbi() {
        // Emulator ARM translation may differ from the device's preferred ABI. Report what this process actually uses.
        SandboxDistribution.Spec spec = SandboxDistribution.current(getContext().getApplicationInfo().nativeLibraryDir);
        return spec == null ? "unknown" : spec.androidAbi();
    }

    private static JSObject commandResult(CommandResult result) {
        return new JSObject().put("stdout", result.stdout).put("stderr", result.stderr).put("exitCode", result.exitCode);
    }

    private static JSObject fileError(Exception error, String fallback) {
        return new JSObject().put("success", false).put("error", safeError(error, fallback));
    }

    private static String safeError(Exception error, String fallback) {
        String message = error.getMessage();
        return message != null && message.matches("[A-Za-z0-9._-]{1,120}") ? message : fallback;
    }

    private void killProcess() {
        Process process = activeProcess.getAndSet(null);
        if (process != null) {
            process.destroy();
            process.destroyForcibly();
        }
    }

    @Override
    protected void handleOnDestroy() {
        // Persistent jobs belong to YachiyoSandboxService, not the transient WebView plugin.
        executor.shutdownNow();
        ubuntuExecutor.shutdown();
        fileExecutor.shutdownNow();
        super.handleOnDestroy();
    }

    private interface FileConsumer {
        void accept(File file, String relative) throws Exception;
    }

    static boolean shouldSkipWalkDirectory(String dirName, boolean apkScan) {
        if (dirName == null || dirName.isEmpty()) return false;
        if (PRUNED_WALK_DIRS.contains(dirName)) return true;
        if (!apkScan && "build".equals(dirName)) return true;
        return apkScan && APK_PRUNED_BUILD_DIRS.contains(dirName);
    }

    static boolean isLikelyBinary(byte[] bytes, int length) {
        if (bytes == null || length <= 0) return false;
        int actualLength = Math.min(bytes.length, length);
        int limit = Math.min(actualLength, BINARY_PROBE_BYTES);
        int controlCount = 0;
        for (int i = 0; i < limit; i++) {
            int value = bytes[i] & 0xFF;
            if (value == 0) return true;
            if (value < 0x09 || (value > 0x0D && value < 0x20)) controlCount += 1;
        }
        if (controlCount * 10 > limit) return true;
        int decodeLimit = limit;
        if (actualLength > limit) {
            // Avoid falsely rejecting a valid multi-byte UTF-8 sequence split across the 8 KB probe boundary.
            while (decodeLimit > 0 && (bytes[decodeLimit - 1] & 0xC0) == 0x80) decodeLimit -= 1;
            if (decodeLimit > 0 && (bytes[decodeLimit - 1] & 0x80) != 0) decodeLimit -= 1;
        }
        if (decodeLimit <= 0) return false;
        try {
            StandardCharsets.UTF_8.newDecoder()
                .onMalformedInput(CodingErrorAction.REPORT)
                .onUnmappableCharacter(CodingErrorAction.REPORT)
                .decode(ByteBuffer.wrap(bytes, 0, decodeLimit));
            return false;
        } catch (CharacterCodingException invalidUtf8) {
            return true;
        }
    }

    private void walkFiles(File workspaceRoot, File directory, boolean apkScan, FileConsumer consumer) throws Exception {
        if (!directory.isDirectory()) throw new IOException("sandbox_directory_not_found");
        Path root = workspaceRoot.getCanonicalFile().toPath();
        Path startPath = directory.getCanonicalFile().toPath();
        int[] entries = {0};
        Files.walkFileTree(startPath, new SimpleFileVisitor<>() {
            @Override
            public FileVisitResult preVisitDirectory(Path dir, BasicFileAttributes attrs) {
                if (!dir.equals(startPath)) {
                    if (attrs.isSymbolicLink()) return FileVisitResult.SKIP_SUBTREE;
                    Path fileName = dir.getFileName();
                    if (fileName != null && shouldSkipWalkDirectory(fileName.toString(), apkScan)) {
                        return FileVisitResult.SKIP_SUBTREE;
                    }
                }
                return FileVisitResult.CONTINUE;
            }

            @Override
            public FileVisitResult visitFile(Path file, BasicFileAttributes attrs) throws IOException {
                if (++entries[0] > MAX_WALK_ENTRIES) throw new IOException("sandbox_walk_limit");
                if (attrs.isRegularFile() && !attrs.isSymbolicLink()) {
                    Path fileName = file.getFileName();
                    if (fileName != null && fileName.toString().endsWith(".yachiyo.tmp")) {
                        return FileVisitResult.CONTINUE;
                    }
                    try {
                        consumer.accept(file.toFile(), root.relativize(file.toAbsolutePath()).toString().replace(File.separatorChar, '/'));
                    } catch (IOException error) {
                        throw error;
                    } catch (Exception error) {
                        throw new IOException("sandbox_walk_failed", error);
                    }
                }
                return FileVisitResult.CONTINUE;
            }

            @Override
            public FileVisitResult visitFileFailed(Path file, IOException exc) {
                return FileVisitResult.CONTINUE;
            }
        });
    }

    private static Pattern globPattern(String glob) {
        String value = glob == null || glob.trim().isEmpty() ? "*" : glob;
        if (value.length() > 256 || value.indexOf('\0') >= 0) throw new IllegalArgumentException("sandbox_glob_invalid");
        StringBuilder regex = new StringBuilder("^");
        for (int index = 0; index < value.length(); index++) {
            char character = value.charAt(index);
            if (character == '*') regex.append(".*");
            else if (character == '?') regex.append('.');
            else if (".()[]{}+$^|\\".indexOf(character) >= 0) regex.append('\\').append(character);
            else regex.append(character);
        }
        return Pattern.compile(regex.append('$').toString(), Pattern.CASE_INSENSITIVE);
    }

    private record CommandResult(String stdout, String stderr, int exitCode) {}
    static record OutputSlice(String text, int nextOffset) {}

    private static final class StreamCollector implements Runnable {
        private final InputStream input;
        private final ByteArrayOutputStream output = new ByteArrayOutputStream();

        StreamCollector(InputStream input) {
            this.input = input;
        }

        @Override
        public void run() {
            byte[] buffer = new byte[16 * 1024];
            try {
                int read;
                while ((read = input.read(buffer)) >= 0) {
                    int remaining = MAX_OUTPUT_BYTES - output.size();
                    if (remaining > 0) output.write(buffer, 0, Math.min(read, remaining));
                }
            } catch (IOException ignored) {
                // Cancellation closes process streams while collector threads drain.
            }
        }

        String text() {
            String value = new String(output.toByteArray(), StandardCharsets.UTF_8);
            return output.size() >= MAX_OUTPUT_BYTES ? value + "\n[output truncated]" : value;
        }
    }
}
