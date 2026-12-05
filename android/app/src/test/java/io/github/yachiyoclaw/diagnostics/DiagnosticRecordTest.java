package io.github.yachiyoclaw.diagnostics;

import static org.junit.Assert.assertEquals;
import org.junit.Test;

public class DiagnosticRecordTest {
    @Test public void keepsRecognizedEventsAndNumericRequestMetadata() {
        DiagnosticRecord record = DiagnosticRecord.sanitized("network", "request", "warn", "ApiError", 15, 8, 429, 200);
        assertEquals(new DiagnosticRecord("network", "request", "warn", "ApiError", 15, 8, 429, 200), record);
    }

    @Test public void dropsUntrustedTextAndOutOfBoundsValues() {
        DiagnosticRecord record = DiagnosticRecord.sanitized("Authorization: secret", "private prompt", "custom",
            "RuntimeException: sk-test-secret", -1, Integer.MAX_VALUE, 14, Long.MAX_VALUE);
        assertEquals(new DiagnosticRecord("renderer", "log", "info", "UnknownError", 0, 100_000_000,
            0, 86_400_000), record);
    }
}
