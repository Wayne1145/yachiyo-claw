package io.github.yachiyoclaw.model;

import android.app.ActivityManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.Parcel;
import android.os.Process;
import android.os.ResultReceiver;
import android.os.StatFs;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import android.content.Intent;
import androidx.core.content.ContextCompat;
import java.lang.ref.WeakReference;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Set;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import androidx.work.Constraints;
import androidx.work.ExistingWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.WorkManager;
import androidx.work.Data;
import io.github.yachiyoclaw.download.DownloadTaskStore;
import io.github.yachiyoclaw.download.DownloadTransfer;
import org.json.JSONArray;
import org.json.JSONObject;

@CapacitorPlugin(name = "YachiyoModelManager")
public final class YachiyoModelManagerPlugin extends Plugin {
    // Generous overall ceiling for a slow device loading a large model; the process must at least appear quickly.
    private static final long INFERENCE_TIMEOUT_MS = 30L * 60L * 1000L;
    private static final long STARTUP_TIMEOUT_MS = 20L * 1000L;
    private static final long HEARTBEAT_STALE_MS = 15L * 1000L;
    private static final long PROCESS_CHECK_INTERVAL_MS = 500L;
    private static final long PROCESS_CRASH_GRACE_MS = 1_500L;
    private static final long HEARTBEAT_STALL_MS = 2L * 60L * 1000L;
    private static final long STALE_INFERENCE_FILE_MS = 2L * 60L * 60L * 1000L;
    private static final long STREAM_POLL_MS = 16L;
    private static final long IDLE_POLL_MS = 50L;
    private static final long WATCHDOG_POLL_MS = 200L;
    private static final long FINAL_BINDER_DRAIN_MS = 150L;
    private static final int MAX_CRASH_FALLBACK_ATTEMPTS = 3;
    private static final CopyOnWriteArrayList<WeakReference<YachiyoModelManagerPlugin>> ACTIVE_INSTANCES =
        new CopyOnWriteArrayList<>();
    private final ExecutorService inferenceExecutor = Executors.newSingleThreadExecutor(runnable -> {
        Thread thread = new Thread(runnable, "yachiyo-model-manager");
        thread.setDaemon(true);
        return thread;
    });
    // Request ids the caller asked to cancel; observed by the wait loop for a clean cancelled state.
    private final Set<String> cancelledRequests = ConcurrentHashMap.newKeySet();
    private final ConcurrentHashMap<String, CountDownLatch> activeSignals = new ConcurrentHashMap<>();
    private volatile long lastKnownInferenceResidentBytes = 0L;
    private HandlerThread eventThread;
    private Handler eventHandler;
    private ModelRegistryStore store;
    private AccelerationCoordinator acceleration;

    @Override
    public void load() {
        store = new ModelRegistryStore(getContext());
        acceleration = new AccelerationCoordinator(getContext());
        ACTIVE_INSTANCES.add(new WeakReference<>(this));
        // Defer ActivityManager process inspection and stale cache cleanup off the main thread;
        // the IPC HandlerThread is created lazily by ensureEventHandler() on first inference.
        try {
            inferenceExecutor.execute(this::clearStaleInferenceFiles);
        } catch (RuntimeException ignored) {
            // Shutdown race; stale files will be cleaned on next launch.
        }
    }

    @Override
    protected void handleOnDestroy() {
        ACTIVE_INSTANCES.removeIf(ref -> ref.get() == null || ref.get() == this);
        inferenceExecutor.shutdownNow();
        synchronized (this) {
            if (eventThread != null) {
                eventThread.quitSafely();
                eventThread = null;
                eventHandler = null;
            }
        }
        super.handleOnDestroy();
    }

    /** Pushes native model download status/completion updates to active WebView listeners. */
    static void dispatchDownloadProgress(
        String jobId,
        String modelId,
        String status,
        long bytesDownloaded,
        long bytesTotal,
        String errorCode
    ) {
        if (ACTIVE_INSTANCES.isEmpty()) return;
        JSObject payload = new JSObject();
        payload.put("jobId", jobId == null ? "" : jobId);
        payload.put("modelId", modelId == null ? "" : modelId);
        payload.put("status", status == null || status.isEmpty() ? "unknown" : status);
        payload.put("bytesDownloaded", Math.max(0L, bytesDownloaded));
        payload.put("bytesTotal", Math.max(0L, bytesTotal));
        if (errorCode != null && !errorCode.isEmpty()) payload.put("errorCode", errorCode);
        for (WeakReference<YachiyoModelManagerPlugin> ref : ACTIVE_INSTANCES) {
            YachiyoModelManagerPlugin plugin = ref.get();
            if (plugin == null) {
                ACTIVE_INSTANCES.remove(ref);
                continue;
            }
            try {
                plugin.notifyListeners("progress", payload);
            } catch (Throwable ignored) {
                // Bridge teardown must never interrupt WorkManager download commits.
            }
        }
    }

    private synchronized Handler ensureEventHandler() {
        if (eventThread == null || !eventThread.isAlive() || eventHandler == null) {
            eventThread = new HandlerThread("yachiyo-model-ipc", Process.THREAD_PRIORITY_MORE_FAVORABLE);
            eventThread.start();
            eventHandler = new Handler(eventThread.getLooper());
        }
        return eventHandler;
    }

    /** Drop IPC files left behind by an inference process that was killed before the caller consumed them. */
    private void clearStaleInferenceFiles() {
        if (isInferenceProcessRunning()) return;
        File directory = new File(getContext().getCacheDir(), "local-inference");
        File[] files = directory.listFiles();
        long cutoff = System.currentTimeMillis() - STALE_INFERENCE_FILE_MS;
        if (files != null) for (File file : files) if (file.lastModified() < cutoff) file.delete();
    }

    @PluginMethod
    public void capabilities(PluginCall call) {
        JSObject result = new JSObject();
        result.put("schemaVersion", 1);
        result.put("runtimes", new JSArray().put("litert-lm").put("llama.cpp").put("mediapipe-text"));
        result.put("formats", new JSArray().put("litertlm").put("gguf").put("tflite"));
        result.put("maxConcurrentFiles", 1);
        result.put("maxConcurrentSegments", io.github.yachiyoclaw.download.YachiyoDownloadSettingsPlugin.threads(getContext()));
        result.put("appPrivateStorage", true);
        result.put("workManager", true);
        result.put("localInference", true);
        call.resolve(result);
    }

    @PluginMethod
    public void deviceProfile(PluginCall call) {
        ActivityManager manager = getContext().getSystemService(ActivityManager.class);
        ActivityManager.MemoryInfo memory = new ActivityManager.MemoryInfo();
        if (manager != null) manager.getMemoryInfo(memory);
        long procAvailable = readProcMemAvailableBytes();
        long effectiveAvailableRam = Math.max(memory.availMem, procAvailable);
        StatFs storage = new StatFs(getContext().getFilesDir().getAbsolutePath());
        JSArray supportedAbis = new JSArray();
        for (String abi : Build.SUPPORTED_ABIS) supportedAbis.put(abi);
        JSObject result = new JSObject();
        result.put("androidApi", Build.VERSION.SDK_INT);
        result.put("supportedAbis", supportedAbis);
        result.put("availableRamBytes", effectiveAvailableRam);
        result.put("ramBytes", memory.totalMem);
        result.put("availableStorageBytes", storage.getAvailableBytes());
        result.put("storageBytes", storage.getTotalBytes());
        result.put("supportedRuntimes", new JSArray().put("litert-lm").put("llama.cpp").put("mediapipe-text"));
        result.put("supportedFormats", new JSArray().put("litertlm").put("gguf").put("tflite"));
        result.put("soc", AccelerationRuntimeSupport.socModel());
        result.put("cpu", Build.HARDWARE);
        result.put("gpu", getContext().getPackageManager().hasSystemFeature(
            android.content.pm.PackageManager.FEATURE_VULKAN_HARDWARE_LEVEL)
            ? "vulkan"
            : (AccelerationRuntimeSupport.hasLiteRtGpuSupport(getContext()) ? "opencl" : ""));
        result.put("npu", AccelerationRuntimeSupport.npuDispatchDirectory(getContext()) == null
            ? "" : AccelerationRuntimeSupport.socModel());
        call.resolve(result);
    }

    @PluginMethod
    public void list(PluginCall call) {
        JSObject result = new JSObject();
        result.put("schemaVersion", 1);
        result.put("jobs", store.list());
        call.resolve(result);
    }

    @PluginMethod
    public void enqueue(PluginCall call) {
        try {
            JSObject input = call.getObject("job");
            if (input == null) throw new IllegalArgumentException("model_job_required");
            JSONObject job = validateAndNormalize(new JSONObject(input.toString()));
            store.save(job);
            DownloadTaskStore.update(
                getContext(),
                job.optString("id"),
                "model",
                job.optString("repository", "本地模型"),
                "queued",
                job.optLong("bytesDownloaded", 0),
                job.optLong("bytesTotal", 0),
                0,
                null
            );
            enqueueWork(getContext(), job.optString("id"));
            call.resolve(new JSObject().put("accepted", true).put("jobId", job.optString("id")));
        } catch (Exception error) {
            call.reject(safeError(error), error);
        }
    }

    @PluginMethod
    public void pause(PluginCall call) {
        transition(call, "paused", true);
    }

    @PluginMethod
    public void cancel(PluginCall call) {
        transition(call, "cancelled", true);
    }

    @PluginMethod
    public void resume(PluginCall call) {
        try {
            String jobId = requireJobId(call.getString("jobId"));
            JSONObject job = store.read(jobId);
            if (job == null) throw new IllegalArgumentException("model_job_not_found");
            long downloaded = job.optLong("bytesDownloaded", 0);
            store.update(jobId, "queued", downloaded, null, null);
            DownloadTaskStore.update(
                getContext(), jobId, "model", job.optString("repository", "本地模型"), "queued",
                downloaded, job.optLong("bytesTotal", 0), 0, null
            );
            enqueueWork(getContext(), jobId);
            call.resolve(new JSObject().put("accepted", true).put("jobId", jobId));
        } catch (Exception error) {
            call.reject(safeError(error), error);
        }
    }

    @PluginMethod
    public void reconcile(PluginCall call) {
        int recovered = 0;
        JSONArray jobs = store.list();
        for (int index = 0; index < jobs.length(); index++) {
            JSONObject job = jobs.optJSONObject(index);
            if (job == null) continue;
            String status = job.optString("status");
            if ("downloading".equals(status) || "queued".equals(status)) {
                enqueueWork(getContext(), job.optString("id"));
                recovered++;
            }
        }
        call.resolve(new JSObject().put("schemaVersion", 1).put("recovered", recovered));
    }

    @PluginMethod
    public void healthCheck(PluginCall call) {
        String modelId = call.getString("modelId", "");
        JSONObject job = store.findCompletedModel(modelId);
        JSObject result = new JSObject();
        if (job == null) {
            result.put("status", "unsupported").put("reason", "local_model_not_downloaded");
        } else {
            File model;
            try {
                model = store.resolveRuntimeFile(job);
            } catch (Exception error) {
                result.put("status", "unsupported").put("reason", safeError(error));
                call.resolve(result);
                return;
            }
            String runtime = LocalModelFormat.runtimeForPath(model.getPath());
            boolean headerHealthy = !"llama.cpp".equals(runtime) || LocalModelFormat.hasValidGgufHeader(model);
            boolean shardsHealthy = !"llama.cpp".equals(runtime) || LocalModelFormat.hasCompleteGgufShardSet(model);
            boolean formatHealthy = runtime != null && headerHealthy && shardsHealthy;
            result.put("status", model.isFile() && formatHealthy ? "supported" : "unsupported");
            if (!model.isFile()) result.put("reason", "local_model_file_missing");
            else if (runtime == null) result.put("reason", "local_model_format_unsupported");
            else if (!headerHealthy) result.put("reason", "local_model_header_invalid");
            else if (!shardsHealthy) result.put("reason", "local_model_shard_missing");
            else result.put("runtime", runtime);
        }
        call.resolve(result);
    }

    @PluginMethod
    public void modelCapabilities(PluginCall call) {
        String modelId = call.getString("modelId", "");
        JSONObject job = store.findCompletedModel(modelId);
        if (job == null) {
            call.reject("local_model_not_downloaded");
            return;
        }
        JSONObject stored = job.optJSONObject("runtimeCapabilities");
        JSObject capabilities = new JSObject();
        capabilities.put("text", stored == null || stored.optBoolean("text", true));
        capabilities.put("vision", stored != null && stored.optBoolean("vision", false));
        capabilities.put("audioInput", stored != null && stored.optBoolean("audioInput", false));
        capabilities.put("speechOutput", stored != null && stored.optBoolean("speechOutput", false));
        capabilities.put("reasoning", stored != null && stored.optBoolean("reasoning", false));
        capabilities.put("toolUse", stored != null && stored.optBoolean("toolUse", false));
        capabilities.put("streaming", stored != null && stored.optBoolean("streaming", false));
        capabilities.put("reasons", stored == null ? new JSONArray() : stored.optJSONArray("reasons"));
        call.resolve(capabilities);
    }

    @PluginMethod
    public void infer(PluginCall call) {
        String modelId = call.getString("modelId", "");
        String requestId = call.getString("requestId", "");
        JSArray messages = call.getArray("messages", new JSArray());
        JSObject tools = call.getObject("tools", new JSObject());
        boolean enableThinking = Boolean.TRUE.equals(call.getBoolean("enableThinking", false));
        boolean ephemeral = Boolean.TRUE.equals(call.getBoolean("ephemeral", false));
        boolean startsPreOpenedThinking = Boolean.TRUE.equals(call.getBoolean("startsPreOpenedThinking", false));
        // Must match the service default; ephemeral auxiliary calls (naming/summary) use a conservative
        // ceiling so llama.cpp can keep the main chat's seq_id=0 KV cache intact on seq_id=1.
        int defaultMaxTokens = ephemeral ? 384 : 2048;
        Integer requestedMaxTokens = call.getInt("maxTokens");
        int maxTokens = (requestedMaxTokens != null && requestedMaxTokens > 0)
            ? requestedMaxTokens
            : defaultMaxTokens;
        int maxContextTokens = call.getInt("maxContextTokens", 0);
        String sessionId = call.getString("sessionId", "");
        inferenceExecutor.execute(() -> {
            try {
                JSONObject job = store.findCompletedModel(modelId);
                if (job == null) throw new IllegalArgumentException("local_model_not_downloaded");
                List<File> models = store.resolveRuntimeFiles(job);
                JSONObject configuration = accelerationConfiguration(modelId, job, models);
                String modelPath = configuration.getString("modelPath");
                JSONArray serializedMessages = new JSONArray(messages.toString());
                boolean multimodal = LocalModelFormat.isLiteRtLm("", modelPath)
                    && messagesContainRecentMultimodalMedia(serializedMessages);
                requireInferenceMemory(modelPath, false, multimodal);
                JSONObject payload = new JSONObject().put("op", "chat").put("modelPath", modelPath)
                    .put("messages", serializedMessages)
                    .put("tools", new JSONObject(tools.toString())).put("requestId", requestId).put("maxTokens", maxTokens)
                    .put("maxContextTokens", maxContextTokens)
                    .put("enableThinking", enableThinking)
                    .put("ephemeral", ephemeral)
                    .put("multimodal", multimodal)
                    .put("startsPreOpenedThinking", startsPreOpenedThinking)
                    .put("sessionId", sessionId == null ? "" : sessionId)
                    .put("totalRamBytes", totalDeviceRamBytes())
                    .put("configuration", configuration);
                JSObject result = runWithBackendCrashFallback(payload, requestId, modelId, false);
                rememberInferenceResidentBytes(result);
                acceleration.recordPerformance(modelId, configuration.optJSONObject("profile"), result.optJSONObject("acceleration"));
                if (!requestId.isBlank()) result.put("requestId", requestId);
                call.resolve(result);
            } catch (Throwable error) {
                Exception cause = error instanceof Exception ? (Exception) error : new RuntimeException(error);
                call.reject(safeError(error), cause);
            }
        });
    }

    @PluginMethod
    public void loadModel(PluginCall call) {
        String modelId = call.getString("modelId", "");
        int maxContextTokens = call.getInt("maxContextTokens", 0);
        String requestId = "load-" + java.util.UUID.randomUUID();
        inferenceExecutor.execute(() -> {
            try {
                JSONObject job = store.findCompletedModel(modelId);
                if (job == null) throw new IllegalArgumentException("local_model_not_downloaded");
                List<File> models = store.resolveRuntimeFiles(job);
                JSONObject configuration = accelerationConfiguration(modelId, job, models);
                String modelPath = configuration.getString("modelPath");
                boolean eager = requireInferenceMemory(modelPath, true);
                JSONObject payload = new JSONObject().put("op", "load").put("modelId", modelId)
                    .put("modelPath", modelPath).put("requestId", requestId).put("eager", eager)
                    .put("maxContextTokens", maxContextTokens)
                    .put("totalRamBytes", totalDeviceRamBytes())
                    .put("configuration", configuration);
                JSObject result = runWithBackendCrashFallback(payload, requestId, modelId, eager);
                rememberInferenceResidentBytes(result);
                result.put("modelId", modelId);
                call.resolve(result);
            } catch (Throwable error) {
                Exception cause = error instanceof Exception ? (Exception) error : new RuntimeException(error);
                call.reject(safeError(error), cause);
            }
        });
    }

    @PluginMethod
    public void runtimeState(PluginCall call) {
        String modelId = call.getString("modelId", "");
        String requestId = "status-" + java.util.UUID.randomUUID();
        inferenceExecutor.execute(() -> {
            try {
                JSONObject job = store.findCompletedModel(modelId);
                if (job == null) throw new IllegalArgumentException("local_model_not_downloaded");
                if (!isInferenceProcessRunning()) {
                    call.resolve(new JSObject()
                        .put("modelId", modelId)
                        .put("loaded", false)
                        .put("runtime", "")
                        .put("eager", false)
                        .put("modelBytes", 0L)
                        .put("residentBytes", 0L)
                        .put("loadDurationMs", 0L)
                        .put("acceleration", new JSObject()));
                    return;
                }
                List<File> models = store.resolveRuntimeFiles(job);
                String modelPath = models.get(0).getPath();
                JSONArray modelPaths = new JSONArray();
                for (File model : models) modelPaths.put(model.getPath());
                JSONObject payload = new JSONObject().put("op", "status").put("modelId", modelId)
                    .put("modelPath", modelPath).put("modelPaths", modelPaths).put("requestId", requestId);
                JSObject result = runInIsolatedProcess(payload, requestId, modelId);
                rememberInferenceResidentBytes(result);
                result.put("modelId", modelId);
                call.resolve(result);
            } catch (Throwable error) {
                Exception cause = error instanceof Exception ? (Exception) error : new RuntimeException(error);
                call.reject(safeError(error), cause);
            }
        });
    }

    @PluginMethod
    public void accelerationSettings(PluginCall call) {
        try {
            String modelId = call.getString("modelId", "");
            if (modelId.isBlank()) throw new IllegalArgumentException("model_id_required");
            call.resolve(JSObject.fromJSONObject(acceleration.settings(modelId)));
        } catch (Exception error) {
            call.reject(safeError(error), error);
        }
    }

    @PluginMethod
    public void setAccelerationSettings(PluginCall call) {
        try {
            String modelId = call.getString("modelId", "");
            if (modelId.isBlank()) throw new IllegalArgumentException("model_id_required");
            acceleration.saveSettings(
                modelId,
                call.getString("mode", AccelerationPolicy.MODE_AUTO),
                call.getString("requestedBackend", AccelerationPolicy.BACKEND_AUTO));
            call.resolve(JSObject.fromJSONObject(acceleration.settings(modelId)));
        } catch (Exception error) {
            call.reject(safeError(error), error);
        }
    }

    @PluginMethod
    public void optimizeModel(PluginCall call) {
        String modelId = call.getString("modelId", "");
        inferenceExecutor.execute(() -> {
            try {
                JSONObject job = store.findCompletedModel(modelId);
                if (job == null) throw new IllegalArgumentException("local_model_not_downloaded");
                List<File> models = store.resolveRuntimeFiles(job);
                for (File model : models) requireInferenceMemory(model.getPath(), false);
                JSONObject profile = acceleration.optimize(modelId, job, models,
                    request -> runBenchmarkRequest(modelId, request));
                call.resolve(JSObject.fromJSONObject(profile));
            } catch (Throwable error) {
                Exception cause = error instanceof Exception ? (Exception) error : new RuntimeException(error);
                call.reject(safeError(error), cause);
            }
        });
    }

    @PluginMethod
    public void cancelInference(PluginCall call) {
        String requestId = call.getString("requestId", "");
        // Flag the request and wake the wait latch so cancellation responds immediately, then stop native work.
        if (requestId != null && !requestId.isEmpty()) {
            cancelledRequests.add(requestId);
            CountDownLatch signal = activeSignals.get(requestId);
            if (signal != null) signal.countDown();
        }
        if (isInferenceProcessRunning()) {
            startInferenceServiceQuietly(new Intent(getContext(), LocalInferenceService.class)
                .setAction(LocalInferenceService.ACTION_CANCEL)
                .putExtra(LocalInferenceService.EXTRA_REQUEST_ID, requestId));
        }
        call.resolve(new JSObject().put("cancelled", true));
    }

    @PluginMethod
    public void embed(PluginCall call) {
        String modelId = call.getString("modelId", "");
        JSArray texts = call.getArray("texts", new JSArray());
        inferenceExecutor.execute(() -> {
            try {
                if (texts.length() == 0 || texts.length() > 32) throw new IllegalArgumentException("embedding_batch_invalid");
                int totalCharacters = 0;
                for (int index = 0; index < texts.length(); index++) {
                    String text = texts.getString(index);
                    if (text == null || text.length() > 8192) throw new IllegalArgumentException("embedding_text_invalid");
                    totalCharacters = Math.addExact(totalCharacters, text.length());
                }
                if (totalCharacters > 65536) throw new IllegalArgumentException("embedding_batch_too_large");
                JSONObject job = store.findCompletedModel(modelId);
                if (job == null) throw new IllegalArgumentException("local_embedding_model_not_downloaded");
                String modelPath = job.getString("modelPath");
                if (!modelPath.toLowerCase().endsWith(".tflite")) throw new IllegalArgumentException("local_model_not_embedding_model");
                // Embedding uses the same disposable-process isolation as chat so a TFLite/MediaPipe native fault cannot kill the UI.
                String requestId = java.util.UUID.randomUUID().toString();
                JSONObject payload = new JSONObject().put("op", "embed").put("modelPath", modelPath)
                    .put("texts", new JSONArray(texts.toString())).put("requestId", requestId);
                JSObject result = runInIsolatedProcess(payload, requestId, modelId);
                call.resolve(new JSObject().put("modelId", modelId).put("embeddings", result.getJSONArray("embeddings")));
            } catch (Exception error) {
                call.reject(safeError(error), error);
            }
        });
    }

    /**
     * Writes the request to app-private storage, starts the {@code :local_model} process, and waits for a
     * result or error file. Detects: a startup that never produces the process, a process that crashes
     * after being observed (native SIGSEGV), an explicit user cancellation, and the overall timeout.
     * Temporary files are always removed.
     */
    private JSObject runInIsolatedProcess(JSONObject payload, String requestId, String modelId) throws Exception {
        return runInIsolatedProcess(payload, requestId, requestId, modelId);
    }

    private JSObject runInIsolatedProcess(JSONObject payload, String requestId, String ipcFileId, String modelId) throws Exception {
        File directory = new File(getContext().getCacheDir(), "local-inference");
        if (!directory.isDirectory() && !directory.mkdirs()) throw new IllegalStateException("local_inference_storage_unavailable");
        String safeId = requestId != null && requestId.matches("[A-Za-z0-9._-]{1,100}") ? requestId : java.util.UUID.randomUUID().toString();
        String safeFileId = ipcFileId != null && ipcFileId.matches("[A-Za-z0-9._-]{1,110}") ? ipcFileId : safeId;
        File request = new File(directory, safeFileId + ".json");
        File resultFile = new File(request.getPath() + ".result");
        File errorFile = new File(request.getPath() + ".error");
        File heartbeatFile = new File(request.getPath() + ".heartbeat");
        File progressFile = new File(request.getPath() + ".progress");
        File streamFile = new File(request.getPath() + ".stream");
        Files.deleteIfExists(resultFile.toPath());
        Files.deleteIfExists(errorFile.toPath());
        Files.deleteIfExists(heartbeatFile.toPath());
        Files.deleteIfExists(progressFile.toPath());
        Files.deleteIfExists(streamFile.toPath());
        boolean track = requestId != null && !requestId.isEmpty();
        if (track) cancelledRequests.remove(requestId); // clear any stale flag before a fresh run
        boolean isChatOp = "chat".equals(payload.optString("op", "chat"));
        CountDownLatch completionSignal = new CountDownLatch(1);
        AtomicBoolean sawBinderDelta = new AtomicBoolean(false);
        AtomicBoolean sawBinderProgress = new AtomicBoolean(false);
        AtomicBoolean callSettled = new AtomicBoolean(false);
        if (track) activeSignals.put(requestId, completionSignal);
        ResultReceiver ipcReceiver = createIpcEventReceiver(
            modelId,
            safeId,
            isChatOp,
            sawBinderDelta,
            sawBinderProgress,
            callSettled,
            completionSignal
        );
        try (Utf8StreamTailer tailer = new Utf8StreamTailer()) {
            ThinkingStreamSplitter fileThinkingSplitter = isChatOp
                ? new ThinkingStreamSplitter(
                    payload.optBoolean("enableThinking", false),
                    payload.optBoolean("startsPreOpenedThinking", false)
                )
                : null;
            Files.write(request.toPath(), payload.toString().getBytes(StandardCharsets.UTF_8));
            Intent serviceIntent = new Intent(getContext(), LocalInferenceService.class)
                .putExtra(LocalInferenceService.EXTRA_REQUEST, request.getAbsolutePath())
                .putExtra(LocalInferenceService.EXTRA_REQUEST_ID, safeId);
            if (ipcReceiver != null) {
                serviceIntent.putExtra(LocalInferenceService.EXTRA_EVENT_RECEIVER, ipcReceiver);
            }
            startInferenceService(serviceIntent);
            long startedAt = System.currentTimeMillis();
            long deadline = startedAt + INFERENCE_TIMEOUT_MS;
            boolean heartbeatSeen = false;
            long lastProcessCheckAt = 0L;
            boolean lastProcessAlive = true;
            long processMissingSince = 0L;
            long progressModified = 0L;
            while (!resultFile.isFile() && !errorFile.isFile()) {
                if (track && cancelledRequests.remove(requestId)) throw new IllegalStateException("local_inference_cancelled");
                long now = System.currentTimeMillis();
                long heartbeatAge = 0L;
                if (sawBinderDelta.get() || sawBinderProgress.get()) {
                    heartbeatSeen = true;
                }
                if (heartbeatFile.isFile()) {
                    heartbeatSeen = true;
                    heartbeatAge = now - heartbeatFile.lastModified();
                    if (heartbeatAge > HEARTBEAT_STALL_MS) {
                        throw new IllegalStateException("local_inference_stalled");
                    }
                }
                // Throttle ActivityManager Binder IPC to ~2 Hz while keeping crash detection responsive.
                if (heartbeatSeen && (now - lastProcessCheckAt >= PROCESS_CHECK_INTERVAL_MS || heartbeatAge > HEARTBEAT_STALE_MS)) {
                    lastProcessCheckAt = now;
                    lastProcessAlive = isInferenceProcessRunning();
                    if (!lastProcessAlive && heartbeatAge > HEARTBEAT_STALE_MS) {
                        throw new IllegalStateException("local_inference_process_crashed");
                    }
                }
                if (heartbeatSeen && !lastProcessAlive) {
                    if (processMissingSince == 0L) processMissingSince = now;
                    else if (now - processMissingSince >= PROCESS_CRASH_GRACE_MS
                        && !resultFile.isFile() && !errorFile.isFile() && !isInferenceProcessRunning()) {
                        throw new IllegalStateException("local_inference_process_crashed");
                    }
                } else {
                    processMissingSince = 0L;
                }
                // File-based tailer fallback when Binder ResultReceiver is unavailable or inactive.
                if (isChatOp && !sawBinderDelta.get() && streamFile.isFile()) {
                    String chunk = tailer.readAvailable(streamFile);
                    if (tailer.consumeTruncated() && fileThinkingSplitter != null) {
                        fileThinkingSplitter = new ThinkingStreamSplitter(
                            payload.optBoolean("enableThinking", false),
                            payload.optBoolean("startsPreOpenedThinking", false)
                        );
                        emitInferDelta(modelId, safeId, "", ThinkingStreamSplitter.KIND_RESET);
                    }
                    if (!chunk.isEmpty() && fileThinkingSplitter != null) {
                        fileThinkingSplitter.push(chunk, (kind, piece) -> emitInferDelta(modelId, safeId, piece, kind));
                    }
                }
                if (!sawBinderProgress.get() && progressFile.isFile() && progressFile.lastModified() != progressModified) {
                    progressModified = progressFile.lastModified();
                    try {
                        JSObject progress = new JSObject(new String(Files.readAllBytes(progressFile.toPath()), StandardCharsets.UTF_8));
                        progress.put("modelId", modelId);
                        notifyListeners("loadProgress", progress);
                    } catch (Exception ignored) {
                        // The service may be replacing the small progress file while it is read.
                    }
                }
                if (!heartbeatSeen && now - startedAt > STARTUP_TIMEOUT_MS) throw new IllegalStateException("local_inference_start_timeout");
                if (now > deadline) throw new IllegalStateException("local_inference_timeout");
                long waitMs = ipcReceiver != null
                    ? WATCHDOG_POLL_MS
                    : (isChatOp && heartbeatSeen ? STREAM_POLL_MS : IDLE_POLL_MS);
                if (completionSignal.getCount() == 0L) {
                    Thread.sleep(IDLE_POLL_MS);
                } else {
                    completionSignal.await(waitMs, TimeUnit.MILLISECONDS);
                }
            }
            if (errorFile.isFile()) throw new IllegalStateException(new String(Files.readAllBytes(errorFile.toPath()), StandardCharsets.US_ASCII));
            if (ipcReceiver != null && isChatOp && completionSignal.getCount() > 0L) {
                // Ensure any final FIFO-ordered Binder EVENT_DELTA queued ahead of EVENT_FINISHED has been dispatched.
                completionSignal.await(FINAL_BINDER_DRAIN_MS, TimeUnit.MILLISECONDS);
            }
            if (isChatOp && !sawBinderDelta.get() && streamFile.isFile()) {
                String tail = tailer.drainFinal(streamFile);
                if (tailer.consumeTruncated() && fileThinkingSplitter != null) {
                    fileThinkingSplitter = new ThinkingStreamSplitter(
                        payload.optBoolean("enableThinking", false),
                        payload.optBoolean("startsPreOpenedThinking", false)
                    );
                    emitInferDelta(modelId, safeId, "", ThinkingStreamSplitter.KIND_RESET);
                }
                if (fileThinkingSplitter != null) {
                    if (!tail.isEmpty()) {
                        fileThinkingSplitter.push(tail, (kind, piece) -> emitInferDelta(modelId, safeId, piece, kind));
                    }
                    fileThinkingSplitter.finish((kind, piece) -> emitInferDelta(modelId, safeId, piece, kind));
                }
            }
            return new JSObject(new String(Files.readAllBytes(resultFile.toPath()), StandardCharsets.UTF_8));
        } finally {
            callSettled.set(true);
            if (track) {
                activeSignals.remove(requestId, completionSignal);
                cancelledRequests.remove(requestId);
            }
            resultFile.delete();
            errorFile.delete();
            heartbeatFile.delete();
            progressFile.delete();
            streamFile.delete();
            request.delete();
        }
    }

    private ResultReceiver createIpcEventReceiver(
        String modelId,
        String requestId,
        boolean isChatOp,
        AtomicBoolean sawBinderDelta,
        AtomicBoolean sawBinderProgress,
        AtomicBoolean callSettled,
        CountDownLatch completionSignal
    ) {
        try {
            ResultReceiver local = new ResultReceiver(ensureEventHandler()) {
                @Override
                protected void onReceiveResult(int resultCode, Bundle resultData) {
                    if (resultCode == LocalInferenceService.EVENT_FINISHED) {
                        completionSignal.countDown();
                        return;
                    }
                    if (callSettled.get() || resultData == null) return;
                    if (resultCode == LocalInferenceService.EVENT_DELTA) {
                        if (!isChatOp) return;
                        String kind = resultData.getString(LocalInferenceService.KEY_KIND, StreamDeltaBatcher.KIND_TEXT);
                        if (ThinkingStreamSplitter.KIND_RESET.equals(kind)) {
                            sawBinderDelta.set(true);
                            emitInferDelta(modelId, requestId, "", ThinkingStreamSplitter.KIND_RESET);
                            return;
                        }
                        String chunk = resultData.getString(LocalInferenceService.KEY_DELTA);
                        if (chunk == null || chunk.isEmpty()) return;
                        sawBinderDelta.set(true);
                        emitInferDelta(modelId, requestId, chunk, kind);
                    } else if (resultCode == LocalInferenceService.EVENT_PROGRESS) {
                        sawBinderProgress.set(true);
                        JSObject progress = new JSObject();
                        progress.put("stage", resultData.getString(LocalInferenceService.KEY_STAGE, "starting"));
                        progress.put("percent", resultData.getInt(LocalInferenceService.KEY_PERCENT, 0));
                        progress.put("indeterminate", resultData.getBoolean(LocalInferenceService.KEY_INDETERMINATE, false));
                        progress.put("modelId", modelId);
                        notifyListeners("loadProgress", progress);
                    }
                }
            };
            return toCrossProcessReceiver(local);
        } catch (Throwable ignored) {
            return null;
        }
    }

    /** Strips the anonymous ResultReceiver subclass so the isolated :local_model process can unparcel it safely. */
    private static ResultReceiver toCrossProcessReceiver(ResultReceiver local) {
        Parcel parcel = Parcel.obtain();
        try {
            local.writeToParcel(parcel, 0);
            parcel.setDataPosition(0);
            return ResultReceiver.CREATOR.createFromParcel(parcel);
        } finally {
            parcel.recycle();
        }
    }

    private void emitInferDelta(String modelId, String requestId, String chunk, String kind) {
        JSObject delta = new JSObject();
        delta.put("modelId", modelId);
        delta.put("requestId", requestId);
        delta.put("delta", chunk);
        String resolvedKind = "reset".equals(kind)
            ? "reset"
            : (StreamDeltaBatcher.KIND_REASONING.equals(kind)
                ? StreamDeltaBatcher.KIND_REASONING
                : StreamDeltaBatcher.KIND_TEXT);
        delta.put("kind", resolvedKind);
        notifyListeners("inferDelta", delta);
    }

    private JSObject runWithBackendCrashFallback(
        JSONObject payload,
        String requestId,
        String modelId,
        boolean eager
    ) throws Exception {
        IllegalStateException lastCrash = null;
        boolean retriedAfterRestart = false;
        boolean isChatOp = "chat".equals(payload.optString("op", "chat"));
        int retryNonce = 0;
        for (int attempt = 0; attempt < MAX_CRASH_FALLBACK_ATTEMPTS; attempt++) {
            String ipcFileId = retryNonce == 0 ? requestId : requestId + "-r" + retryNonce;
            try {
                return runInIsolatedProcess(payload, requestId, ipcFileId, modelId);
            } catch (IllegalStateException error) {
                if (LiteRtSessionPolicy.shouldRetrySameBackendWithoutQuarantine(error.getMessage())
                    && !retriedAfterRestart) {
                    // Previous turn's cancel watchdog restarted :local_model while this request was queued;
                    // retry once on the same backend without falsely quarantining GPU/NPU.
                    retriedAfterRestart = true;
                    lastKnownInferenceResidentBytes = 0L;
                    retryNonce++;
                    if (isChatOp) emitInferDelta(modelId, requestId, "", "reset");
                    attempt--;
                    continue;
                }
                if (!"local_inference_process_crashed".equals(error.getMessage())) throw error;
                lastCrash = error;
                lastKnownInferenceResidentBytes = 0L;
                JSONObject configuration = payload.optJSONObject("configuration");
                if (configuration == null) throw error;
                JSONObject fallback = acceleration.quarantineAndFallback(
                    modelId,
                    configuration.optJSONObject("profile"),
                    configuration.optString("selectedBackend"),
                    "native_process_crash");
                String fallbackPath = fallback.getString("modelPath");
                boolean fallbackMultimodal = LocalModelFormat.isLiteRtLm("", fallbackPath)
                    && payload.optBoolean("multimodal", false);
                boolean effectiveEager = requireInferenceMemory(fallbackPath, eager, fallbackMultimodal);
                replaceJsonObject(configuration, fallback);
                payload.put("modelPath", fallbackPath).put("configuration", configuration);
                if (payload.has("eager")) payload.put("eager", effectiveEager);
                retryNonce++;
                if (isChatOp) emitInferDelta(modelId, requestId, "", "reset");
            }
        }
        throw lastCrash != null ? lastCrash : new IllegalStateException("local_inference_process_crashed");
    }

    private static void replaceJsonObject(JSONObject target, JSONObject source) {
        List<String> existing = new java.util.ArrayList<>();
        for (java.util.Iterator<String> keys = target.keys(); keys.hasNext();) existing.add(keys.next());
        for (String key : existing) target.remove(key);
        for (java.util.Iterator<String> keys = source.keys(); keys.hasNext();) {
            String key = keys.next();
            try { target.put(key, source.opt(key)); } catch (org.json.JSONException impossible) {
                throw new IllegalStateException("local_acceleration_configuration_invalid", impossible);
            }
        }
    }

    @PluginMethod
    public void unload(PluginCall call) {
        inferenceExecutor.execute(() -> {
            lastKnownInferenceResidentBytes = 0L;
            if (isInferenceProcessRunning()) {
                startInferenceServiceQuietly(new Intent(getContext(), LocalInferenceService.class).setAction(LocalInferenceService.ACTION_UNLOAD));
            }
            call.resolve();
        });
    }

    private JSONObject accelerationConfiguration(String modelId, JSONObject job, List<File> models) throws Exception {
        JSONObject profile = acceleration.ensureProfile(modelId, job, models,
            request -> runBenchmarkRequest(modelId, request));
        return acceleration.runtimeConfiguration(modelId, profile);
    }

    private JSONObject runBenchmarkRequest(String modelId, JSONObject request) throws Exception {
        String requestId = "benchmark-" + java.util.UUID.randomUUID();
        request.put("requestId", requestId);
        return new JSONObject(runInIsolatedProcess(request, requestId, modelId).toString());
    }

    @PluginMethod
    public void deleteModel(PluginCall call) {
        String modelId = call.getString("modelId", "");
        inferenceExecutor.execute(() -> {
            try {
                lastKnownInferenceResidentBytes = 0L;
                if (isInferenceProcessRunning()) {
                    startInferenceServiceQuietly(
                        new Intent(getContext(), LocalInferenceService.class).setAction(LocalInferenceService.ACTION_UNLOAD)
                    );
                    waitForInferenceUnloadBeforeDelete();
                }
                JSONObject existing = store.findCompletedModel(modelId);
                if (existing != null) {
                    try {
                        for (File file : store.resolveRuntimeFiles(existing)) {
                            if (LocalModelFormat.isLiteRtLm("", file.getPath())) {
                                LiteRtLmRunner.clearCacheForModel(getContext(), file.getPath());
                            }
                        }
                    } catch (Exception ignored) {}
                }
                acceleration.clearProfile(modelId);
                store.deleteModel(modelId);
                call.resolve();
            } catch (Exception error) {
                call.reject(safeError(error), error);
            }
        });
    }

    private void waitForInferenceUnloadBeforeDelete() {
        long deadline = System.currentTimeMillis() + 3_000L;
        while (System.currentTimeMillis() < deadline && isInferenceProcessRunning()) {
            try {
                JSONObject statusPayload = new JSONObject()
                    .put("op", "status")
                    .put("modelPath", "")
                    .put("requestId", "unload-sync-" + java.util.UUID.randomUUID());
                JSObject status = runInIsolatedProcess(statusPayload, statusPayload.getString("requestId"), "");
                if (!status.optBoolean("loaded", false)) {
                    return;
                }
            } catch (Exception ignored) {
                // Process may have stopped cleanly right after ACTION_UNLOAD completed.
                if (!isInferenceProcessRunning()) return;
            }
            try {
                Thread.sleep(100L);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                return;
            }
        }
    }

    private void transition(PluginCall call, String status, boolean cancelWork) {
        try {
            String jobId = requireJobId(call.getString("jobId"));
            JSONObject job = store.read(jobId);
            if (job == null) throw new IllegalArgumentException("model_job_not_found");
            long downloaded = job.optLong("bytesDownloaded", 0);
            // Persist the terminal state before cancelling WorkManager so an in-flight worker can no
            // longer commit progress after the user cancels the task.
            store.update(jobId, status, downloaded, null, null);
            if (cancelWork) WorkManager.getInstance(getContext()).cancelUniqueWork(workName(jobId));
            if ("cancelled".equals(status)) {
                discardDownloadArtifacts(job);
                downloaded = 0;
                store.update(jobId, status, 0, null, null);
            }
            DownloadTaskStore.update(
                getContext(),
                jobId,
                "model",
                job.optString("repository", "本地模型"),
                status,
                downloaded,
                job.optLong("bytesTotal", 0),
                0,
                null
            );
            dispatchDownloadProgress(jobId, job.optString("modelId"), status, downloaded, job.optLong("bytesTotal", 0), null);
            call.resolve(new JSObject().put("accepted", true).put("jobId", jobId));
        } catch (Exception error) {
            call.reject(safeError(error), error);
        }
    }

    private void discardDownloadArtifacts(JSONObject job) throws Exception {
        File directory = store.modelDirectory(job);
        JSONArray artifacts = job.optJSONArray("artifacts");
        if (artifacts == null) return;
        for (int index = 0; index < artifacts.length(); index++) {
            JSONObject artifact = artifacts.optJSONObject(index);
            if (artifact == null) continue;
            DownloadTransfer.discard(ModelDownloadPolicy.resolveArtifact(directory, artifact.optString("path")));
        }
    }

    private JSONObject validateAndNormalize(JSONObject job) throws Exception {
        String id = requireJobId(job.optString("id"));
        String modelId = job.optString("modelId");
        String repository = job.optString("repository");
        String revision = job.optString("revision");
        if (modelId.trim().isEmpty() || repository.trim().isEmpty() || revision.trim().isEmpty()) throw new IllegalArgumentException("model_identity_invalid");
        JSONArray artifacts = job.optJSONArray("artifacts");
        if (artifacts == null || artifacts.length() == 0 || artifacts.length() > 32) throw new IllegalArgumentException("model_artifacts_invalid");
        long total = 0;
        boolean runnable = false;
        for (int index = 0; index < artifacts.length(); index++) {
            JSONObject artifact = artifacts.getJSONObject(index);
            ModelDownloadPolicy.requireInitialUrl(artifact.optString("downloadUrl"));
            artifact.put("sha256", ModelDownloadPolicy.requireSha256(artifact.optString("sha256")));
            long size = ModelDownloadPolicy.requireSize(artifact.optLong("sizeBytes", -1));
            total = Math.addExact(total, size);
            if (total > ModelDownloadPolicy.MAX_MODEL_BYTES) throw new IllegalArgumentException("model_too_large");
            String path = artifact.optString("path");
            ModelDownloadPolicy.resolveArtifact(store.modelDirectory(job), path);
            artifact.put("completedBytes", Math.max(0, artifact.optLong("completedBytes", 0)));
            runnable |= LocalModelFormat.isRunnableArtifact(artifact.optString("format"), path);
        }
        if (!runnable) throw new IllegalArgumentException("runnable_model_artifact_required");
        job.put("id", id).put("status", "queued").put("bytesTotal", total).put("bytesDownloaded", 0).put("updatedAt", System.currentTimeMillis());
        return job;
    }

    private static void enqueueWork(android.content.Context context, String jobId) {
        Constraints constraints = io.github.yachiyoclaw.download.YachiyoDownloadSettingsPlugin.constraints(context);
        OneTimeWorkRequest request = new OneTimeWorkRequest.Builder(YachiyoModelDownloadWorker.class)
            .setConstraints(constraints)
            .setInputData(new Data.Builder().putString(YachiyoModelDownloadWorker.KEY_JOB_ID, jobId).build())
            .addTag(workName(jobId))
            .build();
        WorkManager.getInstance(context).enqueueUniqueWork(workName(jobId), ExistingWorkPolicy.REPLACE, request);
    }

    /** Replaces active model workers after the global Wi-Fi-only constraint changes. */
    public static void reapplyActiveDownloadConstraints(android.content.Context context) {
        JSONArray jobs = new ModelRegistryStore(context).list();
        for (int index = 0; index < jobs.length(); index++) {
            JSONObject job = jobs.optJSONObject(index);
            if (job == null) continue;
            String status = job.optString("status", "");
            if ("queued".equals(status) || "downloading".equals(status)) {
                enqueueWork(context, requireJobId(job.optString("id")));
            }
        }
    }

    private static String workName(String id) {
        return "yachiyo-model-" + id;
    }

    private static String requireJobId(String value) {
        if (value == null || !value.matches("[A-Za-z0-9._-]{1,100}")) throw new IllegalArgumentException("model_job_id_invalid");
        return value;
    }

    private boolean requireInferenceMemory(String modelPath, boolean eager) {
        return requireInferenceMemory(modelPath, eager, false);
    }

    private boolean requireInferenceMemory(String modelPath, boolean eager, boolean multimodal) {
        File model = new File(modelPath);
        if (!model.isFile() || model.length() <= 0) throw new IllegalStateException("local_model_file_missing");
        ActivityManager manager = getContext().getSystemService(ActivityManager.class);
        if (manager == null) throw new IllegalStateException("local_model_memory_status_unavailable");
        ActivityManager.MemoryInfo memory = new ActivityManager.MemoryInfo();
        manager.getMemoryInfo(memory);
        long procAvailable = readProcMemAvailableBytes();
        long effectiveAvailable = Math.max(memory.availMem, procAvailable);
        long reusableProcessBytes = inferenceProcessResidentBytes();
        LocalModelMemoryPolicy.Decision decision = LocalModelMemoryPolicy.decide(
            memory.totalMem, effectiveAvailable, model.length(), eager, reusableProcessBytes, multimodal);
        // OEM lowMemory thresholds are advisory and often trigger well before mmap inference is unsafe.
        if (!decision.runnable()) throw new IllegalStateException("local_model_memory_insufficient");
        return decision.eager();
    }

    /** Matches LiteRtLmRunner's 2-user-turn multimodal window so pure-text follow-ups avoid vision RAM overhead. */
    private static boolean messagesContainRecentMultimodalMedia(JSONArray messages) {
        if (messages == null || messages.length() == 0) return false;
        java.util.List<String> roles = new java.util.ArrayList<>(messages.length());
        for (int index = 0; index < messages.length(); index++) {
            JSONObject message = messages.optJSONObject(index);
            roles.add(message == null ? "" : message.optString("role", ""));
        }
        java.util.Set<Integer> eligible = LiteRtLmRunner.computeRecentMediaEligibleMessageIndices(roles);
        for (int index : eligible) {
            JSONObject message = messages.optJSONObject(index);
            if (message == null) continue;
            JSONArray parts = message.optJSONArray("content");
            if (parts == null) continue;
            for (int partIndex = 0; partIndex < parts.length(); partIndex++) {
                JSONObject part = parts.optJSONObject(partIndex);
                if (part == null) continue;
                String type = part.optString("type");
                if (("image".equals(type) || "audio".equals(type)) && !part.optString("data").isBlank()) {
                    return true;
                }
            }
        }
        return false;
    }

    private long totalDeviceRamBytes() {
        ActivityManager manager = getContext().getSystemService(ActivityManager.class);
        if (manager == null) return 0L;
        ActivityManager.MemoryInfo memory = new ActivityManager.MemoryInfo();
        manager.getMemoryInfo(memory);
        return Math.max(0L, memory.totalMem);
    }

    private static long readProcMemAvailableBytes() {
        File meminfo = new File("/proc/meminfo");
        if (!meminfo.isFile()) return -1L;
        try {
            return LocalModelMemoryPolicy.parseProcMemAvailableBytes(
                new String(Files.readAllBytes(meminfo.toPath()), StandardCharsets.US_ASCII));
        } catch (Throwable ignored) {
            return -1L;
        }
    }

    private void rememberInferenceResidentBytes(JSObject result) {
        if (result == null) return;
        long bytes = result.optLong("residentBytes", 0L);
        if (bytes <= 0L) {
            JSONObject accel = result.optJSONObject("acceleration");
            if (accel != null) bytes = accel.optLong("residentBytes", 0L);
        }
        if (bytes > 0L) {
            lastKnownInferenceResidentBytes = bytes;
        } else if (result.has("loaded") && !result.optBoolean("loaded", false)) {
            lastKnownInferenceResidentBytes = 0L;
        }
    }

    private long inferenceProcessResidentBytes() {
        ActivityManager manager = getContext().getSystemService(ActivityManager.class);
        if (manager == null) {
            lastKnownInferenceResidentBytes = 0L;
            return 0L;
        }
        List<ActivityManager.RunningAppProcessInfo> processes = manager.getRunningAppProcesses();
        if (processes == null) {
            lastKnownInferenceResidentBytes = 0L;
            return 0L;
        }
        String expected = getContext().getPackageName() + ":local_model";
        for (ActivityManager.RunningAppProcessInfo process : processes) {
            if (!expected.equals(process.processName)) continue;
            try {
                android.os.Debug.MemoryInfo[] infos = manager.getProcessMemoryInfo(new int[] { process.pid });
                if (infos != null && infos.length > 0 && infos[0] != null) {
                    long measured = Math.max(0L, infos[0].getTotalPss()) * 1024L;
                    if (measured > 0L) {
                        lastKnownInferenceResidentBytes = measured;
                        return measured;
                    }
                }
            } catch (Throwable ignored) {
                // Fall back to self-reported residentBytes when Android 10+ rate-limits cross-PID queries.
            }
            return lastKnownInferenceResidentBytes;
        }
        lastKnownInferenceResidentBytes = 0L;
        return 0L;
    }

    private boolean isInferenceProcessRunning() {
        ActivityManager manager = getContext().getSystemService(ActivityManager.class);
        if (manager == null) return false;
        java.util.List<ActivityManager.RunningAppProcessInfo> processes = manager.getRunningAppProcesses();
        if (processes == null) return false;
        String expected = getContext().getPackageName() + ":local_model";
        for (ActivityManager.RunningAppProcessInfo process : processes) if (expected.equals(process.processName)) return true;
        return false;
    }

    private void startInferenceService(Intent intent) {
        try {
            ContextCompat.startForegroundService(getContext(), intent);
        } catch (IllegalStateException foregroundBlocked) {
            // Android 12+ throws ForegroundServiceStartNotAllowedException when starting FGS
            // from background. Attempt regular service dispatch before surfacing a clean error.
            try {
                getContext().startService(intent);
            } catch (IllegalStateException serviceBlocked) {
                throw new IllegalStateException("local_inference_foreground_blocked", serviceBlocked);
            }
        }
    }

    private void startInferenceServiceQuietly(Intent intent) {
        try {
            ContextCompat.startForegroundService(getContext(), intent);
        } catch (IllegalStateException ignored) {
            // Android 12+ can reject background FGS starts; cancel/unload best-effort must not crash.
        }
    }

    private static String safeError(Throwable error) {
        String message = error.getMessage();
        return message != null && message.matches("[A-Za-z0-9._-]{1,120}") ? message : "model_manager_failed";
    }
}
