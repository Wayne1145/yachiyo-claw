package io.github.yachiyoclaw.model;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.util.List;
import java.util.Set;
import org.junit.Test;

public final class LiteRtLmRunnerPolicyTest {
    @Test
    public void waitsFullPostTruncateDrainWindowBeforeBreakingOut() {
        long deadline = 1_000_000L;
        long truncatedAt = 10_000L;

        // Before truncation, wait slices stay capped at 1s.
        assertEquals(1_000L, LiteRtLmRunner.computeAwaitSliceMs(9_500L, deadline, 0L, 10_000L));
        assertFalse(LiteRtLmRunner.hasPostTruncateDrainElapsed(10_001L, 0L, 10_000L));

        // 1ms after truncation must NOT break out; remaining drain slice is 9,999ms.
        assertFalse(LiteRtLmRunner.hasPostTruncateDrainElapsed(truncatedAt + 1L, truncatedAt, 10_000L));
        assertEquals(9_999L, LiteRtLmRunner.computeAwaitSliceMs(truncatedAt + 1L, deadline, truncatedAt, 10_000L));

        // Mid-drain still waits remaining drain window.
        assertFalse(LiteRtLmRunner.hasPostTruncateDrainElapsed(truncatedAt + 9_999L, truncatedAt, 10_000L));
        assertEquals(1L, LiteRtLmRunner.computeAwaitSliceMs(truncatedAt + 9_999L, deadline, truncatedAt, 10_000L));

        // Once the full drain window elapses, loop breaks cleanly.
        assertTrue(LiteRtLmRunner.hasPostTruncateDrainElapsed(truncatedAt + 10_000L, truncatedAt, 10_000L));
        assertEquals(0L, LiteRtLmRunner.computeAwaitSliceMs(truncatedAt + 10_000L, deadline, truncatedAt, 10_000L));
    }

    @Test
    public void remembersPreCancelledRequestsAndIsolatesQueuedCancelsFromActiveTurn() {
        // Pre-cancel arrives before infer() enters beginRequest().
        LiteRtLmRunner.cancel("req-precancel-1");
        assertTrue(LiteRtLmRunner.beginRequest("req-precancel-1"));
        LiteRtLmRunner.finishRequest("req-precancel-1");

        // Unrelated subsequent request is unaffected.
        assertFalse(LiteRtLmRunner.beginRequest("req-active-2"));
        // Cancelling a different queued request records it without clobbering the active request.
        LiteRtLmRunner.cancel("req-queued-3");
        LiteRtLmRunner.finishRequest("req-active-2");

        // When the queued request enters beginRequest(), it observes the recorded pre-cancel immediately.
        assertTrue(LiteRtLmRunner.beginRequest("req-queued-3"));
        LiteRtLmRunner.finishRequest("req-queued-3");

        // Consuming the pre-cancel removes it so the queue stays clean and bounded.
        for (int i = 0; i < 40; i++) {
            LiteRtLmRunner.cancel("req-flood-" + i);
        }
        assertFalse(LiteRtLmRunner.beginRequest("req-flood-0"));
        LiteRtLmRunner.finishRequest("req-flood-0");
        assertTrue(LiteRtLmRunner.beginRequest("req-flood-39"));
        LiteRtLmRunner.finishRequest("req-flood-39");
    }

    @Test
    public void boundsMultimodalMediaToRecentTwoUserTurnsAndTwelveMibBudget() {
        List<String> roles = List.of(
            "system",    // 0
            "user",      // 1 (3rd most recent user turn -> degrades to [image])
            "assistant", // 2
            "user",      // 3 (2nd most recent user turn -> eligible)
            "assistant", // 4
            "user"       // 5 (most recent user turn -> eligible)
        );
        Set<Integer> eligible = LiteRtLmRunner.computeRecentMediaEligibleMessageIndices(roles, 2);
        assertFalse(eligible.contains(0));
        assertFalse(eligible.contains(1));
        assertFalse(eligible.contains(2));
        assertTrue(eligible.contains(3));
        assertTrue(eligible.contains(4));
        assertTrue(eligible.contains(5));

        int twelveMib = 12 * 1024 * 1024;
        assertTrue(LiteRtLmRunner.fitsMediaBudget(8 * 1024 * 1024, twelveMib));
        assertFalse(LiteRtLmRunner.fitsMediaBudget(17 * 1024 * 1024, twelveMib));
        assertFalse(LiteRtLmRunner.fitsMediaBudget(4 * 1024 * 1024, 2 * 1024 * 1024));
        assertFalse(LiteRtLmRunner.fitsMediaBudget(0, twelveMib));
    }

    @Test
    public void conversationLifecycleGuardPreventsCancelAfterCloseAndSerializesInFlightCancel() throws Exception {
        java.util.concurrent.CountDownLatch cancelEntered = new java.util.concurrent.CountDownLatch(1);
        java.util.concurrent.CountDownLatch releaseCancel = new java.util.concurrent.CountDownLatch(1);
        java.util.concurrent.atomic.AtomicBoolean closed = new java.util.concurrent.atomic.AtomicBoolean(false);
        java.util.concurrent.atomic.AtomicBoolean cancelSawClosed = new java.util.concurrent.atomic.AtomicBoolean(false);
        java.util.concurrent.atomic.AtomicInteger closeCount = new java.util.concurrent.atomic.AtomicInteger(0);
        java.util.concurrent.atomic.AtomicInteger cancelCount = new java.util.concurrent.atomic.AtomicInteger(0);

        LiteRtLmRunner.ConversationLifecycleGuard guard = new LiteRtLmRunner.ConversationLifecycleGuard(
            () -> {
                if (closed.get()) cancelSawClosed.set(true);
                cancelCount.incrementAndGet();
                cancelEntered.countDown();
                try {
                    releaseCancel.await(5, java.util.concurrent.TimeUnit.SECONDS);
                } catch (InterruptedException ignored) {
                    Thread.currentThread().interrupt();
                }
                if (closed.get()) cancelSawClosed.set(true);
            },
            () -> {
                closed.set(true);
                closeCount.incrementAndGet();
            }
        );

        Thread cancelThread = new Thread(guard::cancelProcessSafely);
        cancelThread.start();
        assertTrue(cancelEntered.await(5, java.util.concurrent.TimeUnit.SECONDS));

        Thread closeThread = new Thread(guard::closeSafely);
        closeThread.start();
        // Close must wait until the in-flight cancel finishes before flipping closed=true.
        Thread.sleep(40L);
        assertFalse(closed.get());
        assertEquals(0, closeCount.get());

        releaseCancel.countDown();
        cancelThread.join(5_000L);
        closeThread.join(5_000L);

        assertTrue(closed.get());
        assertFalse(cancelSawClosed.get());
        assertEquals(1, cancelCount.get());
        assertEquals(1, closeCount.get());

        // Subsequent cancel/close calls after close must be strict no-ops.
        guard.cancelProcessSafely();
        guard.closeSafely();
        assertEquals(1, cancelCount.get());
        assertEquals(1, closeCount.get());
        assertFalse(cancelSawClosed.get());
    }
}
