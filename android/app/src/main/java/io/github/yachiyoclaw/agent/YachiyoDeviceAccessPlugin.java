package io.github.yachiyoclaw.agent;

import android.Manifest;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ComponentCallbacks;
import android.content.Context;
import android.content.BroadcastReceiver;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.res.Configuration;
import android.content.pm.ActivityInfo;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Insets;
import android.graphics.Paint;
import android.graphics.PixelFormat;
import android.graphics.Rect;
import android.graphics.RectF;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Environment;
import android.os.Handler;
import android.os.IBinder;
import android.os.LocaleList;
import android.os.Looper;
import android.os.ParcelFileDescriptor;
import android.os.PowerManager;
import android.os.Build;
import android.provider.Settings;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewConfiguration;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.view.animation.DecelerateInterpolator;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import io.github.yachiyoclaw.NativeCallValues;
import java.io.ByteArrayOutputStream;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.Callable;
import java.util.concurrent.CancellationException;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Future;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;
import moe.shizuku.server.IRemoteProcess;
import moe.shizuku.server.IShizukuService;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import rikka.shizuku.Shizuku;

@CapacitorPlugin(name = "YachiyoDeviceAccess")
public class YachiyoDeviceAccessPlugin extends Plugin {

    private static final Locale[] APP_LABEL_LOCALES = new Locale[] {
        Locale.SIMPLIFIED_CHINESE,
        Locale.TRADITIONAL_CHINESE,
        Locale.ENGLISH,
    };

    private static final int SHIZUKU_REQUEST_CODE = 8_000;
    private static final int MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
    private static final int MAX_CANCELLED_SHIZUKU_IDS = 256;
    private static final int MAX_DEVICE_ACCESS_THREADS = 16;
    private static final int MAX_DEVICE_ACCESS_QUEUE = 64;
    private static final AtomicInteger WORKER_SEQUENCE = new AtomicInteger(1);
    private final ExecutorService executor = createBoundedExecutor();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private Shizuku.OnRequestPermissionResultListener permissionListener;
    private Shizuku.OnBinderDeadListener binderDeadListener;
    private WindowManager windowManager;
    private View edgeGlowView;
    private LinearLayout capsuleRoot;
    private LinearLayout sideStopPill;
    private WindowManager.LayoutParams sideStopPillParams;
    private ComponentCallbacks overlayConfigCallbacks;
    private TextView streamText;
    private LinearLayout approvalRoot;
    private PluginCall pendingApprovalCall;
    private String pendingSkillApprovalDigest;
    private BroadcastReceiver packageChangeReceiver;
    private BroadcastReceiver deviceControlStopReceiver;
    private DeviceControlIslandBridge deviceControlIslandBridge;
    private final ConcurrentHashMap<String, IRemoteProcess> activeShizukuProcesses = new ConcurrentHashMap<>();
    private final ShizukuCommandPolicy.BoundedCancellationSet cancelledShizukuExecutions =
        new ShizukuCommandPolicy.BoundedCancellationSet(MAX_CANCELLED_SHIZUKU_IDS);

    private static ExecutorService createBoundedExecutor() {
        ThreadPoolExecutor pool = new ThreadPoolExecutor(
            MAX_DEVICE_ACCESS_THREADS,
            MAX_DEVICE_ACCESS_THREADS,
            30L,
            TimeUnit.SECONDS,
            new LinkedBlockingQueue<>(MAX_DEVICE_ACCESS_QUEUE),
            runnable -> {
                Thread thread = new Thread(runnable, "yachiyo-device-access-" + WORKER_SEQUENCE.getAndIncrement());
                thread.setDaemon(true);
                return thread;
            }
        );
        pool.allowCoreThreadTimeOut(true);
        return pool;
    }

    @Override
    public void load() {
        super.load();
        binderDeadListener = () -> {
            for (IRemoteProcess process : activeShizukuProcesses.values()) {
                destroyProcessQuietly(process);
            }
            activeShizukuProcesses.clear();
            JSObject event = new JSObject();
            event.put("shizukuRunning", false);
            event.put("shizukuGranted", false);
            event.put("observedAt", System.currentTimeMillis());
            notifyListeners("shizukuStateChanged", event, false);
        };
        try {
            Shizuku.addBinderDeadListener(binderDeadListener);
        } catch (Throwable ignored) {
            binderDeadListener = null;
        }
        packageChangeReceiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                JSObject event = new JSObject();
                event.put("action", intent.getAction() == null ? "" : intent.getAction());
                event.put("packageName", intent.getData() == null ? "" : intent.getData().getSchemeSpecificPart());
                event.put("observedAt", System.currentTimeMillis());
                // Retain the invalidation until the renderer installs its lazy listener.
                notifyListeners("launchableAppsChanged", event, true);
            }
        };
        IntentFilter filter = new IntentFilter();
        filter.addAction(Intent.ACTION_PACKAGE_ADDED);
        filter.addAction(Intent.ACTION_PACKAGE_REMOVED);
        filter.addAction(Intent.ACTION_PACKAGE_REPLACED);
        filter.addAction(Intent.ACTION_PACKAGE_CHANGED);
        filter.addDataScheme("package");
        try {
            if (Build.VERSION.SDK_INT >= 33) {
                getContext().registerReceiver(packageChangeReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
            } else {
                getContext().registerReceiver(packageChangeReceiver, filter);
            }
        } catch (RuntimeException ignored) {
            packageChangeReceiver = null;
        }
    }

    @PluginMethod
    public void getPermissionStatus(PluginCall call) {
        JSObject result = new JSObject();
        result.put("overlay", Settings.canDrawOverlays(getContext()));
        PowerManager powerManager = (PowerManager) getContext().getSystemService(Context.POWER_SERVICE);
        result.put(
            "batteryOptimizationIgnored",
            powerManager != null && powerManager.isIgnoringBatteryOptimizations(getContext().getPackageName())
        );
        result.put(
            "notificationsGranted",
            Build.VERSION.SDK_INT < 33 ||
                getContext().checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        );
        result.put("autoStartSettingsAvailable", YachiyoBackgroundSettings.hasOemAutoStartPage(getContext()));
        result.put("deviceManufacturer", Build.MANUFACTURER == null ? "" : Build.MANUFACTURER);
        result.put("allFiles", Environment.isExternalStorageManager());
        result.put("accessibility", isAccessibilityEnabled());
        result.put("shizukuInstalled", isPackageInstalled("moe.shizuku.privileged.api"));
        result.put("shizukuRunning", isShizukuRunning());
        result.put("shizukuGranted", hasShizukuPermission());
        call.resolve(result);
    }

    @PluginMethod
    public void openPermissionSettings(PluginCall call) {
        String target = call.getString("target", "");
        Intent intent;
        Intent fallbackIntent = null;
        try {
            switch (target) {
                case "overlay":
                    intent = new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, packageUri());
                    break;
                case "battery":
                    YachiyoBackgroundSettings.openBatteryOptimization(getContext());
                    call.resolve();
                    return;
                case "notifications":
                    YachiyoBackgroundSettings.openNotifications(getContext());
                    call.resolve();
                    return;
                case "autostart":
                    YachiyoBackgroundSettings.openAutoStart(getContext());
                    call.resolve();
                    return;
                case "storage":
                    intent = new Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION, packageUri());
                    fallbackIntent = new Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION);
                    break;
                case "accessibility":
                    intent = new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS);
                    break;
                case "shizuku":
                    intent = getContext().getPackageManager().getLaunchIntentForPackage("moe.shizuku.privileged.api");
                    if (intent == null) {
                        intent = new Intent(Intent.ACTION_VIEW, Uri.parse("https://github.com/RikkaApps/Shizuku/releases"));
                    }
                    break;
                default:
                    call.reject("unknown_permission_target");
                    return;
            }
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startSettingsActivitySafely(intent, fallbackIntent);
            call.resolve();
        } catch (ActivityNotFoundException | SecurityException error) {
            call.reject("permission_settings_unavailable", error);
        } catch (RuntimeException error) {
            call.reject("permission_settings_unavailable", error);
        }
    }

    private void startSettingsActivitySafely(Intent primary, Intent fallback) {
        try {
            getContext().startActivity(primary);
        } catch (ActivityNotFoundException | SecurityException primaryError) {
            if (fallback == null) {
                throw primaryError;
            }
            fallback.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(fallback);
        }
    }

    @PluginMethod
    public void requestShizukuPermission(PluginCall call) {
        if (!isShizukuRunning()) {
            call.reject("shizuku_not_running");
            return;
        }
        if (hasShizukuPermission()) {
            JSObject result = new JSObject();
            result.put("granted", true);
            call.resolve(result);
            return;
        }
        if (permissionListener != null) {
            try {
                Shizuku.removeRequestPermissionResultListener(permissionListener);
            } catch (Throwable ignored) {}
            permissionListener = null;
        }
        final Shizuku.OnRequestPermissionResultListener[] holder = new Shizuku.OnRequestPermissionResultListener[1];
        holder[0] = (requestCode, grantResult) -> {
            if (requestCode != SHIZUKU_REQUEST_CODE) return;
            JSObject result = new JSObject();
            result.put("granted", grantResult == PackageManager.PERMISSION_GRANTED);
            call.resolve(result);
            try {
                Shizuku.removeRequestPermissionResultListener(holder[0]);
            } catch (Throwable ignored) {}
            if (permissionListener == holder[0]) {
                permissionListener = null;
            }
        };
        permissionListener = holder[0];
        Shizuku.addRequestPermissionResultListener(permissionListener);
        Shizuku.requestPermission(SHIZUKU_REQUEST_CODE);
    }

    @PluginMethod
    public void execShizuku(PluginCall call) {
        String command = call.getString("command", "");
        int timeout = Math.max(1_000, Math.min(call.getInt("timeout", 120_000), 120_000));
        final ShizukuCommandPolicy.Resolution resolution;
        try {
            resolution = ShizukuCommandPolicy.resolve(command);
        } catch (IllegalArgumentException error) {
            call.reject("invalid_command");
            return;
        }
        final String executionId;
        try {
            executionId = ShizukuCommandPolicy.resolveExecutionId(call.getString("executionId", ""));
        } catch (IllegalArgumentException error) {
            call.reject("invalid_shizuku_execution_id");
            return;
        }
        if (!resolution.allowlisted) {
            String approvalNonce = call.getString("approvalNonce", "");
            if (!SkillScriptApprovalStore.consume(approvalNonce, resolution.bindingDigest)) {
                call.reject("shizuku_native_approval_required");
                return;
            }
        }
        executor.submit(() -> {
            try {
                if (cancelledShizukuExecutions.contains(executionId)) {
                    throw new InterruptedException("shizuku_execution_cancelled");
                }
                call.resolve(executeShizukuProcess(resolution.argv, null, null, timeout, executionId));
            } catch (Exception error) {
                call.reject("shizuku_execution_failed", error);
            } finally {
                activeShizukuProcesses.remove(executionId);
                cancelledShizukuExecutions.remove(executionId);
            }
        });
    }

    @PluginMethod
    public void cancelShizukuExecution(PluginCall call) {
        String executionId = call.getString("executionId", "").trim();
        int killedCount = 0;
        if (!executionId.isEmpty()) {
            if (!ShizukuCommandPolicy.isValidExecutionId(executionId)) {
                call.reject("invalid_shizuku_execution_id");
                return;
            }
            cancelledShizukuExecutions.add(executionId);
            IRemoteProcess process = activeShizukuProcesses.get(executionId);
            if (process != null) {
                try {
                    process.destroy();
                    killedCount = 1;
                } catch (Exception ignored) {}
                activeShizukuProcesses.remove(executionId, process);
            }
        } else {
            for (String activeId : new ArrayList<>(activeShizukuProcesses.keySet())) {
                cancelledShizukuExecutions.add(activeId);
                IRemoteProcess process = activeShizukuProcesses.remove(activeId);
                if (process != null) {
                    try {
                        process.destroy();
                        killedCount++;
                    } catch (Exception ignored) {}
                }
            }
        }
        JSObject result = new JSObject();
        result.put("killed", killedCount > 0);
        result.put("killedCount", killedCount);
        call.resolve(result);
    }

    @PluginMethod
    public void execShizukuSkillScript(PluginCall call) {
        executor.submit(() -> {
            try {
                SkillScriptRequest request = SkillScriptRequest.from(call);
                if (!request.backend.equals("shizuku")) throw new SecurityException("skill_script_backend_mismatch");
                String approvalNonce = call.getString("approvalNonce", "");
                if (!SkillScriptApprovalStore.consume(approvalNonce, request.bindingDigest())) {
                    throw new SecurityException("skill_script_native_approval_required");
                }
                if (cancelledShizukuExecutions.contains(request.executionId)) throw new InterruptedException("skill_script_cancelled");
                String directory = "/data/local/tmp/yachiyo-skills/" + getContext().getPackageName() + "/" + request.skillName;
                String scriptPath = directory + "/" + request.scriptSha256 + ".script";
                String stageCommand =
                    "umask 077; mkdir -p " + SkillScriptRequest.shellQuote(directory) +
                    " && cat > " + SkillScriptRequest.shellQuote(scriptPath) +
                    " && chmod 700 " + SkillScriptRequest.shellQuote(scriptPath);
                JSObject staged = executeShizukuProcess(
                    new String[] { "/system/bin/sh", "-c", stageCommand },
                    null,
                    request.script,
                    Math.min(request.timeoutMs, 30_000),
                    request.executionId
                );
                if (staged.getInteger("exitCode", 1) != 0) {
                    call.resolve(staged);
                    return;
                }
                if (cancelledShizukuExecutions.contains(request.executionId)) throw new InterruptedException("skill_script_cancelled");
                String[] command = new String[request.args.size() + 2];
                command[0] = request.executable();
                command[1] = scriptPath;
                for (int index = 0; index < request.args.size(); index++) command[index + 2] = request.args.get(index);
                String workingDirectory = request.workingDirectoryMode.equals("workspace") ? request.workspaceDirectory : directory;
                call.resolve(executeShizukuProcess(command, workingDirectory, null, request.timeoutMs, request.executionId));
            } catch (Exception error) {
                call.reject("shizuku_skill_script_failed", error);
            } finally {
                String executionId = call.getString("executionId", "");
                activeShizukuProcesses.remove(executionId);
                cancelledShizukuExecutions.remove(executionId);
            }
        });
    }

    @PluginMethod
    public void requestSkillScriptAuthorization(PluginCall call) {
        if (!Settings.canDrawOverlays(getContext())) {
            call.reject("overlay_permission_required");
            return;
        }
        final SkillScriptRequest request;
        try {
            request = SkillScriptRequest.from(call);
        } catch (Exception error) {
            call.reject("invalid_skill_script_authorization", error);
            return;
        }
        Activity activity = getActivity();
        if (activity == null || activity.isFinishing() || activity.isDestroyed()) {
            call.reject("activity_unavailable");
            return;
        }
        activity.runOnUiThread(() -> {
            if (pendingApprovalCall != null) {
                call.reject("approval_already_pending");
                return;
            }
            try {
                pendingApprovalCall = call;
                pendingSkillApprovalDigest = request.bindingDigest();
                String signature = request.signatureVerified ? "signed package" : "UNSIGNED PACKAGE";
                showApprovalInternal(
                    "Run unrestricted privileged Skill script?",
                    request.skillName + "/" + request.entrypointName + " (" + request.runtime + ", " + request.backend + ", " + signature + ")\n" +
                        "No network, device, or filesystem isolation is enforced. Arguments: " + request.args.size(),
                    true,
                    false
                );
            } catch (Exception error) {
                pendingApprovalCall = null;
                pendingSkillApprovalDigest = null;
                call.reject("skill_script_authorization_failed", error);
            }
        });
    }

    @PluginMethod
    public void cancelShizukuScript(PluginCall call) {
        String executionId = call.getString("executionId", "").trim();
        if (!executionId.matches("^[A-Za-z0-9._-]{8,128}$")) {
            call.reject("invalid_skill_execution_id");
            return;
        }
        cancelledShizukuExecutions.add(executionId);
        IRemoteProcess process = activeShizukuProcesses.get(executionId);
        boolean killed = false;
        if (process != null) {
            try {
                process.destroy();
                killed = true;
            } catch (Exception ignored) {}
            activeShizukuProcesses.remove(executionId, process);
        }
        JSObject result = new JSObject();
        result.put("killed", killed);
        call.resolve(result);
    }

    /**
     * Enumerate launcher activities locally. This is deliberately independent
     * from AccessibilityService so an app can be resolved before the service
     * navigates anywhere (and without sending a HOME/search loop to a model).
     */
    @PluginMethod
    public void listLaunchableApps(PluginCall call) {
        try {
            List<LaunchableAppRecord> records = queryLaunchableApps();
            long observedAt = System.currentTimeMillis();
            JSONArray apps = new JSONArray();
            for (LaunchableAppRecord record : records) apps.put(record.toJson(observedAt));
            JSObject result = new JSObject();
            result.put("apps", apps);
            result.put("count", records.size());
            result.put("observedAt", System.currentTimeMillis());
            call.resolve(result);
        } catch (RuntimeException error) {
            call.reject("launchable_apps_unavailable");
        }
    }

    /** Read the stable launcher/display fields needed to validate an icon cache. */
    @PluginMethod
    public void getLauncherContext(PluginCall call) {
        try {
            PackageManager packageManager = getContext().getPackageManager();
            Intent homeIntent = new Intent(Intent.ACTION_MAIN);
            homeIntent.addCategory(Intent.CATEGORY_HOME);
            ResolveInfo home = packageManager.resolveActivity(homeIntent, PackageManager.MATCH_DEFAULT_ONLY);
            if (home == null || home.activityInfo == null || !isValidPackageName(home.activityInfo.packageName)) {
                call.reject("launcher_context_unavailable");
                return;
            }
            String launcherPackage = home.activityInfo.packageName;
            long launcherVersionCode = Build.VERSION.SDK_INT >= 28
                ? packageManager.getPackageInfo(launcherPackage, 0).getLongVersionCode()
                : packageManager.getPackageInfo(launcherPackage, 0).versionCode;
            android.util.DisplayMetrics metrics = getContext().getResources().getDisplayMetrics();
            int displayId = 0;
            if (getActivity() != null && getActivity().getDisplay() != null) {
                displayId = getActivity().getDisplay().getDisplayId();
            }
            String orientation = getContext().getResources().getConfiguration().orientation == Configuration.ORIENTATION_LANDSCAPE
                ? "landscape"
                : "portrait";
            JSObject result = new JSObject();
            result.put("launcherPackage", launcherPackage);
            result.put("launcherVersionCode", launcherVersionCode);
            result.put("displayId", displayId);
            result.put("orientation", orientation);
            result.put("density", metrics.density);
            result.put("densityDpi", metrics.densityDpi);
            result.put("widthPixels", metrics.widthPixels);
            result.put("heightPixels", metrics.heightPixels);
            call.resolve(result);
        } catch (PackageManager.NameNotFoundException | RuntimeException error) {
            call.reject("launcher_context_unavailable");
        }
    }

    /**
     * Resolve a user-facing app name/package using only local PackageManager
     * metadata. The caller receives ranked candidates so ambiguous labels can
     * be confirmed without any model exploration.
     */
    @PluginMethod
    public void resolveLaunchableApp(PluginCall call) {
        String query = call.getString("query", "");
        if (query == null || query.trim().isEmpty() || query.length() > 256) {
            call.reject("invalid_app_query");
            return;
        }
        String expected = normalizeAppQuery(query);
        List<ScoredLaunchableApp> matches = new ArrayList<>();
        for (LaunchableAppRecord record : queryLaunchableApps()) {
            int score = appMatchScore(record, expected);
            if (score > 0) matches.add(new ScoredLaunchableApp(record, score));
        }
        Collections.sort(matches, (left, right) -> {
            int score = Integer.compare(right.score, left.score);
            return score != 0 ? score : left.record.label.compareToIgnoreCase(right.record.label);
        });

        JSONArray candidates = new JSONArray();
        int limit = Math.min(matches.size(), 32);
        long observedAt = System.currentTimeMillis();
        for (int index = 0; index < limit; index++) candidates.put(matches.get(index).record.toJson(observedAt));
        JSObject result = new JSObject();
        result.put("query", query.trim());
        result.put("matches", candidates);
        result.put("ambiguous", matches.size() > 1 && matches.get(0).score == matches.get(1).score);
        if (matches.size() == 1 || (matches.size() > 0 && matches.get(0).score > matches.get(1).score)) {
            result.put("selected", matches.get(0).record.toJson(observedAt));
        }
        call.resolve(result);
    }

    /** Direct PackageManager launch used by the local app index. */
    @PluginMethod
    public void launchApp(PluginCall call) {
        if (!consumeBoundApprovalIfRequired(call)) return;
        launchPackage(call, call.getString("packageName", ""), call.getString("activityName", ""));
    }

    @PluginMethod
    public void accessibilityAction(PluginCall call) {
        String action = call.getString("action", "");
        if (!consumeBoundApprovalIfRequired(call)) return;

        // PackageManager launching does not require an active accessibility
        // service. Keep this old action usable during permission setup.
        if ("launch".equals(action)) {
            launchPackage(call, call.getString("packageName", ""), call.getString("activityName", ""));
            return;
        }

        YachiyoAccessibilityService service = YachiyoAccessibilityService.getInstance();
        if (service == null) {
            call.reject("accessibility_not_running");
            return;
        }
        JSObject result = new JSObject();
        switch (action) {
            case "observe":
                String legacy = service.observe();
                result.put("success", true);
                // Keep the compatibility XML path bounded as well; semantic
                // observation is the preferred model-facing contract.
                result.put(
                    "output",
                    legacy.getBytes(StandardCharsets.UTF_8).length <= YachiyoAccessibilityService.SEMANTIC_MAX_BYTES
                        ? legacy
                        : "<hierarchy truncated=\"true\" />"
                );
                break;
            case "observeSemantic":
                String semantic = service.observeSemantic();
                result.put("success", true);
                result.put("output", semantic);
                result.put("bytes", semantic.getBytes(StandardCharsets.UTF_8).length);
                break;
            case "findNode":
                YachiyoAccessibilityService.AccessibilitySelector findSelector = selectorFromCall(call);
                YachiyoAccessibilityService.NodeFindResult findResult = service.findNodeResult(findSelector);
                result.put("success", findResult.found);
                result.put("found", findResult.found);
                if (findResult.ambiguous) {
                    result.put("ambiguous", true);
                    result.put("reason", "node_ambiguous");
                }
                if (findResult.found) result.put("output", findResult.node);
                break;
            case "clickNode":
                putNodeActionResult(result, service.clickNode(selectorFromCall(call)));
                break;
            case "setNodeText":
                String nodeText = call.getString("text", "");
                if (nodeText == null || nodeText.length() > 16_000) {
                    call.reject("invalid_accessibility_text");
                    return;
                }
                putNodeActionResult(result, service.setNodeText(selectorFromCall(call, true), nodeText));
                break;
            case "scrollNode":
                putNodeActionResult(result, service.scrollNode(selectorFromCall(call), call.getString("direction", "")));
                break;
            case "tap":
                result.put("success", service.tap(call.getFloat("x", 0f), call.getFloat("y", 0f)));
                break;
            case "swipe":
                result.put(
                    "success",
                    service.swipe(
                        call.getFloat("startX", 0f),
                        call.getFloat("startY", 0f),
                        call.getFloat("endX", 0f),
                        call.getFloat("endY", 0f),
                        NativeCallValues.getLong(call, "duration", 350L)
                    )
                );
                break;
            case "text":
                result.put("success", service.setText(call.getString("text", "")));
                break;
            case "global":
                result.put("success", service.globalAction(call.getString("key", "")));
                break;
            default:
                call.reject("unknown_accessibility_action");
                return;
        }
        call.resolve(result);
    }

    private void launchPackage(PluginCall call, String packageName, String activityName) {
        if (!isValidPackageName(packageName)) {
            call.reject("invalid_package_name");
            return;
        }
        PackageManager packageManager = getContext().getPackageManager();
        Intent launch = packageManager.getLaunchIntentForPackage(packageName);
        String normalizedActivity = activityName == null ? "" : activityName.trim();
        if (!normalizedActivity.isEmpty() && normalizedActivity.length() <= 300) {
            ActivityInfo launcherActivity = findLauncherActivity(packageManager, packageName, normalizedActivity);
            if (launcherActivity != null) {
                Intent explicit = new Intent(Intent.ACTION_MAIN);
                explicit.addCategory(Intent.CATEGORY_LAUNCHER);
                explicit.setClassName(packageName, launcherActivity.name);
                launch = explicit;
            }
        }
        boolean started = false;
        if (launch != null) {
            launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            try {
                getContext().startActivity(launch);
                started = true;
            } catch (RuntimeException ignored) {}
        }
        JSObject result = new JSObject();
        result.put("success", started);
        result.put("packageName", packageName);
        call.resolve(result);
    }

    /** Plugin-originated mutations opt into a one-use digest-bound native approval. */
    private boolean consumeBoundApprovalIfRequired(PluginCall call) {
        if (!Boolean.TRUE.equals(call.getBoolean("approvalRequired", false))) return true;
        String nonce = call.getString("approvalNonce", "");
        String digest = call.getString("approvalDigest", "");
        if (!digest.matches("^[a-f0-9]{64}$") || !SkillScriptApprovalStore.consume(nonce, digest)) {
            call.reject("operation_native_approval_required");
            return false;
        }
        return true;
    }

    /**
     * Only accept an explicit activity that PackageManager currently exposes as
     * a MAIN/LAUNCHER entry. A stale or caller-supplied exported activity must
     * never broaden the launch surface beyond the local app index.
     */
    private static ActivityInfo findLauncherActivity(
        PackageManager packageManager,
        String packageName,
        String activityName
    ) {
        String requestedName = canonicalActivityName(packageName, activityName);
        try {
            for (ResolveInfo resolveInfo : queryLauncherActivities(packageManager)) {
                ActivityInfo activityInfo = resolveInfo.activityInfo;
                if (activityInfo == null || !packageName.equals(activityInfo.packageName)) continue;
                if (requestedName.equals(activityInfo.name) || activityName.equals(activityInfo.name)) {
                    return activityInfo;
                }
            }
        } catch (RuntimeException ignored) {
            // Fall back to PackageManager's package-level launch intent below.
        }
        return null;
    }

    private static String canonicalActivityName(String packageName, String activityName) {
        if (activityName == null || activityName.isEmpty()) return "";
        if (activityName.charAt(0) == '.') return packageName + activityName;
        return activityName.indexOf('.') < 0 ? packageName + "." + activityName : activityName;
    }

    private static boolean isValidPackageName(String packageName) {
        return packageName != null && packageName.length() <= 200 &&
            packageName.matches("^[a-zA-Z][a-zA-Z0-9_]*(?:\\.[a-zA-Z][a-zA-Z0-9_]*)+$");
    }

    private static void putNodeActionResult(JSObject result, YachiyoAccessibilityService.NodeActionResult action) {
        result.put("success", action.success);
        if (action.ambiguous) result.put("ambiguous", true);
        if (!TextUtils.isEmpty(action.method)) result.put("method", action.method);
        if (!TextUtils.isEmpty(action.reason)) result.put("reason", action.reason);
        if (!TextUtils.isEmpty(action.node)) result.put("node", action.node);
    }

    private static YachiyoAccessibilityService.AccessibilitySelector selectorFromCall(PluginCall call) {
        return selectorFromCall(call, false);
    }

    private static YachiyoAccessibilityService.AccessibilitySelector selectorFromCall(PluginCall call, boolean replacementText) {
        String selectorText = call.getString("selectorText", "");
        if (!replacementText && TextUtils.isEmpty(selectorText)) selectorText = call.getString("text", "");
        return new YachiyoAccessibilityService.AccessibilitySelector(
            call.getString("packageName", ""),
            call.getString("resourceId", ""),
            selectorText,
            call.getString("contentDescription", ""),
            call.getString("role", ""),
            call.getString("ancestorSignature", ""),
            null,
            null,
            null
        );
    }

    private List<LaunchableAppRecord> queryLaunchableApps() {
        PackageManager packageManager = getContext().getPackageManager();
        List<ResolveInfo> activities = queryLauncherActivities(packageManager);
        List<LaunchableAppRecord> records = new ArrayList<>();
        Set<String> seen = new HashSet<>();
        for (ResolveInfo resolveInfo : activities) {
            ActivityInfo activityInfo = resolveInfo.activityInfo;
            if (activityInfo == null || activityInfo.applicationInfo == null) continue;
            String packageName = activityInfo.packageName;
            String activityName = activityInfo.name;
            String key = packageName + "/" + activityName;
            if (!seen.add(key)) continue;
            ApplicationInfo applicationInfo = activityInfo.applicationInfo;
            CharSequence labelValue;
            try {
                labelValue = resolveInfo.loadLabel(packageManager);
            } catch (RuntimeException ignored) {
                labelValue = null;
            }
            if (TextUtils.isEmpty(labelValue) && applicationInfo != null) {
                try {
                    labelValue = packageManager.getApplicationLabel(applicationInfo);
                } catch (RuntimeException ignored) {
                    labelValue = null;
                }
            }
            String label = TextUtils.isEmpty(labelValue) ? packageName : labelValue.toString();
            Set<String> aliases = new LinkedHashSet<>();
            try {
                addAlias(aliases, packageManager.getApplicationLabel(applicationInfo), label);
            } catch (RuntimeException ignored) {
                // A package can disappear between query and label lookup.
            }
            addLocalizedAliases(aliases, packageName, applicationInfo, activityInfo, label);
            long versionCode;
            try {
                versionCode = Build.VERSION.SDK_INT >= 28
                    ? packageManager.getPackageInfo(packageName, 0).getLongVersionCode()
                    : packageManager.getPackageInfo(packageName, 0).versionCode;
            } catch (PackageManager.NameNotFoundException ignored) {
                versionCode = 0L;
            }
            records.add(new LaunchableAppRecord(packageName, activityName, label, versionCode, aliases));
        }
        Collections.sort(records, Comparator.comparing(record -> record.label.toLowerCase(Locale.ROOT)));
        return records;
    }

    private static List<ResolveInfo> queryLauncherActivities(PackageManager packageManager) {
        Intent launcherIntent = new Intent(Intent.ACTION_MAIN);
        launcherIntent.addCategory(Intent.CATEGORY_LAUNCHER);
        List<ResolveInfo> activities = packageManager.queryIntentActivities(launcherIntent, PackageManager.MATCH_ALL);
        return activities == null ? Collections.emptyList() : activities;
    }

    private static int appMatchScore(LaunchableAppRecord record, String expected) {
        String packageName = normalizeAppQuery(record.packageName);
        String label = normalizeAppQuery(record.label);
        if (packageName.equals(expected)) return 120;
        if (label.equals(expected)) return 110;
        if (packageName.startsWith(expected)) return 90;
        if (label.startsWith(expected)) return 80;
        if (packageName.contains(expected)) return 60;
        if (label.contains(expected)) return 50;
        for (String alias : record.aliases) {
            String normalizedAlias = normalizeAppQuery(alias);
            if (normalizedAlias.equals(expected)) return 105;
            if (normalizedAlias.startsWith(expected)) return 78;
            if (normalizedAlias.contains(expected)) return 48;
        }
        return 0;
    }

    private void addLocalizedAliases(
        Set<String> aliases,
        String packageName,
        ApplicationInfo applicationInfo,
        ActivityInfo activityInfo,
        String primaryLabel
    ) {
        int activityLabelRes = activityInfo.labelRes;
        int appLabelRes = applicationInfo.labelRes;
        if (activityLabelRes == 0 && activityInfo.nonLocalizedLabel != null) {
            addAlias(aliases, activityInfo.nonLocalizedLabel, primaryLabel);
        }
        if (appLabelRes == 0 && applicationInfo.nonLocalizedLabel != null) {
            addAlias(aliases, applicationInfo.nonLocalizedLabel, primaryLabel);
        }
        if (activityLabelRes == 0 && appLabelRes == 0) {
            return;
        }
        Context packageContext;
        try {
            // Create at most ONE package context per installed app instead of 6x per app.
            packageContext = getContext().createPackageContext(packageName, Context.CONTEXT_IGNORE_SECURITY);
        } catch (PackageManager.NameNotFoundException | RuntimeException ignored) {
            return;
        }
        Locale defaultLocale = Locale.getDefault();
        Configuration baseConfig = packageContext.getResources().getConfiguration();
        for (Locale locale : APP_LABEL_LOCALES) {
            if (defaultLocale != null && locale.getLanguage().equals(defaultLocale.getLanguage())
                && locale.getCountry().equals(defaultLocale.getCountry())) {
                continue;
            }
            try {
                Configuration configuration = new Configuration(baseConfig);
                configuration.setLocale(locale);
                android.content.res.Resources localizedResources = packageContext.createConfigurationContext(configuration).getResources();
                if (activityLabelRes != 0) {
                    CharSequence activityText = localizedResources.getText(activityLabelRes);
                    addAlias(aliases, activityText, primaryLabel);
                }
                if (appLabelRes != 0 && appLabelRes != activityLabelRes) {
                    CharSequence appText = localizedResources.getText(appLabelRes);
                    addAlias(aliases, appText, primaryLabel);
                }
            } catch (RuntimeException ignored) {
                // Skip missing or OEM-restricted resource entries cleanly.
            }
        }
    }

    private static void addAlias(Set<String> aliases, CharSequence candidate, String primaryLabel) {
        if (candidate == null) return;
        String value = candidate.toString().trim();
        if (value.isEmpty() || normalizeAppQuery(value).equals(normalizeAppQuery(primaryLabel))) return;
        if (value.length() <= 256) aliases.add(value);
    }

    private static String normalizeAppQuery(String value) {
        if (value == null) return "";
        return value.trim().replaceAll("[\\s\\p{Punct}]+", "").toLowerCase(Locale.ROOT);
    }

    private static final class LaunchableAppRecord {
        final String packageName;
        final String activityName;
        final String label;
        final long versionCode;
        final Set<String> aliases;

        LaunchableAppRecord(String packageName, String activityName, String label, long versionCode, Set<String> aliases) {
            this.packageName = packageName;
            this.activityName = activityName;
            this.label = label;
            this.versionCode = versionCode;
            this.aliases = aliases == null ? Collections.emptySet() : new LinkedHashSet<>(aliases);
        }

        JSONObject toJson(long observedAt) {
            JSONObject result = new JSONObject();
            try {
                result.put("packageName", packageName);
                result.put("activityName", activityName);
                result.put("launchActivity", activityName);
                result.put("label", label.length() > 256 ? label.substring(0, 256) : label);
                JSONArray aliasArray = new JSONArray();
                int aliasCount = 0;
                for (String alias : aliases) {
                    if (aliasCount++ >= 20) break;
                    aliasArray.put(alias);
                }
                result.put("aliases", aliasArray);
                result.put("versionCode", versionCode);
                result.put("updatedAt", observedAt);
            } catch (JSONException ignored) {}
            return result;
        }
    }

    private static final class ScoredLaunchableApp {
        final LaunchableAppRecord record;
        final int score;

        ScoredLaunchableApp(LaunchableAppRecord record, int score) {
            this.record = record;
            this.score = score;
        }
    }

    @PluginMethod
    public void showOperationOverlay(PluginCall call) {
        String rawText = call.getString("text", "");
        String safeText = rawText == null ? "" : rawText;
        if (!Settings.canDrawOverlays(getContext())) {
            // Even without SYSTEM_ALERT_WINDOW permission, still publish the Live Island / ongoing
            // notification with a working Stop action so the user always retains an emergency stop.
            runOnMainThread(() -> {
                Context appContext = resolveAppContext();
                if (appContext != null) {
                    registerDeviceControlStopReceiver(appContext);
                    ensureDeviceControlIslandBridge(appContext).show(safeText);
                }
                call.reject("overlay_permission_required");
            });
            return;
        }
        runOnMainThread(() -> {
            hideOverlayInternal();
            showOverlayInternal(safeText);
            call.resolve();
        });
    }

    @PluginMethod
    public void updateOperationOverlay(PluginCall call) {
        String rawText = call.getString("text", "");
        String safeText = rawText == null ? "" : rawText;
        runOnMainThread(() -> {
            if (streamText != null) {
                streamText.setText(limitText(safeText));
                streamText.setVisibility(safeText.trim().isEmpty() ? View.GONE : View.VISIBLE);
            }
            if (deviceControlIslandBridge != null) {
                deviceControlIslandBridge.update(safeText);
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void hideOperationOverlay(PluginCall call) {
        runOnMainThread(() -> {
            hideOverlayInternal();
            call.resolve();
        });
    }

    @PluginMethod
    public void requestOperationApproval(PluginCall call) {
        if (!Settings.canDrawOverlays(getContext())) {
            call.reject("overlay_permission_required");
            return;
        }
        Activity activity = getActivity();
        if (activity == null || activity.isFinishing() || activity.isDestroyed()) {
            call.reject("activity_unavailable");
            return;
        }
        activity.runOnUiThread(() -> {
            if (pendingApprovalCall != null) {
                call.reject("approval_already_pending");
                return;
            }
            String bindingDigest = call.getString("bindingDigest", "");
            if (!bindingDigest.isEmpty() && !bindingDigest.matches("^[a-f0-9]{64}$")) {
                call.reject("invalid_operation_binding_digest");
                return;
            }
            pendingApprovalCall = call;
            pendingSkillApprovalDigest = bindingDigest.isEmpty() ? null : bindingDigest;
            showApprovalInternal(
                call.getString("title", "Agent operation"),
                call.getString("detail", ""),
                call.getBoolean("dangerous", false),
                true
            );
        });
    }

    @PluginMethod
    public void cancelOperationApproval(PluginCall call) {
        Activity activity = getActivity();
        Runnable cancelTask = () -> {
            finishApprovalInternal("deny");
            call.resolve();
        };
        if (activity != null && !activity.isDestroyed()) {
            activity.runOnUiThread(cancelTask);
        } else {
            runOnMainThread(cancelTask);
        }
    }

    @PluginMethod
    public void bringAppToForeground(PluginCall call) {
        Intent launch = getContext().getPackageManager().getLaunchIntentForPackage(getContext().getPackageName());
        if (launch == null) {
            call.reject("launch_intent_unavailable");
            return;
        }
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_REORDER_TO_FRONT | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        try {
            getContext().startActivity(launch);
            call.resolve();
        } catch (ActivityNotFoundException | SecurityException error) {
            call.reject("launch_intent_unavailable", error);
        }
    }

    private JSObject executeShizukuProcess(String[] command, String directory, byte[] stdin, int timeoutMs, String executionId) throws Exception {
        if (!hasShizukuPermission()) throw new SecurityException("shizuku_permission_required");
        IBinder binder = Shizuku.getBinder();
        if (binder == null || !binder.isBinderAlive()) {
            throw new IOException("shizuku_binder_unavailable");
        }
        IShizukuService service = IShizukuService.Stub.asInterface(binder);
        if (service == null) throw new IOException("shizuku_service_unavailable");
        IRemoteProcess process = service.newProcess(command, null, directory);
        if (process == null) throw new IOException("shizuku_process_unavailable");
        if (executionId != null) {
            activeShizukuProcesses.put(executionId, process);
            // Close cancel-start TOCTOU: if cancel arrived between the pre-check and put(), kill immediately.
            if (cancelledShizukuExecutions.contains(executionId)) {
                activeShizukuProcesses.remove(executionId, process);
                destroyProcessQuietly(process);
                throw new InterruptedException("shizuku_execution_cancelled");
            }
        }
        Future<String> stdout = null;
        Future<String> stderr = null;
        Future<Integer> exit = null;
        boolean processExited = false;
        try {
            if (stdin != null) {
                ParcelFileDescriptor stdinDescriptor = process.getOutputStream();
                if (stdinDescriptor == null) throw new IOException("shizuku_stdin_unavailable");
                try (FileOutputStream output = new FileOutputStream(stdinDescriptor.getFileDescriptor()); stdinDescriptor) {
                    output.write(stdin);
                    output.flush();
                }
            }
            ParcelFileDescriptor stdoutDescriptor = process.getInputStream();
            ParcelFileDescriptor stderrDescriptor = process.getErrorStream();
            stdout = collectDescriptor(stdoutDescriptor);
            stderr = collectDescriptor(stderrDescriptor);
            Callable<Integer> waiter = process::waitFor;
            exit = executor.submit(waiter);
            boolean timedOut = false;
            int exitCode;
            try {
                exitCode = exit.get(timeoutMs, TimeUnit.MILLISECONDS);
                processExited = true;
            } catch (TimeoutException timeout) {
                timedOut = true;
                destroyProcessQuietly(process);
                exitCode = 124;
            }
            JSObject result = new JSObject();
            result.put("stdout", collectOutputQuietly(stdout, process));
            result.put("stderr", collectOutputQuietly(stderr, process));
            result.put("exitCode", exitCode);
            result.put("timedOut", timedOut);
            return result;
        } finally {
            if (exit != null && !exit.isDone()) exit.cancel(true);
            if (stdout != null && !stdout.isDone()) stdout.cancel(true);
            if (stderr != null && !stderr.isDone()) stderr.cancel(true);
            if (!processExited) {
                destroyProcessQuietly(process);
            }
            if (executionId != null) activeShizukuProcesses.remove(executionId, process);
        }
    }

    private static void destroyProcessQuietly(IRemoteProcess process) {
        if (process == null) return;
        try {
            process.destroy();
        } catch (Throwable ignored) {
            // Remote process may already have exited or Shizuku binder may have disconnected.
        }
    }

    private static String collectOutputQuietly(Future<String> future, IRemoteProcess process) throws InterruptedException {
        if (future == null) return "";
        try {
            return future.get(2, TimeUnit.SECONDS);
        } catch (TimeoutException timeout) {
            // Child process may have forked a background holder on stdout/stderr FD; tear down cleanly
            // without leaking the remote process or failing an otherwise completed execution.
            future.cancel(true);
            destroyProcessQuietly(process);
            return "";
        } catch (ExecutionException | CancellationException ignored) {
            return "";
        }
    }

    private Future<String> collectDescriptor(ParcelFileDescriptor descriptor) {
        return executor.submit(() -> {
            if (descriptor == null) return "";
            try (InputStream input = new FileInputStream(descriptor.getFileDescriptor()); descriptor) {
                return drainBoundedUtf8(input, MAX_OUTPUT_BYTES);
            }
        });
    }

    static String drainBoundedUtf8(InputStream input, int maxOutputBytes) throws IOException {
        ByteArrayOutputStream output = new ByteArrayOutputStream();
        byte[] buffer = new byte[8_192];
        int cap = Math.max(0, maxOutputBytes);
        int read;
        // Keep draining until EOF even after reaching cap so child writers never deadlock.
        while ((read = input.read(buffer)) != -1) {
            int remaining = cap - output.size();
            if (remaining > 0) {
                output.write(buffer, 0, Math.min(read, remaining));
            }
        }
        return output.toString(StandardCharsets.UTF_8.name());
    }

    private boolean isAccessibilityEnabled() {
        if (YachiyoAccessibilityService.getInstance() != null) return true;
        String enabled = Settings.Secure.getString(getContext().getContentResolver(), Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES);
        return enabled != null && enabled.contains(getContext().getPackageName() + "/" + YachiyoAccessibilityService.class.getName());
    }

    private boolean isPackageInstalled(String packageName) {
        try {
            getContext().getPackageManager().getPackageInfo(packageName, 0);
            return true;
        } catch (PackageManager.NameNotFoundException ignored) {
            return false;
        }
    }

    private boolean isShizukuRunning() {
        try {
            return Shizuku.pingBinder();
        } catch (Throwable ignored) {
            return false;
        }
    }

    private boolean hasShizukuPermission() {
        try {
            return isShizukuRunning() && Shizuku.checkSelfPermission() == PackageManager.PERMISSION_GRANTED;
        } catch (Throwable ignored) {
            return false;
        }
    }

    private Uri packageUri() {
        return Uri.parse("package:" + getContext().getPackageName());
    }

    private void showOverlayInternal(String initialText) {
        String safeInitialText = initialText == null ? "" : initialText;
        Context context = getContext();
        if (context == null) return;
        Context appContext = resolveAppContext();
        windowManager = (WindowManager) context.getSystemService(Context.WINDOW_SERVICE);
        if (windowManager == null) return;

        registerDeviceControlStopReceiver(appContext);

        boolean useMinimalIslandMode = appContext != null &&
            DeviceControlIslandBridge.shouldUseMinimalIslandMode(appContext, true);
        if (appContext != null) {
            ensureDeviceControlIslandBridge(appContext).show(safeInitialText);
        }

        edgeGlowView = new EdgeGlowView(context);
        WindowManager.LayoutParams edgeParams = new WindowManager.LayoutParams(
            WindowManager.LayoutParams.MATCH_PARENT,
            WindowManager.LayoutParams.MATCH_PARENT,
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE |
            WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE |
            WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN |
            WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
            PixelFormat.TRANSLUCENT
        );
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            edgeParams.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
        }
        windowManager.addView(edgeGlowView, edgeParams);

        DeviceControlCopy copy = DeviceControlIslandBridge.resolveCopy(resolveCurrentLocale());
        if (useMinimalIslandMode) {
            showSideStopPill(context, copy);
        } else {
            showFallbackTopCapsule(context, copy, safeInitialText);
        }
    }

    private void showSideStopPill(Context context, DeviceControlCopy copy) {
        sideStopPill = new LinearLayout(context);
        sideStopPill.setOrientation(LinearLayout.VERTICAL);
        sideStopPill.setGravity(Gravity.CENTER);
        sideStopPill.setMinimumWidth(dp(48));
        sideStopPill.setMinimumHeight(dp(52));
        sideStopPill.setPadding(dp(8), dp(8), dp(8), dp(8));
        sideStopPill.setBackground(sideStopPillBackground());
        sideStopPill.setElevation(dp(6));
        sideStopPill.setClickable(true);
        sideStopPill.setFocusable(false);
        sideStopPill.setContentDescription(copy.getSidePillContentDescription());

        View stopGlyph = new View(context);
        GradientDrawable glyphBackground = new GradientDrawable();
        glyphBackground.setColor(DeviceControlIslandBridge.ALERT_ACCENT_ARGB);
        glyphBackground.setCornerRadius(dp(3));
        stopGlyph.setBackground(glyphBackground);
        LinearLayout.LayoutParams glyphParams = new LinearLayout.LayoutParams(dp(12), dp(12));
        sideStopPill.addView(stopGlyph, glyphParams);

        TextView label = new TextView(context);
        label.setText(copy.getSidePillStopLabel());
        label.setTextColor(Color.WHITE);
        label.setTextSize(copy.isChinese() ? 12f : 10.5f);
        label.setTypeface(Typeface.DEFAULT_BOLD);
        label.setSingleLine(true);
        label.setIncludeFontPadding(false);
        LinearLayout.LayoutParams labelParams = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.WRAP_CONTENT,
            LinearLayout.LayoutParams.WRAP_CONTENT
        );
        labelParams.topMargin = dp(4);
        sideStopPill.addView(label, labelParams);

        sideStopPill.setOnClickListener(view -> handleEmergencyStopRequested());

        int screenHeight = context.getResources().getDisplayMetrics().heightPixels;
        int statusBarHeight = resolveStatusBarHeightPx();
        int minY = statusBarHeight + dp(16);
        int maxY = Math.max(minY, screenHeight - dp(52) - dp(32));
        int initialY = Math.max(minY, Math.min(maxY, Math.round(screenHeight * 0.42f)));

        WindowManager.LayoutParams pillParams = new WindowManager.LayoutParams(
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE |
            WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL |
            WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT
        );
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            pillParams.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
        }
        pillParams.gravity = Gravity.TOP | Gravity.END;
        pillParams.x = dp(10);
        pillParams.y = initialY;
        sideStopPillParams = pillParams;

        // Exclude the floating stop pill from Android's edge back-gesture hot zone so tapping
        // or dragging it never triggers a system Back gesture during active device automation.
        sideStopPill.addOnLayoutChangeListener((view, left, top, right, bottom, oldLeft, oldTop, oldRight, oldBottom) -> {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                int width = right - left;
                int height = bottom - top;
                if (width > 0 && height > 0) {
                    view.setSystemGestureExclusionRects(Collections.singletonList(new Rect(0, 0, width, height)));
                }
            }
        });
        registerOverlayConfigCallbacks(resolveAppContext());

        final int touchSlop = ViewConfiguration.get(context).getScaledTouchSlop();
        sideStopPill.setOnTouchListener(new View.OnTouchListener() {
            private float downRawX;
            private float downRawY;
            private int startY;
            private boolean dragging;

            @Override
            public boolean onTouch(View view, MotionEvent event) {
                switch (event.getActionMasked()) {
                    case MotionEvent.ACTION_DOWN:
                        downRawX = event.getRawX();
                        downRawY = event.getRawY();
                        startY = pillParams.y;
                        dragging = false;
                        view.animate().scaleX(0.94f).scaleY(0.94f).setDuration(90).start();
                        return true;
                    case MotionEvent.ACTION_MOVE: {
                        float dx = event.getRawX() - downRawX;
                        float dy = event.getRawY() - downRawY;
                        if (!dragging && (Math.abs(dx) > touchSlop || Math.abs(dy) > touchSlop)) {
                            dragging = true;
                        }
                        if (dragging && windowManager != null) {
                            int currentScreenHeight = view.getResources().getDisplayMetrics().heightPixels;
                            int pillHeight = Math.max(view.getHeight(), dp(52));
                            int topBound = resolveStatusBarHeightPx() + dp(16);
                            int bottomBound = Math.max(topBound, currentScreenHeight - pillHeight - dp(32));
                            int nextY = Math.max(topBound, Math.min(bottomBound, Math.round(startY + dy)));
                            if (nextY != pillParams.y) {
                                pillParams.y = nextY;
                                try {
                                    windowManager.updateViewLayout(view, pillParams);
                                } catch (RuntimeException ignored) {}
                            }
                        }
                        return true;
                    }
                    case MotionEvent.ACTION_UP:
                        view.animate().scaleX(1f).scaleY(1f).setDuration(110).start();
                        if (!dragging) {
                            view.performClick();
                        }
                        dragging = false;
                        return true;
                    case MotionEvent.ACTION_CANCEL:
                        view.animate().scaleX(1f).scaleY(1f).setDuration(110).start();
                        dragging = false;
                        return true;
                    default:
                        return false;
                }
            }
        });

        windowManager.addView(sideStopPill, pillParams);
        sideStopPill.setAlpha(0f);
        sideStopPill.setScaleX(0.84f);
        sideStopPill.setScaleY(0.84f);
        sideStopPill.animate()
            .alpha(1f)
            .scaleX(1f)
            .scaleY(1f)
            .setDuration(220)
            .setInterpolator(new DecelerateInterpolator())
            .start();
    }

    private void showFallbackTopCapsule(Context context, DeviceControlCopy copy, String initialText) {
        capsuleRoot = new LinearLayout(context);
        capsuleRoot.setOrientation(LinearLayout.VERTICAL);
        capsuleRoot.setGravity(Gravity.CENTER_HORIZONTAL);
        capsuleRoot.setPadding(dp(8), dp(6), dp(8), dp(6));

        LinearLayout statusCapsule = new LinearLayout(context);
        statusCapsule.setGravity(Gravity.CENTER_VERTICAL);
        statusCapsule.setPadding(dp(14), dp(8), dp(8), dp(8));
        statusCapsule.setBackground(capsuleBackground());
        TextView status = new TextView(context);
        status.setText(copy.getCapsuleTitle());
        status.setTextColor(Color.WHITE);
        status.setTextSize(13);
        statusCapsule.addView(status);
        Button stop = new Button(context);
        stop.setText(copy.getCapsuleStopLabel());
        stop.setTextColor(Color.rgb(255, 205, 221));
        stop.setTextSize(12);
        stop.setAllCaps(false);
        stop.setBackgroundColor(Color.TRANSPARENT);
        stop.setMinWidth(0);
        stop.setMinimumWidth(0);
        stop.setPadding(dp(10), 0, dp(6), 0);
        stop.setOnClickListener(view -> handleEmergencyStopRequested());
        statusCapsule.addView(stop);
        capsuleRoot.addView(statusCapsule);

        streamText = new TextView(context);
        streamText.setText(limitText(initialText));
        streamText.setTextColor(Color.WHITE);
        streamText.setTextSize(12);
        streamText.setMaxLines(3);
        streamText.setPadding(dp(14), dp(9), dp(14), dp(9));
        streamText.setBackground(capsuleBackground());
        LinearLayout.LayoutParams streamParams = new LinearLayout.LayoutParams(dp(320), LinearLayout.LayoutParams.WRAP_CONTENT);
        streamParams.topMargin = dp(7);
        capsuleRoot.addView(streamText, streamParams);
        streamText.setVisibility(initialText.trim().isEmpty() ? View.GONE : View.VISIBLE);

        WindowManager.LayoutParams capsuleParams = new WindowManager.LayoutParams(
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE |
            WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL |
            WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT
        );
        capsuleParams.gravity = Gravity.TOP | Gravity.CENTER_HORIZONTAL;
        capsuleParams.y = resolveStatusBarHeightPx() + dp(8);
        windowManager.addView(capsuleRoot, capsuleParams);
        capsuleRoot.setAlpha(0f);
        capsuleRoot.setScaleX(0.82f);
        capsuleRoot.setScaleY(0.82f);
        capsuleRoot.animate().alpha(1f).scaleX(1f).scaleY(1f).setDuration(280).setInterpolator(new DecelerateInterpolator()).start();
    }

    private void showApprovalInternal(String title, String detail, boolean dangerous, boolean allowConversation) {
        windowManager = (WindowManager) getContext().getSystemService(Context.WINDOW_SERVICE);
        approvalRoot = new LinearLayout(getContext());
        approvalRoot.setOrientation(LinearLayout.VERTICAL);
        approvalRoot.setPadding(dp(16), dp(13), dp(16), dp(12));
        approvalRoot.setBackground(approvalBackground(dangerous));

        TextView titleView = new TextView(getContext());
        titleView.setText(title);
        titleView.setTextColor(Color.WHITE);
        titleView.setTextSize(15);
        approvalRoot.addView(titleView);

        TextView detailView = new TextView(getContext());
        detailView.setText(limitApprovalText(detail));
        detailView.setTextColor(Color.rgb(235, 225, 230));
        detailView.setTextSize(12);
        detailView.setMaxLines(5);
        LinearLayout.LayoutParams detailParams = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            LinearLayout.LayoutParams.WRAP_CONTENT
        );
        detailParams.topMargin = dp(7);
        approvalRoot.addView(detailView, detailParams);

        LinearLayout actions = new LinearLayout(getContext());
        actions.setGravity(Gravity.END | Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams actionsParams = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            LinearLayout.LayoutParams.WRAP_CONTENT
        );
        actionsParams.topMargin = dp(8);
        approvalRoot.addView(actions, actionsParams);
        actions.addView(approvalButton("Deny", "deny", Color.rgb(245, 205, 215)));
        actions.addView(approvalButton("Allow once", "once", Color.WHITE));
        if (allowConversation) {
            actions.addView(approvalButton("Allow for conversation", "conversation", Color.rgb(255, 205, 221)));
        }

        WindowManager.LayoutParams params = new WindowManager.LayoutParams(
            Math.min(dp(380), getContext().getResources().getDisplayMetrics().widthPixels - dp(24)),
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT
        );
        params.gravity = Gravity.CENTER;
        windowManager.addView(approvalRoot, params);
        approvalRoot.setAlpha(0f);
        approvalRoot.setScaleX(0.88f);
        approvalRoot.setScaleY(0.88f);
        approvalRoot.animate().alpha(1f).scaleX(1f).scaleY(1f).setDuration(220).setInterpolator(new DecelerateInterpolator()).start();
    }

    private Button approvalButton(String text, String decision, int textColor) {
        Button button = new Button(getContext());
        button.setText(text);
        button.setTextColor(textColor);
        button.setTextSize(12);
        button.setAllCaps(false);
        button.setBackgroundColor(Color.TRANSPARENT);
        button.setMinWidth(0);
        button.setMinimumWidth(0);
        button.setPadding(dp(9), 0, dp(9), 0);
        button.setOnClickListener(view -> finishApprovalInternal(decision));
        return button;
    }

    private GradientDrawable approvalBackground(boolean dangerous) {
        GradientDrawable background = capsuleBackground();
        if (dangerous) background.setStroke(dp(2), Color.rgb(255, 127, 157));
        return background;
    }

    private void finishApprovalInternal(String decision) {
        if (windowManager != null && approvalRoot != null) {
            try {
                windowManager.removeView(approvalRoot);
            } catch (IllegalArgumentException ignored) {}
        }
        approvalRoot = null;
        PluginCall call = pendingApprovalCall;
        pendingApprovalCall = null;
        String skillDigest = pendingSkillApprovalDigest;
        pendingSkillApprovalDigest = null;
        if (call != null) {
            JSObject result = new JSObject();
            result.put("decision", decision);
            if (skillDigest != null && !"deny".equals(decision)) {
                SkillScriptApprovalStore.Approval approval = SkillScriptApprovalStore.issue(skillDigest);
                result.put("approvalNonce", approval.nonce);
                result.put("expiresAt", approval.expiresAt);
            }
            call.resolve(result);
        }
    }

    private GradientDrawable capsuleBackground() {
        GradientDrawable background = new GradientDrawable();
        background.setColor(Color.argb(232, 24, 20, 23));
        background.setCornerRadius(dp(24));
        background.setStroke(dp(1), Color.rgb(230, 142, 170));
        return background;
    }

    private GradientDrawable sideStopPillBackground() {
        GradientDrawable background = new GradientDrawable();
        background.setColor(Color.argb(236, 30, 18, 22));
        background.setCornerRadius(dp(22));
        int strokeWidth = Math.max(1, Math.round(1.5f * getContext().getResources().getDisplayMetrics().density));
        background.setStroke(strokeWidth, DeviceControlIslandBridge.ALERT_ACCENT_ARGB);
        return background;
    }

    private void registerDeviceControlStopReceiver(Context appContext) {
        unregisterDeviceControlStopReceiver();
        if (appContext == null) return;
        BroadcastReceiver receiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                if (intent == null || !DeviceControlIslandBridge.ACTION_STOP_DEVICE_CONTROL.equals(intent.getAction())) {
                    return;
                }
                runOnMainThread(YachiyoDeviceAccessPlugin.this::handleEmergencyStopRequested);
            }
        };
        IntentFilter filter = new IntentFilter(DeviceControlIslandBridge.ACTION_STOP_DEVICE_CONTROL);
        try {
            ContextCompat.registerReceiver(appContext, receiver, filter, ContextCompat.RECEIVER_NOT_EXPORTED);
            deviceControlStopReceiver = receiver;
        } catch (RuntimeException ignored) {
            deviceControlStopReceiver = null;
        }
    }

    private void unregisterDeviceControlStopReceiver() {
        BroadcastReceiver receiver = deviceControlStopReceiver;
        deviceControlStopReceiver = null;
        if (receiver == null) return;
        Context appContext = resolveAppContext();
        if (appContext == null) return;
        try {
            appContext.unregisterReceiver(receiver);
        } catch (RuntimeException ignored) {}
    }

    private DeviceControlIslandBridge ensureDeviceControlIslandBridge(Context appContext) {
        if (deviceControlIslandBridge == null) {
            deviceControlIslandBridge = new DeviceControlIslandBridge(appContext);
        }
        return deviceControlIslandBridge;
    }

    private void handleEmergencyStopRequested() {
        finishApprovalInternal("deny");
        notifyListeners("overlayStopRequested", new JSObject());
        hideOverlayInternal();
    }

    private void registerOverlayConfigCallbacks(Context appContext) {
        unregisterOverlayConfigCallbacks();
        if (appContext == null) return;
        ComponentCallbacks callbacks = new ComponentCallbacks() {
            @Override
            public void onConfigurationChanged(Configuration newConfig) {
                runOnMainThread(() -> reclampSideStopPillOnRotation());
            }

            @Override
            public void onLowMemory() {}
        };
        try {
            appContext.registerComponentCallbacks(callbacks);
            overlayConfigCallbacks = callbacks;
        } catch (RuntimeException ignored) {
            overlayConfigCallbacks = null;
        }
    }

    private void unregisterOverlayConfigCallbacks() {
        ComponentCallbacks callbacks = overlayConfigCallbacks;
        overlayConfigCallbacks = null;
        if (callbacks == null) return;
        Context appContext = resolveAppContext();
        if (appContext == null) return;
        try {
            appContext.unregisterComponentCallbacks(callbacks);
        } catch (RuntimeException ignored) {}
    }

    private void reclampSideStopPillOnRotation() {
        if (sideStopPill == null || sideStopPillParams == null || windowManager == null) return;
        int currentScreenHeight = sideStopPill.getResources().getDisplayMetrics().heightPixels;
        int pillHeight = Math.max(sideStopPill.getHeight(), dp(52));
        int topBound = resolveStatusBarHeightPx() + dp(16);
        int bottomBound = Math.max(topBound, currentScreenHeight - pillHeight - dp(32));
        int clampedY = Math.max(topBound, Math.min(bottomBound, sideStopPillParams.y));
        if (clampedY != sideStopPillParams.y) {
            sideStopPillParams.y = clampedY;
            try {
                windowManager.updateViewLayout(sideStopPill, sideStopPillParams);
            } catch (RuntimeException ignored) {}
        }
    }

    private void hideOverlayInternal() {
        unregisterOverlayConfigCallbacks();
        unregisterDeviceControlStopReceiver();
        if (deviceControlIslandBridge != null) {
            deviceControlIslandBridge.hide();
        }
        if (windowManager != null) {
            if (edgeGlowView != null) {
                try {
                    windowManager.removeView(edgeGlowView);
                } catch (IllegalArgumentException ignored) {}
            }
            if (capsuleRoot != null) {
                capsuleRoot.animate().cancel();
                try {
                    windowManager.removeView(capsuleRoot);
                } catch (IllegalArgumentException ignored) {}
            }
            if (sideStopPill != null) {
                sideStopPill.animate().cancel();
                try {
                    windowManager.removeView(sideStopPill);
                } catch (IllegalArgumentException ignored) {}
            }
        }
        edgeGlowView = null;
        capsuleRoot = null;
        sideStopPill = null;
        sideStopPillParams = null;
        streamText = null;
    }

    private int resolveStatusBarHeightPx() {
        int insetTop = 0;
        try {
            WindowManager wm = windowManager != null
                ? windowManager
                : (WindowManager) getContext().getSystemService(Context.WINDOW_SERVICE);
            if (wm != null) {
                WindowInsets insets = wm.getCurrentWindowMetrics().getWindowInsets();
                Insets topBars = insets.getInsetsIgnoringVisibility(
                    WindowInsets.Type.statusBars() | WindowInsets.Type.displayCutout()
                );
                insetTop = Math.max(insetTop, topBars.top);
            }
        } catch (RuntimeException ignored) {
            // Fall back to system status_bar_height dimen resource below.
        }
        if (insetTop <= 0) {
            int resId = getContext().getResources().getIdentifier("status_bar_height", "dimen", "android");
            if (resId > 0) {
                insetTop = getContext().getResources().getDimensionPixelSize(resId);
            }
        }
        return insetTop > 0 ? insetTop : dp(28);
    }

    private Context resolveAppContext() {
        Context context = getContext();
        if (context == null) return null;
        Context appContext = context.getApplicationContext();
        return appContext != null ? appContext : context;
    }

    private Locale resolveCurrentLocale() {
        try {
            Context context = getContext();
            if (context != null && context.getResources() != null && context.getResources().getConfiguration() != null) {
                LocaleList locales = context.getResources().getConfiguration().getLocales();
                if (locales != null && !locales.isEmpty() && locales.get(0) != null) {
                    return locales.get(0);
                }
            }
        } catch (RuntimeException ignored) {}
        return Locale.getDefault();
    }

    private void runOnMainThread(Runnable action) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            action.run();
        } else {
            mainHandler.post(action);
        }
    }

    private int dp(int value) {
        return Math.round(value * getContext().getResources().getDisplayMetrics().density);
    }

    private static String limitText(String value) {
        String trimmed = value == null ? "" : value.trim();
        return trimmed.length() <= 240 ? trimmed : "..." + trimmed.substring(trimmed.length() - 239);
    }

    private static String limitApprovalText(String value) {
        String trimmed = value == null ? "" : value.trim();
        return trimmed.length() <= 800 ? trimmed : trimmed.substring(0, 799) + "...";
    }

    @Override
    protected void handleOnDestroy() {
        if (permissionListener != null) {
            try {
                Shizuku.removeRequestPermissionResultListener(permissionListener);
            } catch (Throwable ignored) {}
            permissionListener = null;
        }
        if (binderDeadListener != null) {
            try {
                Shizuku.removeBinderDeadListener(binderDeadListener);
            } catch (Throwable ignored) {}
            binderDeadListener = null;
        }
        for (IRemoteProcess process : activeShizukuProcesses.values()) {
            try {
                process.destroy();
            } catch (Exception ignored) {}
        }
        activeShizukuProcesses.clear();
        cancelledShizukuExecutions.clear();
        unregisterOverlayConfigCallbacks();
        if (packageChangeReceiver != null) {
            try {
                getContext().unregisterReceiver(packageChangeReceiver);
            } catch (IllegalArgumentException ignored) {}
            packageChangeReceiver = null;
        }
        unregisterDeviceControlStopReceiver();
        if (deviceControlIslandBridge != null) {
            deviceControlIslandBridge.hide();
        }
        Runnable removeWindows = () -> {
            finishApprovalInternal("deny");
            hideOverlayInternal();
        };
        if (Looper.myLooper() == Looper.getMainLooper()) {
            removeWindows.run();
        } else {
            mainHandler.post(removeWindows);
        }
        executor.shutdownNow();
        super.handleOnDestroy();
    }

    private static final class EdgeGlowView extends View {
        private final Paint outerAuraPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint midGlowPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint crispEdgePaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final RectF glowRect = new RectF();
        private final float cornerRadiusPx;

        EdgeGlowView(Context context) {
            super(context);
            // Render hardware-accelerated concentric glow strokes directly without LAYER_TYPE_SOFTWARE
            // (avoids allocating an 18-20 MB full-screen CPU bitmap per overlay session).
            float density = getResources().getDisplayMetrics().density;
            cornerRadiusPx = 22f * density;
            outerAuraPaint.setStyle(Paint.Style.STROKE);
            outerAuraPaint.setStrokeWidth(20f * density);
            outerAuraPaint.setColor(Color.argb(42, 230, 142, 170));

            midGlowPaint.setStyle(Paint.Style.STROKE);
            midGlowPaint.setStrokeWidth(10f * density);
            midGlowPaint.setColor(Color.argb(96, 230, 142, 170));

            crispEdgePaint.setStyle(Paint.Style.STROKE);
            crispEdgePaint.setStrokeWidth(4f * density);
            crispEdgePaint.setColor(Color.argb(220, 230, 142, 170));
        }

        @Override
        protected void onDraw(Canvas canvas) {
            float width = getWidth();
            float height = getHeight();
            if (width <= 0f || height <= 0f) return;
            drawStrokeRing(canvas, outerAuraPaint, width, height);
            drawStrokeRing(canvas, midGlowPaint, width, height);
            drawStrokeRing(canvas, crispEdgePaint, width, height);
        }

        private void drawStrokeRing(Canvas canvas, Paint strokePaint, float width, float height) {
            float inset = strokePaint.getStrokeWidth() * 0.5f;
            if (width <= inset * 2f || height <= inset * 2f) return;
            glowRect.set(inset, inset, width - inset, height - inset);
            float radius = Math.max(0f, cornerRadiusPx - inset * 0.35f);
            canvas.drawRoundRect(glowRect, radius, radius, strokePaint);
        }
    }
}
