package io.github.yachiyoclaw.workspace;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;
import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import org.junit.Assume;
import org.junit.Test;

public class WorkspacePathPolicyTest {
    @Test public void resolvesOnlyRelativeChildren() throws Exception {
        File root = new File(System.getProperty("java.io.tmpdir"), "yachiyo-workspace-policy");
        assertEquals(new File(root, "src/index.ts").getCanonicalFile(), WorkspacePathPolicy.resolve(root, "src/index.ts"));
    }

    @Test public void rejectsTraversalAndAbsolutePaths() {
        File root = new File(System.getProperty("java.io.tmpdir"), "yachiyo-workspace-policy");
        assertThrows(IOException.class, () -> WorkspacePathPolicy.resolve(root, "../secret"));
        assertThrows(IOException.class, () -> WorkspacePathPolicy.resolve(root, "/data/local/tmp"));
        assertThrows(IOException.class, () -> WorkspacePathPolicy.resolve(root, "C:/secret"));
    }

    @Test public void rejectsSymlinksEvenWhenTheyPointInsideTheRoot() throws Exception {
        File root = Files.createTempDirectory("yachiyo-workspace-policy").toFile();
        File real = new File(root, "real");
        if (!real.mkdirs()) throw new IOException("test_directory_unavailable");
        File link = new File(root, "linked");
        try {
            Files.createSymbolicLink(link.toPath(), real.toPath());
        } catch (UnsupportedOperationException | IOException | SecurityException error) {
            Assume.assumeNoException(error);
        }
        assertThrows(IOException.class, () -> WorkspacePathPolicy.resolve(root, "linked/file.txt"));
    }

    @Test public void pruneMirrorEntriesRemovesExternallyDeletedFilesWhilePreservingPrunedDirs() throws Exception {
        File mirror = Files.createTempDirectory("yachiyo-mirror-prune").toFile();
        File kept = new File(mirror, "keep.ts");
        File stale = new File(mirror, "deleted-externally.ts");
        File nodeModules = new File(mirror, "node_modules");
        File pkg = new File(nodeModules, "dep.js");
        assertTrue(nodeModules.mkdirs());
        Files.write(kept.toPath(), "ok".getBytes(StandardCharsets.UTF_8));
        Files.write(stale.toPath(), "old".getBytes(StandardCharsets.UTF_8));
        Files.write(pkg.toPath(), "module.exports = 1".getBytes(StandardCharsets.UTF_8));

        YachiyoWorkspacePlugin.pruneMirrorEntries(mirror, Set.of("keep.ts"));

        assertTrue(kept.isFile());
        assertFalse(stale.exists());
        assertTrue(pkg.isFile());
    }

    @Test public void deleteTrackedSubtreePreservesUntrackedFilesAndNonEmptyDirectories() throws Exception {
        File root = Files.createTempDirectory("yachiyo-tracked-delete").toFile();
        File src = new File(root, "src");
        File tracked = new File(src, "old.ts");
        File untracked = new File(src, "user-note.txt");
        File emptyTrackedDir = new File(src, "empty-dir");
        File emptyTrackedFile = new File(emptyTrackedDir, "removed.ts");
        assertTrue(emptyTrackedDir.mkdirs());
        Files.write(tracked.toPath(), "old".getBytes(StandardCharsets.UTF_8));
        Files.write(untracked.toPath(), "keep".getBytes(StandardCharsets.UTF_8));
        Files.write(emptyTrackedFile.toPath(), "gone".getBytes(StandardCharsets.UTF_8));

        Set<String> previouslySynced = Set.of("src", "src/old.ts", "src/empty-dir", "src/empty-dir/removed.ts");
        boolean deletedRoot = YachiyoWorkspacePlugin.deleteTrackedSubtree(fileNode(src), "src", previouslySynced);

        assertFalse(deletedRoot);
        assertFalse(tracked.exists());
        assertFalse(emptyTrackedFile.exists());
        assertFalse(emptyTrackedDir.exists());
        assertTrue(src.isDirectory());
        assertTrue(untracked.isFile());
    }

    @Test public void classifySafEntryNameSkipsCorruptNamesAndRejectsPathTraversal() {
        assertEquals(0, YachiyoWorkspacePlugin.classifySafEntryName(null));
        assertEquals(0, YachiyoWorkspacePlugin.classifySafEntryName(""));
        assertEquals(0, YachiyoWorkspacePlugin.classifySafEntryName("."));
        assertEquals(-1, YachiyoWorkspacePlugin.classifySafEntryName(".."));
        assertEquals(-1, YachiyoWorkspacePlugin.classifySafEntryName("a/b"));
        assertEquals(-1, YachiyoWorkspacePlugin.classifySafEntryName("a\\b"));
        assertEquals(-1, YachiyoWorkspacePlugin.classifySafEntryName("bad\0name"));
        assertEquals(1, YachiyoWorkspacePlugin.classifySafEntryName("index.html"));
    }

    private static YachiyoWorkspacePlugin.SyncDeleteNode fileNode(File file) {
        return new YachiyoWorkspacePlugin.SyncDeleteNode() {
            @Override public String name() { return file.getName(); }
            @Override public boolean isDirectory() { return file.isDirectory(); }
            @Override public List<YachiyoWorkspacePlugin.SyncDeleteNode> children() {
                File[] raw = file.listFiles();
                List<YachiyoWorkspacePlugin.SyncDeleteNode> list = new ArrayList<>();
                if (raw != null) {
                    for (File child : raw) list.add(fileNode(child));
                }
                return list;
            }
            @Override public boolean delete() { return file.delete(); }
        };
    }
}
