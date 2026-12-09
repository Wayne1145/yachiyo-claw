package io.github.yachiyoclaw.appearance;

import android.app.Activity;
import android.content.Context;
import android.content.res.Configuration;
import android.graphics.Color;
import android.os.Build;
import android.view.HapticFeedbackConstants;
import android.view.View;
import android.view.Window;
import android.view.accessibility.AccessibilityManager;
import androidx.appcompat.app.AppCompatDelegate;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "YachiyoAppearance")
public final class YachiyoAppearancePlugin extends Plugin {
    private static final String INTERACTION_STATE_CHANGED_EVENT = "interactionStateChanged";

    private AppearanceSystemBarPolicy.Scheme scheme = AppearanceSystemBarPolicy.Scheme.LIGHT;
    private int navigationContrastColor = AppearanceSystemBarPolicy.parseCssColor(
        AppearanceSystemBarPolicy.DEFAULT_LIGHT_NAVIGATION_COLOR
    );
    private boolean explicitJsSchemeApplied;
    private AccessibilityManager accessibilityManager;
    private AccessibilityManager.TouchExplorationStateChangeListener touchExplorationListener;
    private View observedDecorView;
    private InteractionState lastInteractionState;
    private AppearanceSystemBarPolicy.Scheme lastAppliedScheme;
    private AppearanceSystemBarPolicy.NavigationMode lastAppliedNavigationMode;
    private int lastAppliedNavigationColor = Integer.MIN_VALUE;
    private boolean decorFitsConfigured;
    private boolean destroyed;

    @Override
    public void load() {
        Activity activity = getActivity();
        if (activity == null) return;
        activity.runOnUiThread(() -> {
            if (activity.isDestroyed() || activity.isFinishing()) return;
            destroyed = false;
            Window window = activity.getWindow();
            if (window == null) return;
            if (!explicitJsSchemeApplied) {
                applyResolvedDefaultScheme(activity, activity.getResources().getConfiguration());
            }
            observedDecorView = window.getDecorView();
            accessibilityManager = (AccessibilityManager) getContext().getSystemService(Context.ACCESSIBILITY_SERVICE);
            touchExplorationListener = enabled -> runOnUiThreadIfActive(this::refreshAndNotifyInteractionState);
            if (accessibilityManager != null) {
                accessibilityManager.addTouchExplorationStateChangeListener(touchExplorationListener);
            }
            ViewCompat.setOnApplyWindowInsetsListener(observedDecorView, (view, insets) -> {
                if (destroyed) return ViewCompat.onApplyWindowInsets(view, insets);
                applyCurrentAppearance(insets);
                notifyInteractionStateIfChanged(interactionState(insets));
                return ViewCompat.onApplyWindowInsets(view, insets);
            });
            applyCurrentAppearance();
            ViewCompat.requestApplyInsets(observedDecorView);
            observedDecorView.post(this::refreshAndNotifyInteractionState);
        });
    }

    @PluginMethod
    public void setSystemBars(PluginCall call) {
        final AppearanceSystemBarPolicy.Scheme requestedScheme;
        final int requestedNavigationColor;
        try {
            requestedScheme = AppearanceSystemBarPolicy.parseScheme(call.getString("scheme"));
            String fallback = requestedScheme == AppearanceSystemBarPolicy.Scheme.LIGHT
                ? AppearanceSystemBarPolicy.DEFAULT_LIGHT_NAVIGATION_COLOR
                : AppearanceSystemBarPolicy.DEFAULT_DARK_NAVIGATION_COLOR;
            requestedNavigationColor = AppearanceSystemBarPolicy.parseCssColor(
                call.getString("navigationBarColor", fallback)
            );
        } catch (IllegalArgumentException error) {
            call.reject(error.getMessage(), error);
            return;
        }

        Activity activity = getActivity();
        if (activity == null || destroyed) {
            call.reject("appearance_activity_unavailable");
            return;
        }
        activity.runOnUiThread(() -> {
            if (destroyed || activity.isDestroyed() || activity.isFinishing()) {
                call.reject("appearance_activity_unavailable");
                return;
            }
            scheme = requestedScheme;
            navigationContrastColor = requestedNavigationColor;
            explicitJsSchemeApplied = true;
            InteractionState interactionState = applyCurrentAppearance();
            JSObject result = new JSObject();
            result.put("applied", true);
            result.put("edgeToEdge", true);
            putInteractionState(result, interactionState);
            call.resolve(result);
        });
    }

    @PluginMethod
    public void setThemePreference(PluginCall call) {
        String theme = call.getString("theme", "system");
        if (!"light".equals(theme) && !"dark".equals(theme) && !"system".equals(theme)) {
            call.reject("theme must be 'light', 'dark' or 'system'");
            return;
        }
        final String requestedTheme = theme;
        YachiyoThemePreference.write(getContext(), requestedTheme);
        Activity activity = getActivity();
        if (activity == null || destroyed) {
            JSObject result = new JSObject();
            result.put("applied", true);
            call.resolve(result);
            return;
        }
        activity.runOnUiThread(() -> {
            if (!destroyed && !activity.isDestroyed() && !activity.isFinishing()) {
                androidx.appcompat.app.AppCompatDelegate.setDefaultNightMode(
                    YachiyoThemePreference.nightModeFor(requestedTheme)
                );
            }
            JSObject result = new JSObject();
            result.put("applied", true);
            call.resolve(result);
        });
    }

    @PluginMethod
    public void getInteractionState(PluginCall call) {
        Activity activity = getActivity();
        if (activity == null || destroyed) {
            call.resolve(interactionStateJson(interactionState(null)));
            return;
        }
        activity.runOnUiThread(() -> {
            if (destroyed || activity.isDestroyed() || activity.isFinishing()) {
                call.resolve(interactionStateJson(interactionState(null)));
                return;
            }
            call.resolve(interactionStateJson(currentInteractionState()));
        });
    }

    @PluginMethod
    public void triggerHaptic(PluginCall call) {
        final int feedbackConstant = resolveHapticConstant(call.getString("style", "selection"));
        Activity activity = getActivity();
        if (activity == null || destroyed) {
            JSObject result = new JSObject();
            result.put("performed", false);
            call.resolve(result);
            return;
        }
        activity.runOnUiThread(() -> {
            boolean performed = false;
            if (!destroyed && !activity.isDestroyed() && !activity.isFinishing()) {
                View target = bridge != null && bridge.getWebView() != null
                    ? bridge.getWebView()
                    : observedDecorView;
                if (target != null) {
                    // Strictly honor the user's system haptic preference without override flags.
                    performed = target.performHapticFeedback(feedbackConstant);
                }
            }
            JSObject result = new JSObject();
            result.put("performed", performed);
            call.resolve(result);
        });
    }

    static int resolveHapticConstant(String style) {
        if (style == null) return HapticFeedbackConstants.CLOCK_TICK;
        switch (style) {
            case "impact-light":
                return HapticFeedbackConstants.KEYBOARD_TAP;
            case "impact-medium":
                return HapticFeedbackConstants.CONTEXT_CLICK;
            case "long-press":
                return HapticFeedbackConstants.LONG_PRESS;
            case "confirm":
                return Build.VERSION.SDK_INT >= Build.VERSION_CODES.R
                    ? HapticFeedbackConstants.CONFIRM
                    : HapticFeedbackConstants.VIRTUAL_KEY;
            case "reject":
                return Build.VERSION.SDK_INT >= Build.VERSION_CODES.R
                    ? HapticFeedbackConstants.REJECT
                    : HapticFeedbackConstants.LONG_PRESS;
            case "selection":
            default:
                return Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE
                    ? HapticFeedbackConstants.SEGMENT_TICK
                    : HapticFeedbackConstants.CLOCK_TICK;
        }
    }

    @Override
    protected void handleOnResume() {
        runOnUiThreadIfActive(this::refreshAndNotifyInteractionState);
    }

    @Override
    protected void handleOnConfigurationChanged(Configuration newConfig) {
        runOnUiThreadIfActive(() -> {
            Activity activity = getActivity();
            if (activity == null || activity.getWindow() == null) return;
            if (!explicitJsSchemeApplied) {
                applyResolvedDefaultScheme(activity, newConfig != null ? newConfig : activity.getResources().getConfiguration());
            }
            resetAppliedWindowBarCache();
            View decorView = activity.getWindow().getDecorView();
            ViewCompat.requestApplyInsets(decorView);
            decorView.post(this::refreshAndNotifyInteractionState);
        });
    }

    private void applyResolvedDefaultScheme(Context context, Configuration configuration) {
        AppearanceSystemBarPolicy.Scheme resolved = resolveInitialScheme(
            YachiyoThemePreference.readNightMode(context),
            configuration != null ? configuration.uiMode : 0
        );
        scheme = resolved;
        navigationContrastColor = AppearanceSystemBarPolicy.parseCssColor(
            resolved == AppearanceSystemBarPolicy.Scheme.DARK
                ? AppearanceSystemBarPolicy.DEFAULT_DARK_NAVIGATION_COLOR
                : AppearanceSystemBarPolicy.DEFAULT_LIGHT_NAVIGATION_COLOR
        );
    }

    static AppearanceSystemBarPolicy.Scheme resolveInitialScheme(int nightModePreference, int configUiMode) {
        if (nightModePreference == AppCompatDelegate.MODE_NIGHT_YES) {
            return AppearanceSystemBarPolicy.Scheme.DARK;
        }
        if (nightModePreference == AppCompatDelegate.MODE_NIGHT_NO) {
            return AppearanceSystemBarPolicy.Scheme.LIGHT;
        }
        boolean systemNight = (configUiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
        return systemNight ? AppearanceSystemBarPolicy.Scheme.DARK : AppearanceSystemBarPolicy.Scheme.LIGHT;
    }

    @Override
    protected void handleOnDestroy() {
        destroyed = true;
        resetAppliedWindowBarCache();
        if (accessibilityManager != null && touchExplorationListener != null) {
            accessibilityManager.removeTouchExplorationStateChangeListener(touchExplorationListener);
        }
        if (observedDecorView != null) {
            ViewCompat.setOnApplyWindowInsetsListener(observedDecorView, null);
        }
        accessibilityManager = null;
        touchExplorationListener = null;
        observedDecorView = null;
        lastInteractionState = null;
        super.handleOnDestroy();
    }

    // These setters are deprecated only on API 35+, but remain necessary for Android 11 three-button contrast.
    @SuppressWarnings("deprecation")
    private InteractionState applyCurrentAppearance() {
        Activity activity = getActivity();
        if (activity == null || activity.getWindow() == null) return interactionState(null);
        return applyCurrentAppearance(ViewCompat.getRootWindowInsets(activity.getWindow().getDecorView()));
    }

    @SuppressWarnings("deprecation")
    private InteractionState applyCurrentAppearance(WindowInsetsCompat windowInsets) {
        Activity activity = getActivity();
        if (activity == null || activity.getWindow() == null) return interactionState(windowInsets);
        Window window = activity.getWindow();
        View decorView = window.getDecorView();

        InteractionState interactionState = interactionState(windowInsets);
        AppearanceSystemBarPolicy.NavigationMode navigationMode = interactionState.navigationMode;
        int resolvedNavColor = AppearanceSystemBarPolicy.navigationBarColor(navigationMode, navigationContrastColor);

        // Guard redundant window-flag writes: IME animations fire onApplyWindowInsets every frame,
        // so only rewrite system-bar properties when scheme, navigation mode, or bar color changed.
        boolean barStateChanged = !decorFitsConfigured
            || lastAppliedScheme != scheme
            || lastAppliedNavigationMode != navigationMode
            || lastAppliedNavigationColor != resolvedNavColor;
        if (!barStateChanged) {
            return interactionState;
        }

        if (!decorFitsConfigured) {
            WindowCompat.setDecorFitsSystemWindows(window, false);
            decorFitsConfigured = true;
        }
        boolean useDarkIcons = scheme == AppearanceSystemBarPolicy.Scheme.LIGHT;
        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, decorView);
        if (controller != null) {
            controller.setAppearanceLightStatusBars(useDarkIcons);
            controller.setAppearanceLightNavigationBars(useDarkIcons);
        }

        window.setStatusBarColor(Color.TRANSPARENT);
        window.setNavigationBarColor(resolvedNavColor);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.setStatusBarContrastEnforced(AppearanceSystemBarPolicy.requiresStatusBarContrast());
            window.setNavigationBarContrastEnforced(
                AppearanceSystemBarPolicy.requiresNavigationContrast(navigationMode)
            );
        }
        lastAppliedScheme = scheme;
        lastAppliedNavigationMode = navigationMode;
        lastAppliedNavigationColor = resolvedNavColor;
        return interactionState;
    }

    private void resetAppliedWindowBarCache() {
        decorFitsConfigured = false;
        lastAppliedScheme = null;
        lastAppliedNavigationMode = null;
        lastAppliedNavigationColor = Integer.MIN_VALUE;
    }

    private InteractionState currentInteractionState() {
        Activity activity = getActivity();
        if (activity == null || activity.getWindow() == null) return interactionState(null);
        View decorView = activity.getWindow().getDecorView();
        return interactionState(ViewCompat.getRootWindowInsets(decorView));
    }

    private InteractionState interactionState(WindowInsetsCompat windowInsets) {
        boolean touchExplorationEnabled = accessibilityManager != null && accessibilityManager.isTouchExplorationEnabled();
        float density = getContext().getResources().getDisplayMetrics().density;
        if (windowInsets == null) {
            return new InteractionState(
                AppearanceSystemBarPolicy.NavigationMode.UNKNOWN,
                0,
                0,
                density,
                touchExplorationEnabled
            );
        }
        Insets navigationBars = windowInsets.getInsets(WindowInsetsCompat.Type.navigationBars());
        Insets tappableElements = windowInsets.getInsets(WindowInsetsCompat.Type.tappableElement());
        Insets systemGestures = windowInsets.getInsets(WindowInsetsCompat.Type.systemGestures());
        return new InteractionState(
            AppearanceSystemBarPolicy.navigationMode(maximumInset(navigationBars), maximumInset(tappableElements)),
            systemGestures.left,
            systemGestures.right,
            density,
            touchExplorationEnabled
        );
    }

    private static int maximumInset(Insets insets) {
        return Math.max(Math.max(insets.left, insets.right), Math.max(insets.top, insets.bottom));
    }

    private void refreshAndNotifyInteractionState() {
        if (destroyed || getActivity() == null) return;
        InteractionState interactionState = applyCurrentAppearance();
        notifyInteractionStateIfChanged(interactionState);
    }

    private void notifyInteractionStateIfChanged(InteractionState interactionState) {
        if (interactionState.equals(lastInteractionState)) return;
        lastInteractionState = interactionState;
        notifyListeners(INTERACTION_STATE_CHANGED_EVENT, interactionStateJson(interactionState));
    }

    private void runOnUiThreadIfActive(Runnable action) {
        Activity activity = getActivity();
        if (destroyed || activity == null) return;
        activity.runOnUiThread(() -> {
            if (!destroyed && !activity.isDestroyed() && !activity.isFinishing()) action.run();
        });
    }

    private static JSObject interactionStateJson(InteractionState state) {
        JSObject result = new JSObject();
        putInteractionState(result, state);
        return result;
    }

    private static void putInteractionState(JSObject result, InteractionState state) {
        JSObject gestureInsets = new JSObject();
        gestureInsets.put(
            "left",
            AppearanceSystemBarPolicy.cssPixels(state.systemGestureInsetLeft, state.density)
        );
        gestureInsets.put(
            "right",
            AppearanceSystemBarPolicy.cssPixels(state.systemGestureInsetRight, state.density)
        );
        result.put("navigationMode", state.navigationMode.bridgeValue());
        result.put("systemGestureInsetsCssPx", gestureInsets);
        result.put("touchExplorationEnabled", state.touchExplorationEnabled);
    }

    private static final class InteractionState {
        final AppearanceSystemBarPolicy.NavigationMode navigationMode;
        final int systemGestureInsetLeft;
        final int systemGestureInsetRight;
        final float density;
        final boolean touchExplorationEnabled;

        InteractionState(
            AppearanceSystemBarPolicy.NavigationMode navigationMode,
            int systemGestureInsetLeft,
            int systemGestureInsetRight,
            float density,
            boolean touchExplorationEnabled
        ) {
            this.navigationMode = navigationMode;
            this.systemGestureInsetLeft = systemGestureInsetLeft;
            this.systemGestureInsetRight = systemGestureInsetRight;
            this.density = density;
            this.touchExplorationEnabled = touchExplorationEnabled;
        }

        @Override
        public boolean equals(Object other) {
            if (this == other) return true;
            if (!(other instanceof InteractionState)) return false;
            InteractionState state = (InteractionState) other;
            return navigationMode == state.navigationMode
                && systemGestureInsetLeft == state.systemGestureInsetLeft
                && systemGestureInsetRight == state.systemGestureInsetRight
                && Float.compare(density, state.density) == 0
                && touchExplorationEnabled == state.touchExplorationEnabled;
        }

        @Override
        public int hashCode() {
            int result = navigationMode.hashCode();
            result = 31 * result + systemGestureInsetLeft;
            result = 31 * result + systemGestureInsetRight;
            result = 31 * result + Float.hashCode(density);
            return 31 * result + Boolean.hashCode(touchExplorationEnabled);
        }
    }
}
