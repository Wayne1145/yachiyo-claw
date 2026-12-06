package io.github.yachiyoclaw.model;

import android.app.ActivityManager;
import android.content.Context;
import android.content.pm.ConfigurationInfo;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.PowerManager;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import org.json.JSONArray;

/** Device probes used before a native backend is allowed to initialize. */
final class AccelerationRuntimeSupport {
    private static final int GLES_3_1_VERSION = 0x00030001;
    private static final int VULKAN_1_1_VERSION = 0x00401000;

    private AccelerationRuntimeSupport() {}

    static List<String> liteRtCandidates(Context context, String modelPath, boolean declaredNpuCompatible) {
        List<String> candidates = new ArrayList<>();
        if (npuLibraryDir(context, modelPath, declaredNpuCompatible) != null) candidates.add(AccelerationPolicy.BACKEND_NPU);
        if (hasLiteRtGpuSupport(context)) candidates.add(AccelerationPolicy.BACKEND_GPU);
        candidates.add(AccelerationPolicy.BACKEND_CPU);
        return candidates;
    }

    static boolean isArm64Device() {
        return isArm64Abis(Build.SUPPORTED_ABIS);
    }

    static boolean isArm64Abis(String[] abis) {
        if (abis == null) return false;
        for (String abi : abis) {
            if ("arm64-v8a".equals(abi)) return true;
        }
        return false;
    }

    static boolean isLikelyEmulator() {
        return isLikelyEmulator(Build.FINGERPRINT, Build.MODEL, Build.HARDWARE, Build.PRODUCT, Build.SUPPORTED_ABIS);
    }

    static boolean isLikelyEmulator(
        String fingerprint,
        String model,
        String hardware,
        String product,
        String[] abis
    ) {
        if (!isArm64Abis(abis)) return true;
        String fp = lower(fingerprint);
        String mdl = lower(model);
        String hw = lower(hardware);
        String prod = lower(product);
        return fp.contains("generic")
            || fp.contains("emulator")
            || mdl.contains("emulator")
            || mdl.contains("android sdk built for")
            || mdl.contains("mumu")
            || hw.contains("goldfish")
            || hw.contains("ranchu")
            || hw.contains("vbox")
            || prod.contains("sdk_gphone")
            || prod.contains("emulator");
    }

    static boolean hasLiteRtGpuSupport(Context context) {
        if (!isArm64Device() || isLikelyEmulator()) return false;
        if (context == null) return true;
        PackageManager pm = context.getPackageManager();
        if (pm != null && pm.hasSystemFeature(PackageManager.FEATURE_VULKAN_HARDWARE_LEVEL)) return true;
        ActivityManager am = context.getSystemService(ActivityManager.class);
        if (am != null) {
            ConfigurationInfo info = am.getDeviceConfigurationInfo();
            if (info != null && info.reqGlEsVersion >= GLES_3_1_VERSION) return true;
        }
        return false;
    }

    static boolean hasVulkanGpuSupport(Context context) {
        if (!isArm64Device() || isLikelyEmulator() || context == null) return false;
        PackageManager pm = context.getPackageManager();
        if (pm == null || !pm.hasSystemFeature(PackageManager.FEATURE_VULKAN_HARDWARE_LEVEL)) return false;
        if (Build.VERSION.SDK_INT >= 24) {
            return pm.hasSystemFeature(PackageManager.FEATURE_VULKAN_HARDWARE_VERSION, VULKAN_1_1_VERSION);
        }
        return true;
    }

    static String npuLibraryDir(Context context, String modelPath, boolean declaredNpuCompatible) {
        if (!declaredNpuCompatible || !isArm64Device()) return null;

        File directory = npuDispatchDirectory(context);
        if (directory == null) return null;
        if (!modelMatchesSoc(modelPath, socModel())) return null;
        return directory.getPath();
    }

    /**
     * Returns an honest machine-readable reason why LiteRT NPU dispatch cannot be used, or null
     * when a vendor NPU dispatch library (e.g. Qualcomm QNN HTP / MediaTek Neuron) and matching
     * compiled artifact are present.
     */
    static String npuUnavailableReason(Context context, String modelPath, boolean declaredNpuCompatible) {
        return npuUnavailableReason(
            declaredNpuCompatible,
            isArm64Device(),
            npuDispatchDirectory(context) != null,
            modelPath,
            socModel()
        );
    }

    static String npuUnavailableReason(
        boolean declaredNpuCompatible,
        boolean isArm64,
        boolean hasDispatchLibrary,
        String modelPath,
        String soc
    ) {
        if (!declaredNpuCompatible) return "npu_not_declared_for_model";
        if (!isArm64) return "npu_requires_arm64";
        if (!hasDispatchLibrary) {
            return declaredVendorMatches("qualcomm", soc)
                ? "npu_qnn_dispatch_library_missing"
                : "npu_dispatch_library_missing";
        }
        if (!modelMatchesSoc(modelPath, soc)) return "npu_model_soc_mismatch";
        return null;
    }

    static boolean isNpuDispatchLibraryName(String fileName, String soc) {
        if (fileName == null) return false;
        String name = fileName.trim().toLowerCase(Locale.ROOT);
        if (!name.endsWith(".so")) return false;
        if (declaredVendorMatches("qualcomm", soc)) {
            return name.contains("litertdispatch_qualcomm")
                || name.contains("litert_dispatch_qualcomm")
                || name.startsWith("libqnnhtp")
                || name.contains("libqnn_htp");
        }
        if (declaredVendorMatches("mediatek", soc)) {
            return name.contains("litertdispatch_mediatek")
                || name.contains("litert_dispatch_mediatek")
                || name.startsWith("libneuron");
        }
        return name.contains("litertdispatch_") || name.contains("litert_dispatch_");
    }

    static File npuDispatchDirectory(Context context) {
        if (context == null || context.getApplicationInfo() == null) return null;
        File directory = new File(context.getApplicationInfo().nativeLibraryDir == null
            ? "" : context.getApplicationInfo().nativeLibraryDir);
        File[] files = directory.listFiles();
        String soc = socModel();
        boolean dispatch = false;
        if (files != null) for (File file : files) {
            if (isNpuDispatchLibraryName(file.getName(), soc)) {
                dispatch = true;
                break;
            }
        }
        return dispatch ? directory : null;
    }

    static boolean modelMatchesSoc(String modelPath, String soc) {
        String modelToken = token(new File(modelPath == null ? "" : modelPath).getName());
        String[] parts = (soc == null ? "" : soc).toLowerCase(Locale.ROOT).split("[^a-z0-9]+");
        String best = "";
        for (String part : parts) if (containsDigit(part) && part.length() > best.length()) best = part;
        if (best.isEmpty()) for (String part : parts) if (part.length() > best.length()) best = part;
        if (best.length() < 3) return false;
        if (modelToken.contains(best)) return true;
        // Strip single-letter revision suffixes (e.g. SM8750P -> sm8750) when matching artifact filenames.
        if (best.length() >= 5 && Character.isLetter(best.charAt(best.length() - 1))
            && Character.isDigit(best.charAt(best.length() - 2))) {
            return modelToken.contains(best.substring(0, best.length() - 1));
        }
        return false;
    }

    static boolean declaredSocMatches(JSONArray declaredSocModels, String actualSoc) {
        if (declaredSocModels == null) return false;
        List<String> values = new ArrayList<>();
        for (int index = 0; index < declaredSocModels.length(); index++) values.add(declaredSocModels.optString(index));
        return declaredSocMatches(values, actualSoc);
    }

    static boolean declaredSocMatches(List<String> declaredSocModels, String actualSoc) {
        if (declaredSocModels == null) return false;
        String actual = token(actualSoc);
        for (String declared : declaredSocModels) {
            String expected = token(declared);
            if (socTokenMatches(actual, expected)) return true;
        }
        return false;
    }

    static boolean socTokenMatches(String actualToken, String expectedToken) {
        if (expectedToken.length() < 3) return false;
        if (actualToken.equals(expectedToken) || actualToken.endsWith(expectedToken)) return true;
        int index = actualToken.indexOf(expectedToken);
        while (index >= 0) {
            int end = index + expectedToken.length();
            boolean beforeDigit = index > 0 && Character.isDigit(actualToken.charAt(index - 1));
            boolean afterDigit = end < actualToken.length() && Character.isDigit(actualToken.charAt(end));
            if (!beforeDigit && !afterDigit) return true;
            index = actualToken.indexOf(expectedToken, index + 1);
        }
        return false;
    }

    static boolean declaredVendorMatches(String vendor, String actualSoc) {
        String expected = token(vendor);
        String actual = token(actualSoc);
        if ("qualcomm".equals(expected)) {
            return actual.contains("qualcomm")
                || actual.contains("qti")
                || actual.contains("snapdragon")
                || actual.matches(".*(?:^|[^a-z0-9])sm\\d{4}.*")
                || actual.startsWith("sm8")
                || actual.startsWith("sm7");
        }
        if ("mediatek".equals(expected)) return actual.contains("mediatek") || actual.contains("dimensity") || actual.startsWith("mt");
        if ("google".equals(expected)) return actual.contains("google") || actual.contains("tensor");
        if ("samsung".equals(expected)) return actual.contains("samsung") || actual.contains("exynos");
        return false;
    }

    static boolean thermallySafe(Context context) {
        if (Build.VERSION.SDK_INT < 29 || context == null) return true;
        PowerManager manager = context.getSystemService(PowerManager.class);
        return manager == null || manager.getCurrentThermalStatus() < PowerManager.THERMAL_STATUS_SEVERE;
    }

    static boolean canContinueBenchmark(Context context, String mode) {
        int stopAt = AccelerationPolicy.MODE_EXTREME.equals(AccelerationPolicy.normalizeMode(mode))
            ? PowerManager.THERMAL_STATUS_SEVERE
            : PowerManager.THERMAL_STATUS_MODERATE;
        return thermalStatus(context) < stopAt;
    }

    static int thermalStatus(Context context) {
        if (Build.VERSION.SDK_INT < 29 || context == null) return PowerManager.THERMAL_STATUS_NONE;
        PowerManager manager = context.getSystemService(PowerManager.class);
        return manager == null ? PowerManager.THERMAL_STATUS_NONE : manager.getCurrentThermalStatus();
    }

    static int detectPerformanceCoreCount(List<Long> maxFreqKhzByCore, int totalProcessors) {
        int processors = Math.max(1, totalProcessors);
        int fallback = Math.max(1, processors / 2);
        if (maxFreqKhzByCore == null || maxFreqKhzByCore.size() < 2) return fallback;
        long minFreq = Long.MAX_VALUE;
        long maxFreq = 0L;
        for (Long value : maxFreqKhzByCore) {
            if (value == null || value <= 0L) continue;
            if (value < minFreq) minFreq = value;
            if (value > maxFreq) maxFreq = value;
        }
        if (maxFreq <= 0L || minFreq == Long.MAX_VALUE) return fallback;
        int perfCores;
        // True low-power LITTLE/efficiency cores clock at <= 2.3 GHz alongside higher-clocked
        // performance/prime cores; all-big-core SoCs (Snapdragon 8 Elite, Dimensity 9400) keep
        // every cluster > 2.3 GHz and should not discard their main performance cluster.
        boolean hasEfficiencyCluster = minFreq <= 2_300_000L && maxFreq * 100L >= minFreq * 115L;
        if (hasEfficiencyCluster) {
            int count = 0;
            for (Long value : maxFreqKhzByCore) {
                if (value != null && value > minFreq) count++;
            }
            perfCores = count > 0 ? count : fallback;
        } else {
            perfCores = Math.min(6, maxFreqKhzByCore.size());
        }
        int upperCap = Math.min(6, processors);
        int lowerBound = processors >= 4 ? 2 : 1;
        return Math.max(lowerBound, Math.min(upperCap, perfCores));
    }

    private static List<Long> readCpuMaxFrequenciesKhz(int processors) {
        List<Long> frequencies = new ArrayList<>();
        int limit = Math.min(Math.max(1, processors), 16);
        for (int cpu = 0; cpu < limit; cpu++) {
            File file = new File("/sys/devices/system/cpu/cpu" + cpu + "/cpufreq/cpuinfo_max_freq");
            if (!file.isFile()) continue;
            try {
                String raw = new String(Files.readAllBytes(file.toPath()), StandardCharsets.US_ASCII).trim();
                long khz = Long.parseLong(raw);
                if (khz > 0L) frequencies.add(khz);
            } catch (Throwable ignored) {
                // Restricted SELinux or offline core; skip cleanly.
            }
        }
        return frequencies;
    }

    static int[] cpuThreadCandidates() {
        int processors = Math.max(1, Runtime.getRuntime().availableProcessors());
        int performance = detectPerformanceCoreCount(readCpuMaxFrequenciesKhz(processors), processors);
        int half = Math.max(1, processors / 2);
        int capped = Math.min(8, processors);
        List<Integer> candidates = new ArrayList<>();
        addUnique(candidates, performance);
        addUnique(candidates, half);
        addUnique(candidates, capped);
        addUnique(candidates, processors);
        int[] result = new int[candidates.size()];
        for (int index = 0; index < candidates.size(); index++) result[index] = candidates.get(index);
        return result;
    }

    static int preferredCpuThreads() {
        return cpuThreadCandidates()[0];
    }

    static String deviceIdentity() {
        return Build.FINGERPRINT + "|" + socModel() + "|" + Build.HARDWARE + "|" + Build.VERSION.SDK_INT;
    }

    static String socModel() {
        if (Build.VERSION.SDK_INT >= 31) {
            String manufacturer = cleanBuildToken(Build.SOC_MANUFACTURER);
            String model = cleanBuildToken(Build.SOC_MODEL);
            if (!manufacturer.isEmpty() && !model.isEmpty()) return manufacturer + " " + model;
            if (!model.isEmpty()) return model;
            if (!manufacturer.isEmpty()) return manufacturer;
        }
        String hardware = cleanBuildToken(Build.HARDWARE);
        return !hardware.isEmpty() ? hardware : cleanBuildToken(Build.BOARD);
    }

    private static String cleanBuildToken(String value) {
        if (value == null) return "";
        String trimmed = value.trim();
        return trimmed.isEmpty() || "unknown".equalsIgnoreCase(trimmed) ? "" : trimmed;
    }

    private static void addUnique(List<Integer> target, int value) {
        if (value > 0 && !target.contains(value)) target.add(value);
    }

    private static String lower(String value) {
        return value == null ? "" : value.toLowerCase(Locale.ROOT);
    }

    private static String token(String value) {
        return (value == null ? "" : value).toLowerCase(Locale.ROOT).replaceAll("[^a-z0-9]", "");
    }

    private static boolean containsDigit(String value) {
        for (int index = 0; index < value.length(); index++) if (Character.isDigit(value.charAt(index))) return true;
        return false;
    }
}
