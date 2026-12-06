package io.github.yachiyoclaw.model;

import android.content.Context;
import android.content.pm.PackageInfo;
import android.os.SystemClock;
import java.io.File;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Builds safe runtime profiles and isolated benchmark requests for explicit optimization. */
final class AccelerationCoordinator {
    // Bump when default baseline backend selection or native delegate behavior changes.
    private static final String CALIBRATION_VERSION = "two-stage-v5";
    private static final int DEFAULT_GGUF_GPU_LAYERS = 99;
    static final long QUARANTINE_TTL_MS = 24L * 60L * 60L * 1000L;
    interface BenchmarkRunner { JSONObject run(JSONObject request) throws Exception; }

    private final Context context;
    private final AccelerationProfileStore store;

    AccelerationCoordinator(Context context) {
        this.context = context.getApplicationContext();
        store = new AccelerationProfileStore(context);
    }

    JSONObject settings(String modelId) throws JSONException {
        JSONObject stored = store.settings(modelId);
        return new JSONObject()
            .put("mode", AccelerationPolicy.normalizeMode(stored.optString("mode")))
            .put("requestedBackend", AccelerationPolicy.normalizeBackend(stored.optString("requestedBackend")));
    }

    void saveSettings(String modelId, String mode, String backend) {
        store.saveSettings(modelId, mode, backend);
        store.clearProfile(modelId);
    }

    void clearProfile(String modelId) {
        if (modelId != null && !modelId.isBlank()) store.clearProfile(modelId);
    }

    JSONObject ensureProfile(String modelId, JSONObject job, List<File> models, BenchmarkRunner runner) throws Exception {
        JSONObject settings = settings(modelId);
        String key = cacheKey(job, models, settings.optString("mode"));
        JSONObject cached = store.profile(modelId, key);
        if (cached != null && isQuarantineExpired(cached, System.currentTimeMillis())) {
            store.clearProfile(modelId);
            cached = null;
        }
        return cached != null ? cached : createSafeBaseline(modelId, job, models, settings, key);
    }

    static boolean isQuarantineExpired(JSONObject profile, long nowMs) {
        if (profile == null) return false;
        JSONObject quarantine = profile.optJSONObject("quarantine");
        if (quarantine == null) return false;
        return isQuarantineTimestampExpired(quarantine.optLong("at", 0L), nowMs);
    }

    static boolean isQuarantineTimestampExpired(long quarantinedAt, long nowMs) {
        return quarantinedAt > 0L && nowMs > quarantinedAt && (nowMs - quarantinedAt) >= QUARANTINE_TTL_MS;
    }

    JSONObject optimize(String modelId, JSONObject job, List<File> models, BenchmarkRunner runner) throws Exception {
        JSONObject settings = settings(modelId);
        String key = cacheKey(job, models, settings.optString("mode"));
        return optimize(modelId, job, models, settings, key, runner);
    }

    private JSONObject createSafeBaseline(
        String modelId,
        JSONObject job,
        List<File> models,
        JSONObject settings,
        String key
    ) throws Exception {
        if (models == null || models.isEmpty()) throw new IllegalArgumentException("local_model_not_chat_model");
        File genericLiteRt = null;
        File npuLiteRt = null;
        File ggufModel = null;
        for (File model : models) {
            if (LocalModelFormat.isLiteRtLm("", model.getPath())) {
                boolean declaredNpu = declaredNpuCompatible(job, model);
                if (declaredNpu && AccelerationRuntimeSupport.npuLibraryDir(context, model.getPath(), true) != null) {
                    if (npuLiteRt == null) npuLiteRt = model;
                } else if (genericLiteRt == null) {
                    genericLiteRt = model;
                }
            } else if (ggufModel == null && LocalModelFormat.isRunnableGgufPath(model.getPath())) {
                ggufModel = model;
            }
        }
        File primaryLiteRt = genericLiteRt != null ? genericLiteRt : npuLiteRt;
        File selectedModel = primaryLiteRt != null ? primaryLiteRt : ggufModel;
        if (selectedModel == null) throw new IllegalArgumentException("local_model_not_chat_model");
        boolean isLiteRt = primaryLiteRt != null;
        boolean npuReady = isLiteRt && npuLiteRt != null;
        boolean gpuReady = isLiteRt
            ? AccelerationRuntimeSupport.hasLiteRtGpuSupport(context)
            : AccelerationRuntimeSupport.hasVulkanGpuSupport(context);
        int cpuThreads = AccelerationRuntimeSupport.preferredCpuThreads();
        JSONObject profile = buildSafeBaselineProfile(
            selectedModel,
            npuLiteRt,
            isLiteRt,
            npuReady,
            gpuReady,
            cpuThreads,
            settings.optString("mode", AccelerationPolicy.MODE_AUTO),
            key,
            AccelerationRuntimeSupport.thermalStatus(context)
        );
        store.saveProfile(modelId, profile);
        return profile;
    }

    static JSONObject buildSafeBaselineProfile(
        File selectedModel,
        File npuModel,
        boolean isLiteRt,
        boolean npuReady,
        boolean gpuReady,
        int cpuThreads,
        String mode,
        String cacheKey,
        int thermalStatus
    ) throws JSONException {
        AccelerationPolicy.BaselinePlan plan = AccelerationPolicy.buildBaselinePlan(
            selectedModel.getPath(),
            npuModel == null ? null : npuModel.getPath(),
            isLiteRt,
            npuReady,
            gpuReady,
            DEFAULT_GGUF_GPU_LAYERS,
            cpuThreads
        );
        JSONArray benchmarks = new JSONArray();
        JSONObject selectedJson = null;
        boolean hasNpu = false;
        for (AccelerationPolicy.BaselineCandidate candidate : plan.candidates) {
            JSONObject entry = baselineEntry(
                candidate.backend,
                candidate.modelPath,
                candidate.gpuLayers,
                candidate.cpuThreads
            );
            benchmarks.put(entry);
            if (AccelerationPolicy.BACKEND_NPU.equals(candidate.backend)) hasNpu = true;
            if (candidate == plan.selected) selectedJson = entry;
        }
        if (selectedJson == null) throw new IllegalStateException("local_acceleration_profile_invalid");
        String selectedPath = plan.selected.modelPath;
        return new JSONObject()
            .put("schemaVersion", 1)
            .put("calibrationVersion", CALIBRATION_VERSION)
            .put("cacheKey", cacheKey)
            .put("mode", AccelerationPolicy.normalizeMode(mode))
            .put("selectedBackend", plan.defaultBackend)
            .put("selectedModelPath", selectedPath)
            .put("selected", new JSONObject(selectedJson.toString()))
            .put("benchmarks", benchmarks)
            .put("declaredNpuCompatible", hasNpu)
            .put("modelVariant", new File(selectedPath).getName())
            .put("thermalStatus", thermalStatus)
            .put("profileKind", "safe-baseline")
            .put("optimizedAt", 0);
    }

    private static JSONObject baselineEntry(String backend, String modelPath, int gpuLayers, int cpuThreads) throws JSONException {
        return new JSONObject()
            .put("backend", backend)
            .put("activeBackend", backend)
            .put("modelPath", modelPath)
            .put("gpuLayers", gpuLayers)
            .put("offloadedLayers", 0)
            .put("cpuThreads", cpuThreads)
            .put("initializationMs", 0)
            .put("firstTokenMs", 0)
            .put("prefillTokensPerSecond", 0)
            .put("decodeTokensPerSecond", 0)
            .put("residentBytes", 0)
            .put("score", 0);
    }

    JSONObject runtimeConfiguration(String modelId, JSONObject profile) throws JSONException {
        JSONObject settings = settings(modelId);
        String requested = settings.optString("requestedBackend", AccelerationPolicy.BACKEND_AUTO);
        JSONObject choice = selectRuntimeResult(profile, requested, AccelerationRuntimeSupport.thermallySafe(context));
        String selected = choice.getString("backend");
        JSONObject selectedResult = choice.getJSONObject("result");
        return new JSONObject()
            .put("mode", settings.optString("mode", AccelerationPolicy.MODE_AUTO))
            .put("requestedBackend", requested)
            .put("selectedBackend", selected)
            .put("gpuLayers", selectedResult.optInt("gpuLayers", 0))
            .put("cpuThreads", selectedResult.optInt("cpuThreads", Math.min(8, Runtime.getRuntime().availableProcessors())))
            .put("declaredNpuCompatible", profile.optBoolean("declaredNpuCompatible", false))
            .put("modelVariant", profile.optString("modelVariant"))
            .put("modelPath", selectedResult.optString("modelPath", profile.optString("selectedModelPath")))
            .put("policyFallbackReason", choice.optString("fallbackReason"))
            .put("profile", profile);
    }

    static JSONObject selectRuntimeResult(JSONObject profile, String requestedBackend, boolean thermalSafe) throws JSONException {
        List<String> available = new ArrayList<>();
        JSONArray benchmarks = profile.optJSONArray("benchmarks");
        if (benchmarks != null) for (int index = 0; index < benchmarks.length(); index++) {
            JSONObject result = benchmarks.optJSONObject(index);
            if (result == null || result.has("failureReason")) continue;
            String backend = AccelerationPolicy.normalizeBackend(result.optString("backend"));
            if (!AccelerationPolicy.BACKEND_AUTO.equals(backend) && !available.contains(backend)) available.add(backend);
        }
        AccelerationPolicy.BackendChoice choice = AccelerationPolicy.selectRuntimeBackend(
            requestedBackend, profile.optString("selectedBackend"), available, thermalSafe);
        JSONObject selectedResult = findBackendResult(benchmarks, choice.backend);
        if (selectedResult == null) throw new IllegalStateException("local_acceleration_profile_invalid");
        return new JSONObject().put("backend", choice.backend).put("result", new JSONObject(selectedResult.toString()))
            .put("fallbackReason", choice.fallbackReason);
    }

    void recordPerformance(String modelId, JSONObject profile, JSONObject runtime) {
        if (profile == null || runtime == null) return;
        double actual = runtime.optDouble("decodeTokensPerSecond", 0.0);
        JSONObject selected = profile.optJSONObject("selected");
        double calibrated = selected == null ? 0.0 : selected.optDouble("decodeTokensPerSecond", 0.0);
        if (actual <= 0 || calibrated <= 0) return;
        try {
            JSONArray recent = profile.optJSONArray("recentDecodeTokensPerSecond");
            if (recent == null) recent = new JSONArray();
            recent.put(actual);
            while (recent.length() > 3) recent.remove(0);
            List<Double> values = new ArrayList<>();
            for (int index = 0; index < recent.length(); index++) values.add(recent.optDouble(index));
            if (AccelerationPolicy.shouldRecalibrate(calibrated, values)) {
                store.clearProfile(modelId);
            } else {
                profile.put("recentDecodeTokensPerSecond", recent);
                store.saveProfile(modelId, profile);
            }
        } catch (Exception ignored) {
            // Performance telemetry must never fail a completed inference request.
        }
    }

    JSONObject quarantineAndFallback(String modelId, JSONObject profile, String failedBackend, String reason) throws Exception {
        JSONObject updated = quarantineProfile(profile, failedBackend, reason, AccelerationRuntimeSupport.deviceIdentity(), appVersion(), System.currentTimeMillis());
        store.saveProfile(modelId, updated);
        JSONObject fallback = runtimeConfiguration(modelId, updated);
        fallback.put("policyFallbackReason", reason);
        return fallback;
    }

    static JSONObject quarantineProfile(
        JSONObject profile,
        String failedBackend,
        String reason,
        String deviceIdentity,
        String runtimeVersion,
        long timestampMs
    ) throws JSONException {
        if (profile == null) throw new IllegalStateException("local_acceleration_profile_invalid");
        JSONObject updated = new JSONObject(profile.toString());
        String failed = AccelerationPolicy.normalizeBackend(failedBackend);
        JSONArray benchmarks = updated.optJSONArray("benchmarks");
        if (benchmarks == null) {
            benchmarks = new JSONArray();
            updated.put("benchmarks", benchmarks);
        }
        JSONObject next = null;
        for (int index = 0; index < benchmarks.length(); index++) {
            JSONObject result = benchmarks.optJSONObject(index);
            if (result == null) continue;
            if (failed.equals(AccelerationPolicy.normalizeBackend(result.optString("backend")))) {
                result.put("failureReason", reason);
                continue;
            }
            if (result.has("failureReason")) continue;
            if (next == null || compareFallbackCandidate(result, next) > 0) next = result;
        }
        if (next == null && !AccelerationPolicy.BACKEND_CPU.equals(failed)) {
            String fallbackPath = updated.optString("selectedModelPath");
            if (!fallbackPath.isBlank()) {
                next = baselineEntry(
                    AccelerationPolicy.BACKEND_CPU,
                    fallbackPath,
                    0,
                    AccelerationRuntimeSupport.preferredCpuThreads()
                );
                benchmarks.put(next);
            }
        }
        if (next == null) throw new IllegalStateException("local_acceleration_backends_unavailable");
        updated.put("selectedBackend", next.optString("backend", AccelerationPolicy.BACKEND_CPU))
            .put("selectedModelPath", next.optString("modelPath"))
            .put("selected", new JSONObject(next.toString()))
            .put("quarantine", new JSONObject()
                .put("backend", failed)
                .put("reason", reason)
                .put("device", deviceIdentity)
                .put("runtimeVersion", runtimeVersion)
                .put("at", timestampMs));
        return updated;
    }

    private static int compareFallbackCandidate(JSONObject left, JSONObject right) {
        int scoreCompare = Double.compare(left.optDouble("score", 0.0), right.optDouble("score", 0.0));
        if (scoreCompare != 0) return scoreCompare;
        return Integer.compare(
            AccelerationPolicy.backendPriority(left.optString("backend")),
            AccelerationPolicy.backendPriority(right.optString("backend"))
        );
    }

    private JSONObject optimize(
        String modelId,
        JSONObject job,
        List<File> models,
        JSONObject settings,
        String key,
        BenchmarkRunner runner
    ) throws Exception {
        if (models == null || models.isEmpty()) throw new IllegalArgumentException("local_model_not_chat_model");
        String mode = settings.optString("mode", AccelerationPolicy.MODE_AUTO);
        boolean quick = !AccelerationPolicy.MODE_EXTREME.equals(AccelerationPolicy.normalizeMode(mode));
        List<JSONObject> requests = new ArrayList<>();
        boolean anyNpuCompatible = false;
        for (File model : models) {
            boolean npuCompatible = declaredNpuCompatible(job, model);
            anyNpuCompatible |= npuCompatible;
            List<JSONObject> variantRequests;
            if (LocalModelFormat.isLiteRtLm("", model.getPath())) {
                variantRequests = liteRtRequests(model, npuCompatible, mode);
            } else if (LocalModelFormat.isRunnableGgufPath(model.getPath())) {
                variantRequests = ggufRequests(model, mode);
            } else continue;
            for (JSONObject request : variantRequests) requests.add(request
                .put("modelPath", model.getPath())
                .put("declaredNpuCompatible", npuCompatible)
                .put("benchmarkMode", mode));
        }

        if (!AccelerationRuntimeSupport.canContinueBenchmark(context, mode)) {
            throw new IllegalStateException("local_acceleration_thermal_pause");
        }
        long startedAt = SystemClock.elapsedRealtime();
        JSONArray screeningResults = new JSONArray();
        JSONArray verifiedResults = new JSONArray();
        List<JSONObject> successfulResults = executeBenchmarks(
            requests, mode, quick ? "screen" : "verify", runner,
            quick ? screeningResults : verifiedResults, quick);
        if (quick) {
            List<AccelerationPolicy.Benchmark> screened = benchmarks(successfulResults);
            List<AccelerationPolicy.Benchmark> finalists = AccelerationPolicy.selectFinalists(
                screened, settings.optString("requestedBackend", AccelerationPolicy.BACKEND_AUTO));
            if (finalists.isEmpty()) throw new IllegalStateException("local_acceleration_benchmark_failed");
            List<JSONObject> verificationRequests = new ArrayList<>();
            for (AccelerationPolicy.Benchmark finalist : finalists) {
                int index = screened.indexOf(finalist);
                if (index >= 0) verificationRequests.add(verificationRequest(successfulResults.get(index), mode));
            }
            successfulResults = executeBenchmarks(
                verificationRequests, mode, "verify", runner, verifiedResults, false);
        }
        List<AccelerationPolicy.Benchmark> scored = benchmarks(successfulResults);
        AccelerationPolicy.Benchmark fastest = AccelerationPolicy.selectFastest(scored);
        if (fastest == null) throw new IllegalStateException("local_acceleration_benchmark_failed");
        for (int index = 0; index < scored.size(); index++) successfulResults.get(index).put("score", scored.get(index).score);
        int selectedIndex = -1;
        for (int index = 0; index < scored.size(); index++) if (scored.get(index) == fastest) selectedIndex = index;
        JSONObject selected = new JSONObject(successfulResults.get(selectedIndex).toString()).put("score", fastest.score);
        JSONObject profile = new JSONObject()
            .put("schemaVersion", 1)
            .put("calibrationVersion", CALIBRATION_VERSION)
            .put("cacheKey", key)
            .put("mode", mode)
            .put("selectedBackend", selected.optString("backend", AccelerationPolicy.BACKEND_CPU))
            .put("selectedModelPath", selected.optString("modelPath"))
            .put("selected", selected)
            .put("benchmarks", verifiedResults)
            .put("screeningBenchmarks", screeningResults)
            .put("declaredNpuCompatible", anyNpuCompatible)
            .put("modelVariant", new File(selected.optString("modelPath")).getName())
            .put("thermalStatus", AccelerationRuntimeSupport.thermalStatus(context))
            .put("profileKind", quick ? "verified-optimized" : "deep-optimized")
            .put("benchmarkElapsedMs", Math.max(0L, SystemClock.elapsedRealtime() - startedAt))
            .put("optimizedAt", System.currentTimeMillis());
        store.saveProfile(modelId, profile);
        return profile;
    }

    private List<JSONObject> liteRtRequests(File model, boolean npuCompatible, String mode) throws JSONException {
        List<JSONObject> requests = new ArrayList<>();
        int defaultThreads = AccelerationRuntimeSupport.preferredCpuThreads();
        boolean deep = AccelerationPolicy.MODE_EXTREME.equals(AccelerationPolicy.normalizeMode(mode));
        // Always benchmark a measured fallback chain. An NPU-only profile would leave
        // quarantineAndFallback with no candidate if the accelerator later fails at runtime.
        List<String> backends = new ArrayList<>();
        if (npuCompatible) backends.add(AccelerationPolicy.BACKEND_NPU);
        backends.add(AccelerationPolicy.BACKEND_CPU);
        backends.add(AccelerationPolicy.BACKEND_GPU);
        for (String backend : backends) {
            if (AccelerationPolicy.BACKEND_CPU.equals(backend)) {
                int[] candidates = AccelerationRuntimeSupport.cpuThreadCandidates();
                int count = deep ? candidates.length : 1;
                for (int index = 0; index < count; index++) {
                    int threads = candidates[index];
                    requests.add(new JSONObject().put("backend", backend).put("cpuThreads", threads));
                }
            } else {
                requests.add(new JSONObject().put("backend", backend).put("cpuThreads", defaultThreads));
            }
        }
        return requests;
    }

    private List<JSONObject> ggufRequests(File model, String mode) throws JSONException {
        List<JSONObject> requests = new ArrayList<>();
        int defaultThreads = AccelerationRuntimeSupport.preferredCpuThreads();
        if (!AccelerationPolicy.MODE_EXTREME.equals(AccelerationPolicy.normalizeMode(mode))) {
            requests.add(new JSONObject().put("backend", AccelerationPolicy.BACKEND_CPU)
                .put("gpuLayerPercent", 0).put("cpuThreads", defaultThreads));
            requests.add(new JSONObject().put("backend", AccelerationPolicy.BACKEND_GPU)
                .put("gpuLayerPercent", 50).put("cpuThreads", defaultThreads));
            requests.add(new JSONObject().put("backend", AccelerationPolicy.BACKEND_GPU)
                .put("gpuLayerPercent", 25).put("cpuThreads", defaultThreads)
                .put("candidateRole", "gpu-fallback"));
            requests.add(new JSONObject().put("backend", AccelerationPolicy.BACKEND_GPU)
                .put("gpuLayerPercent", 100).put("cpuThreads", defaultThreads)
                .put("candidateRole", "gpu-refinement"));
            return requests;
        }
        int[] percentages = AccelerationPolicy.MODE_EXTREME.equals(AccelerationPolicy.normalizeMode(mode))
            ? new int[] {100, 75, 50, 25} : new int[] {75, 50, 25};
        for (int percentage : percentages) {
            requests.add(new JSONObject().put("backend", AccelerationPolicy.BACKEND_GPU)
                .put("gpuLayerPercent", percentage).put("cpuThreads", defaultThreads));
        }
        for (int threads : AccelerationRuntimeSupport.cpuThreadCandidates()) {
            requests.add(new JSONObject().put("backend", AccelerationPolicy.BACKEND_CPU)
                .put("gpuLayerPercent", 0).put("cpuThreads", threads));
        }
        return requests;
    }

    private static boolean shouldRunCandidate(JSONObject request, List<JSONObject> successfulResults) {
        String role = request.optString("candidateRole");
        if (role.isBlank()) return true;
        String modelPath = request.optString("modelPath");
        JSONObject cpu = null;
        JSONObject gpu = null;
        for (JSONObject result : successfulResults) {
            if (!modelPath.equals(result.optString("modelPath"))) continue;
            String backend = AccelerationPolicy.normalizeBackend(result.optString("backend"));
            if (AccelerationPolicy.BACKEND_CPU.equals(backend)) cpu = result;
            if (AccelerationPolicy.BACKEND_GPU.equals(backend)) gpu = result;
        }
        if ("gpu-fallback".equals(role)) return gpu == null;
        return "gpu-refinement".equals(role) && AccelerationPolicy.shouldRefineGpuOffload(
            cpu == null ? null : benchmark(cpu, null),
            gpu == null ? null : benchmark(gpu, null));
    }

    private List<JSONObject> executeBenchmarks(
        List<JSONObject> requests,
        String mode,
        String phase,
        BenchmarkRunner runner,
        JSONArray audit,
        boolean adaptive
    ) throws Exception {
        List<JSONObject> successful = new ArrayList<>();
        for (JSONObject request : requests) {
            if (adaptive && !shouldRunCandidate(request, successful)) continue;
            if (!AccelerationRuntimeSupport.canContinueBenchmark(context, mode)) {
                throw new IllegalStateException("local_acceleration_thermal_pause");
            }
            request.put("op", "benchmark").put("benchmarkPhase", phase);
            try {
                JSONObject result = runner.run(request);
                copyBenchmarkIdentity(request, result);
                result.put("residentBytes", Math.max(0L, result.optLong("residentBytes")));
                audit.put(result);
                successful.add(result);
            } catch (Throwable error) {
                String failure = safeFailure(error);
                audit.put(new JSONObject(request.toString()).put("failureReason", failure));
                if ("local_acceleration_thermal_pause".equals(failure)) {
                    throw new IllegalStateException(failure);
                }
            }
            if (!AccelerationRuntimeSupport.canContinueBenchmark(context, mode)) {
                throw new IllegalStateException("local_acceleration_thermal_pause");
            }
        }
        return successful;
    }

    private static List<AccelerationPolicy.Benchmark> benchmarks(List<JSONObject> results) {
        List<AccelerationPolicy.Benchmark> values = new ArrayList<>();
        for (JSONObject result : results) values.add(benchmark(result, null));
        return values;
    }

    private static JSONObject verificationRequest(JSONObject screened, String mode) throws JSONException {
        JSONObject request = new JSONObject()
            .put("backend", screened.optString("backend"))
            .put("modelPath", screened.optString("modelPath"))
            .put("declaredNpuCompatible", screened.optBoolean("declaredNpuCompatible"))
            .put("cpuThreads", screened.optInt("cpuThreads"))
            .put("benchmarkMode", mode);
        if (screened.has("gpuLayerPercent")) request.put("gpuLayerPercent", screened.optInt("gpuLayerPercent"));
        return request;
    }

    private static void copyBenchmarkIdentity(JSONObject request, JSONObject result) throws JSONException {
        result.put("benchmarkPhase", request.optString("benchmarkPhase"))
            .put("declaredNpuCompatible", request.optBoolean("declaredNpuCompatible"));
        if (request.has("gpuLayerPercent")) result.put("gpuLayerPercent", request.optInt("gpuLayerPercent"));
        if (!result.has("cpuThreads")) result.put("cpuThreads", request.optInt("cpuThreads"));
    }

    private static AccelerationPolicy.Benchmark benchmark(JSONObject value, String failure) {
        return new AccelerationPolicy.Benchmark(
            value.optString("backend"),
            value.optDouble("initializationMs"),
            value.optDouble("firstTokenMs"),
            value.optDouble("prefillTokensPerSecond"),
            value.optDouble("decodeTokensPerSecond"),
            value.optLong("residentBytes"),
            failure
        );
    }

    private String cacheKey(JSONObject job, List<File> models, String mode) {
        return AccelerationPolicy.cacheKey(
            modelDigest(job, models),
            AccelerationRuntimeSupport.deviceIdentity(),
            appVersion(),
            CALIBRATION_VERSION,
            models.stream().map(File::getName).sorted().reduce("", (left, right) -> left + "|" + right),
            mode
        );
    }

    private String appVersion() {
        try {
            PackageInfo info = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            return info.versionName == null ? "unknown" : info.versionName;
        } catch (Exception ignored) {
            return "unknown";
        }
    }

    private static String modelDigest(JSONObject job, List<File> models) {
        StringBuilder result = new StringBuilder();
        JSONArray artifacts = job.optJSONArray("artifacts");
        if (artifacts != null) for (int index = 0; index < artifacts.length(); index++) {
            JSONObject artifact = artifacts.optJSONObject(index);
            if (artifact == null) continue;
            String filename = artifact.optString("filename", artifact.optString("path"));
            String digest = artifact.optString("sha256", artifact.optString("hash"));
            if (!digest.isBlank()) result.append(filename).append(':').append(digest).append('|');
        }
        if (result.length() > 0) return result.toString();
        for (File model : models) result.append(model.getName()).append(':').append(model.length()).append(':')
            .append(model.lastModified()).append('|');
        return result.toString();
    }

    private static boolean declaredNpuCompatible(JSONObject job, File model) {
        JSONArray artifacts = job.optJSONArray("artifacts");
        if (artifacts == null) return false;
        for (int index = 0; index < artifacts.length(); index++) {
            JSONObject artifact = artifacts.optJSONObject(index);
            if (artifact == null) continue;
            String filename = new File(artifact.optString("filename", artifact.optString("path"))).getName();
            if (!model.getName().equals(filename)) continue;
            JSONObject metadata = artifact.optJSONObject("metadata");
            if (metadata == null) metadata = new JSONObject();
            JSONArray targets = artifact.optJSONArray("backendTargets");
            if (targets == null) targets = metadata.optJSONArray("backendTargets");
            if (!containsIgnoreCase(targets, AccelerationPolicy.BACKEND_NPU)) continue;
            JSONArray socModels = artifact.optJSONArray("socModels");
            if (socModels == null) socModels = metadata.optJSONArray("socModels");
            JSONObject vendorRuntime = artifact.optJSONObject("vendorRuntime");
            if (vendorRuntime == null) vendorRuntime = metadata.optJSONObject("vendorRuntime");
            String actualSoc = AccelerationRuntimeSupport.socModel();
            if (vendorRuntime != null
                    && AccelerationRuntimeSupport.declaredSocMatches(socModels, actualSoc)
                    && AccelerationRuntimeSupport.declaredVendorMatches(vendorRuntime.optString("vendor"), actualSoc)) {
                return true;
            }
        }
        return false;
    }

    private static JSONObject findBackendResult(JSONArray results, String backend) {
        if (results == null) return null;
        JSONObject best = null;
        for (int index = 0; index < results.length(); index++) {
            JSONObject result = results.optJSONObject(index);
            if (result == null || result.has("failureReason") || !backend.equals(result.optString("backend"))) continue;
            if (best == null || result.optDouble("score") > best.optDouble("score")) best = result;
        }
        return best;
    }

    private static boolean containsIgnoreCase(JSONArray values, String expected) {
        if (values == null) return false;
        for (int index = 0; index < values.length(); index++) if (expected.equalsIgnoreCase(values.optString(index))) return true;
        return false;
    }

    private static String safeFailure(Throwable error) {
        String message = error.getMessage();
        return message != null && message.matches("[A-Za-z0-9._-]{1,120}") ? message : "backend_benchmark_failed";
    }
}
