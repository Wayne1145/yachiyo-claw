package io.github.yachiyoclaw.media;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class OfflineAsrStoragePolicyTest {
    @Rule
    public final TemporaryFolder tempFolder = new TemporaryFolder();

    private File createValidModelDirectory(File directory, String tag) throws IOException {
        assertTrue(directory.exists() || directory.mkdirs());
        for (String filename : YachiyoOfflineAsrEngine.REQUIRED_FILES) {
            Files.write(
                new File(directory, filename).toPath(),
                (tag + ":" + filename).getBytes(StandardCharsets.UTF_8)
            );
        }
        return directory;
    }

    @Test
    public void prefersExternalDownloadedModelOverBundledAssets() throws IOException {
        File filesDir = tempFolder.newFolder("files");
        File externalAsrDir = new File(filesDir, YachiyoOfflineAsrEngine.EXTERNAL_ASR_DIR_NAME);
        createValidModelDirectory(externalAsrDir, "downloaded-v1");

        YachiyoOfflineAsrEngine.ModelStatus status = YachiyoOfflineAsrEngine.resolveModelStatus(
            filesDir,
            assetPath -> true
        );

        assertTrue(status.available);
        assertTrue(status.isDownloaded());
        assertFalse(status.isBundled());
        assertEquals(YachiyoOfflineAsrEngine.SOURCE_DOWNLOADED, status.source);
        assertEquals(externalAsrDir.getAbsolutePath(), status.directory);
        assertTrue(status.missingFiles.isEmpty());
        assertEquals(new File(externalAsrDir, YachiyoOfflineAsrEngine.ENCODER_FILE).getAbsolutePath(), status.encoderPath());
        assertEquals(new File(externalAsrDir, YachiyoOfflineAsrEngine.DECODER_FILE).getAbsolutePath(), status.decoderPath());
        assertEquals(new File(externalAsrDir, YachiyoOfflineAsrEngine.JOINER_FILE).getAbsolutePath(), status.joinerPath());
        assertEquals(new File(externalAsrDir, YachiyoOfflineAsrEngine.TOKENS_FILE).getAbsolutePath(), status.tokensPath());
    }

    @Test
    public void fallsBackToBundledAssetsWhenExternalDirIsAbsentOrIncomplete() throws IOException {
        File filesDir = tempFolder.newFolder("files-bundled");
        YachiyoOfflineAsrEngine.ModelStatus absentStatus = YachiyoOfflineAsrEngine.resolveModelStatus(
            filesDir,
            assetPath -> true
        );

        assertTrue(absentStatus.available);
        assertTrue(absentStatus.isBundled());
        assertFalse(absentStatus.isDownloaded());
        assertEquals(YachiyoOfflineAsrEngine.SOURCE_BUNDLED, absentStatus.source);
        assertEquals("assets/" + YachiyoOfflineAsrEngine.MODEL_DIR, absentStatus.directory);
        assertTrue(absentStatus.missingFiles.isEmpty());
        assertNull(absentStatus.externalModelDir);
        assertEquals(YachiyoOfflineAsrEngine.ENCODER, absentStatus.encoderPath());
        assertEquals(YachiyoOfflineAsrEngine.TOKENS, absentStatus.tokensPath());

        // Partial external files must NOT shadow complete bundled assets.
        File externalAsrDir = new File(filesDir, YachiyoOfflineAsrEngine.EXTERNAL_ASR_DIR_NAME);
        assertTrue(externalAsrDir.mkdirs());
        Files.write(
            new File(externalAsrDir, YachiyoOfflineAsrEngine.ENCODER_FILE).toPath(),
            "partial".getBytes(StandardCharsets.UTF_8)
        );

        YachiyoOfflineAsrEngine.ModelStatus partialStatus = YachiyoOfflineAsrEngine.resolveModelStatus(
            filesDir,
            assetPath -> true
        );
        assertTrue(partialStatus.available);
        assertEquals(YachiyoOfflineAsrEngine.SOURCE_BUNDLED, partialStatus.source);
    }

    @Test
    public void reportsStructuredMissingManifestWhenNeitherExternalNorBundledExists() throws IOException {
        File filesDir = tempFolder.newFolder("files-slim");
        YachiyoOfflineAsrEngine.ModelStatus emptyStatus = YachiyoOfflineAsrEngine.resolveModelStatus(
            filesDir,
            assetPath -> false
        );

        assertFalse(emptyStatus.available);
        assertEquals(YachiyoOfflineAsrEngine.SOURCE_MISSING, emptyStatus.source);
        assertEquals(new File(filesDir, YachiyoOfflineAsrEngine.EXTERNAL_ASR_DIR_NAME).getAbsolutePath(), emptyStatus.directory);
        assertEquals(YachiyoOfflineAsrEngine.REQUIRED_FILES, emptyStatus.missingFiles);
        String emptyMessage = YachiyoOfflineAsrEngine.formatMissingModelMessage(emptyStatus);
        assertTrue(emptyMessage.contains(YachiyoOfflineAsrEngine.ENCODER_FILE));
        assertTrue(emptyMessage.contains(YachiyoOfflineAsrEngine.TOKENS_FILE));

        // Partial + empty 0-byte file should report only the missing/empty files.
        File externalAsrDir = new File(filesDir, YachiyoOfflineAsrEngine.EXTERNAL_ASR_DIR_NAME);
        assertTrue(externalAsrDir.mkdirs());
        Files.write(
            new File(externalAsrDir, YachiyoOfflineAsrEngine.ENCODER_FILE).toPath(),
            "encoder-bytes".getBytes(StandardCharsets.UTF_8)
        );
        Files.write(
            new File(externalAsrDir, YachiyoOfflineAsrEngine.DECODER_FILE).toPath(),
            new byte[0]
        );
        Files.write(
            new File(externalAsrDir, YachiyoOfflineAsrEngine.JOINER_FILE).toPath(),
            "joiner-bytes".getBytes(StandardCharsets.UTF_8)
        );

        YachiyoOfflineAsrEngine.ModelStatus partialMissing = YachiyoOfflineAsrEngine.resolveModelStatus(
            filesDir,
            assetPath -> false
        );
        assertFalse(partialMissing.available);
        assertEquals(YachiyoOfflineAsrEngine.SOURCE_MISSING, partialMissing.source);
        assertEquals(
            Arrays.asList(YachiyoOfflineAsrEngine.DECODER_FILE, YachiyoOfflineAsrEngine.TOKENS_FILE),
            partialMissing.missingFiles
        );
    }

    @Test
    public void supportsNestedArchiveSubdirectoryInExternalDir() throws IOException {
        File filesDir = tempFolder.newFolder("files-nested");
        File nestedDir = new File(
            new File(filesDir, YachiyoOfflineAsrEngine.EXTERNAL_ASR_DIR_NAME),
            YachiyoOfflineAsrEngine.MODEL_NAME
        );
        createValidModelDirectory(nestedDir, "nested");

        YachiyoOfflineAsrEngine.ModelStatus status = YachiyoOfflineAsrEngine.resolveModelStatus(
            filesDir,
            assetPath -> false
        );
        assertTrue(status.available);
        assertTrue(status.isDownloaded());
        assertEquals(nestedDir.getAbsolutePath(), status.directory);
        assertEquals(new File(nestedDir, YachiyoOfflineAsrEngine.TOKENS_FILE).getAbsolutePath(), status.tokensPath());
    }

    @Test
    public void installsModelAtomicallyIntoFilesDirAsrAndCleansStagingDirs() throws IOException {
        File filesDir = tempFolder.newFolder("app-files");
        File cacheDir = tempFolder.newFolder("app-cache");
        File sourceDir = createValidModelDirectory(new File(cacheDir, "asr-download"), "release-v1");
        List<File> allowedRoots = Arrays.asList(filesDir, cacheDir);

        YachiyoOfflineAsrEngine.ModelStatus installed = YachiyoOfflineAsrEngine.installExternalModel(
            filesDir,
            sourceDir.getAbsolutePath(),
            allowedRoots
        );

        assertTrue(installed.available);
        assertTrue(installed.isDownloaded());
        assertEquals(YachiyoOfflineAsrEngine.SOURCE_DOWNLOADED, installed.source);
        assertTrue(installed.missingFiles.isEmpty());
        File targetDir = new File(filesDir.getCanonicalFile(), YachiyoOfflineAsrEngine.EXTERNAL_ASR_DIR_NAME);
        assertEquals(targetDir.getAbsolutePath(), installed.directory);

        for (String filename : YachiyoOfflineAsrEngine.REQUIRED_FILES) {
            byte[] actual = Files.readAllBytes(new File(targetDir, filename).toPath());
            assertArrayEquals(("release-v1:" + filename).getBytes(StandardCharsets.UTF_8), actual);
        }

        // Verify no leftover staging or backup directories remain.
        File[] children = filesDir.listFiles();
        assertNotNull(children);
        for (File child : children) {
            assertFalse("Unexpected staging dir: " + child.getName(), child.getName().startsWith(".asr-staging-"));
            assertFalse("Unexpected backup dir: " + child.getName(), child.getName().startsWith(".asr-backup-"));
        }
    }

    @Test
    public void installsFromExtractedNestedModelFolderFlatIntoFilesDirAsr() throws IOException {
        File filesDir = tempFolder.newFolder("app-files-nested-src");
        File cacheDir = tempFolder.newFolder("app-cache-nested-src");
        File archiveRoot = new File(cacheDir, "extracted");
        createValidModelDirectory(new File(archiveRoot, YachiyoOfflineAsrEngine.MODEL_NAME), "tarball");

        YachiyoOfflineAsrEngine.ModelStatus installed = YachiyoOfflineAsrEngine.installExternalModel(
            filesDir,
            archiveRoot.getAbsolutePath(),
            Arrays.asList(filesDir, cacheDir)
        );

        assertTrue(installed.isDownloaded());
        File targetDir = new File(filesDir.getCanonicalFile(), YachiyoOfflineAsrEngine.EXTERNAL_ASR_DIR_NAME);
        assertEquals(targetDir.getAbsolutePath(), installed.directory);
        assertTrue(new File(targetDir, YachiyoOfflineAsrEngine.ENCODER_FILE).isFile());
    }

    @Test
    public void replacesExistingInstalledModelAtomicallyAndPreservesPreviousOnFailure() throws IOException {
        File filesDir = tempFolder.newFolder("app-files-upgrade");
        File cacheDir = tempFolder.newFolder("app-cache-upgrade");
        List<File> allowedRoots = Arrays.asList(filesDir, cacheDir);

        File v1Source = createValidModelDirectory(new File(cacheDir, "v1"), "v1");
        YachiyoOfflineAsrEngine.installExternalModel(filesDir, v1Source.getAbsolutePath(), allowedRoots);

        // Attempt broken install missing tokens.txt -> must fail without touching v1!
        File brokenSource = new File(cacheDir, "broken");
        assertTrue(brokenSource.mkdirs());
        Files.write(
            new File(brokenSource, YachiyoOfflineAsrEngine.ENCODER_FILE).toPath(),
            "broken".getBytes(StandardCharsets.UTF_8)
        );
        Files.write(
            new File(brokenSource, YachiyoOfflineAsrEngine.DECODER_FILE).toPath(),
            "broken".getBytes(StandardCharsets.UTF_8)
        );
        Files.write(
            new File(brokenSource, YachiyoOfflineAsrEngine.JOINER_FILE).toPath(),
            "broken".getBytes(StandardCharsets.UTF_8)
        );

        try {
            YachiyoOfflineAsrEngine.installExternalModel(filesDir, brokenSource.getAbsolutePath(), allowedRoots);
            fail("Expected missing files install exception");
        } catch (YachiyoOfflineAsrEngine.InstallException expected) {
            assertEquals(YachiyoOfflineAsrEngine.ERROR_CODE_INSTALL_MISSING_FILES, expected.code);
            assertEquals(Collections.singletonList(YachiyoOfflineAsrEngine.TOKENS_FILE), expected.missingFiles);
        }

        File targetDir = new File(filesDir.getCanonicalFile(), YachiyoOfflineAsrEngine.EXTERNAL_ASR_DIR_NAME);
        assertArrayEquals(
            ("v1:" + YachiyoOfflineAsrEngine.ENCODER_FILE).getBytes(StandardCharsets.UTF_8),
            Files.readAllBytes(new File(targetDir, YachiyoOfflineAsrEngine.ENCODER_FILE).toPath())
        );

        // Now install valid v2 -> atomically replaces v1.
        File v2Source = createValidModelDirectory(new File(cacheDir, "v2"), "v2");
        YachiyoOfflineAsrEngine.ModelStatus upgraded = YachiyoOfflineAsrEngine.installExternalModel(
            filesDir,
            v2Source.getAbsolutePath(),
            allowedRoots
        );
        assertTrue(upgraded.isDownloaded());
        assertArrayEquals(
            ("v2:" + YachiyoOfflineAsrEngine.ENCODER_FILE).getBytes(StandardCharsets.UTF_8),
            Files.readAllBytes(new File(targetDir, YachiyoOfflineAsrEngine.ENCODER_FILE).toPath())
        );
    }

    @Test
    public void rejectsUnsafeInstallSourcePaths() throws IOException {
        File filesDir = tempFolder.newFolder("app-files-safe");
        File cacheDir = tempFolder.newFolder("app-cache-safe");
        File outsideDir = createValidModelDirectory(tempFolder.newFolder("outside-dir"), "outside");
        List<File> allowedRoots = Arrays.asList(filesDir, cacheDir);

        // Null / blank / NUL
        assertInstallRejected(filesDir, null, allowedRoots, YachiyoOfflineAsrEngine.ERROR_CODE_INSTALL_INVALID_PATH);
        assertInstallRejected(filesDir, "   ", allowedRoots, YachiyoOfflineAsrEngine.ERROR_CODE_INSTALL_INVALID_PATH);
        assertInstallRejected(
            filesDir,
            cacheDir.getAbsolutePath() + "\0bad",
            allowedRoots,
            YachiyoOfflineAsrEngine.ERROR_CODE_INSTALL_INVALID_PATH
        );

        // Relative path
        assertInstallRejected(
            filesDir,
            "relative/asr",
            allowedRoots,
            YachiyoOfflineAsrEngine.ERROR_CODE_INSTALL_INVALID_PATH
        );

        // Path traversal (..)
        assertInstallRejected(
            filesDir,
            cacheDir.getAbsolutePath() + File.separator + ".." + File.separator + outsideDir.getName(),
            allowedRoots,
            YachiyoOfflineAsrEngine.ERROR_CODE_INSTALL_PATH_TRAVERSAL
        );

        // Outside allowed roots
        assertInstallRejected(
            filesDir,
            outsideDir.getAbsolutePath(),
            allowedRoots,
            YachiyoOfflineAsrEngine.ERROR_CODE_INSTALL_OUTSIDE_ALLOWED_ROOTS
        );

        // Overlapping target filesDir/asr or filesDir itself
        File targetDir = createValidModelDirectory(
            new File(filesDir, YachiyoOfflineAsrEngine.EXTERNAL_ASR_DIR_NAME),
            "existing"
        );
        assertInstallRejected(
            filesDir,
            targetDir.getAbsolutePath(),
            allowedRoots,
            YachiyoOfflineAsrEngine.ERROR_CODE_INSTALL_SAME_DIRECTORY
        );
        assertInstallRejected(
            filesDir,
            filesDir.getAbsolutePath(),
            allowedRoots,
            YachiyoOfflineAsrEngine.ERROR_CODE_INSTALL_SAME_DIRECTORY
        );
    }

    @Test
    public void rejectsSymlinkSourceOrModelFilesWhenSupportedByHostOs() throws IOException {
        File filesDir = tempFolder.newFolder("app-files-sym");
        File cacheDir = tempFolder.newFolder("app-cache-sym");
        File realSource = createValidModelDirectory(new File(cacheDir, "real"), "real");
        List<File> allowedRoots = Arrays.asList(filesDir, cacheDir);

        File symlinkDir = new File(cacheDir, "link-dir");
        try {
            Files.createSymbolicLink(symlinkDir.toPath(), realSource.toPath());
        } catch (UnsupportedOperationException | IOException | SecurityException ignored) {
            // Host Windows environment may not grant SeCreateSymbolicLinkPrivilege for unprivileged tests.
            return;
        }

        assertInstallRejected(
            filesDir,
            symlinkDir.getAbsolutePath(),
            allowedRoots,
            YachiyoOfflineAsrEngine.ERROR_CODE_INSTALL_SYMLINK_REJECTED
        );
    }

    private void assertInstallRejected(
        File filesDir,
        String sourceDir,
        List<File> allowedRoots,
        String expectedCode
    ) {
        try {
            YachiyoOfflineAsrEngine.installExternalModel(filesDir, sourceDir, allowedRoots);
            fail("Expected InstallException with code " + expectedCode + " for sourceDir=" + sourceDir);
        } catch (YachiyoOfflineAsrEngine.InstallException expected) {
            assertEquals(expectedCode, expected.code);
        }
    }
}
