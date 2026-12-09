package io.github.yachiyoclaw;

import android.content.Intent;
import android.content.res.Configuration;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.View;
import android.view.ViewGroup;
import android.view.ViewParent;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebView;
import androidx.appcompat.app.AppCompatDelegate;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.WebViewListener;
import io.github.yachiyoclaw.agent.YachiyoAgentPlugin;
import io.github.yachiyoclaw.agent.YachiyoDeviceAccessPlugin;
import io.github.yachiyoclaw.security.YachiyoSecureStoragePlugin;
import io.github.yachiyoclaw.security.YachiyoNavigationGuardPlugin;
import io.github.yachiyoclaw.media.YachiyoVoicePlugin;
import io.github.yachiyoclaw.media.YachiyoRealtimePlugin;
import io.github.yachiyoclaw.media.YachiyoUsagePlugin;
import io.github.yachiyoclaw.scheduler.YachiyoSchedulerPlugin;
import io.github.yachiyoclaw.memory.YachiyoMemoryPlugin;
import io.github.yachiyoclaw.update.YachiyoUpdatePlugin;
import io.github.yachiyoclaw.model.YachiyoModelManagerPlugin;
import io.github.yachiyoclaw.sandbox.YachiyoSandboxPlugin;
import io.github.yachiyoclaw.workspace.YachiyoWorkspacePlugin;
import io.github.yachiyoclaw.download.YachiyoDownloadSettingsPlugin;
import io.github.yachiyoclaw.plugin.YachiyoPluginNetworkPlugin;
import io.github.yachiyoclaw.appearance.YachiyoAppearancePlugin;
import io.github.yachiyoclaw.appearance.YachiyoThemePreference;
import io.github.yachiyoclaw.artifact.YachiyoArtifactPlugin;
import io.github.yachiyoclaw.auth.YachiyoChatGptOAuthPlugin;
import io.github.yachiyoclaw.diagnostics.Diagnostics;
import io.github.yachiyoclaw.diagnostics.YachiyoDiagnosticsPlugin;
import io.github.yachiyoclaw.glass.YachiyoLiquidGlassPlugin;
import io.github.yachiyoclaw.liveisland.YachiyoLiveIslandPlugin;
import io.github.yachiyoclaw.rustcore.YachiyoRustCorePlugin;
import org.json.JSONObject;

public class MainActivity extends BridgeActivity {
    public static final String EXTRA_SCHEDULE_ID = "yachiyo_schedule_id";
    private static final String EXTRA_SCHEDULE_ID_FALLBACK = "scheduleId";
    private static final String STATE_PENDING_HASH_ROUTE = "yachiyo_pending_hash_route";
    private static final int LIGHT_SURFACE_BG = Color.rgb(0xF8, 0xFA, 0xFC);
    private static final int DARK_SURFACE_BG = Color.rgb(0x18, 0x1D, 0x24);
    private static final long RENDER_RECOVERY_WINDOW_MS = 15_000L;
    private static final int MAX_CONSECUTIVE_RENDER_RECOVERIES = 3;

    private static volatile String pendingRecoveryHashRoute;
    private static long lastRenderRecoveryElapsedMs;
    private static int consecutiveRenderRecoveries;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private WebViewListener webViewRecoveryListener;
    private volatile String lastLoadedUrl;
    private volatile String pendingHashRoute;
    private volatile boolean webViewPageLoaded;
    private boolean renderProcessRecoveryScheduled;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        YachiyoApplication.ensureUnlockedInitialization(this);
        registerPlugin(YachiyoNavigationGuardPlugin.class);
        registerPlugin(YachiyoSecureStoragePlugin.class);
        registerPlugin(YachiyoChatGptOAuthPlugin.class);
        registerPlugin(YachiyoAgentPlugin.class);
        registerPlugin(YachiyoDeviceAccessPlugin.class);
        registerPlugin(YachiyoVoicePlugin.class);
        registerPlugin(YachiyoRealtimePlugin.class);
        registerPlugin(YachiyoUsagePlugin.class);
        registerPlugin(YachiyoSchedulerPlugin.class);
        registerPlugin(YachiyoMemoryPlugin.class);
        registerPlugin(YachiyoUpdatePlugin.class);
        registerPlugin(YachiyoModelManagerPlugin.class);
        registerPlugin(YachiyoSandboxPlugin.class);
        registerPlugin(YachiyoWorkspacePlugin.class);
        registerPlugin(YachiyoDownloadSettingsPlugin.class);
        registerPlugin(YachiyoPluginNetworkPlugin.class);
        registerPlugin(YachiyoAppearancePlugin.class);
        registerPlugin(YachiyoArtifactPlugin.class);
        registerPlugin(YachiyoDiagnosticsPlugin.class);
        registerPlugin(YachiyoRustCorePlugin.class);
        registerPlugin(YachiyoLiquidGlassPlugin.class);
        registerPlugin(YachiyoLiveIslandPlugin.class);
        super.onCreate(savedInstanceState);
        restorePendingHashRoute(savedInstanceState);
        registerWebViewRecoveryListener();
        configureWebViewScrollPhysics();
        handleNavigationIntent(getIntent());
    }

    private void restorePendingHashRoute(Bundle savedInstanceState) {
        String recovered = pendingRecoveryHashRoute;
        pendingRecoveryHashRoute = null;
        if (recovered == null && savedInstanceState != null) {
            recovered = savedInstanceState.getString(STATE_PENDING_HASH_ROUTE);
        }
        if (recovered != null && !recovered.isEmpty()) {
            pendingHashRoute = recovered;
        }
    }

    private void registerWebViewRecoveryListener() {
        if (getBridge() == null) return;
        webViewRecoveryListener = new WebViewListener() {
            @Override
            public void onPageStarted(WebView webView) {
                webViewPageLoaded = false;
                if (webView != null) {
                    String currentUrl = webView.getUrl();
                    if (currentUrl != null && !currentUrl.isEmpty()) {
                        lastLoadedUrl = currentUrl;
                    }
                }
            }

            @Override
            public void onPageLoaded(WebView webView) {
                webViewPageLoaded = true;
                if (webView != null) {
                    String currentUrl = webView.getUrl();
                    if (currentUrl != null && !currentUrl.isEmpty()) {
                        lastLoadedUrl = currentUrl;
                    }
                    applyPendingHashRouteIfReady(webView);
                }
            }

            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                return handleRenderProcessGone(view, detail);
            }
        };
        getBridge().addWebViewListener(webViewRecoveryListener);
    }

    private boolean handleRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
        if (renderProcessRecoveryScheduled) {
            return true;
        }
        boolean didCrash = detail != null && detail.didCrash();
        Diagnostics.record(
            this,
            didCrash ? "webview_render_process_crashed" : "webview_render_process_killed",
            "warn"
        );
        if (!recordRenderRecoveryAttempt(SystemClock.elapsedRealtime())) {
            Diagnostics.record(this, "webview_render_process_recovery_exhausted", "error");
            return false;
        }
        renderProcessRecoveryScheduled = true;
        webViewPageLoaded = false;

        String localOrigin = getBridge() != null ? getBridge().getLocalUrl() : null;
        String currentUrl = view != null ? view.getUrl() : null;
        String recoveredRoute = extractLocalHashRoute(currentUrl, localOrigin);
        if (recoveredRoute == null) {
            recoveredRoute = extractLocalHashRoute(lastLoadedUrl, localOrigin);
        }
        if (recoveredRoute != null) {
            pendingHashRoute = recoveredRoute;
            pendingRecoveryHashRoute = recoveredRoute;
        }

        if (view != null) {
            ViewParent parent = view.getParent();
            if (parent instanceof ViewGroup group) {
                group.removeView(view);
            }
            view.removeAllViews();
            view.destroy();
        }

        mainHandler.post(() -> {
            if (!isFinishing() && !isDestroyed()) {
                recreate();
            }
        });
        return true;
    }

    static synchronized boolean recordRenderRecoveryAttempt(long nowElapsedMs) {
        if (lastRenderRecoveryElapsedMs == 0L || nowElapsedMs - lastRenderRecoveryElapsedMs > RENDER_RECOVERY_WINDOW_MS) {
            consecutiveRenderRecoveries = 0;
        }
        lastRenderRecoveryElapsedMs = nowElapsedMs;
        consecutiveRenderRecoveries += 1;
        return consecutiveRenderRecoveries <= MAX_CONSECUTIVE_RENDER_RECOVERIES;
    }

    static synchronized void resetRenderRecoveryStateForTest() {
        lastRenderRecoveryElapsedMs = 0L;
        consecutiveRenderRecoveries = 0;
    }

    static String extractLocalHashRoute(String url, String localOrigin) {
        if (url == null || url.isEmpty()) return null;
        String expectedPrefix = (localOrigin != null && !localOrigin.isEmpty()) ? localOrigin : "https://localhost";
        if (!url.startsWith(expectedPrefix)) return null;
        int hashIndex = url.indexOf('#');
        if (hashIndex < 0 || hashIndex + 1 >= url.length()) return null;
        String fragment = url.substring(hashIndex + 1).trim();
        if (!fragment.startsWith("/") || "/".equals(fragment) || fragment.length() > 1024) {
            return null;
        }
        return fragment;
    }

    static String buildScheduleTaskRoute(String scheduleId) {
        if (scheduleId == null) return null;
        String trimmed = scheduleId.trim();
        if (trimmed.isEmpty()) return null;
        return "/tasks?id=" + Uri.encode(trimmed);
    }

    private void configureWebViewScrollPhysics() {
        if (getBridge() == null) return;
        WebView webView = getBridge().getWebView();
        if (webView == null) return;
        webView.setOverScrollMode(View.OVER_SCROLL_NEVER);
        webView.setVerticalFadingEdgeEnabled(false);
        webView.setHorizontalFadingEdgeEnabled(false);
        webView.setBackgroundColor(isInitialNightMode() ? DARK_SURFACE_BG : LIGHT_SURFACE_BG);
    }

    private boolean isInitialNightMode() {
        int preferred = YachiyoThemePreference.readNightMode(this);
        if (preferred == AppCompatDelegate.MODE_NIGHT_YES) return true;
        if (preferred == AppCompatDelegate.MODE_NIGHT_NO) return false;
        int uiMode = getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK;
        return uiMode == Configuration.UI_MODE_NIGHT_YES;
    }

    @Override
    public void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        if (pendingHashRoute != null && !pendingHashRoute.isEmpty()) {
            outState.putString(STATE_PENDING_HASH_ROUTE, pendingHashRoute);
        }
    }

    @Override
    public void onDestroy() {
        if (getBridge() != null && webViewRecoveryListener != null) {
            getBridge().removeWebViewListener(webViewRecoveryListener);
        }
        webViewRecoveryListener = null;
        mainHandler.removeCallbacksAndMessages(null);
        super.onDestroy();
    }

    @Override public void onStart() {
        super.onStart();
        Diagnostics.record(this, "activity_start", "info");
    }

    @Override public void onStop() {
        super.onStop();
        Diagnostics.record(this, "activity_stop", "info");
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleNavigationIntent(intent);
    }

    // Notification taps carry openDownloads, yachiyo_schedule_id, or liveIslandId/liveIslandSessionId;
    // the webview picks them up via consumePendingRoute / hash navigation / consumePendingTapTarget.
    private void handleNavigationIntent(Intent intent) {
        if (intent == null) return;
        boolean openDownloads = intent.getBooleanExtra("openDownloads", false);
        boolean openUpdate = intent.getBooleanExtra("openUpdate", false);
        if (openDownloads || openUpdate) {
            intent.removeExtra("openDownloads");
            intent.removeExtra("openUpdate");
            String route = openUpdate ? "downloads?openUpdate=true" : "downloads";
            YachiyoDownloadSettingsPlugin.setPendingRoute(this, route);
            if (bridge != null && bridge.getPlugin("YachiyoDownloads") != null
                && bridge.getPlugin("YachiyoDownloads").getInstance() instanceof YachiyoDownloadSettingsPlugin downloads) {
                downloads.emitPendingRoute(route);
            }
        }
        String scheduleId = intent.getStringExtra(EXTRA_SCHEDULE_ID);
        if (scheduleId == null || scheduleId.trim().isEmpty()) {
            scheduleId = intent.getStringExtra(EXTRA_SCHEDULE_ID_FALLBACK);
        }
        if (scheduleId != null && !scheduleId.trim().isEmpty()) {
            intent.removeExtra(EXTRA_SCHEDULE_ID);
            intent.removeExtra(EXTRA_SCHEDULE_ID_FALLBACK);
            String taskRoute = buildScheduleTaskRoute(scheduleId);
            if (taskRoute != null) {
                pendingHashRoute = taskRoute;
                if (webViewPageLoaded && getBridge() != null && getBridge().getWebView() != null) {
                    applyPendingHashRouteIfReady(getBridge().getWebView());
                }
            }
        }
        String liveIslandId = intent.getStringExtra(YachiyoLiveIslandPlugin.EXTRA_LIVE_ISLAND_ID);
        String liveIslandScene = intent.getStringExtra(YachiyoLiveIslandPlugin.EXTRA_LIVE_ISLAND_SCENE);
        String liveIslandSessionId = intent.getStringExtra(YachiyoLiveIslandPlugin.EXTRA_LIVE_ISLAND_SESSION_ID);
        if ((liveIslandId != null && !liveIslandId.isEmpty())
            || (liveIslandSessionId != null && !liveIslandSessionId.isEmpty())) {
            intent.removeExtra(YachiyoLiveIslandPlugin.EXTRA_LIVE_ISLAND_ID);
            intent.removeExtra(YachiyoLiveIslandPlugin.EXTRA_LIVE_ISLAND_SCENE);
            intent.removeExtra(YachiyoLiveIslandPlugin.EXTRA_LIVE_ISLAND_SESSION_ID);
            String safeId = liveIslandId == null ? "" : liveIslandId;
            String safeScene = liveIslandScene == null ? "" : liveIslandScene;
            String safeSessionId = liveIslandSessionId == null ? "" : liveIslandSessionId;
            if (safeSessionId.isEmpty() && safeId.startsWith("chat:") && safeId.length() > 5) {
                safeSessionId = safeId.substring(5);
            }
            YachiyoLiveIslandPlugin.setPendingTapTarget(this, safeId, safeScene, safeSessionId);
            if (bridge != null && bridge.getPlugin("YachiyoLiveIsland") != null
                && bridge.getPlugin("YachiyoLiveIsland").getInstance() instanceof YachiyoLiveIslandPlugin liveIsland) {
                liveIsland.emitTapTarget(safeId, safeScene, safeSessionId);
            }
        }
    }

    private void applyPendingHashRouteIfReady(WebView webView) {
        String route = pendingHashRoute;
        if (webView == null || route == null || route.isEmpty()) return;
        pendingHashRoute = null;
        String normalized = route.startsWith("/") ? route : "/" + route;
        String script = "window.location.hash = " + JSONObject.quote("#" + normalized) + ";";
        webView.post(() -> {
            if (!isFinishing() && !isDestroyed()) {
                webView.evaluateJavascript(script, null);
            }
        });
    }
}
