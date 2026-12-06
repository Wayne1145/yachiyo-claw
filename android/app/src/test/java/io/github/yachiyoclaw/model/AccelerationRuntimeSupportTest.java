package io.github.yachiyoclaw.model;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.util.List;
import org.junit.Test;

public final class AccelerationRuntimeSupportTest {
    @Test public void requiresExactSocTokenInNpuArtifactName() {
        assertTrue(AccelerationRuntimeSupport.modelMatchesSoc(
            "/models/Gemma3-1B_q4_SM8650.litertlm", "Qualcomm SM8650"));
        assertTrue(AccelerationRuntimeSupport.modelMatchesSoc(
            "/models/Gemma4-E4B_q4_SM8750.litertlm", "QTI SM8750P"));
        assertFalse(AccelerationRuntimeSupport.modelMatchesSoc(
            "/models/Gemma3-1B_generic.litertlm", "Qualcomm SM8650"));
        assertFalse(AccelerationRuntimeSupport.modelMatchesSoc(
            "/models/Gemma3-1B_dimensity9300.litertlm", "Qualcomm SM8650"));
    }

    @Test public void matchesOnlyDeclaredSocAndVendorFamilies() {
        assertTrue(AccelerationRuntimeSupport.declaredSocMatches(List.of("SM8650"), "Qualcomm SM8650"));
        assertTrue(AccelerationRuntimeSupport.declaredSocMatches(List.of("SM8650"), "Qualcomm SM8650-AB"));
        assertTrue(AccelerationRuntimeSupport.declaredSocMatches(List.of("SM8750"), "QTI SM8750P"));
        assertFalse(AccelerationRuntimeSupport.declaredSocMatches(List.of("SM8550"), "Qualcomm SM8650"));
        assertFalse(AccelerationRuntimeSupport.declaredSocMatches(List.of("SM865"), "Qualcomm SM8650"));
        assertTrue(AccelerationRuntimeSupport.declaredVendorMatches("qualcomm", "QTI SM8650"));
        assertTrue(AccelerationRuntimeSupport.declaredVendorMatches("qualcomm", "SM8650-AB"));
        assertTrue(AccelerationRuntimeSupport.declaredVendorMatches("mediatek", "MediaTek Dimensity 9300"));
        assertFalse(AccelerationRuntimeSupport.declaredVendorMatches("mediatek", "Qualcomm SM8650"));
    }

    @Test public void detectsPerformanceCoreCountAcrossModernFlagships() {
        // Snapdragon 8 Gen 3: 1x Prime + 5x Perf + 2x Efficiency -> 6 performance cores.
        List<Long> sd8Gen3 = List.of(
            2270000L, 2270000L, 2960000L, 2960000L, 3150000L, 3150000L, 3150000L, 3300000L);
        assertEquals(6, AccelerationRuntimeSupport.detectPerformanceCoreCount(sd8Gen3, 8));

        // Snapdragon 8 Elite: 2x Prime + 6x Perf (all big cores) -> capped at 6 threads.
        List<Long> sd8Elite = List.of(
            3530000L, 3530000L, 3530000L, 3530000L, 3530000L, 3530000L, 4320000L, 4320000L);
        assertEquals(6, AccelerationRuntimeSupport.detectPerformanceCoreCount(sd8Elite, 8));

        // Snapdragon 8 Elite Gen 5: 2x 4.61 GHz + 6x 3.63 GHz (all big cores) -> capped at 6 threads.
        List<Long> sd8EliteGen5 = List.of(
            3630000L, 3630000L, 3630000L, 3630000L, 3630000L, 3630000L, 4610000L, 4610000L);
        assertEquals(6, AccelerationRuntimeSupport.detectPerformanceCoreCount(sd8EliteGen5, 8));

        // Snapdragon 8 Gen 2: 1x 3.20 + 4x 2.80 + 3x 2.02 -> 5 performance cores.
        List<Long> sd8Gen2 = List.of(
            2020000L, 2020000L, 2020000L, 2800000L, 2800000L, 2800000L, 2800000L, 3200000L);
        assertEquals(5, AccelerationRuntimeSupport.detectPerformanceCoreCount(sd8Gen2, 8));

        // Classic 4+4 octa-core -> 4 performance cores.
        List<Long> classicOcta = List.of(
            1800000L, 1800000L, 1800000L, 1800000L, 2400000L, 2400000L, 2400000L, 2400000L);
        assertEquals(4, AccelerationRuntimeSupport.detectPerformanceCoreCount(classicOcta, 8));

        // Unreadable sysfs falls back to processors / 2.
        assertEquals(4, AccelerationRuntimeSupport.detectPerformanceCoreCount(List.of(), 8));
    }

    @Test public void distinguishesRealArm64DevicesFromEmulators() {
        assertFalse(AccelerationRuntimeSupport.isLikelyEmulator(
            "Xiaomi/houji/houji:15/AQ3A.240627.003/OS2.0.10:user/release-keys",
            "23127PN0CC",
            "qcom",
            "houji",
            new String[] { "arm64-v8a", "armeabi-v7a" }
        ));
        assertTrue(AccelerationRuntimeSupport.isLikelyEmulator(
            "google/sdk_gphone64_x86_64/emu64x:15/AP31/123:userdebug/dev-keys",
            "sdk_gphone64_x86_64",
            "ranchu",
            "sdk_gphone64_x86_64",
            new String[] { "x86_64" }
        ));
        assertTrue(AccelerationRuntimeSupport.isLikelyEmulator(
            "Xiaomi/mumu/mumu:15/AQ3A/1:user/release-keys",
            "MuMu 12",
            "qcom",
            "mumu",
            new String[] { "arm64-v8a", "x86_64" }
        ));
    }

    @Test public void honestlyReportsQnnDispatchPresenceAndAbsence() {
        assertTrue(AccelerationRuntimeSupport.isNpuDispatchLibraryName("libLiteRtDispatch_Qualcomm.so", "Qualcomm SM8750"));
        assertTrue(AccelerationRuntimeSupport.isNpuDispatchLibraryName("libQnnHtpV79Stub.so", "QTI SM8750P"));
        assertFalse(AccelerationRuntimeSupport.isNpuDispatchLibraryName("libarbitrary_dispatcher.so", "Qualcomm SM8750"));
        assertFalse(AccelerationRuntimeSupport.isNpuDispatchLibraryName("libLiteRtDispatch_MediaTek.so", "Qualcomm SM8750"));
        assertTrue(AccelerationRuntimeSupport.isNpuDispatchLibraryName("libLiteRtDispatch_MediaTek.so", "MediaTek Dimensity 9400"));

        assertEquals(
            "npu_qnn_dispatch_library_missing",
            AccelerationRuntimeSupport.npuUnavailableReason(true, true, false, "/models/Gemma4_SM8750.litertlm", "Qualcomm SM8750")
        );
        assertEquals(
            "npu_dispatch_library_missing",
            AccelerationRuntimeSupport.npuUnavailableReason(true, true, false, "/models/Gemma4_mt6991.litertlm", "MediaTek MT6991")
        );
        assertEquals(
            "npu_model_soc_mismatch",
            AccelerationRuntimeSupport.npuUnavailableReason(true, true, true, "/models/Gemma4_generic.litertlm", "Qualcomm SM8750")
        );
        assertNull(
            AccelerationRuntimeSupport.npuUnavailableReason(true, true, true, "/models/Gemma4_SM8750.litertlm", "Qualcomm SM8750")
        );
    }
}
