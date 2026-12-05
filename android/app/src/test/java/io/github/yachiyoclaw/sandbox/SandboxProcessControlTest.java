package io.github.yachiyoclaw.sandbox;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public final class SandboxProcessControlTest {
    @Test public void onlySignalsAGroupOwnedByTheInvocation() {
        assertTrue(SandboxProcessControl.ownsSession("1234 (proot) S 1000 1234 1234 0 -1", 1234));
        assertTrue(SandboxProcessControl.ownsSession("1234 (name ) with spaces) S 1000 1234 1234 0 -1", 1234));
        assertFalse(SandboxProcessControl.ownsSession("1234 (toybox) R 1000 1000 1000 0 -1", 1234));
        assertFalse(SandboxProcessControl.ownsSession("1234 (proot) S 1000 1234 1000 0 -1", 1234));
        assertFalse(SandboxProcessControl.ownsSession("1234 (proot) S", 1234));
    }
}
