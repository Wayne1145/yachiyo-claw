package io.github.yachiyoclaw.model;

import android.content.Context;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import io.github.yachiyoclaw.download.DownloadTransfer;
import org.json.JSONArray;
import org.json.JSONObject;

final class ModelRegistryStore {
    private static final Object LOCK = new Object();
    private final File registryDir;
    private final File contentDir;

    ModelRegistryStore(Context context) {
        this(new File(context.getFilesDir(), "models"));
    }

    ModelRegistryStore(File root) {
        this.registryDir = new File(root, "registry");
        this.contentDir = new File(root, "content");
        registryDir.mkdirs();
        contentDir.mkdirs();
    }

    void save(JSONObject job) throws Exception {
        String id = requireId(job.optString("id"));
        synchronized (LOCK) {
            if (!registryDir.isDirectory()) registryDir.mkdirs();
            File target = jobFile(id);
            File temporary = new File(registryDir, id + ".json.tmp");
            Files.write(temporary.toPath(), job.toString().getBytes(StandardCharsets.UTF_8));
            try {
                Files.move(temporary.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
            } catch (AtomicMoveNotSupportedException ignored) {
                Files.move(temporary.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING);
            }
        }
    }

    JSONObject read(String id) throws Exception {
        synchronized (LOCK) {
            File file = jobFile(requireId(id));
            if (!file.isFile()) return null;
            return new JSONObject(new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8));
        }
    }

    JSONArray list() {
        synchronized (LOCK) {
            JSONArray result = new JSONArray();
            File[] files = registryDir.listFiles((dir, name) -> name.endsWith(".json"));
            if (files == null) return result;
            List<File> ordered = new ArrayList<>(List.of(files));
            ordered.sort(Comparator.comparingLong(File::lastModified).reversed());
            for (File file : ordered) {
                try {
                    result.put(new JSONObject(new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8)));
                } catch (Exception ignored) {
                    // A corrupt single job cannot hide healthy installed models.
                }
            }
            return result;
        }
    }

    JSONObject update(String id, String status, long downloaded, String errorCode, String modelPath) throws Exception {
        synchronized (LOCK) {
            JSONObject job = read(id);
            if (job == null) throw new IllegalArgumentException("model_job_not_found");
            applyUpdate(job, status, downloaded, errorCode, modelPath);
            save(job);
            return job;
        }
    }

    boolean saveIfWorkerActive(JSONObject job) throws Exception {
        synchronized (LOCK) {
            String id = requireId(job.optString("id"));
            JSONObject persisted = read(id);
            if (persisted == null || !isWorkerActive(persisted.optString("status"))) return false;
            save(job);
            return true;
        }
    }

    boolean updateIfWorkerActive(String id, String status, long downloaded, String errorCode, String modelPath) throws Exception {
        synchronized (LOCK) {
            JSONObject job = read(id);
            if (job == null || !isWorkerActive(job.optString("status"))) return false;
            applyUpdate(job, status, downloaded, errorCode, modelPath);
            save(job);
            return true;
        }
    }

    JSONObject findCompletedModel(String modelId) {
        JSONArray jobs = list();
        String requested = normalizeIdentity(modelId);
        for (int index = 0; index < jobs.length(); index++) {
            JSONObject job = jobs.optJSONObject(index);
            if (job != null && job.optString("modelId").equals(modelId) && "completed".equals(job.optString("status"))) {
                return job;
            }
        }
        for (int index = 0; index < jobs.length(); index++) {
            JSONObject job = jobs.optJSONObject(index);
            if (job == null || !"completed".equals(job.optString("status"))) continue;
            if (matchesModelIdentity(requested, job.optString("modelId"), job.optString("repository"), job.optString("id"))) {
                return job;
            }
        }
        return null;
    }

    File resolveRuntimeFile(JSONObject job) throws Exception {
        File recorded = new File(job.optString("modelPath"));
        File canonicalContent = contentDir.getCanonicalFile();
        File canonicalRecorded = recorded.getCanonicalFile();
        if (recorded.isFile()
                && isWithin(canonicalContent, canonicalRecorded)
                && LocalModelFormat.runtimeForPath(recorded.getPath()) != null) {
            return canonicalRecorded;
        }

        File directory = modelDirectory(job);
        JSONArray artifacts = job.optJSONArray("artifacts");
        String runtimePath = null;
        if (artifacts != null) {
            for (int index = 0; index < artifacts.length(); index++) {
                JSONObject artifact = artifacts.optJSONObject(index);
                if (artifact == null) continue;
                File candidate = ModelDownloadPolicy.resolveArtifact(directory, artifact.optString("path"));
                if (!candidate.isFile()) continue;
                runtimePath = LocalModelFormat.chooseRuntimePath(runtimePath, artifact.optString("format"), candidate);
            }
        }
        if (runtimePath == null) return recorded;
        File recovered = new File(runtimePath).getCanonicalFile();
        job.put("modelPath", recovered.getPath());
        save(job);
        return recovered;
    }

    List<File> resolveRuntimeFiles(JSONObject job) throws Exception {
        List<File> result = new ArrayList<>();
        File directory = modelDirectory(job);
        JSONArray artifacts = job.optJSONArray("artifacts");
        if (artifacts != null) for (int index = 0; index < artifacts.length(); index++) {
            JSONObject artifact = artifacts.optJSONObject(index);
            if (artifact == null) continue;
            File candidate = ModelDownloadPolicy.resolveArtifact(directory, artifact.optString("path")).getCanonicalFile();
            String runtime = LocalModelFormat.runtimeForPath(candidate.getPath());
            if (!candidate.isFile() || runtime == null || "mediapipe-text".equals(runtime)) continue;
            if (!result.contains(candidate)) result.add(candidate);
        }
        if (result.isEmpty()) {
            File fallback = resolveRuntimeFile(job);
            if (fallback.isFile()) result.add(fallback);
        }
        return result;
    }

    File modelDirectory(JSONObject job) throws Exception {
        String repository = job.optString("repository");
        String revision = job.optString("revision");
        if (repository.trim().isEmpty() || revision.trim().isEmpty()) throw new IllegalArgumentException("model_identity_invalid");
        File directory = new File(new File(contentDir, sha256(repository).substring(0, 24)), sha256(revision).substring(0, 24));
        if (!directory.mkdirs() && !directory.isDirectory()) throw new IllegalStateException("model_directory_unavailable");
        return directory.getCanonicalFile();
    }

    void deleteModel(String modelId) throws Exception {
        String requested = normalizeIdentity(modelId);
        if (requested.isEmpty()) return;
        JSONArray jobs = list();
        List<JSONObject> toDelete = new ArrayList<>();
        Set<String> deleteIds = new HashSet<>();
        for (int index = 0; index < jobs.length(); index++) {
            JSONObject job = jobs.optJSONObject(index);
            if (job == null || isWorkerActive(job.optString("status"))) continue;
            if (!matchesModelIdentity(requested, job.optString("modelId"), job.optString("repository"), job.optString("id"))) {
                continue;
            }
            toDelete.add(job);
            deleteIds.add(job.optString("id"));
        }
        if (toDelete.isEmpty()) return;

        // Collect every artifact path still owned by surviving jobs so deleting one quantization
        // never wipes sibling files that share the same repository + revision directory.
        Set<String> preservedPaths = new HashSet<>();
        for (int index = 0; index < jobs.length(); index++) {
            JSONObject job = jobs.optJSONObject(index);
            if (job == null || deleteIds.contains(job.optString("id"))) continue;
            collectJobArtifactPaths(job, preservedPaths);
        }

        for (JSONObject job : toDelete) {
            deleteModelFiles(job, preservedPaths);
            Files.deleteIfExists(jobFile(requireId(job.optString("id"))).toPath());
        }
    }

    private void collectJobArtifactPaths(JSONObject job, Set<String> paths) {
        try {
            File directory = modelDirectory(job).getCanonicalFile();
            JSONArray artifacts = job.optJSONArray("artifacts");
            if (artifacts != null) {
                for (int index = 0; index < artifacts.length(); index++) {
                    JSONObject artifact = artifacts.optJSONObject(index);
                    if (artifact == null) continue;
                    String relative = artifact.optString("path");
                    if (relative.trim().isEmpty()) continue;
                    paths.add(ModelDownloadPolicy.resolveArtifact(directory, relative).getCanonicalPath());
                }
            }
            String recordedPath = job.optString("modelPath");
            if (!recordedPath.trim().isEmpty()) {
                paths.add(new File(recordedPath).getCanonicalPath());
            }
        } catch (Exception ignored) {
            // Unreadable sibling entries must not block cleanup of the requested model.
        }
    }

    private void deleteModelFiles(JSONObject job, Set<String> preservedPaths) throws Exception {
        File contentRoot = contentDir.getCanonicalFile();
        File directory = modelDirectory(job).getCanonicalFile();
        if (!isWithin(contentRoot, directory)) throw new SecurityException("model_delete_path_rejected");

        String dirPrefix = directory.getPath() + File.separator;
        boolean hasPreservedSiblingInDir = false;
        for (String preserved : preservedPaths) {
            if (preserved.startsWith(dirPrefix)) {
                hasPreservedSiblingInDir = true;
                break;
            }
        }

        if (!hasPreservedSiblingInDir) {
            deleteTree(directory);
            pruneEmptyParents(directory.getParentFile(), contentRoot);
        } else {
            JSONArray artifacts = job.optJSONArray("artifacts");
            if (artifacts != null) {
                for (int index = 0; index < artifacts.length(); index++) {
                    JSONObject artifact = artifacts.optJSONObject(index);
                    if (artifact == null) continue;
                    String relative = artifact.optString("path");
                    if (relative.trim().isEmpty()) continue;
                    File artifactFile = ModelDownloadPolicy.resolveArtifact(directory, relative).getCanonicalFile();
                    if (!isWithin(contentRoot, artifactFile)) throw new SecurityException("model_delete_path_rejected");
                    if (!preservedPaths.contains(artifactFile.getPath())) {
                        DownloadTransfer.discard(artifactFile);
                    }
                }
            }
            pruneEmptyParents(directory, contentRoot);
        }

        String recordedPath = job.optString("modelPath");
        if (recordedPath.trim().isEmpty()) return;
        File recorded = new File(recordedPath).getCanonicalFile();
        if (!isWithin(contentRoot, recorded)) throw new SecurityException("model_delete_path_rejected");
        if (!preservedPaths.contains(recorded.getPath())) {
            Files.deleteIfExists(recorded.toPath());
            pruneEmptyParents(recorded.getParentFile(), contentRoot);
        }
    }

    private static void deleteTree(File directory) throws Exception {
        if (!directory.exists()) return;
        try (var paths = Files.walk(directory.toPath())) {
            paths.sorted(Comparator.reverseOrder()).forEach(path -> {
                try { Files.deleteIfExists(path); } catch (Exception ignored) {}
            });
        }
    }

    private static void pruneEmptyParents(File directory, File stopAt) throws Exception {
        File current = directory;
        while (current != null && !current.equals(stopAt) && isWithin(stopAt, current.getCanonicalFile())) {
            File[] children = current.listFiles();
            if (children == null || children.length != 0 || !current.delete()) return;
            current = current.getParentFile();
        }
    }

    private File jobFile(String id) {
        return new File(registryDir, id + ".json");
    }

    static boolean isWorkerActive(String status) {
        return "queued".equals(status) || "downloading".equals(status);
    }

    private static void applyUpdate(JSONObject job, String status, long downloaded, String errorCode, String modelPath) throws Exception {
        job.put("status", status);
        job.put("bytesDownloaded", Math.max(0, downloaded));
        job.put("updatedAt", System.currentTimeMillis());
        if (errorCode == null) job.remove("error");
        else job.put("error", new JSONObject().put("code", errorCode).put("message", errorCode));
        if (modelPath != null) job.put("modelPath", modelPath);
    }

    private static String requireId(String value) {
        if (value == null || !value.matches("[A-Za-z0-9._-]{1,100}")) throw new IllegalArgumentException("model_job_id_invalid");
        return value;
    }

    private static boolean isWithin(File parent, File child) {
        String root = parent.getPath() + File.separator;
        return child.getPath().startsWith(root);
    }

    private static String normalizeIdentity(String value) {
        String normalized = value == null ? "" : value.trim().replace('\\', '/').toLowerCase(Locale.ROOT);
        while (normalized.startsWith("/")) normalized = normalized.substring(1);
        String[] prefixes = { "yachiyo-local:", "local:", "huggingface:", "modelscope:" };
        boolean changed;
        do {
            changed = false;
            for (String prefix : prefixes) {
                if (normalized.startsWith(prefix)) {
                    normalized = normalized.substring(prefix.length());
                    changed = true;
                }
            }
        } while (changed);
        return normalized;
    }

    static boolean matchesModelIdentity(String requested, String modelId, String repository, String jobId) {
        String normalized = normalizeIdentity(requested);
        return !normalized.isEmpty()
            && (normalized.equals(normalizeIdentity(modelId))
                || normalized.equals(normalizeIdentity(repository))
                || normalized.equals(normalizeIdentity(jobId)));
    }

    private static String sha256(String value) throws Exception {
        byte[] digest = MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8));
        StringBuilder result = new StringBuilder();
        for (byte item : digest) result.append(String.format("%02x", item));
        return result.toString();
    }
}
