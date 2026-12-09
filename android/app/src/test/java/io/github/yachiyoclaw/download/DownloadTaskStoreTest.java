package io.github.yachiyoclaw.download;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import io.github.yachiyoclaw.download.DownloadTaskStore.TaskMeta;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import org.junit.Test;

/** Covers the pure bounded-history and ordering decisions of the unified download index. */
public class DownloadTaskStoreTest {

    private static TaskMeta meta(String id, String status, long updatedAt) {
        return new TaskMeta(id, status, updatedAt);
    }

    private static TaskMeta retained(String id, String status, long updatedAt) {
        return new TaskMeta(id, status, updatedAt, true);
    }

    @Test
    public void keepsEverythingWhenUnderBounds() {
        List<TaskMeta> tasks = new ArrayList<>();
        tasks.add(meta("a", "downloading", 10));
        tasks.add(meta("b", "completed", 5));
        assertTrue(DownloadTaskStore.idsToDrop(tasks, 40, 120).isEmpty());
    }

    @Test
    public void evictsOldestTerminalBeyondCapButNeverActive() {
        List<TaskMeta> tasks = new ArrayList<>();
        for (int i = 0; i < 50; i++) tasks.add(meta("done-" + i, "completed", i));
        tasks.add(meta("live", "downloading", 0)); // active, oldest timestamp
        Set<String> drop = DownloadTaskStore.idsToDrop(tasks, 40, 120);
        assertEquals(10, drop.size()); // 50 terminal - 40 cap
        assertFalse("active task must never be evicted", drop.contains("live"));
        assertTrue("oldest terminal dropped first", drop.contains("done-0"));
        assertTrue(drop.contains("done-9"));
        assertFalse("newest terminal kept", drop.contains("done-49"));
    }

    @Test
    public void enforcesGlobalCapPreferringTerminalThenOldest() {
        List<TaskMeta> tasks = new ArrayList<>();
        // 5 active + 5 terminal, cap total to 6, terminal cap generous so global cap is the driver.
        for (int i = 0; i < 5; i++) tasks.add(meta("live-" + i, "downloading", 100 + i));
        for (int i = 0; i < 5; i++) tasks.add(meta("done-" + i, "failed", i));
        Set<String> drop = DownloadTaskStore.idsToDrop(tasks, 40, 6);
        assertEquals(4, drop.size()); // 10 - 6
        // All 4 removed should be terminal (droppable before active), oldest first.
        assertTrue(drop.contains("done-0"));
        assertTrue(drop.contains("done-3"));
        assertFalse(drop.contains("done-4")); // newest terminal survives
        for (int i = 0; i < 5; i++) assertFalse(drop.contains("live-" + i));
    }

    @Test
    public void displayOrderPutsActiveFirstThenNewest() {
        List<TaskMeta> tasks = new ArrayList<>();
        tasks.add(meta("old-done", "completed", 1));
        tasks.add(meta("new-done", "completed", 9));
        tasks.add(meta("old-live", "downloading", 2));
        tasks.add(meta("new-live", "paused", 8));
        List<TaskMeta> ordered = DownloadTaskStore.displayOrder(tasks);
        assertEquals("new-live", ordered.get(0).id); // active, newest
        assertEquals("old-live", ordered.get(1).id); // active, older
        assertEquals("new-done", ordered.get(2).id); // terminal, newest
        assertEquals("old-done", ordered.get(3).id);
    }

    @Test
    public void pausedCountsAsActiveNotTerminal() {
        assertFalse(DownloadTaskStore.isTerminal("paused"));
        assertFalse(DownloadTaskStore.isTerminal("downloading"));
        assertTrue(DownloadTaskStore.isTerminal("completed"));
        assertTrue(DownloadTaskStore.isTerminal("failed"));
        assertTrue(DownloadTaskStore.isTerminal("cancelled"));
    }

    @Test
    public void neverEvictsCompletedArtifactAwaitingConsumption() {
        List<TaskMeta> tasks = new ArrayList<>();
        tasks.add(retained("awaiting-consumer", "completed", 0));
        for (int i = 0; i < 50; i++) tasks.add(meta("history-" + i, "completed", i + 1));
        Set<String> drop = DownloadTaskStore.idsToDrop(tasks, 40, 120);
        assertEquals(10, drop.size());
        assertFalse(drop.contains("awaiting-consumer"));
    }

    @Test
    public void hardCapMayYieldToRecoverablePayloadsAndActiveWork() {
        List<TaskMeta> tasks = new ArrayList<>();
        for (int i = 0; i < 8; i++) tasks.add(retained("payload-" + i, "completed", i));
        tasks.add(meta("live", "queued", 20));
        Set<String> drop = DownloadTaskStore.idsToDrop(tasks, 40, 2);
        assertTrue(drop.isEmpty());
    }

    @Test
    public void distinguishesRecoverableOsStopsFromAppReplacementAndUserCancel() {
        // Active worker not stopped -> neither retry nor replaced-ignore.
        assertFalse(DownloadTaskStore.shouldRetrySystemStop("downloading", false, 3));
        assertFalse(DownloadTaskStore.shouldIgnoreReplacedWorker("downloading", false, 1));

        // STOP_REASON_CANCELLED_BY_APP (1): ONLY app replacement is ignored without touching successor state.
        assertFalse(DownloadTaskStore.shouldRetrySystemStop("downloading", true, DownloadTaskStore.STOP_REASON_CANCELLED_BY_APP));
        assertTrue(DownloadTaskStore.shouldIgnoreReplacedWorker("downloading", true, DownloadTaskStore.STOP_REASON_CANCELLED_BY_APP));
        assertTrue(DownloadTaskStore.shouldIgnoreReplacedWorker("queued", true, DownloadTaskStore.STOP_REASON_CANCELLED_BY_APP));

        // Android 11 (API 30 / < 31): stopReason resolves to STOP_REASON_LEGACY_UNKNOWN (-1) and
        // retries still-active tasks instead of swallowing them as replaced workers.
        assertEquals(
            DownloadTaskStore.STOP_REASON_LEGACY_UNKNOWN,
            DownloadTaskStore.resolveStopReason(30, () -> DownloadTaskStore.STOP_REASON_UNKNOWN)
        );
        assertEquals(
            3,
            DownloadTaskStore.resolveStopReason(31, () -> 3)
        );
        assertTrue(DownloadTaskStore.shouldRetrySystemStop("downloading", true, DownloadTaskStore.STOP_REASON_LEGACY_UNKNOWN));
        assertTrue(DownloadTaskStore.shouldRetrySystemStop("queued", true, DownloadTaskStore.STOP_REASON_LEGACY_UNKNOWN));
        assertFalse(DownloadTaskStore.shouldIgnoreReplacedWorker("downloading", true, DownloadTaskStore.STOP_REASON_LEGACY_UNKNOWN));
        assertFalse(DownloadTaskStore.shouldRetrySystemStop("paused", true, DownloadTaskStore.STOP_REASON_LEGACY_UNKNOWN));
        assertFalse(DownloadTaskStore.shouldRetrySystemStop("cancelled", true, DownloadTaskStore.STOP_REASON_LEGACY_UNKNOWN));
        assertFalse(DownloadTaskStore.shouldRetrySystemStop("completed", true, DownloadTaskStore.STOP_REASON_LEGACY_UNKNOWN));
        assertFalse(DownloadTaskStore.shouldRetrySystemStop("failed", true, DownloadTaskStore.STOP_REASON_LEGACY_UNKNOWN));

        // Android 11 ExistingWorkPolicy.REPLACE: once a successor worker claims the task, the
        // superseded worker is treated as replaced instead of retrying or reverting status to queued.
        assertTrue(DownloadTaskStore.isSupersededWorkerId("worker-b", "worker-a"));
        assertFalse(DownloadTaskStore.isSupersededWorkerId("worker-a", "worker-a"));
        assertFalse(DownloadTaskStore.isSupersededWorkerId("", "worker-a"));
        assertFalse(DownloadTaskStore.shouldRetrySystemStop("downloading", true, DownloadTaskStore.STOP_REASON_LEGACY_UNKNOWN, true));
        assertTrue(DownloadTaskStore.shouldIgnoreReplacedWorker("downloading", true, DownloadTaskStore.STOP_REASON_LEGACY_UNKNOWN, true));
        assertTrue(DownloadTaskStore.shouldRetrySystemStop("downloading", true, DownloadTaskStore.STOP_REASON_LEGACY_UNKNOWN, false));
        assertFalse(DownloadTaskStore.shouldIgnoreReplacedWorker("downloading", true, DownloadTaskStore.STOP_REASON_LEGACY_UNKNOWN, false));

        // Unknown sentinel (-512) and STOP_REASON_USER (13): neither auto-retry nor swallowed as replaced.
        assertFalse(DownloadTaskStore.shouldRetrySystemStop("downloading", true, DownloadTaskStore.STOP_REASON_UNKNOWN));
        assertFalse(DownloadTaskStore.shouldIgnoreReplacedWorker("downloading", true, DownloadTaskStore.STOP_REASON_UNKNOWN));
        assertFalse(DownloadTaskStore.shouldRetrySystemStop("downloading", true, DownloadTaskStore.STOP_REASON_USER));
        assertFalse(DownloadTaskStore.shouldIgnoreReplacedWorker("downloading", true, DownloadTaskStore.STOP_REASON_USER));

        // Recoverable OS stops (preempt, timeout, connectivity, quota, system processing, Android 15+ FGS timeout).
        int[] recoverableReasons = {2, 3, 7, 10, 14, 15, 16};
        for (int reason : recoverableReasons) {
            assertTrue(
                "reason " + reason + " should retry",
                DownloadTaskStore.shouldRetrySystemStop("downloading", true, reason)
            );
            assertFalse(
                "reason " + reason + " must not be swallowed as replaced",
                DownloadTaskStore.shouldIgnoreReplacedWorker("downloading", true, reason)
            );
            assertTrue(DownloadTaskStore.shouldRetrySystemStop("queued", true, reason));
        }

        // User paused/cancelled or terminal statuses must NEVER auto-retry.
        assertFalse(DownloadTaskStore.shouldRetrySystemStop("paused", true, 3));
        assertFalse(DownloadTaskStore.shouldIgnoreReplacedWorker("paused", true, 3));
        assertFalse(DownloadTaskStore.shouldRetrySystemStop("cancelled", true, 3));
        assertFalse(DownloadTaskStore.shouldIgnoreReplacedWorker("cancelled", true, 3));
        assertFalse(DownloadTaskStore.shouldRetrySystemStop("completed", true, 3));
        assertFalse(DownloadTaskStore.shouldRetrySystemStop("failed", true, 3));
    }

    @Test
    public void avoidsHotPathSyncCommitsForSteadyDownloadingTicks() {
        // Steady downloading progress tick with no error -> async apply() only.
        assertFalse(DownloadTaskStore.requiresSyncCommit("downloading", "downloading", null));
        // Any state transition or error -> mandatory synchronous commit().
        assertTrue(DownloadTaskStore.requiresSyncCommit(null, "downloading", null));
        assertTrue(DownloadTaskStore.requiresSyncCommit("queued", "downloading", null));
        assertTrue(DownloadTaskStore.requiresSyncCommit("downloading", "completed", null));
        assertTrue(DownloadTaskStore.requiresSyncCommit("downloading", "paused", null));
        assertTrue(DownloadTaskStore.requiresSyncCommit("downloading", "cancelled", null));
        assertTrue(DownloadTaskStore.requiresSyncCommit("downloading", "failed", "network_error"));
        assertTrue(DownloadTaskStore.requiresSyncCommit("downloading", "downloading", "transient_error"));

        // Throttled async progress persistence policy.
        assertTrue(DownloadTaskStore.shouldPersistProgressTick(0L, 1_000L, 100L, 1_000L));
        assertFalse(DownloadTaskStore.shouldPersistProgressTick(1_000L, 2_000L, 200L, 1_000L));
        assertTrue(DownloadTaskStore.shouldPersistProgressTick(1_000L, 2_500L, 200L, 1_000L));
        assertTrue(DownloadTaskStore.shouldPersistProgressTick(1_000L, 1_200L, 1_000L, 1_000L));
    }
}
