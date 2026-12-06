package io.github.yachiyoclaw.sandbox;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.nio.charset.StandardCharsets;
import org.junit.Test;

public class SandboxWalkAndBinaryPolicyTest {
    @Test
    public void normalWalkPrunesHeavyDependencyAndBuildDirectories() {
        assertTrue(YachiyoSandboxPlugin.shouldSkipWalkDirectory("node_modules", false));
        assertTrue(YachiyoSandboxPlugin.shouldSkipWalkDirectory(".git", false));
        assertTrue(YachiyoSandboxPlugin.shouldSkipWalkDirectory(".gradle", false));
        assertTrue(YachiyoSandboxPlugin.shouldSkipWalkDirectory("dist", false));
        assertTrue(YachiyoSandboxPlugin.shouldSkipWalkDirectory("build", false));
        assertTrue(YachiyoSandboxPlugin.shouldSkipWalkDirectory("__pycache__", false));
        assertFalse(YachiyoSandboxPlugin.shouldSkipWalkDirectory("src", false));
        assertFalse(YachiyoSandboxPlugin.shouldSkipWalkDirectory("app", false));
    }

    @Test
    public void apkScanAllowsBuildOutputsWhilePruningIntermediatesAndNodeModules() {
        assertFalse(YachiyoSandboxPlugin.shouldSkipWalkDirectory("build", true));
        assertFalse(YachiyoSandboxPlugin.shouldSkipWalkDirectory("outputs", true));
        assertFalse(YachiyoSandboxPlugin.shouldSkipWalkDirectory("apk", true));
        assertTrue(YachiyoSandboxPlugin.shouldSkipWalkDirectory("node_modules", true));
        assertTrue(YachiyoSandboxPlugin.shouldSkipWalkDirectory(".git", true));
        assertTrue(YachiyoSandboxPlugin.shouldSkipWalkDirectory("intermediates", true));
        assertTrue(YachiyoSandboxPlugin.shouldSkipWalkDirectory("generated", true));
    }

    @Test
    public void binaryDetectorRejectsNulAndInvalidUtf8WhileAllowingChineseSourceFiles() {
        byte[] pngHeader = new byte[] {(byte) 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00};
        assertTrue(YachiyoSandboxPlugin.isLikelyBinary(pngHeader, pngHeader.length));

        byte[] invalidUtf8 = new byte[] {(byte) 0xFF, (byte) 0xFE, (byte) 0xC0, (byte) 0xAF};
        assertTrue(YachiyoSandboxPlugin.isLikelyBinary(invalidUtf8, invalidUtf8.length));

        StringBuilder cjkSource = new StringBuilder();
        for (int i = 0; i < 600; i++) {
            cjkSource.append("const label").append(i).append(" = '八千代开发工作区'\n");
        }
        byte[] utf8Bytes = cjkSource.toString().getBytes(StandardCharsets.UTF_8);
        assertTrue(utf8Bytes.length > 8_192);
        assertFalse(YachiyoSandboxPlugin.isLikelyBinary(utf8Bytes, utf8Bytes.length));
    }
}
