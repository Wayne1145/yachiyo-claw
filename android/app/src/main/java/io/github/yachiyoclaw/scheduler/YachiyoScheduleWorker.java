package io.github.yachiyoclaw.scheduler;

import android.content.Context;
import androidx.annotation.NonNull;
import androidx.work.Worker;
import androidx.work.WorkerParameters;
import java.util.concurrent.TimeUnit;

/** Runs a bounded native Agent loop when its encrypted runtime snapshot permits headless work. */
public final class YachiyoScheduleWorker extends Worker {
    public static final String KEY_SCHEDULE_ID = "scheduleId";
    public static final String KEY_EXECUTION_ID = "executionId";
    public static final String TAG = "yachiyo-scheduler";

    public YachiyoScheduleWorker(@NonNull Context context, @NonNull WorkerParameters workerParams) {
        super(context, workerParams);
    }

    @NonNull
    @Override
    public Result doWork() {
        String scheduleId = getInputData().getString(KEY_SCHEDULE_ID);
        String executionId = getInputData().getString(KEY_EXECUTION_ID);
        if (scheduleId == null || scheduleId.trim().isEmpty() || executionId == null || executionId.trim().isEmpty()) {
            return Result.failure();
        }

        long now = System.currentTimeMillis();
        YachiyoSchedulerRuntime scheduler = YachiyoSchedulerRuntime.get(getApplicationContext());
        YachiyoSchedulerStore store = scheduler.store();
        try {
            try {
                setForegroundAsync(
                    YachiyoSchedulerNotification.foregroundInfo(getApplicationContext(), scheduleId, executionId)
                ).get(10, TimeUnit.SECONDS);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                throw interrupted;
            } catch (Exception ignored) {
                // Android 12+ OEM background FGS restrictions must not trap the worker in an infinite retry loop.
            }
            // A unique WorkRequest can still race with a reconcile or an OEM-killed previous attempt.
            // If an active lease still exists, return Result.retry() so WorkManager retries after the lease expires
            // instead of dropping the execution permanently.
            if (!store.claim(scheduleId, executionId, now)) {
                ScheduleExecutionEntity existing = store.findExecution(executionId);
                if (existing != null && shouldRetryClaimConflict(existing.status, existing.leaseExpiresAt, now)) {
                    return Result.retry();
                }
                return Result.success();
            }
            org.json.JSONObject runtime = store.runtimePayload(scheduleId);
            if (runtime == null) return handoff(scheduler, store, scheduleId, executionId, now);
            if (!store.markRunning(scheduleId, executionId, now)) return Result.success();
            scheduler.notifyScheduleUpdated(scheduleId);
            HeadlessAgentRuntime agent = new HeadlessAgentRuntime(
                getApplicationContext(),
                executionId,
                runtime,
                checkpoint -> {
                    if (!store.checkpoint(scheduleId, executionId, checkpoint, System.currentTimeMillis())) {
                        throw new IllegalStateException("headless_execution_lease_lost");
                    }
                }
            );
            HeadlessAgentRuntime.Result result = agent.execute(store.promptPayload(scheduleId));
            long completedAt = System.currentTimeMillis();
            org.json.JSONObject checkpoint = new org.json.JSONObject()
                .put("version", 1).put("stage", "completed").put("steps", result.steps())
                .put("updatedAt", completedAt);
            scheduler.completeHeadless(scheduleId, executionId, checkpoint, result.toJson(), completedAt);
            YachiyoSchedulerNotification.postCompleted(getApplicationContext(), scheduleId, executionId, true);
            scheduler.notifyScheduleUpdated(scheduleId);
            return Result.success();
        } catch (HeadlessAgentRuntime.ForegroundRequiredException foreground) {
            return handoff(scheduler, store, scheduleId, executionId, System.currentTimeMillis());
        } catch (Exception error) {
            long failedAt = System.currentTimeMillis();
            String diagnostic = safeWorkerError(error);
            store.markRetryableFailure(scheduleId, executionId, diagnostic, failedAt);
            ScheduleExecutionEntity afterFailure = store.findExecution(executionId);
            boolean permanentFailure = afterFailure != null && SchedulerState.PERMANENT_FAILED.equals(afterFailure.status);
            if (permanentFailure) {
                YachiyoSchedulerNotification.postCompleted(getApplicationContext(), scheduleId, executionId, false);
            }
            scheduler.notifyScheduleUpdated(scheduleId);
            return permanentFailure ? Result.failure() : Result.retry();
        }
    }

    static boolean shouldRetryClaimConflict(String status, long leaseExpiresAt, long now) {
        if (leaseExpiresAt <= now) return false;
        return SchedulerState.CLAIMED.equals(status)
            || SchedulerState.RUNNING.equals(status)
            || SchedulerState.RETRYABLE_FAILED.equals(status);
    }

    static String safeWorkerError(Exception error) {
        if (error == null) return "headless_worker_failed";
        String rawMessage = error.getMessage();
        if (rawMessage != null) {
            String trimmed = rawMessage.replace('\0', ' ').trim();
            if (trimmed.matches("[A-Za-z0-9._:-]{2,96}")) {
                return trimmed;
            }
        }
        String simpleName = error.getClass().getSimpleName();
        return simpleName.isEmpty() ? "headless_worker_failed" : simpleName;
    }

    private Result handoff(
        YachiyoSchedulerRuntime scheduler,
        YachiyoSchedulerStore store,
        String scheduleId,
        String executionId,
        long now
    ) {
        if (!store.markAwaitingForeground(scheduleId, executionId, now)) return Result.success();
        YachiyoSchedulerNotification.post(getApplicationContext(), scheduleId, executionId);
        scheduler.notifyScheduleUpdated(scheduleId);
        return Result.success();
    }
}
