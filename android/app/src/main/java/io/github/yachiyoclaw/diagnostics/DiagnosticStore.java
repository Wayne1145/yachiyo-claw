package io.github.yachiyoclaw.diagnostics;

import android.content.ContentValues;
import android.content.Context;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;
import android.os.Build;
import java.io.BufferedWriter;
import java.io.File;
import java.io.IOException;
import java.io.StringWriter;
import java.io.Writer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.time.Instant;
import java.util.Collection;
import java.util.concurrent.Executor;
import java.util.concurrent.Executors;

/** One bounded, app-private journal shared by the Android app's own processes. */
final class DiagnosticStore extends SQLiteOpenHelper {
    private static DiagnosticStore instance;
    static final Executor IO = Executors.newSingleThreadExecutor();
    private static final String TABLE = "diagnostic_events";
    private static final String HEADER = "timestamp\tlevel\tsource\tevent\terror_kind\tline\tcolumn\thttp_status\tduration_ms\n";
    private static final String[] CRASH_SLOTS = {"foreground", "sandbox", "model", "background"};
    private final Context context;

    static synchronized DiagnosticStore get(Context context) {
        if (instance == null) instance = new DiagnosticStore(context.getApplicationContext());
        return instance;
    }

    private DiagnosticStore(Context context) {
        super(context, "yachiyo_diagnostics.db", null, 1);
        this.context = context;
        setWriteAheadLoggingEnabled(true);
    }

    @Override public void onCreate(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE " + TABLE + " (id INTEGER PRIMARY KEY, time_ms INTEGER NOT NULL,"
            + " level TEXT NOT NULL, source TEXT NOT NULL, event TEXT NOT NULL, kind TEXT NOT NULL,"
            + " line INTEGER NOT NULL, col INTEGER NOT NULL, status INTEGER NOT NULL, duration INTEGER NOT NULL)");
        db.execSQL("CREATE INDEX diagnostic_events_time ON " + TABLE + " (time_ms)");
    }

    @Override public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) {
        db.execSQL("DROP TABLE " + TABLE);
        onCreate(db);
    }

    void append(Collection<DiagnosticRecord> entries) {
        long now = System.currentTimeMillis();
        SQLiteDatabase db = getWritableDatabase();
        db.beginTransactionNonExclusive();
        try {
            for (DiagnosticRecord entry : entries) {
                ContentValues row = new ContentValues();
                row.put("time_ms", now);
                row.put("level", entry.level());
                row.put("source", entry.source());
                row.put("event", entry.event());
                row.put("kind", entry.kind());
                row.put("line", entry.line());
                row.put("col", entry.column());
                row.put("status", entry.httpStatus());
                row.put("duration", entry.durationMs());
                db.insertOrThrow(TABLE, null, row);
            }
            prune(db, now);
            db.setTransactionSuccessful();
        } finally {
            db.endTransaction();
        }
    }

    static void prune(SQLiteDatabase db, long now) {
        db.delete(TABLE, "time_ms < ? OR time_ms > ?", new String[]{
            Long.toString(now - DiagnosticRecord.RETENTION_MS), Long.toString(now)
        });
        db.execSQL("DELETE FROM " + TABLE + " WHERE id <= (SELECT id FROM " + TABLE
            + " ORDER BY id DESC LIMIT 1 OFFSET " + DiagnosticRecord.MAX_RECORDS + ")");
    }

    void clear() {
        getWritableDatabase().delete(TABLE, null, null);
        for (File file : crashSlots(context)) file.delete();
    }

    String readText() throws IOException {
        StringWriter writer = new StringWriter();
        writeTo(writer);
        return writer.toString();
    }

    File exportTo(File directory) throws IOException {
        if (!directory.isDirectory() && !directory.mkdirs()) throw new IOException("diagnostics_export_unavailable");
        cleanExports(directory);
        File file = new File(directory, "yachiyo-diagnostics-" + System.currentTimeMillis() + ".txt");
        try (BufferedWriter writer = Files.newBufferedWriter(file.toPath(), StandardCharsets.UTF_8)) {
            writeTo(writer);
        } catch (IOException | RuntimeException problem) {
            file.delete();
            throw problem;
        }
        return file;
    }

    private void writeTo(Writer writer) throws IOException {
        long now = System.currentTimeMillis();
        SQLiteDatabase db = getWritableDatabase();
        prune(db, now);
        writer.write("Yachiyo Claw diagnostic log v1\nApp " + appVersion()
            + " | Android API " + Build.VERSION.SDK_INT + "\n" + HEADER);
        try (Cursor rows = db.rawQuery("SELECT time_ms, level, source, event, kind, line, col, status, duration FROM "
            + TABLE + " WHERE time_ms BETWEEN ? AND ? ORDER BY time_ms, id", new String[]{
                Long.toString(now - DiagnosticRecord.RETENTION_MS), Long.toString(now)
            })) {
            while (rows.moveToNext()) {
                writer.write(Instant.ofEpochMilli(rows.getLong(0)).toString());
                for (int column = 1; column < rows.getColumnCount(); column++) {
                    writer.write('\t');
                    writer.write(rows.getString(column));
                }
                writer.write('\n');
            }
        }
        for (File file : crashSlots(context)) {
            long time = file.lastModified();
            if (!file.isFile() || time < now - DiagnosticRecord.RETENTION_MS || time > now || file.length() > 128) continue;
            String content;
            try {
                content = new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8);
            } catch (IOException ignored) {
                continue;
            }
            if (!content.matches("[A-Za-z]+:[0-9]{1,9}")) continue;
            String[] parts = content.split(":", 2);
            DiagnosticRecord record = DiagnosticRecord.sanitized("android", "uncaught_exception", "error", parts[0],
                Integer.parseInt(parts[1]), 0, 0, 0);
            writer.write(Instant.ofEpochMilli(time) + "\terror\tandroid\tuncaught_exception\t" + record.kind()
                + "\t" + record.line() + "\t0\t0\t0\n");
        }
    }

    private static File[] crashSlots(Context context) {
        File[] files = new File[CRASH_SLOTS.length];
        for (int index = 0; index < files.length; index++) {
            files[index] = new File(context.getNoBackupFilesDir(), "diagnostic-crash-" + CRASH_SLOTS[index]);
        }
        return files;
    }

    static void saveCrash(Context context, DiagnosticRecord entry) throws IOException {
        String process = android.app.Application.getProcessName();
        String packageName = context.getPackageName();
        String suffix = process.startsWith(packageName) ? process.substring(packageName.length()) : process;
        int slot = switch (suffix) {
            case "" -> 0;
            case ":sandbox" -> 1;
            case ":local_model" -> 2;
            default -> 3;
        };
        // Crash recording never waits for the regular journal's database transaction.
        byte[] bytes = (entry.kind() + ":" + entry.line()).getBytes(StandardCharsets.UTF_8);
        Files.write(crashSlots(context)[slot].toPath(), bytes);
    }

    static void cleanCrashSlots(Context context) {
        long cutoff = System.currentTimeMillis() - DiagnosticRecord.RETENTION_MS;
        for (File file : crashSlots(context)) {
            if (file.isFile() && file.lastModified() < cutoff) file.delete();
        }
    }

    private String appVersion() {
        try {
            PackageInfo info = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            return info.versionName + " (" + info.getLongVersionCode() + ")";
        } catch (PackageManager.NameNotFoundException ignored) {
            return "unknown";
        }
    }

    static void cleanExports(File directory) {
        long now = System.currentTimeMillis();
        File[] exports = directory.listFiles(file -> file.isFile() && file.getName().matches("yachiyo-diagnostics-[0-9]+\\.txt"));
        if (exports == null) return;
        java.util.Arrays.sort(exports, java.util.Comparator.comparingLong(File::lastModified).reversed());
        for (int index = 0; index < exports.length; index++) {
            long age = now - exports[index].lastModified();
            if (index >= 2 || age >= DiagnosticRecord.RETENTION_MS || age < 0) exports[index].delete();
        }
    }
}
