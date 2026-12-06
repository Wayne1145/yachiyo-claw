package io.github.yachiyoclaw.appearance;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.UserManager;
import androidx.appcompat.app.AppCompatDelegate;

/**
 * Persists the in-app light/dark/system setting in Device-Protected Storage so the window theme
 * matches from frame 1 and Direct Boot (`LOCKED_BOOT_COMPLETED`) never crashes on CE storage.
 */
public final class YachiyoThemePreference {
    public static final String PREFS_NAME = "yachiyo_appearance";
    public static final String KEY_THEME = "theme";

    private YachiyoThemePreference() {}

    public static boolean isUserUnlocked(Context context) {
        if (context == null) return false;
        try {
            UserManager userManager = context.getSystemService(UserManager.class);
            return userManager == null || userManager.isUserUnlocked();
        } catch (RuntimeException ignored) {
            return false;
        }
    }

    private static SharedPreferences resolveDeviceProtectedPrefs(Context context) {
        Context appContext = context.getApplicationContext() != null ? context.getApplicationContext() : context;
        Context deContext = appContext.createDeviceProtectedStorageContext();
        SharedPreferences dePrefs = deContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        if (!dePrefs.contains(KEY_THEME) && isUserUnlocked(appContext)) {
            try {
                deContext.moveSharedPreferencesFrom(appContext, PREFS_NAME);
            } catch (RuntimeException ignored) {
                // Best-effort migration from legacy credential-encrypted storage.
            }
        }
        return deContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    public static int readNightMode(Context context) {
        if (context == null) return AppCompatDelegate.MODE_NIGHT_FOLLOW_SYSTEM;
        try {
            SharedPreferences prefs = resolveDeviceProtectedPrefs(context);
            return nightModeFor(prefs.getString(KEY_THEME, "system"));
        } catch (RuntimeException ignored) {
            return AppCompatDelegate.MODE_NIGHT_FOLLOW_SYSTEM;
        }
    }

    public static void write(Context context, String theme) {
        if (context == null) return;
        try {
            resolveDeviceProtectedPrefs(context)
                .edit()
                .putString(KEY_THEME, theme)
                .apply();
        } catch (RuntimeException ignored) {
            // Storage unavailability must never crash theme changes.
        }
    }

    public static int nightModeFor(String theme) {
        if ("light".equals(theme)) return AppCompatDelegate.MODE_NIGHT_NO;
        if ("dark".equals(theme)) return AppCompatDelegate.MODE_NIGHT_YES;
        return AppCompatDelegate.MODE_NIGHT_FOLLOW_SYSTEM;
    }
}
