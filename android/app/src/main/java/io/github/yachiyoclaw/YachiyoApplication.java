package io.github.yachiyoclaw;

import android.app.Application;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import androidx.appcompat.app.AppCompatDelegate;
import androidx.core.content.ContextCompat;
import io.github.yachiyoclaw.appearance.YachiyoThemePreference;
import io.github.yachiyoclaw.diagnostics.Diagnostics;
import io.github.yachiyoclaw.rustcore.RustCoreRuntime;
import java.util.concurrent.atomic.AtomicBoolean;

public class YachiyoApplication extends Application {
    private static final AtomicBoolean UNLOCKED_INITIALIZED = new AtomicBoolean(false);
    private static final AtomicBoolean UNLOCK_RECEIVER_REGISTERED = new AtomicBoolean(false);

    @Override
    public void onCreate() {
        super.onCreate();
        // Device-Protected Storage read is Direct-Boot safe before user unlock.
        AppCompatDelegate.setDefaultNightMode(YachiyoThemePreference.readNightMode(this));
        // Direct Boot receivers (`LOCKED_BOOT_COMPLETED`) can instantiate Application before CE
        // storage (`filesDir` / default SharedPreferences) is unlocked. Defer CE-backed subsystems
        // until unlock, and register a one-shot USER_UNLOCKED receiver so Diagnostics & Rust Core
        // always initialize once the user unlocks without waiting for a fresh process start.
        if (!ensureUnlockedInitialization(this)) {
            registerUnlockInitializationReceiver(this);
        }
    }

    /**
     * Idempotently initializes credential-encrypted subsystems (`Diagnostics` + main-process
     * `RustCoreRuntime` warm-up) once the user's CE storage is unlocked. Safe to call from
     * `Application.onCreate`, `ACTION_USER_UNLOCKED`, `YachiyoSchedulerReceiver`, and `MainActivity.onCreate`.
     */
    public static boolean ensureUnlockedInitialization(Context context) {
        if (context == null || !YachiyoThemePreference.isUserUnlocked(context)) {
            return false;
        }
        if (!UNLOCKED_INITIALIZED.compareAndSet(false, true)) {
            return true;
        }
        Context appContext = context.getApplicationContext() != null ? context.getApplicationContext() : context;
        if (appContext instanceof Application application) {
            try {
                Diagnostics.initialize(application);
            } catch (RuntimeException ignored) {
                // Storage restrictions must never block app startup.
            }
        }
        // Warm-initialize the Rust Core singleton asynchronously only in the main
        // application process so `:local_model` and `:sandbox` processes never open
        // redundant SQLite connections or spend extra startup memory.
        if (isMainProcessName(appContext.getPackageName(), Application.getProcessName())) {
            try {
                RustCoreRuntime.warmUpAsync(appContext);
            } catch (RuntimeException ignored) {
                // Rust runtime falls back cleanly if warm-up is deferred.
            }
        }
        return true;
    }

    private static void registerUnlockInitializationReceiver(Application app) {
        if (!UNLOCK_RECEIVER_REGISTERED.compareAndSet(false, true)) return;
        BroadcastReceiver receiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                if (ensureUnlockedInitialization(app)) {
                    try {
                        app.unregisterReceiver(this);
                    } catch (IllegalArgumentException ignored) {
                        // Already unregistered.
                    }
                }
            }
        };
        try {
            IntentFilter filter = new IntentFilter(Intent.ACTION_USER_UNLOCKED);
            ContextCompat.registerReceiver(app, receiver, filter, ContextCompat.RECEIVER_NOT_EXPORTED);
        } catch (RuntimeException ignored) {
            UNLOCK_RECEIVER_REGISTERED.set(false);
        }
        // Close race window if unlock completed between check and registerReceiver.
        if (ensureUnlockedInitialization(app)) {
            try {
                app.unregisterReceiver(receiver);
            } catch (IllegalArgumentException ignored) {
                // Already unregistered.
            }
        }
    }

    public static boolean isMainProcessName(String packageName, String processName) {
        return packageName != null && !packageName.isEmpty() && packageName.equals(processName);
    }
}
