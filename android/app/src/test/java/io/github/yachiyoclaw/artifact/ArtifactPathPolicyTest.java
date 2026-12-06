package io.github.yachiyoclaw.artifact;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import org.junit.Test;

public class ArtifactPathPolicyTest {
    @Test public void resolvesOnlyInsideHashedWorkspace() throws Exception {
        File files = Files.createTempDirectory("artifact-policy").toFile();
        File workspace = ArtifactPathPolicy.workspace(files, "coding:project");
        assertEquals(new File(workspace, "app/build/app.apk").getCanonicalFile(), ArtifactPathPolicy.resolve(workspace, "app/build/app.apk"));
        assertThrows(Exception.class, () -> ArtifactPathPolicy.resolve(workspace, "../outside.apk"));
        assertThrows(Exception.class, () -> ArtifactPathPolicy.resolve(workspace, "/outside.apk"));
    }

    @Test public void copyAtomicallyReplacesDestinationWithoutLeavingTempFiles() throws Exception {
        File dir = Files.createTempDirectory("artifact-copy").toFile();
        File source = new File(dir, "source.apk");
        File destination = new File(dir, "cache/cached.apk");
        byte[] oldBytes = "old-partial-apk".getBytes(StandardCharsets.UTF_8);
        byte[] freshBytes = "fresh-complete-apk-payload".getBytes(StandardCharsets.UTF_8);
        Files.write(source.toPath(), freshBytes);
        Files.createDirectories(destination.getParentFile().toPath());
        Files.write(destination.toPath(), oldBytes);

        YachiyoArtifactPlugin.copyAtomically(source, destination);

        assertArrayEquals(freshBytes, Files.readAllBytes(destination.toPath()));
        File[] remaining = destination.getParentFile().listFiles();
        assertEquals(1, remaining == null ? 0 : remaining.length);
        assertEquals("cached.apk", remaining[0].getName());
    }
}
