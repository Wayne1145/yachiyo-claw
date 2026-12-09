package io.github.yachiyoclaw.download;

import android.content.Context;
import android.os.Build;
import androidx.work.ListenableWorker;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.IntSupplier;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Small durable transfer index used by the unified Downloads screen.
 *
 * <p>The persistence glue uses {@code org.json} (stubbed on the JVM), so the bounded-history and
 * ordering decisions live in {@link #idsToDrop} / {@link #displayOrder} which operate on plain
 * records and are covered by unit tests.
 */
public final class DownloadTaskStore {
    private static final String PREFS = "yachiyo-download-tasks";
    private static final String KEY = "tasks";
    /** Keep at most this many finished (completed/failed/cancelled) rows; oldest evicted first. */
    static final int MAX_TERMINAL = 40;
    /** Target row ceiling; active/recoverable payloads may temporarily exceed it. */
    static final int MAX_TASKS = 120;
    /** Minimum interval between async SharedPreferences.apply() writes for steady downloading ticks. */
    static final long PROGRESS_PERSIST_INTERVAL_MS = 1_500L;
    /** Tracks the latest active WorkManager UUID per task so replaced Android 11 workers never clobber successors. */
    private static final ConcurrentHashMap<String, String> ACTIVE_WORKER_IDS = new ConcurrentHashMap<>();
    /** Lock-free status cache so worker stop-signal polling never parses JSON or blocks on disk I/O. */
    private static final ConcurrentHashMap<String, String> STATUS_CACHE = new ConcurrentHashMap<>();
    /** Last async disk flush timestamp per active task to avoid hot-path SharedPreferences write storms. */
    private static final ConcurrentHashMap<String, Long> LAST_PROGRESS_PERSIST_MS = new ConcurrentHashMap<>();
    /** In-memory mirror of the task index so 500ms progress callbacks avoid reparsing and fsyncing JSON. */
    private static JSONObject cachedRoot = null;

    private DownloadTaskStore() {}

    /** Pure-JVM policy: only state transitions, errors, or non-downloading rows require synchronous commit(). */
    static boolean requiresSyncCommit(String previousStatus, String nextStatus, String error) {
        if (nextStatus == null || !"downloading".equals(nextStatus)) return true;
        if (previousStatus == null || !previousStatus.equals(nextStatus)) return true;
        return error != null && !error.isEmpty();
    }

    /** Pure-JVM throttle policy for asynchronous SharedPreferences.apply() writes during steady progress ticks. */
    static boolean shouldPersistProgressTick(long lastPersistAtMs, long nowMs, long bytes, long total) {
        if (total > 0L && bytes >= total) return true;
        if (lastPersistAtMs <= 0L) return true;
        return (nowMs - lastPersistAtMs) >= PROGRESS_PERSIST_INTERVAL_MS;
    }

    /** Lightweight view of a stored task used by the pure eviction/ordering helpers. */
    static final class TaskMeta {
        final String id;
        final String status;
        final long updatedAt;
        final boolean retainedPayload;
        TaskMeta(String id, String status, long updatedAt) { this(id, status, updatedAt, false); }
        TaskMeta(String id, String status, long updatedAt, boolean retainedPayload) {
            this.id = id;
            this.status = status;
            this.updatedAt = updatedAt;
            this.retainedPayload = retainedPayload;
        }
    }

    static boolean isTerminal(String status) {
        return "completed".equals(status) || "failed".equals(status) || "cancelled".equals(status);
    }

    /** Ids that must be dropped to keep terminal history and total size within bounds. Pure. */
    static Set<String> idsToDrop(List<TaskMeta> tasks, int maxTerminal, int maxTasks) {
        Set<String> drop = new HashSet<>();
        List<TaskMeta> terminal = new ArrayList<>();
        for (TaskMeta t : tasks) if (isTerminal(t.status) && !t.retainedPayload) terminal.add(t);
        terminal.sort(Comparator.comparingLong(t -> t.updatedAt));
        for (int i = 0; i < terminal.size() - maxTerminal; i++) drop.add(terminal.get(i).id);
        int remaining = tasks.size() - drop.size();
        if (remaining > maxTasks) {
            // Active work and completed artifacts awaiting a consumer are never history entries.
            List<TaskMeta> ordered = new ArrayList<>();
            for (TaskMeta t : tasks) {
                if (!drop.contains(t.id) && isTerminal(t.status) && !t.retainedPayload) ordered.add(t);
            }
            ordered.sort(Comparator.comparingLong(t -> t.updatedAt));
            int needed = remaining - maxTasks;
            for (int i = 0; i < Math.min(needed, ordered.size()); i++) drop.add(ordered.get(i).id);
        }
        return drop;
    }

    /** Display order: active tasks first, then most recently updated. Pure. */
    static List<TaskMeta> displayOrder(List<TaskMeta> tasks) {
        List<TaskMeta> sorted = new ArrayList<>(tasks);
        sorted.sort((a, b) -> {
            int ta = isTerminal(a.status) ? 1 : 0;
            int tb = isTerminal(b.status) ? 1 : 0;
            if (ta != tb) return Integer.compare(ta, tb);
            return Long.compare(b.updatedAt, a.updatedAt);
        });
        return sorted;
    }

    public static synchronized void update(Context context, String id, String kind, String title, String status, long bytes, long total, long speed, String error) {
        updateInternal(context, id, kind, title, status, bytes, total, speed, error, false);
    }

    /** Creates or refreshes a generic task whose request/fragments/artifact must remain recoverable. */
    static synchronized void updateGeneric(Context context, String id, String kind, String title, String status, long bytes, long total, long speed, String error) {
        updateInternal(context, id, kind, title, status, bytes, total, speed, error, true);
    }

    private static JSONObject loadRoot(Context app) throws org.json.JSONException {
        if (cachedRoot == null) {
            cachedRoot = new JSONObject(prefs(app).getString(KEY, "{}"));
            STATUS_CACHE.clear();
            java.util.Iterator<String> keys = cachedRoot.keys();
            while (keys.hasNext()) {
                String key = keys.next();
                JSONObject task = cachedRoot.optJSONObject(key);
                if (task != null) {
                    STATUS_CACHE.put(key, task.optString("status", ""));
                }
            }
        }
        return cachedRoot;
    }

    private static void updateInternal(Context context, String id, String kind, String title, String status, long bytes, long total, long speed, String error, boolean retainGenericPayload) {
        Context app = context.getApplicationContext();
        try {
            JSONObject root = loadRoot(app);
            long now = System.currentTimeMillis();
            JSONObject existingTask = root.optJSONObject(id);
            String previousStatus = existingTask == null ? null : existingTask.optString("status", null);
            boolean syncCommit = existingTask == null || requiresSyncCommit(previousStatus, status, error);

            if (syncCommit) {
                reconcileGenericRows(app, root);
            }
            JSONObject task = root.optJSONObject(id);
            if (task == null) task = new JSONObject().put("id", id).put("kind", kind).put("title", title).put("createdAt", now);
            task.put("kind", task.optString("kind", kind))
                .put("title", title == null || title.isEmpty() ? task.optString("title", kind) : title)
                .put("status", status)
                .put("bytesDownloaded", Math.max(0, bytes))
                .put("bytesTotal", Math.max(0, total))
                .put("bytesPerSecond", Math.max(0, speed))
                .put("updatedAt", now);
            if (retainGenericPayload) task.put("generic", true).put("retainedPayload", true);
            if (error == null) task.remove("error"); else task.put("error", error);
            root.put(id, task);
            STATUS_CACHE.put(id, status == null ? "" : status);

            if (syncCommit) {
                List<JSONObject> evicted = evict(root);
                for (JSONObject dropped : evicted) {
                    String droppedId = dropped.optString("id", "");
                    if (!droppedId.isEmpty()) {
                        STATUS_CACHE.remove(droppedId);
                        LAST_PROGRESS_PERSIST_MS.remove(droppedId);
                    }
                }
                if (!prefs(app).edit().putString(KEY, root.toString()).commit()) return;
                LAST_PROGRESS_PERSIST_MS.put(id, now);
                cleanupEvicted(app, evicted);
            } else {
                Long lastPersist = LAST_PROGRESS_PERSIST_MS.get(id);
                if (shouldPersistProgressTick(lastPersist == null ? 0L : lastPersist, now, bytes, total)) {
                    LAST_PROGRESS_PERSIST_MS.put(id, now);
                    prefs(app).edit().putString(KEY, root.toString()).apply();
                }
            }
        } catch (Exception ignored) {}
    }

    private static List<JSONObject> evict(JSONObject root) throws org.json.JSONException {
        List<TaskMeta> tasks = new ArrayList<>();
        java.util.Iterator<String> keys = root.keys();
        while (keys.hasNext()) {
            JSONObject task = root.getJSONObject(keys.next());
            tasks.add(new TaskMeta(
                task.optString("id"),
                task.optString("status"),
                task.optLong("updatedAt", 0),
                task.optBoolean("retainedPayload", false)
            ));
        }
        List<JSONObject> evicted = new ArrayList<>();
        for (String id : idsToDrop(tasks, MAX_TERMINAL, MAX_TASKS)) {
            JSONObject task = root.optJSONObject(id);
            if (task != null) evicted.add(task);
            root.remove(id);
        }
        return evicted;
    }

    /** Marks generic bytes as consumed before the row becomes eligible for normal history eviction. */
    static synchronized void releaseGenericPayload(Context context, String id) {
        Context app = context.getApplicationContext();
        try {
            JSONObject root = loadRoot(app);
            JSONObject task = root.optJSONObject(id);
            if (task == null) return;
            task.put("retainedPayload", false).put("updatedAt", System.currentTimeMillis());
            root.put(id, task);
            List<JSONObject> evicted = evict(root);
            for (JSONObject dropped : evicted) {
                String droppedId = dropped.optString("id", "");
                if (!droppedId.isEmpty()) {
                    STATUS_CACHE.remove(droppedId);
                    LAST_PROGRESS_PERSIST_MS.remove(droppedId);
                }
            }
            if (!prefs(app).edit().putString(KEY, root.toString()).commit()) return;
            cleanupEvicted(app, evicted);
        } catch (Exception ignored) {}
    }

    private static void cleanupEvicted(Context context, List<JSONObject> evicted) {
        for (JSONObject task : evicted) {
            String id = task.optString("id", "");
            if (id.isEmpty()) continue;
            if (task.optBoolean("generic", false) && !task.optBoolean("retainedPayload", false)) {
                GenericDownloadStore.remove(context, id);
                DownloadTransfer.discard(GenericDownloadWorker.artifact(context, id));
            }
            DownloadNotifications.cancelAndRelease(context, id);
        }
    }

    public static synchronized JSONObject get(Context context, String id) {
        try {
            JSONObject task = loadRoot(context.getApplicationContext()).optJSONObject(id);
            return task == null ? null : new JSONObject(task.toString());
        } catch (Exception ignored) {
            return null;
        }
    }

    public static synchronized String status(Context context, String id) {
        String cached = STATUS_CACHE.get(id);
        if (cached != null) return cached;
        JSONObject task = get(context, id);
        String resolved = task == null ? "" : task.optString("status", "");
        if (id != null && !resolved.isEmpty()) STATUS_CACHE.put(id, resolved);
        return resolved;
    }

    /** Download workers poll this in tight read loops; reads lock-free from STATUS_CACHE whenever populated. */
    public static boolean shouldStop(Context context, String id) {
        if (id == null) return false;
        String cached = STATUS_CACHE.get(id);
        if (cached != null) {
            return "paused".equals(cached) || "cancelled".equals(cached);
        }
        String resolved = status(context, id);
        return "paused".equals(resolved) || "cancelled".equals(resolved);
    }

    /** Sentinel returned on Android < 12 (API < 31) where WorkManager lacks getStopReason(). */
    public static final int STOP_REASON_LEGACY_UNKNOWN = -1;
    /** WorkInfo.STOP_REASON_CANCELLED_BY_APP (1): our app explicitly replaced/cancelled this worker. */
    public static final int STOP_REASON_CANCELLED_BY_APP = 1;
    /** WorkInfo.STOP_REASON_USER (13): user force-stopped or revoked work via system UI. */
    public static final int STOP_REASON_USER = 13;
    /** WorkInfo.STOP_REASON_UNKNOWN (-512): uninitialized or unavailable worker handle. */
    public static final int STOP_REASON_UNKNOWN = -512;

    /**
     * Extracts WorkManager stopReason safely across API levels. On Android 11 (API 30) and below,
     * returns {@link #STOP_REASON_LEGACY_UNKNOWN} so OS-preempted active downloads retry cleanly
     * instead of being swallowed as app-replaced workers.
     */
    public static int stopReasonOf(ListenableWorker worker) {
        if (worker == null) return STOP_REASON_UNKNOWN;
        if (Build.VERSION.SDK_INT < 31) return STOP_REASON_LEGACY_UNKNOWN;
        return resolveStopReason(Build.VERSION.SDK_INT, worker::getStopReason);
    }

    /** Pure-JVM helper for SDK-branched stopReason resolution. */
    static int resolveStopReason(int sdkInt, IntSupplier reasonSupplier) {
        if (sdkInt < 31) return STOP_REASON_LEGACY_UNKNOWN;
        if (reasonSupplier == null) return STOP_REASON_UNKNOWN;
        try {
            return reasonSupplier.getAsInt();
        } catch (RuntimeException ignored) {
            return STOP_REASON_LEGACY_UNKNOWN;
        }
    }

    /** Records the latest WorkManager worker UUID owning task {@code id}. */
    public static synchronized void claimActiveWorker(Context context, String id, String workerId) {
        if (id == null || id.isEmpty() || workerId == null || workerId.isEmpty()) return;
        ACTIVE_WORKER_IDS.put(id, workerId);
        if (context == null) return;
        Context app = context.getApplicationContext();
        try {
            JSONObject root = loadRoot(app);
            JSONObject task = root.optJSONObject(id);
            if (task != null) {
                task.put("activeWorkerId", workerId);
                root.put(id, task);
                prefs(app).edit().putString(KEY, root.toString()).commit();
            }
        } catch (Exception ignored) {}
    }

    /** Returns true when a newer worker UUID has already superseded {@code workerId} for task {@code id}. */
    public static synchronized boolean isSupersededWorker(Context context, String id, String workerId) {
        if (id == null || id.isEmpty() || workerId == null || workerId.isEmpty()) return false;
        String current = ACTIVE_WORKER_IDS.get(id);
        if ((current == null || current.isEmpty()) && context != null) {
            JSONObject task = get(context, id);
            if (task != null) current = task.optString("activeWorkerId", "");
        }
        return isSupersededWorkerId(current, workerId);
    }

    /** Clears active worker ownership only if {@code workerId} is still the recorded owner. */
    public static synchronized void releaseActiveWorker(Context context, String id, String workerId) {
        if (id == null || id.isEmpty() || workerId == null || workerId.isEmpty()) return;
        ACTIVE_WORKER_IDS.remove(id, workerId);
        if (context == null) return;
        Context app = context.getApplicationContext();
        try {
            JSONObject root = loadRoot(app);
            JSONObject task = root.optJSONObject(id);
            if (task != null && workerId.equals(task.optString("activeWorkerId", ""))) {
                task.remove("activeWorkerId");
                root.put(id, task);
                prefs(app).edit().putString(KEY, root.toString()).commit();
            }
        } catch (Exception ignored) {}
    }

    /** Pure-JVM helper determining whether {@code workerId} was replaced by a different active worker UUID. */
    static boolean isSupersededWorkerId(String currentActiveWorkerId, String workerId) {
        if (workerId == null || workerId.isEmpty()) return false;
        if (currentActiveWorkerId == null || currentActiveWorkerId.isEmpty()) return false;
        return !currentActiveWorkerId.equals(workerId);
    }

    /**
     * Pure-JVM policy identifying OS-initiated recoverable stops (timeout, quota, network/constraint
     * changes, system preemption, Android 15+ FGS timeout, and Android 11 legacy unknown OS stops)
     * as distinct from app-initiated worker replacement ({@link #STOP_REASON_CANCELLED_BY_APP}) or
     * explicit user pause/cancel.
     */
    public static boolean shouldRetrySystemStop(String storedStatus, boolean workerStopped, int stopReason) {
        return shouldRetrySystemStop(storedStatus, workerStopped, stopReason, false);
    }

    /**
     * Overload that also guards against Android 11 (API 30) {@code ExistingWorkPolicy.REPLACE}
     * overlap: once a successor worker has claimed the task, the superseded worker must NOT retry
     * or revert the task back to {@code queued}.
     */
    public static boolean shouldRetrySystemStop(
        String storedStatus,
        boolean workerStopped,
        int stopReason,
        boolean supersededByNewerWorker
    ) {
        if (!workerStopped || supersededByNewerWorker) return false;
        if ("paused".equals(storedStatus)
            || "cancelled".equals(storedStatus)
            || "completed".equals(storedStatus)
            || "failed".equals(storedStatus)) {
            return false;
        }
        // Android 11 (API < 31) does not expose JobParameters stop reasons; since explicit user
        // pause/cancel already persisted "paused"/"cancelled" above, retry still-active downloads.
        if (stopReason == STOP_REASON_LEGACY_UNKNOWN) return true;
        // STOP_REASON_CANCELLED_BY_APP (1) means our own app replaced/cancelled the worker;
        // STOP_REASON_USER (13) or non-positive sentinel values are not OS constraint/timeout stops.
        if (stopReason <= STOP_REASON_CANCELLED_BY_APP || stopReason == STOP_REASON_USER) return false;
        // Recoverable Android JobParameters / WorkInfo OS stops:
        // 2=PREEMPT, 3=TIMEOUT, 4=DEVICE_STATE, 5..9=CONSTRAINTS (7=CONNECTIVITY, 9=STORAGE),
        // 10=QUOTA, 11=BACKGROUND_RESTRICTION, 12=APP_STANDBY, 14=SYSTEM_PROCESSING,
        // 15=ESTIMATED_APP_LAUNCH_TIME_CHANGED, >=16=Android 15+/16+ future OS/FGS stop codes.
        return true;
    }

    /**
     * A worker explicitly replaced by a newer successor ({@link #STOP_REASON_CANCELLED_BY_APP})
     * must not overwrite the queued/downloading state owned by its successor, whereas recoverable
     * OS stops (including Android 11 legacy stops) MUST NOT be swallowed here.
     */
    public static boolean shouldIgnoreReplacedWorker(String storedStatus, boolean workerStopped, int stopReason) {
        return shouldIgnoreReplacedWorker(storedStatus, workerStopped, stopReason, false);
    }

    /**
     * Overload that treats a worker superseded by a newer claimed worker UUID as replaced even on
     * Android 11 where {@code stopReason} is {@link #STOP_REASON_LEGACY_UNKNOWN}.
     */
    public static boolean shouldIgnoreReplacedWorker(
        String storedStatus,
        boolean workerStopped,
        int stopReason,
        boolean supersededByNewerWorker
    ) {
        if (!workerStopped) return false;
        if ("paused".equals(storedStatus) || "cancelled".equals(storedStatus)) return false;
        return supersededByNewerWorker || stopReason == STOP_REASON_CANCELLED_BY_APP;
    }

    /** A replaced Worker must not overwrite the queued/downloading state owned by its successor. */
    public static boolean shouldIgnoreStoppedWorkerResult(String storedStatus, boolean workerStopped) {
        return workerStopped && !"paused".equals(storedStatus) && !"cancelled".equals(storedStatus);
    }

    public static synchronized void transition(Context context, String id, String status) {
        JSONObject task = get(context, id);
        if (task == null) return;
        update(
            context,
            id,
            task.optString("kind", "download"),
            task.optString("title", "下载任务"),
            status,
            task.optLong("bytesDownloaded", 0),
            task.optLong("bytesTotal", 0),
            0,
            null
        );
    }

    public static synchronized void remove(Context context, String id) {
        Context app = context.getApplicationContext();
        try {
            JSONObject root = loadRoot(app);
            JSONObject task = root.optJSONObject(id);
            // A generic payload awaiting retry/consumption must be explicitly discarded first.
            if (task != null && task.optBoolean("retainedPayload", false)) return;
            root.remove(id);
            STATUS_CACHE.remove(id);
            LAST_PROGRESS_PERSIST_MS.remove(id);
            if (!prefs(app).edit().putString(KEY, root.toString()).commit()) return;
            if (task != null) cleanupEvicted(app, java.util.Collections.singletonList(task));
        } catch (Exception ignored) {}
    }

    public static synchronized JSONArray list(Context context) {
        JSONArray result = new JSONArray();
        try {
            Context app = context.getApplicationContext();
            JSONObject root = loadRoot(app);
            if (reconcileGenericRows(app, root)) {
                prefs(app).edit().putString(KEY, root.toString()).commit();
            }
            cleanupOrphanGenericFiles(app, root, GenericDownloadStore.snapshot(app));
            List<TaskMeta> metas = new ArrayList<>();
            java.util.Iterator<String> keys = root.keys();
            while (keys.hasNext()) {
                JSONObject task = root.getJSONObject(keys.next());
                metas.add(new TaskMeta(
                    task.optString("id"),
                    task.optString("status"),
                    task.optLong("updatedAt", 0),
                    task.optBoolean("retainedPayload", false)
                ));
            }
            for (TaskMeta meta : displayOrder(metas)) {
                result.put(new JSONObject(root.getJSONObject(meta.id).toString()));
            }
        } catch (Exception ignored) {}
        return result;
    }

    /** Repairs legacy/interrupted generic rows before history eviction can strand valid bytes. */
    private static boolean reconcileGenericRows(Context context, JSONObject tasks) throws org.json.JSONException {
        JSONObject requests = GenericDownloadStore.snapshot(context);
        boolean changed = false;
        java.util.Iterator<String> ids = requests.keys();
        while (ids.hasNext()) {
            String id = ids.next();
            JSONObject request = requests.optJSONObject(id);
            if (request == null) continue;
            JSONObject task = tasks.optJSONObject(id);
            if (task == null) {
                long now = System.currentTimeMillis();
                long total = request.optLong("expectedSize", 0);
                long bytes = DownloadTransfer.resumableBytes(GenericDownloadWorker.artifact(context, id), total);
                boolean complete = total > 0 && GenericDownloadWorker.artifact(context, id).isFile()
                    && GenericDownloadWorker.artifact(context, id).length() == total;
                task = new JSONObject()
                    .put("id", id)
                    .put("kind", request.optString("kind", "resource"))
                    .put("title", request.optString("title", "Download"))
                    .put("status", complete ? "completed" : "paused")
                    .put("bytesDownloaded", complete ? total : bytes)
                    .put("bytesTotal", total)
                    .put("bytesPerSecond", 0)
                    .put("createdAt", now)
                    .put("updatedAt", now);
                tasks.put(id, task);
                STATUS_CACHE.put(id, complete ? "completed" : "paused");
                changed = true;
            }
            if (!task.optBoolean("generic", false) || !task.optBoolean("retainedPayload", false)) {
                task.put("generic", true).put("retainedPayload", true);
                tasks.put(id, task);
                STATUS_CACHE.put(id, task.optString("status", ""));
                changed = true;
            }
        }
        return changed;
    }

    private static void cleanupOrphanGenericFiles(Context context, JSONObject tasks, JSONObject requests) {
        java.io.File directory = new java.io.File(context.getFilesDir(), "download-cache/generic");
        java.io.File[] files = directory.listFiles();
        if (files == null) return;
        Set<String> checked = new HashSet<>();
        for (java.io.File file : files) {
            String name = file.getName();
            int marker = name.indexOf(".bin");
            if (marker <= 0) continue;
            String id = name.substring(0, marker);
            if (!checked.add(id)) continue;
            JSONObject task = tasks.optJSONObject(id);
            boolean retained = task != null && task.optBoolean("retainedPayload", false);
            if (requests.optJSONObject(id) == null && !retained) {
                DownloadTransfer.discard(GenericDownloadWorker.artifact(context, id));
            }
        }
    }

    private static android.content.SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }
}
