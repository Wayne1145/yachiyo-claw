package io.github.yachiyoclaw.model;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public final class LocalModelMemoryPolicyTest {
    @Test
    public void fallsBackToMmapWhenWeightsCannotBeFullyPreloaded() {
        LocalModelMemoryPolicy.Decision decision = LocalModelMemoryPolicy.decide(6L << 30, 3L << 30, 4L << 30, true);
        assertTrue(decision.runnable());
        assertFalse(decision.eager());
    }

    @Test
    public void permitsFullPreloadWhenModelRuntimeAndSystemReserveFit() {
        LocalModelMemoryPolicy.Decision decision = LocalModelMemoryPolicy.decide(16L << 30, 8L << 30, 4L << 30, true);
        assertTrue(decision.runnable());
        assertTrue(decision.eager());
    }

    @Test
    public void rejectsOnlyWhenRuntimeBuffersDoNotFit() {
        LocalModelMemoryPolicy.Decision decision = LocalModelMemoryPolicy.decide(4L << 30, 700L << 20, 4L << 30, false);
        assertFalse(decision.runnable());
        assertFalse(decision.eager());
    }

    @Test
    public void creditsExistingInferenceProcessPssSoPreloadedModelIsNotRejectedOnNextTurn() {
        long total12Gb = 12L << 30;
        long modelBytes = 3_660L << 20;
        // After preloading Gemma 4 E4B, reported availMem can drop to ~900 MiB while :local_model holds ~3.8 GiB.
        LocalModelMemoryPolicy.Decision withoutCredit =
            LocalModelMemoryPolicy.decide(total12Gb, 900L << 20, modelBytes, false);
        assertFalse(withoutCredit.runnable());

        LocalModelMemoryPolicy.Decision withCredit =
            LocalModelMemoryPolicy.decide(total12Gb, 900L << 20, modelBytes, false, 3_800L << 20);
        assertTrue(withCredit.runnable());
    }

    @Test
    public void parsesProcMemAvailableSafely() {
        String sample = "MemTotal:       11842312 kB\nMemFree:          412340 kB\nMemAvailable:    5120000 kB\n";
        assertEquals(5_120_000L * 1024L, LocalModelMemoryPolicy.parseProcMemAvailableBytes(sample));
        assertEquals(-1L, LocalModelMemoryPolicy.parseProcMemAvailableBytes("MemTotal: 1024 kB\n"));
        assertEquals(-1L, LocalModelMemoryPolicy.parseProcMemAvailableBytes("MemAvailable: invalid\n"));
        assertEquals(-1L, LocalModelMemoryPolicy.parseProcMemAvailableBytes(null));
    }

    @Test
    public void alignsLiteRtContextBucketAcrossLoadAndInferByDeviceRam() {
        long ram12Gb = 12L << 30;
        // Default (0) and 4096 resolve to 4096; explicit ekv2048 stays strictly at 2048 so static-graph models never inflate.
        assertEquals(4096, LocalModelMemoryPolicy.recommendedLiteRtContextTokens(ram12Gb, 0));
        assertEquals(2048, LocalModelMemoryPolicy.recommendedLiteRtContextTokens(ram12Gb, 2048));
        assertEquals(4096, LocalModelMemoryPolicy.recommendedLiteRtContextTokens(ram12Gb, 4096));
        assertEquals(8192, LocalModelMemoryPolicy.recommendedLiteRtContextTokens(ram12Gb, 8192));

        // 4 GiB devices stay capped at 2048 to preserve memory stability.
        long ram4Gb = 4L << 30;
        assertEquals(2048, LocalModelMemoryPolicy.recommendedLiteRtContextTokens(ram4Gb, 0));
        assertEquals(2048, LocalModelMemoryPolicy.recommendedLiteRtContextTokens(ram4Gb, 4096));
    }

    @Test
    public void capsGgufContextWindowByDeviceRamWithoutUnderflooringExplicitBudget() {
        assertEquals(2048, LocalModelMemoryPolicy.recommendedGgufContextTokens(4L << 30, 0));
        assertEquals(2048, LocalModelMemoryPolicy.recommendedGgufContextTokens(4L << 30, 8192));
        assertEquals(4096, LocalModelMemoryPolicy.recommendedGgufContextTokens(6L << 30, 8192));
        assertEquals(4096, LocalModelMemoryPolicy.recommendedGgufContextTokens(12L << 30, 0));
        assertEquals(8192, LocalModelMemoryPolicy.recommendedGgufContextTokens(12L << 30, 16384));
        assertEquals(1024, LocalModelMemoryPolicy.recommendedGgufContextTokens(12L << 30, 1024));
    }

    @Test
    public void addsVisionEncoderHeadroomBudgetForMultimodalRequests() {
        long total8Gb = 8L << 30;
        long modelBytes = 3_660L << 20;
        long tightAvail = 1_650L << 20;

        LocalModelMemoryPolicy.Decision textOnly =
            LocalModelMemoryPolicy.decide(total8Gb, tightAvail, modelBytes, false, 0L, false);
        LocalModelMemoryPolicy.Decision multimodal =
            LocalModelMemoryPolicy.decide(total8Gb, tightAvail, modelBytes, false, 0L, true);

        assertEquals(
            textOnly.runtimeBytes() + LocalModelMemoryPolicy.MULTIMODAL_VISION_ENCODER_BYTES,
            multimodal.runtimeBytes()
        );
        assertTrue(textOnly.runnable());
        assertFalse(multimodal.runnable());
    }
}
