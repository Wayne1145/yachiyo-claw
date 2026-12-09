package io.github.yachiyoclaw;

import android.content.Intent;
import android.os.Bundle;
import android.view.View;
import android.webkit.WebView;
import com.getcapacitor.BridgeActivity;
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
import io.github.yachiyoclaw.artifact.YachiyoArtifactPlugin;
import io.github.yachiyoclaw.auth.YachiyoChatGptOAuthPlugin;
import io.github.yachiyoclaw.diagnostics.Diagnostics;
import io.github.yachiyoclaw.diagnostics.YachiyoDiagnosticsPlugin;
import io.github.yachiyoclaw.glass.YachiyoLiquidGlassPlugin;
import io.github.yachiyoclaw.liveisland.YachiyoLiveIslandPlugin;
import io.github.yachiyoclaw.rustcore.YachiyoRustCorePlugin;

public class MainActivity extends BridgeActivity {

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
        configureWebViewScrollPhysics();
        handleNavigationIntent(getIntent());
    }

    private void configureWebViewScrollPhysics() {
        if (getBridge() == null) return;
        WebView webView = getBridge().getWebView();
        if (webView == null) return;
        webView.setOverScrollMode(View.OVER_SCROLL_NEVER);
        webView.setVerticalFadingEdgeEnabled(false);
        webView.setHorizontalFadingEdgeEnabled(false);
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

    // Notification taps carry openDownloads or liveIslandId/liveIslandSessionId;
    // the webview picks them up via consumePendingRoute / consumePendingTapTarget.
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
}
