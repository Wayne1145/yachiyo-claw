package io.github.yachiyoclaw.scheduler;

import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.time.ZonedDateTime;

/** Pure scheduling policy kept Android-free so lease and recurrence rules have fast JVM tests. */
public final class SchedulerPolicy {
    private SchedulerPolicy() {}

    public static long nextRunAt(String repeat, long previousRunAt, long now) {
        return nextRunAt(repeat, previousRunAt, now, "UTC");
    }

    public static long nextRunAt(String repeat, long previousRunAt, long now, String timezone) {
        if ("once".equals(repeat)) return previousRunAt;
        boolean daily = "daily".equals(repeat);
        boolean weekly = "weekly".equals(repeat);
        if (!daily && !weekly) throw new IllegalArgumentException("repeat_invalid");

        ZoneId zone = resolveZoneId(timezone);
        ZonedDateTime cursor = Instant.ofEpochMilli(previousRunAt).atZone(zone);
        ZonedDateTime nowZoned = Instant.ofEpochMilli(now).atZone(zone);
        do {
            cursor = daily ? cursor.plusDays(1) : cursor.plusWeeks(1);
        } while (!cursor.isAfter(nowZoned));
        return cursor.toInstant().toEpochMilli();
    }

    static ZoneId resolveZoneId(String timezone) {
        if (timezone == null || timezone.trim().isEmpty()) {
            return ZoneOffset.UTC;
        }
        try {
            return ZoneId.of(timezone.trim());
        } catch (Exception ignored) {
            return ZoneOffset.UTC;
        }
    }

    public static boolean canClaim(String status, long leaseExpiresAt, long now) {
        if (SchedulerState.SCHEDULED.equals(status)) return true;
        return SchedulerState.RETRYABLE_FAILED.equals(status) && leaseExpiresAt <= now;
    }

    public static boolean isTerminal(String status) {
        return SchedulerState.SUCCEEDED.equals(status) ||
            SchedulerState.PERMANENT_FAILED.equals(status) ||
            SchedulerState.CANCELLED.equals(status);
    }
}


