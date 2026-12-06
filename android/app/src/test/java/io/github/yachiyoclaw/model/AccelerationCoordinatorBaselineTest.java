package io.github.yachiyoclaw.model;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;

import java.util.ArrayList;
import java.util.List;
import org.junit.Test;

public final class AccelerationCoordinatorBaselineTest {
    @Test
    public void liteRtSafeBaselineDefaultsToGpuAndHonorsManualBackendImmediately() {
        String gemma4 = "/models/gemma-4-E4B-it.litertlm";
        AccelerationPolicy.BaselinePlan plan = AccelerationPolicy.buildBaselinePlan(
            gemma4,
            null,
            true,
            false,
            true,
            99,
            6
        );

        assertEquals(AccelerationPolicy.BACKEND_GPU, plan.defaultBackend);
        assertEquals(gemma4, plan.selected.modelPath);
        List<String> available = plan.candidates.stream().map(c -> c.backend).toList();
        assertEquals(List.of("gpu", "cpu"), available);

        AccelerationPolicy.BackendChoice autoChoice =
            AccelerationPolicy.selectRuntimeBackend(AccelerationPolicy.BACKEND_AUTO, plan.defaultBackend, available, true);
        assertEquals(AccelerationPolicy.BACKEND_GPU, autoChoice.backend);
        assertEquals("", autoChoice.fallbackReason);

        AccelerationPolicy.BackendChoice gpuChoice =
            AccelerationPolicy.selectRuntimeBackend(AccelerationPolicy.BACKEND_GPU, plan.defaultBackend, available, true);
        assertEquals(AccelerationPolicy.BACKEND_GPU, gpuChoice.backend);
        assertEquals("", gpuChoice.fallbackReason);

        AccelerationPolicy.BackendChoice cpuChoice =
            AccelerationPolicy.selectRuntimeBackend(AccelerationPolicy.BACKEND_CPU, plan.defaultBackend, available, true);
        assertEquals(AccelerationPolicy.BACKEND_CPU, cpuChoice.backend);
        assertEquals("", cpuChoice.fallbackReason);
    }

    @Test
    public void liteRtSafeBaselineDefaultsToCpuOnEmulatorWhileKeepingGpuOverrideAvailable() {
        String gemma4 = "/models/gemma-4-E4B-it.litertlm";
        AccelerationPolicy.BaselinePlan plan = AccelerationPolicy.buildBaselinePlan(
            gemma4,
            null,
            true,
            false,
            false,
            99,
            4
        );

        assertEquals(AccelerationPolicy.BACKEND_CPU, plan.defaultBackend);
        List<String> available = plan.candidates.stream().map(c -> c.backend).toList();
        AccelerationPolicy.BackendChoice manualGpu =
            AccelerationPolicy.selectRuntimeBackend(AccelerationPolicy.BACKEND_GPU, plan.defaultBackend, available, true);
        assertEquals(AccelerationPolicy.BACKEND_GPU, manualGpu.backend);
        assertEquals("", manualGpu.fallbackReason);
    }

    @Test
    public void quarantineCascadesNpuToGpuToCpuAndSynthesizesCpuIfMissing() {
        String generic = "/models/gemma-4-E4B-it.litertlm";
        String npu = "/models/gemma-4-E4B-it_SM8650.litertlm";
        AccelerationPolicy.BaselinePlan plan = AccelerationPolicy.buildBaselinePlan(
            generic,
            npu,
            true,
            true,
            true,
            99,
            6
        );
        assertEquals(AccelerationPolicy.BACKEND_NPU, plan.defaultBackend);

        // First crash on NPU -> falls back to GPU (higher priority than CPU at equal baseline score 0).
        AccelerationPolicy.BaselineCandidate afterNpuCrash =
            AccelerationPolicy.selectQuarantineFallback(plan.candidates, AccelerationPolicy.BACKEND_NPU, generic, 6);
        assertNotNull(afterNpuCrash);
        assertEquals(AccelerationPolicy.BACKEND_GPU, afterNpuCrash.backend);
        assertEquals(generic, afterNpuCrash.modelPath);

        // Mark NPU failed, then crash GPU -> falls back to CPU.
        List<AccelerationPolicy.BaselineCandidate> afterNpu = new ArrayList<>();
        for (AccelerationPolicy.BaselineCandidate item : plan.candidates) {
            if (AccelerationPolicy.BACKEND_NPU.equals(item.backend)) {
                afterNpu.add(new AccelerationPolicy.BaselineCandidate(
                    item.backend, item.modelPath, item.gpuLayers, item.cpuThreads, item.score, "native_process_crash"));
            } else {
                afterNpu.add(item);
            }
        }
        AccelerationPolicy.BaselineCandidate afterGpuCrash =
            AccelerationPolicy.selectQuarantineFallback(afterNpu, AccelerationPolicy.BACKEND_GPU, generic, 6);
        assertNotNull(afterGpuCrash);
        assertEquals(AccelerationPolicy.BACKEND_CPU, afterGpuCrash.backend);

        // Even a legacy GPU-only profile without a CPU entry synthesizes a safe CPU fallback.
        List<AccelerationPolicy.BaselineCandidate> gpuOnly = List.of(
            new AccelerationPolicy.BaselineCandidate(AccelerationPolicy.BACKEND_GPU, generic, 0, 6, 1.0, null)
        );
        AccelerationPolicy.BaselineCandidate rescued =
            AccelerationPolicy.selectQuarantineFallback(gpuOnly, AccelerationPolicy.BACKEND_GPU, generic, 6);
        assertNotNull(rescued);
        assertEquals(AccelerationPolicy.BACKEND_CPU, rescued.backend);
        assertEquals(generic, rescued.modelPath);

        // If CPU itself fails and no other healthy backend exists, returns null.
        assertNull(AccelerationPolicy.selectQuarantineFallback(
            List.of(new AccelerationPolicy.BaselineCandidate(AccelerationPolicy.BACKEND_CPU, generic, 0, 6, 1.0, null)),
            AccelerationPolicy.BACKEND_CPU,
            generic,
            6
        ));
    }

    @Test
    public void quarantineExpiresAfterTwentyFourHoursSoTransientGpuOomRecovers() {
        long start = 1_700_000_000_000L;
        assertEquals(false, AccelerationCoordinator.isQuarantineTimestampExpired(0L, start));
        assertEquals(false, AccelerationCoordinator.isQuarantineTimestampExpired(start, start + AccelerationCoordinator.QUARANTINE_TTL_MS - 1L));
        assertEquals(true, AccelerationCoordinator.isQuarantineTimestampExpired(start, start + AccelerationCoordinator.QUARANTINE_TTL_MS));
    }
}
