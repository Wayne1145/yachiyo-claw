package io.github.yachiyoclaw;

import android.app.Application;
import androidx.appcompat.app.AppCompatDelegate;
import io.github.yachiyoclaw.appearance.YachiyoThemePreference;
import io.github.yachiyoclaw.diagnostics.Diagnostics;
import io.github.yachiyoclaw.rustcore.RustCoreRuntime;

public class YachiyoApplication extends Application {
    @Override
    public void onCreate() {
        super.onCreate();
        // Device-Protected Storage read is Direct-Boot safe before user unlock.
        AppCompatDelegate.setDefaultNightMode(YachiyoThemePreference.readNightMode(this));
        // Direct Boot receivers (`LOCKED_BOOT_COMPLETED`) can instantiate Application before CE
        // storage (`filesDir` / default SharedPreferences) is unlocked. Defer CE-backed subsystems
        // until the user has unlocked the device so boot never crashes.
        if (!YachiyoThemePreference.isUserUnlocked(this)) {
            return;
        }
        Diagnostics.initialize(this);
        // Warm-initialize the Rust Core singleton asynchronously only in the main
        // application process so `:local_model` and `:sandbox` processes never open
        // redundant SQLite connections or spend extra startup memory.
        if (isMainProcessName(getPackageName(), Application.getProcessName())) {
            RustCoreRuntime.warmUpAsync(this);
        }
    }

    public static boolean isMainProcessName(String packageName, String processName) {
        return packageName != null && !packageName.isEmpty() && packageName.equals(processName);
    }
}
