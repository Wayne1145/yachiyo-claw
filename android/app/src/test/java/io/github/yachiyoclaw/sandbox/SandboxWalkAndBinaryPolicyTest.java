package io.github.yachiyoclaw.sandbox;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.regex.Pattern;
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

    @Test
    public void utf8SafeLengthAndReadSlicePreventMidCharMojibake() throws Exception {
        // "日志🚀" => 3 + 3 + 4 = 10 UTF-8 bytes
        byte[] sample = "日志🚀".getBytes(StandardCharsets.UTF_8);
        assertEquals(10, sample.length);
        assertEquals(0, YachiyoSandboxPlugin.utf8SafeLength(sample, 1));
        assertEquals(0, YachiyoSandboxPlugin.utf8SafeLength(sample, 2));
        assertEquals(3, YachiyoSandboxPlugin.utf8SafeLength(sample, 3));
        assertEquals(3, YachiyoSandboxPlugin.utf8SafeLength(sample, 4));
        assertEquals(3, YachiyoSandboxPlugin.utf8SafeLength(sample, 5));
        assertEquals(6, YachiyoSandboxPlugin.utf8SafeLength(sample, 6));
        assertEquals(6, YachiyoSandboxPlugin.utf8SafeLength(sample, 7));
        assertEquals(6, YachiyoSandboxPlugin.utf8SafeLength(sample, 8));
        assertEquals(6, YachiyoSandboxPlugin.utf8SafeLength(sample, 9));
        assertEquals(10, YachiyoSandboxPlugin.utf8SafeLength(sample, 10));

        // Streaming read of a file containing a partial CJK character holds back trailing bytes until flushed.
        File temp = Files.createTempFile("yachiyo-slice", ".log").toFile();
        try {
            byte[] partial = new byte[5]; // "日" (3 bytes) + first 2 bytes of "志"
            System.arraycopy(sample, 0, partial, 0, 5);
            Files.write(temp.toPath(), partial);
            YachiyoSandboxPlugin.OutputSlice first = YachiyoSandboxPlugin.readSlice(temp, 0, true);
            assertEquals("日", first.text());
            assertEquals(3, first.nextOffset());

            // Writer flushes remaining bytes
            Files.write(temp.toPath(), sample);
            YachiyoSandboxPlugin.OutputSlice second = YachiyoSandboxPlugin.readSlice(temp, first.nextOffset(), true);
            assertEquals("志🚀", second.text());
            assertEquals(10, second.nextOffset());
        } finally {
            Files.deleteIfExists(temp.toPath());
        }
    }

    @Test
    public void grepFileContentSkipsBinaryFilesAndMatchesUtf8Lines() throws Exception {
        File pngFile = Files.createTempFile("yachiyo-grep-bin", ".png").toFile();
        File textFile = Files.createTempFile("yachiyo-grep-txt", ".ts").toFile();
        try {
            Files.write(pngFile.toPath(), new byte[] {(byte) 0x89, 0x50, 0x4E, 0x47, 0x00, (byte) 0xFF, (byte) 0xFE});
            Files.write(textFile.toPath(), "const alpha = 1\nconst target = 'match'\n".getBytes(StandardCharsets.UTF_8));
            StringBuilder out = new StringBuilder();
            Pattern pattern = Pattern.compile("target|PNG");
            YachiyoSandboxPlugin.grepFileContent(pngFile, "public/icon.png", pattern, out);
            YachiyoSandboxPlugin.grepFileContent(textFile, "src/app.ts", pattern, out);
            assertEquals("src/app.ts:2:const target = 'match'\n", out.toString());
        } finally {
            Files.deleteIfExists(pngFile.toPath());
            Files.deleteIfExists(textFile.toPath());
        }
    }

    @Test
    public void binaryHeadProbeHandlesLargeCjkSourceWithoutFalsePositiveAndRejectsLargeBinary() throws Exception {
        File largeCjk = Files.createTempFile("yachiyo-head-cjk", ".ts").toFile();
        File largeBin = Files.createTempFile("yachiyo-head-bin", ".bin").toFile();
        try {
            StringBuilder cjk = new StringBuilder();
            for (int i = 0; i < 600; i++) {
                cjk.append("const item").append(i).append(" = '八千代开发工作区测试内容'\n");
            }
            Files.write(largeCjk.toPath(), cjk.toString().getBytes(StandardCharsets.UTF_8));
            assertTrue(largeCjk.length() > 8_192);
            assertFalse(YachiyoSandboxPlugin.isBinaryFileHead(largeCjk));

            byte[] bin = new byte[16_384];
            bin[0] = (byte) 0x89;
            bin[1] = 'P';
            bin[2] = 'N';
            bin[3] = 'G';
            bin[8] = 0;
            Files.write(largeBin.toPath(), bin);
            assertTrue(YachiyoSandboxPlugin.isBinaryFileHead(largeBin));
        } finally {
            Files.deleteIfExists(largeCjk.toPath());
            Files.deleteIfExists(largeBin.toPath());
        }
    }

    @Test
    public void writeFileAtomicallyCreateOnlyRejectsExistingFileWithoutTruncating() throws Exception {
        File dir = Files.createTempDirectory("yachiyo-create-only").toFile();
        File existing = new File(dir, "App.tsx");
        File brandNew = new File(dir, "NewFile.tsx");
        try {
            byte[] original = "export const App = () => 1\n".getBytes(StandardCharsets.UTF_8);
            YachiyoSandboxPlugin.writeFileAtomically(existing, original, true);
            assertEquals("export const App = () => 1\n", new String(Files.readAllBytes(existing.toPath()), StandardCharsets.UTF_8));

            boolean threw = false;
            try {
                YachiyoSandboxPlugin.writeFileAtomically(existing, new byte[0], true);
            } catch (java.io.IOException error) {
                threw = "sandbox_file_already_exists".equals(error.getMessage());
            }
            assertTrue("Expected sandbox_file_already_exists", threw);
            assertEquals("export const App = () => 1\n", new String(Files.readAllBytes(existing.toPath()), StandardCharsets.UTF_8));

            YachiyoSandboxPlugin.writeFileAtomically(brandNew, "ok".getBytes(StandardCharsets.UTF_8), true);
            assertEquals("ok", new String(Files.readAllBytes(brandNew.toPath()), StandardCharsets.UTF_8));
        } finally {
            Files.deleteIfExists(existing.toPath());
            Files.deleteIfExists(brandNew.toPath());
            Files.deleteIfExists(dir.toPath());
        }
    }
}
