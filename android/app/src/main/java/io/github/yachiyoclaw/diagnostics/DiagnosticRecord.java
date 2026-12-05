package io.github.yachiyoclaw.diagnostics;

import java.util.Set;
import java.util.concurrent.TimeUnit;

record DiagnosticRecord(String source, String event, String level, String kind, int line, int column,
                        int httpStatus, long durationMs) {
    static final long RETENTION_MS = TimeUnit.DAYS.toMillis(3);
    static final int MAX_RECORDS = 8_000;
    static final int MAX_BATCH = 100;

    private static final Set<String> SOURCES = Set.of("android", "renderer", "network", "model", "sandbox",
        "download", "agent", "storage", "migration", "ui", "speech", "settings");
    private static final Set<String> EVENTS = Set.of("process_start", "activity_start", "activity_stop",
        "uncaught_exception", "unhandled_rejection", "log", "request");
    private static final Set<String> LEVELS = Set.of("debug", "info", "warn", "error");
    private static final Set<String> ERROR_KINDS = Set.of("Error", "TypeError", "ReferenceError", "RangeError",
        "SyntaxError", "EvalError", "URIError", "AbortError", "NetworkError", "ApiError", "TimeoutError",
        "IOException", "RuntimeException", "IllegalStateException", "IllegalArgumentException", "SecurityException",
        "NullPointerException", "OutOfMemoryError", "AssertionError", "UnknownError");

    static DiagnosticRecord sanitized(String source, String event, String level, String kind, int line, int column,
                                      int httpStatus, long durationMs) {
        return new DiagnosticRecord(
            pick(source, SOURCES, "renderer"), pick(event, EVENTS, "log"), pick(level, LEVELS, "info"),
            kind == null || kind.isEmpty() ? "" : pick(kind, ERROR_KINDS, "UnknownError"),
            Math.max(0, Math.min(line, 100_000_000)), Math.max(0, Math.min(column, 100_000_000)),
            httpStatus >= 100 && httpStatus <= 599 ? httpStatus : 0,
            Math.max(0L, Math.min(durationMs, TimeUnit.HOURS.toMillis(24)))
        );
    }

    private static String pick(String value, Set<String> choices, String fallback) {
        return value != null && choices.contains(value) ? value : fallback;
    }
}
