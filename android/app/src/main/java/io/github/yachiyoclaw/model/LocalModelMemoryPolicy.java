package io.github.yachiyoclaw.model;

/** Pure memory admission policy. mmap inference is allowed independently from full weight preloading. */
final class LocalModelMemoryPolicy {
    private static final long KIB = 1024L;
    private static final long MIB = 1024L * 1024L;
    private static final long GIB = 1024L * 1024L * 1024L;
    static final long MULTIMODAL_VISION_ENCODER_BYTES = 512L * MIB;

    record Decision(boolean runnable, boolean eager, long runtimeBytes, long eagerBytes, long systemReserveBytes) {}

    private LocalModelMemoryPolicy() {}

    static Decision decide(long totalRamBytes, long availableRamBytes, long modelBytes, boolean eagerRequested) {
        return decide(totalRamBytes, availableRamBytes, modelBytes, eagerRequested, 0L, false);
    }

    static Decision decide(
        long totalRamBytes,
        long availableRamBytes,
        long modelBytes,
        boolean eagerRequested,
        long reusableProcessBytes
    ) {
        return decide(totalRamBytes, availableRamBytes, modelBytes, eagerRequested, reusableProcessBytes, false);
    }

    static Decision decide(
        long totalRamBytes,
        long availableRamBytes,
        long modelBytes,
        boolean eagerRequested,
        long reusableProcessBytes,
        boolean multimodalRequested
    ) {
        if (availableRamBytes < 0 || modelBytes <= 0) return new Decision(false, false, 0L, 0L, 0L);
        long effectiveAvailable = saturatedAdd(availableRamBytes, Math.max(0L, reusableProcessBytes));
        long reserve = AccelerationPolicy.requiredSystemHeadroom(totalRamBytes);
        // mmap keeps model pages evictable. This budget covers native metadata, a bounded KV cache,
        // token buffers, and the isolated service process without pretending every file byte is resident.
        long runtime = Math.max(512L * MIB, Math.addExact(384L * MIB, modelBytes / 16L));
        if (multimodalRequested) {
            // Vision/audio encoders allocate additional intermediate tensors and GPU/CPU scratch buffers.
            runtime = saturatedAdd(runtime, MULTIMODAL_VISION_ENCODER_BYTES);
        }
        boolean runnable = AccelerationPolicy.hasInferenceHeadroom(totalRamBytes, effectiveAvailable, runtime);
        long eagerBytes = saturatedAdd(modelBytes, runtime);
        boolean eager = eagerRequested
            && runnable
            && AccelerationPolicy.hasInferenceHeadroom(totalRamBytes, effectiveAvailable, eagerBytes);
        return new Decision(runnable, eager, runtime, eagerBytes, reserve);
    }

    /**
     * Parses Linux kernel MemAvailable from /proc/meminfo. OEM ActivityManager.availMem often subtracts
     * large background-cache reserves, so comparing against MemAvailable prevents false rejections.
     */
    static long parseProcMemAvailableBytes(String procMemInfo) {
        if (procMemInfo == null || procMemInfo.isEmpty()) return -1L;
        for (String line : procMemInfo.split("\\R")) {
            if (!line.startsWith("MemAvailable:")) continue;
            String rest = line.substring("MemAvailable:".length()).trim();
            int end = 0;
            while (end < rest.length() && Character.isDigit(rest.charAt(end))) end++;
            if (end == 0) return -1L;
            try {
                long kib = Long.parseLong(rest.substring(0, end));
                if (kib <= 0L || kib > Long.MAX_VALUE / KIB) return -1L;
                return kib * KIB;
            } catch (NumberFormatException ignored) {
                return -1L;
            }
        }
        return -1L;
    }

    /**
     * Picks a unified LiteRT-LM total context bucket shared by loadModel() and infer() so the first
     * chat turn never tears down and cold-reloads a prewarmed engine.
     */
    static int recommendedLiteRtContextTokens(long totalRamBytes, int requestedContextTokens) {
        int ramCeiling = totalRamBytes > 0L && totalRamBytes < 6L * GIB ? 2048
            : (totalRamBytes > 0L && totalRamBytes < 8L * GIB ? 4096 : 8192);
        int defaultBucket = Math.min(4096, ramCeiling);
        if (requestedContextTokens <= 0) return defaultBucket;
        int bucket;
        if (requestedContextTokens <= 2048) bucket = 2048;
        else if (requestedContextTokens <= 4096) bucket = 4096;
        else bucket = 8192;
        return Math.min(bucket, ramCeiling);
    }

    /**
     * Picks a RAM-bounded context ceiling for llama.cpp GGUF inference so 32K/128K GGUF models
     * never allocate a 16K KV cache that OOMs mid-range Android devices.
     */
    static int recommendedGgufContextTokens(long totalRamBytes, int requestedContextTokens) {
        int ramCeiling = totalRamBytes > 0L && totalRamBytes < 6L * GIB ? 2048
            : (totalRamBytes > 0L && totalRamBytes < 8L * GIB ? 4096 : 8192);
        int defaultBucket = Math.min(4096, ramCeiling);
        if (requestedContextTokens <= 0) return defaultBucket;
        int clamped = Math.max(512, Math.min(requestedContextTokens, 16384));
        return Math.min(clamped, ramCeiling);
    }

    private static long saturatedAdd(long left, long right) {
        if (right > 0 && left > Long.MAX_VALUE - right) return Long.MAX_VALUE;
        return left + right;
    }
}
