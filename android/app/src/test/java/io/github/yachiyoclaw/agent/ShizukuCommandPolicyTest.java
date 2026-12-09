package io.github.yachiyoclaw.agent;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.util.concurrent.atomic.AtomicLong;
import org.junit.After;
import org.junit.Test;

public final class ShizukuCommandPolicyTest {

    @After
    public void tearDown() {
        SkillScriptApprovalStore.clearForTests();
    }

    @Test
    public void allowsNarrowDeviceAutomationActionsDirectlyWithoutShellInterpolation() {
        ShizukuCommandPolicy.Resolution observe =
            ShizukuCommandPolicy.resolve(ShizukuCommandPolicy.CANONICAL_OBSERVE_COMMAND);
        assertTrue(observe.allowlisted);
        assertArrayEquals(
            new String[] { "/system/bin/sh", "-c", ShizukuCommandPolicy.CANONICAL_OBSERVE_COMMAND },
            observe.argv
        );

        ShizukuCommandPolicy.Resolution tap = ShizukuCommandPolicy.resolve("input tap 540 1200");
        assertTrue(tap.allowlisted);
        assertArrayEquals(new String[] { "/system/bin/input", "tap", "540", "1200" }, tap.argv);

        ShizukuCommandPolicy.Resolution swipeWithDuration =
            ShizukuCommandPolicy.resolve("input swipe 100 200 300 400 350");
        assertTrue(swipeWithDuration.allowlisted);
        assertArrayEquals(
            new String[] { "/system/bin/input", "swipe", "100", "200", "300", "400", "350" },
            swipeWithDuration.argv
        );

        ShizukuCommandPolicy.Resolution swipeNoDuration =
            ShizukuCommandPolicy.resolve("input swipe 10 20 30 40");
        assertTrue(swipeNoDuration.allowlisted);
        assertArrayEquals(
            new String[] { "/system/bin/input", "swipe", "10", "20", "30", "40" },
            swipeNoDuration.argv
        );

        ShizukuCommandPolicy.Resolution keyQuoted = ShizukuCommandPolicy.resolve("input keyevent 'HOME'");
        assertTrue(keyQuoted.allowlisted);
        assertArrayEquals(new String[] { "/system/bin/input", "keyevent", "HOME" }, keyQuoted.argv);

        ShizukuCommandPolicy.Resolution keyPlain = ShizukuCommandPolicy.resolve("input keyevent 26");
        assertTrue(keyPlain.allowlisted);
        assertArrayEquals(new String[] { "/system/bin/input", "keyevent", "26" }, keyPlain.argv);

        // Quoted text containing shell metacharacters & escaped single quotes executes via direct argv (NO /system/bin/sh).
        ShizukuCommandPolicy.Resolution text =
            ShizukuCommandPolicy.resolve("input text 'don'\\''t;rm%s-rf%s/$(id)'");
        assertTrue(text.allowlisted);
        assertArrayEquals(
            new String[] { "/system/bin/input", "text", "don't;rm%s-rf%s/$(id)" },
            text.argv
        );
    }

    @Test
    public void requiresNativeApprovalForArbitraryShellAndInjectionAttempts() {
        String[] gatedCommands = new String[] {
            "id",
            "whoami",
            "pm uninstall com.example.app",
            "input tap 100 200; id",
            "input tap 100 200 && whoami",
            "input swipe 1 2 3 4 5 | sh",
            "input keyevent 'HOME'; id",
            "input keyevent 'HOME|id'",
            "input text 'hello' && id",
            "input text 'hello';$(whoami)",
            "input text hello;id",
            "input text 'unterminated",
            "input text 'line1\nline2'",
            "uiautomator dump /data/local/tmp/yachiyo-window.xml; id",
        };
        for (String command : gatedCommands) {
            ShizukuCommandPolicy.Resolution resolution = ShizukuCommandPolicy.resolve(command);
            assertFalse("Must require native approval: " + command, resolution.allowlisted);
            assertTrue(
                "Binding digest must be 64-hex SHA-256",
                resolution.bindingDigest.matches("^[a-f0-9]{64}$")
            );
        }
    }

    @Test
    public void bindsNonAllowlistedCommandsToSingleUseNativeApprovalNonce() {
        ShizukuCommandPolicy.Resolution target = ShizukuCommandPolicy.resolve("dumpsys battery");
        ShizukuCommandPolicy.Resolution other = ShizukuCommandPolicy.resolve("dumpsys meminfo");
        assertFalse(target.allowlisted);
        assertNotEquals(target.bindingDigest, other.bindingDigest);

        assertFalse(SkillScriptApprovalStore.consume("", target.bindingDigest));
        SkillScriptApprovalStore.Approval approval = SkillScriptApprovalStore.issue(target.bindingDigest);

        // Wrong command digest must fail and consume/reject cleanly; verify right digest succeeds once.
        SkillScriptApprovalStore.Approval fresh = SkillScriptApprovalStore.issue(target.bindingDigest);
        assertFalse(SkillScriptApprovalStore.consume(approval.nonce, other.bindingDigest));
        assertTrue(SkillScriptApprovalStore.consume(fresh.nonce, target.bindingDigest));
        assertFalse("Nonce must be single-use", SkillScriptApprovalStore.consume(fresh.nonce, target.bindingDigest));
    }

    @Test
    public void rejectsInvalidCommandsAndGeneratesOrValidatesExecutionIds() {
        assertThrows(IllegalArgumentException.class, () -> ShizukuCommandPolicy.resolve(null));
        assertThrows(IllegalArgumentException.class, () -> ShizukuCommandPolicy.resolve("   "));
        assertThrows(IllegalArgumentException.class, () -> ShizukuCommandPolicy.resolve("input tap 1 2\u0000"));
        assertThrows(IllegalArgumentException.class, () -> ShizukuCommandPolicy.resolve("a".repeat(32_769)));

        String generated1 = ShizukuCommandPolicy.resolveExecutionId(null);
        String generated2 = ShizukuCommandPolicy.resolveExecutionId("   ");
        assertTrue(ShizukuCommandPolicy.isValidExecutionId(generated1));
        assertTrue(ShizukuCommandPolicy.isValidExecutionId(generated2));
        assertNotEquals(generated1, generated2);

        assertEquals("shizuku-call_1234", ShizukuCommandPolicy.resolveExecutionId(" shizuku-call_1234 "));
        assertThrows(IllegalArgumentException.class, () -> ShizukuCommandPolicy.resolveExecutionId("short"));
        assertThrows(IllegalArgumentException.class, () -> ShizukuCommandPolicy.resolveExecutionId("../bad/id"));
    }

    @Test
    public void boundsCancelledExecutionIdsWithLruEviction() {
        ShizukuCommandPolicy.BoundedCancellationSet tracker = new ShizukuCommandPolicy.BoundedCancellationSet(3);
        tracker.add("exec-0001");
        tracker.add("exec-0002");
        tracker.add("exec-0003");
        assertEquals(3, tracker.size());
        // Touch exec-0001 via add/contains so exec-0002 becomes least-recently-used.
        assertTrue(tracker.contains("exec-0001"));
        tracker.add("exec-0004");
        assertEquals(3, tracker.size());
        assertTrue(tracker.contains("exec-0001"));
        assertFalse(tracker.contains("exec-0002"));
        assertTrue(tracker.contains("exec-0003"));
        assertTrue(tracker.contains("exec-0004"));

        tracker.remove("exec-0003");
        assertEquals(2, tracker.size());
        assertFalse(tracker.contains("exec-0003"));

        tracker.clear();
        assertEquals(0, tracker.size());
    }

    @Test
    public void enforcesApprovalTtlStrictlyOnMonotonicClock() {
        AtomicLong monotonicNow = new AtomicLong(1_000_000L);
        SkillScriptApprovalStore.setClockForTests(monotonicNow::get);

        String digest = ShizukuCommandPolicy.approvalBindingDigest("dumpsys battery");
        SkillScriptApprovalStore.Approval validAtBoundary = SkillScriptApprovalStore.issue(digest);
        assertTrue(validAtBoundary.expiresAt > 0L);

        // Exactly at TTL_MS boundary -> still valid.
        monotonicNow.addAndGet(SkillScriptApprovalStore.TTL_MS);
        assertTrue(SkillScriptApprovalStore.consume(validAtBoundary.nonce, digest));

        // 1ms past TTL_MS -> expired regardless of wall clock.
        SkillScriptApprovalStore.Approval expiredGrant = SkillScriptApprovalStore.issue(digest);
        monotonicNow.addAndGet(SkillScriptApprovalStore.TTL_MS + 1L);
        assertFalse(SkillScriptApprovalStore.consume(expiredGrant.nonce, digest));
    }
}
