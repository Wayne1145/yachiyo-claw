package io.github.yachiyoclaw.diagnostics;

import android.app.Application;
import android.content.Context;
import java.io.File;
import java.util.List;

public final class Diagnostics {
    private Diagnostics() {}

    public static void initialize(Application app) {
        record(app, "process_start", "info");
        if (app.getPackageName().equals(Application.getProcessName())) {
            DiagnosticStore.IO.execute(() -> {
                // Legacy log files carried unstructured content; never include them in exports.
                File[] legacy = app.getFilesDir().listFiles(file -> file.isFile()
                    && file.getName().matches("chatbox-app(?:-[0-9_\\-]+)?\\.log"));
                if (legacy != null) for (File file : legacy) file.delete();
                DiagnosticStore.cleanCrashSlots(app);
                DiagnosticStore.cleanExports(new File(app.getCacheDir(), "diagnostic-exports"));
            });
        }
        Thread.UncaughtExceptionHandler previous = Thread.getDefaultUncaughtExceptionHandler();
        if (previous == null) return;
        Thread.setDefaultUncaughtExceptionHandler((thread, error) -> {
            try {
                int line = 0;
                for (StackTraceElement frame : error.getStackTrace()) {
                    if (frame.getClassName().startsWith("io.github.yachiyoclaw.")) {
                        line = frame.getLineNumber();
                        break;
                    }
                }
                DiagnosticRecord entry = DiagnosticRecord.sanitized("android", "uncaught_exception",
                    "error", error.getClass().getSimpleName(), line, 0, 0, 0);
                DiagnosticStore.saveCrash(app, entry);
            } catch (Throwable ignored) {
                // Diagnostics must never prevent Android's crash handler from running.
            } finally {
                previous.uncaughtException(thread, error);
            }
        });
    }

    public static void record(Context context, String event, String level) {
        write(context, DiagnosticRecord.sanitized("android", event, level, "", 0, 0, 0, 0));
    }

    private static void write(Context context, DiagnosticRecord entry) {
        Context app = context.getApplicationContext();
        DiagnosticStore.IO.execute(() -> {
            try {
                DiagnosticStore.get(app).append(List.of(entry));
            } catch (RuntimeException ignored) {
                // A full or unavailable journal must not block lifecycle events.
            }
        });
    }
}
