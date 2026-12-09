package io.github.yachiyoclaw.scheduler;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class SchedulerPolicyTest {
    @Test
    public void advancesPastMissedDailyRuns() {
        long day = 24 * 60 * 60 * 1000L;
        assertEquals(1_000L + day * 4, SchedulerPolicy.nextRunAt("daily", 1_000L, 1_000L + day * 3));
    }

    @Test
    public void onlyClaimsScheduledOrExpiredRetryableExecutions() {
        assertTrue(SchedulerPolicy.canClaim(SchedulerState.SCHEDULED, 50_000L, 1_000L));
        assertTrue(SchedulerPolicy.canClaim(SchedulerState.RETRYABLE_FAILED, 999L, 1_000L));
        assertFalse(SchedulerPolicy.canClaim(SchedulerState.RETRYABLE_FAILED, 1_001L, 1_000L));
        assertFalse(SchedulerPolicy.canClaim(SchedulerState.CLAIMED, 999L, 1_000L));
    }

    @Test
    public void treatsSucceededPermanentFailureAndCancellationAsTerminal() {
        assertTrue(SchedulerPolicy.isTerminal(SchedulerState.SUCCEEDED));
        assertTrue(SchedulerPolicy.isTerminal(SchedulerState.PERMANENT_FAILED));
        assertTrue(SchedulerPolicy.isTerminal(SchedulerState.CANCELLED));
        assertFalse(SchedulerPolicy.isTerminal(SchedulerState.RETRYABLE_FAILED));
    }

    @Test
    public void preservesLocalWallClockAcrossDstTransitions() {
        java.time.ZoneId ny = java.time.ZoneId.of("America/New_York");
        // Spring forward on 2026-03-08 (23-hour day)
        long beforeSpringDst = java.time.ZonedDateTime.of(2026, 3, 7, 9, 0, 0, 0, ny).toInstant().toEpochMilli();
        long expectedSpring = java.time.ZonedDateTime.of(2026, 3, 8, 9, 0, 0, 0, ny).toInstant().toEpochMilli();
        assertEquals(expectedSpring, SchedulerPolicy.nextRunAt("daily", beforeSpringDst, beforeSpringDst + 1_000L, "America/New_York"));

        // Fall back on 2026-11-01 (25-hour day)
        long beforeFallDst = java.time.ZonedDateTime.of(2026, 10, 31, 9, 0, 0, 0, ny).toInstant().toEpochMilli();
        long expectedFall = java.time.ZonedDateTime.of(2026, 11, 1, 9, 0, 0, 0, ny).toInstant().toEpochMilli();
        assertEquals(expectedFall, SchedulerPolicy.nextRunAt("daily", beforeFallDst, beforeFallDst + 1_000L, "America/New_York"));
    }

    @Test
    public void retriesClaimConflictWhileActiveLeaseHasNotExpired() {
        assertTrue(YachiyoScheduleWorker.shouldRetryClaimConflict(SchedulerState.RUNNING, 20_000L, 10_000L));
        assertTrue(YachiyoScheduleWorker.shouldRetryClaimConflict(SchedulerState.CLAIMED, 20_000L, 10_000L));
        assertTrue(YachiyoScheduleWorker.shouldRetryClaimConflict(SchedulerState.RETRYABLE_FAILED, 20_000L, 10_000L));
        assertFalse(YachiyoScheduleWorker.shouldRetryClaimConflict(SchedulerState.RUNNING, 10_000L, 10_000L));
        assertFalse(YachiyoScheduleWorker.shouldRetryClaimConflict(SchedulerState.SUCCEEDED, 20_000L, 10_000L));
        assertFalse(YachiyoScheduleWorker.shouldRetryClaimConflict(SchedulerState.AWAITING_FOREGROUND, 20_000L, 10_000L));
    }

    @Test
    public void preservesStructuredDiagnosticCodesInWorkerErrors() {
        assertEquals("headless_provider_http_429", YachiyoScheduleWorker.safeWorkerError(new java.io.IOException("headless_provider_http_429")));
        assertEquals("headless_timeout", YachiyoScheduleWorker.safeWorkerError(new java.io.IOException("headless_timeout")));
        assertEquals("IOException", YachiyoScheduleWorker.safeWorkerError(new java.io.IOException("secret bearer token leaked https://example.com")));
    }
}


