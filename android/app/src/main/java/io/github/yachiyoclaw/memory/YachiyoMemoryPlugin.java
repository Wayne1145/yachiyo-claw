package io.github.yachiyoclaw.memory;

import android.content.Context;
import android.content.SharedPreferences;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import io.github.yachiyoclaw.security.SecureStorageService;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;

/**
 * Native encrypted `SharedPreferences` persistence boundary for long-term memory backup and fallback.
 * Rust Core SQLite+FTS5+Vector operations go directly through `YachiyoRustCorePlugin`.
 */
@CapacitorPlugin(name = "YachiyoMemory")
public final class YachiyoMemoryPlugin extends Plugin {
    private static final String PREFS = "yachiyo_memory_v1";
    private static final int MAX_VALUE_BYTES = 512 * 1024;
    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private SharedPreferences preferences;

    @Override
    public void load() {
        super.load();
        preferences = getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private void submitOrReject(PluginCall call, Runnable task) {
        SharedPreferences prefs = preferences;
        if (prefs == null && getContext() != null) {
            prefs = getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
            preferences = prefs;
        }
        if (prefs == null || executor.isShutdown()) {
            call.reject("Memory storage is unavailable.", "MEMORY_UNAVAILABLE");
            return;
        }
        try {
            executor.execute(task);
        } catch (RejectedExecutionException rejected) {
            call.reject("Memory storage is unavailable.", "MEMORY_UNAVAILABLE");
        }
    }

    @PluginMethod
    public void read(PluginCall call) {
        String key = safeKey(call.getString("key"));
        if (key == null) {
            call.reject("Memory key is required.", "MEMORY_INVALID_INPUT");
            return;
        }
        submitOrReject(call, () -> {
            String value = preferences.getString(key, null);
            JSObject result = new JSObject();
            result.put("found", value != null);
            if (value != null) result.put("value", value);
            call.resolve(result);
        });
    }

    @PluginMethod
    public void write(PluginCall call) {
        String key = safeKey(call.getString("key"));
        String value = call.getString("value");
        if (key == null || value == null || value.length() > MAX_VALUE_BYTES || !SecureStorageService.isEnvelope(value)) {
            call.reject("Encrypted memory value is required.", "MEMORY_INVALID_INPUT");
            return;
        }
        submitOrReject(call, () -> {
            preferences.edit().putString(key, value).apply();
            call.resolve();
        });
    }

    @PluginMethod
    public void remove(PluginCall call) {
        String key = safeKey(call.getString("key"));
        if (key == null) {
            call.reject("Memory key is required.", "MEMORY_INVALID_INPUT");
            return;
        }
        submitOrReject(call, () -> {
            boolean existed = preferences.contains(key);
            preferences.edit().remove(key).apply();
            JSObject result = new JSObject();
            result.put("removed", existed);
            call.resolve(result);
        });
    }

    @PluginMethod
    public void clear(PluginCall call) {
        submitOrReject(call, () -> {
            preferences.edit().clear().apply();
            call.resolve();
        });
    }

    @Override
    protected void handleOnDestroy() {
        executor.shutdownNow();
        super.handleOnDestroy();
    }

    private static String safeKey(String value) {
        if (value == null) return null;
        String key = value.trim();
        if (!key.matches("memory:[A-Za-z0-9._:-]{1,128}")) return null;
        return key;
    }
}
