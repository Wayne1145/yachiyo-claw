package io.github.yachiyoclaw.agent;

import android.os.SystemClock;
import java.security.SecureRandom;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Process-local, single-use grants bind native execution to one approved parameter set.
 *
 * <p>TTL enforcement strictly uses a monotonic clock ({@link SystemClock#elapsedRealtime()} on
 * Android, falling back to {@link System#nanoTime()} on pure JVM) so NTP adjustments or manual
 * wall-clock changes cannot prematurely expire or extend native approval grants.
 */
final class SkillScriptApprovalStore {
    static final long TTL_MS = 30_000L;
    private static final int MAX_GRANTS = 64;
    private static final SecureRandom RANDOM = new SecureRandom();
    private static final Map<String, Grant> GRANTS = new LinkedHashMap<>();

    @FunctionalInterface
    interface MonotonicClock {
        long elapsedRealtimeMs();
    }

    private static final MonotonicClock DEFAULT_CLOCK = () -> {
        try {
            return SystemClock.elapsedRealtime();
        } catch (RuntimeException | LinkageError notAndroidJvm) {
            return System.nanoTime() / 1_000_000L;
        }
    };

    private static MonotonicClock clock = DEFAULT_CLOCK;

    private SkillScriptApprovalStore() {}

    static synchronized Approval issue(String parameterDigest) {
        long nowElapsed = clock.elapsedRealtimeMs();
        pruneExpired(nowElapsed);
        while (GRANTS.size() >= MAX_GRANTS) {
            Iterator<String> iterator = GRANTS.keySet().iterator();
            if (!iterator.hasNext()) break;
            iterator.next();
            iterator.remove();
        }
        byte[] tokenBytes = new byte[32];
        RANDOM.nextBytes(tokenBytes);
        StringBuilder tokenBuilder = new StringBuilder(64);
        for (byte value : tokenBytes) tokenBuilder.append(String.format(java.util.Locale.ROOT, "%02x", value & 0xff));
        String token = tokenBuilder.toString();
        long expiresAtElapsed = nowElapsed + TTL_MS;
        long expiresAtWallClockHint = System.currentTimeMillis() + TTL_MS;
        GRANTS.put(token, new Grant(parameterDigest, expiresAtElapsed));
        return new Approval(token, expiresAtWallClockHint);
    }

    static synchronized boolean consume(String token, String parameterDigest) {
        long nowElapsed = clock.elapsedRealtimeMs();
        pruneExpired(nowElapsed);
        if (token == null || token.isEmpty()) return false;
        Grant grant = GRANTS.remove(token);
        return grant != null && grant.expiresAtElapsedMs >= nowElapsed && grant.parameterDigest.equals(parameterDigest);
    }

    static synchronized void setClockForTests(MonotonicClock testClock) {
        clock = testClock == null ? DEFAULT_CLOCK : testClock;
    }

    static synchronized void clearForTests() {
        GRANTS.clear();
        clock = DEFAULT_CLOCK;
    }

    private static void pruneExpired(long nowElapsed) {
        GRANTS.values().removeIf(grant -> grant.expiresAtElapsedMs < nowElapsed);
    }

    static final class Approval {
        final String nonce;
        final long expiresAt;

        Approval(String nonce, long expiresAt) {
            this.nonce = nonce;
            this.expiresAt = expiresAt;
        }
    }

    private static final class Grant {
        final String parameterDigest;
        final long expiresAtElapsedMs;

        Grant(String parameterDigest, long expiresAtElapsedMs) {
            this.parameterDigest = parameterDigest;
            this.expiresAtElapsedMs = expiresAtElapsedMs;
        }
    }
}
