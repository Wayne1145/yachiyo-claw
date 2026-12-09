package io.github.yachiyoclaw.model;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Bundle;
import android.os.Debug;
import android.os.IBinder;
import android.os.PerformanceHintManager;
import android.os.PowerManager;
import android.os.ResultReceiver;
import android.os.SystemClock;
import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;
import androidx.core.content.IntentCompat;
import io.github.yachiyoclaw.MainActivity;
import io.github.yachiyoclaw.R;
import io.github.yachiyoclaw.liveisland.LiveIslandNotificationEnhancer;
import io.github.yachiyoclaw.liveisland.LiveIslandScene;
import io.github.yachiyoclaw.liveisland.LiveIslandSpec;
import io.github.yachiyoclaw.liveisland.YachiyoLiveIslandPlugin;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import org.json.JSONArray;
import org.json.JSONObject;

/** Runs native model code in a disposable process so a vendor/native crash cannot kill the UI process. */
public final class LocalInferenceService extends Service {
    static final String EXTRA_REQUEST = "request";
    static final String EXTRA_EVENT_RECEIVER = "eventReceiver";
    static final String ACTION_CANCEL = "io.github.yachiyoclaw.model.CANCEL";
    static final String ACTION_UNLOAD = "io.github.yachiyoclaw.model.UNLOAD";
    static final String EXTRA_REQUEST_ID = "requestId";
    static final int EVENT_DELTA = 1;
    static final int EVENT_PROGRESS = 2;
    static final int EVENT_FINISHED = 3;
    static final String KEY_DELTA = "delta";
    static final String KEY_KIND = "kind";
    static final String KEY_STAGE = "stage";
    static final String KEY_PERCENT = "percent";
    static final String KEY_INDETERMINATE = "indeterminate";
    private static final String CHANNEL_ID = "yachiyo-local-inference";
    private static final String IDLE_CHANNEL_ID = "yachiyo-local-inference-idle";
    private static final String LIVE_ISLAND_ID = "local-model-inference";
    private static final int NOTIFICATION_ID = 4816;
    private static final long CANCEL_WATCHDOG_MS = 5_000L;
    private static final int MAX_CANCELLED_IDS = 64;
    private record PendingRequest(File requestFile, ResultReceiver eventReceiver) {}
    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final ScheduledExecutorService monitorExecutor = Executors.newSingleThreadScheduledExecutor();
    private final android.os.Handler mainHandler = new android.os.Handler(android.os.Looper.getMainLooper());
    private final AtomicLong activeGenerationId = new AtomicLong(0L);
    private final AtomicReference<String> activeRequestId = new AtomicReference<>("");
    private final AtomicReference<File> activeRequestFile = new AtomicReference<>(null);
    private final AtomicReference<ResultReceiver> activeEventReceiver = new AtomicReference<>(null);
    private final ConcurrentHashMap<String, PendingRequest> pendingRequests = new ConcurrentHashMap<>();
    private final Set<String> cancelledRequestIds = ConcurrentHashMap.newKeySet();
    private volatile String activeRuntime = "";
    private volatile boolean ggufBridgeReady = false;
    private volatile String loadedRuntime = "";
    private volatile String loadedModelPath = "";
    private volatile boolean loadedEager = false;
    private volatile long loadedModelBytes = 0L;
    private volatile long loadedResidentBytes = 0L;
    private volatile long loadedDurationMs = 0L;
    private volatile int latestStartId = -1;
    private volatile JSONObject loadedAcceleration = new JSONObject();
    private volatile Notification activeIslandNotificationSnapshot = null;
    private volatile String activeIslandText = "";
    private volatile String activeIslandShortText = "推理中";
    private volatile Integer activeIslandProgress = null;
    private volatile boolean activeIslandIndeterminate = true;
    private final AtomicBoolean serviceStopped = new AtomicBoolean(false);
    private BroadcastReceiver liveIslandPrefsReceiver = null;

    @Override public void onCreate() {
        super.onCreate();
        try {
            NotificationManager manager = getSystemService(NotificationManager.class);
            if (manager != null) {
                NotificationChannel activeChannel = new NotificationChannel(CHANNEL_ID, "本地模型推理", NotificationManager.IMPORTANCE_DEFAULT);
                activeChannel.setSound(null, null);
                activeChannel.enableVibration(false);
                activeChannel.enableLights(false);
                activeChannel.setShowBadge(false);
                activeChannel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
                manager.createNotificationChannel(activeChannel);

                // Warm-idle models stay resident quietly on IMPORTANCE_MIN without squatting Super Island.
                NotificationChannel idleChannel = new NotificationChannel(IDLE_CHANNEL_ID, "本地模型待机", NotificationManager.IMPORTANCE_MIN);
                idleChannel.setSound(null, null);
                idleChannel.enableVibration(false);
                idleChannel.enableLights(false);
                idleChannel.setShowBadge(false);
                idleChannel.setLockscreenVisibility(Notification.VISIBILITY_PRIVATE);
                manager.createNotificationChannel(idleChannel);
            }
        } catch (RuntimeException ignored) {
            // OEM notification restrictions must never prevent isolated inference startup.
        }
        registerLiveIslandPreferencesReceiver();
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        serviceStopped.set(false);
        latestStartId = startId;
        // Never extinguish an active Super Island when a secondary startForegroundService (e.g.
        // op="status" or queued request) arrives mid-loading/inference; only demote to idle when
        // no runtime is actively executing and no active island notification is live.
        if (activeRuntime.isEmpty() && activeIslandNotificationSnapshot == null) {
            demoteToIdleForeground(loadedModelPath.isEmpty() ? "本地模型运行时正在准备" : "本地模型已就绪");
        } else {
            acknowledgeActiveForeground();
        }
        if (intent != null && ACTION_CANCEL.equals(intent.getAction())) {
            String requestId = intent.getStringExtra(EXTRA_REQUEST_ID);
            String normalizedCancelId = requestId == null ? "" : requestId;
            if (!normalizedCancelId.isEmpty()) {
                if (cancelledRequestIds.size() >= MAX_CANCELLED_IDS) cancelledRequestIds.clear();
                cancelledRequestIds.add(normalizedCancelId);
            }
            String currentActiveId = activeRequestId.get();
            boolean matchesActive = normalizedCancelId.isEmpty()
                || currentActiveId == null
                || currentActiveId.isEmpty()
                || normalizedCancelId.equals(currentActiveId);
            if ("litert-lm".equals(activeRuntime) && matchesActive) {
                // Prefer cooperative LiteRT-LM cancellation so the warm Engine stays loaded across turns.
                final long generationToCancel = activeGenerationId.get();
                LiteRtLmRunner.cancel(normalizedCancelId);
                scheduleStuckCancelWatchdog(generationToCancel);
                return START_NOT_STICKY;
            }
            if ("llama.cpp".equals(activeRuntime) && matchesActive) {
                final long generationToCancel = activeGenerationId.get();
                if (ggufBridgeReady) GgufRunner.cancel(normalizedCancelId);
                scheduleStuckCancelWatchdog(generationToCancel);
                return START_NOT_STICKY;
            }
            if (matchesActive && ggufBridgeReady) {
                GgufRunner.cancel(normalizedCancelId);
            }
            if (activeRuntime.isEmpty() && loadedModelPath.isEmpty() && pendingRequests.isEmpty()) stopWhenIdle(startId);
            return START_NOT_STICKY;
        }
        if (intent != null && ACTION_UNLOAD.equals(intent.getAction())) {
            final long generationToCancel = activeGenerationId.get();
            if ("litert-lm".equals(activeRuntime)) {
                LiteRtLmRunner.cancel("");
                scheduleStuckCancelWatchdog(generationToCancel);
            } else if ("llama.cpp".equals(activeRuntime)) {
                if (ggufBridgeReady) GgufRunner.cancel("");
                scheduleStuckCancelWatchdog(generationToCancel);
            } else if (ggufBridgeReady) {
                GgufRunner.cancel("");
            }
            executor.execute(() -> {
                unloadAllModels();
                stopWhenIdle(startId);
            });
            return START_NOT_STICKY;
        }
        String request = intent == null ? null : intent.getStringExtra(EXTRA_REQUEST);
        String queuedRequestId = intent == null ? null : intent.getStringExtra(EXTRA_REQUEST_ID);
        ResultReceiver eventReceiver = extractEventReceiver(intent);
        if (request != null) {
            File requestFile = new File(request);
            pendingRequests.put(requestFile.getAbsolutePath(), new PendingRequest(requestFile, eventReceiver));
            executor.execute(() -> run(requestFile, queuedRequestId, startId, eventReceiver));
        } else if (activeRuntime.isEmpty() && loadedModelPath.isEmpty() && pendingRequests.isEmpty()) {
            stopWhenIdle(startId);
        }
        return START_NOT_STICKY;
    }

    @Override public void onTrimMemory(int level) {
        super.onTrimMemory(level);
        if (executor.isShutdown() || !activeRuntime.isEmpty() || !pendingRequests.isEmpty() || loadedModelPath.isEmpty()) return;
        final int startIdSnapshot = latestStartId;
        try {
            if (level >= TRIM_MEMORY_COMPLETE) {
                executor.execute(() -> {
                    if (!activeRuntime.isEmpty() || !pendingRequests.isEmpty()) return;
                    unloadAllModels();
                    mainHandler.post(() -> {
                        if (!activeRuntime.isEmpty() || !pendingRequests.isEmpty() || !loadedModelPath.isEmpty()) return;
                        if (startIdSnapshot > 0) {
                            if (stopSelfResult(startIdSnapshot)) {
                                serviceStopped.set(true);
                                activeIslandNotificationSnapshot = null;
                                stopForeground(STOP_FOREGROUND_REMOVE);
                            }
                        } else {
                            serviceStopped.set(true);
                            activeIslandNotificationSnapshot = null;
                            stopForeground(STOP_FOREGROUND_REMOVE);
                            stopSelf();
                        }
                    });
                });
            } else if (level >= TRIM_MEMORY_RUNNING_LOW && "litert-lm".equals(loadedRuntime)) {
                executor.execute(() -> {
                    if (activeRuntime.isEmpty()) LiteRtLmRunner.trimIdleCache();
                });
            }
        } catch (RejectedExecutionException ignored) {
            // Service is tearing down; ignore late trim callbacks.
        }
    }

    @Override public void onLowMemory() {
        super.onLowMemory();
        onTrimMemory(TRIM_MEMORY_COMPLETE);
    }

    private static ResultReceiver extractEventReceiver(Intent intent) {
        if (intent == null) return null;
        try {
            return IntentCompat.getParcelableExtra(intent, EXTRA_EVENT_RECEIVER, ResultReceiver.class);
        } catch (Throwable ignored) {
            return null;
        }
    }

    private void acknowledgeActiveForeground() {
        Notification snapshot = activeIslandNotificationSnapshot;
        if (snapshot == null) {
            // Guard against TOCTOU races where demoteToIdleForeground cleared the snapshot
            // right before activeRuntime reset; always satisfy startForegroundService().
            demoteToIdleForeground(loadedModelPath.isEmpty() ? "本地模型运行时正在准备" : "本地模型已就绪");
            return;
        }
        int foregroundType = Build.VERSION.SDK_INT >= 34 ? ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE : 0;
        try {
            ServiceCompat.startForeground(this, NOTIFICATION_ID, snapshot, foregroundType);
        } catch (RuntimeException ignored) {
            // Keep existing active foreground notification intact.
        }
    }

    private void registerLiveIslandPreferencesReceiver() {
        if (liveIslandPrefsReceiver != null) return;
        BroadcastReceiver receiver = new BroadcastReceiver() {
            @Override public void onReceive(Context context, Intent intent) {
                if (intent == null || !LiveIslandNotificationEnhancer.ACTION_PREFERENCES_CHANGED.equals(intent.getAction())) {
                    return;
                }
                LiveIslandNotificationEnhancer.onPreferencesChangedBroadcast(intent);
                if (serviceStopped.get() || activeIslandNotificationSnapshot == null || activeRuntime.isEmpty()) {
                    if (!LiveIslandNotificationEnhancer.isEnabled(LocalInferenceService.this)) {
                        LiveIslandNotificationEnhancer.markDismissed(LIVE_ISLAND_ID);
                    }
                    return;
                }
                String safeText = activeIslandText == null ? "" : activeIslandText;
                String safeShort = activeIslandShortText == null || activeIslandShortText.isBlank() ? "推理中" : activeIslandShortText;
                Integer progress = activeIslandProgress;
                boolean indeterminate = activeIslandIndeterminate;
                if (!LiveIslandNotificationEnhancer.isEnabled(LocalInferenceService.this)) {
                    LiveIslandNotificationEnhancer.emitOemEndFrameIfNeeded(
                        LocalInferenceService.this,
                        NOTIFICATION_ID,
                        baseActiveNotificationBuilder(safeText, progress, indeterminate),
                        localModelLiveIslandSpec(safeText, safeShort, progress, indeterminate)
                    );
                }
                if (serviceStopped.get() || activeIslandNotificationSnapshot == null || activeRuntime.isEmpty()) {
                    return;
                }
                try {
                    Notification updated = activeIslandNotification(safeText, safeShort, progress, indeterminate);
                    if (serviceStopped.get() || activeIslandNotificationSnapshot == null || activeRuntime.isEmpty()) {
                        return;
                    }
                    activeIslandNotificationSnapshot = updated;
                    NotificationManager manager = getSystemService(NotificationManager.class);
                    if (manager != null) manager.notify(NOTIFICATION_ID, updated);
                } catch (RuntimeException ignored) {
                    // Best-effort refresh when Live Island settings toggle mid-inference.
                }
            }
        };
        try {
            ContextCompat.registerReceiver(
                this,
                receiver,
                new IntentFilter(LiveIslandNotificationEnhancer.ACTION_PREFERENCES_CHANGED),
                ContextCompat.RECEIVER_NOT_EXPORTED
            );
            liveIslandPrefsReceiver = receiver;
        } catch (RuntimeException ignored) {
            liveIslandPrefsReceiver = null;
        }
    }

    private void unregisterLiveIslandPreferencesReceiver() {
        BroadcastReceiver receiver = liveIslandPrefsReceiver;
        liveIslandPrefsReceiver = null;
        if (receiver == null) return;
        try {
            unregisterReceiver(receiver);
        } catch (RuntimeException ignored) {}
    }

    private void promoteActiveIsland(String text, String shortText, Integer progress, boolean indeterminate) {
        activeIslandText = text == null ? "" : text;
        activeIslandShortText = shortText == null || shortText.isBlank() ? "推理中" : shortText;
        activeIslandProgress = progress;
        activeIslandIndeterminate = indeterminate;
        Notification notification = activeIslandNotification(
            activeIslandText,
            activeIslandShortText,
            activeIslandProgress,
            activeIslandIndeterminate
        );
        activeIslandNotificationSnapshot = notification;
        int foregroundType = Build.VERSION.SDK_INT >= 34 ? ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE : 0;
        try {
            ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, foregroundType);
        } catch (RuntimeException ignored) {
            try {
                NotificationManager manager = getSystemService(NotificationManager.class);
                if (manager != null) manager.notify(NOTIFICATION_ID, notification);
            } catch (RuntimeException ignoredAgain) {
                // Revoked notification permissions or OEM rate limits must never fail inference.
            }
        }
    }

    private void demoteToIdleForeground(String text) {
        activeIslandNotificationSnapshot = null;
        LiveIslandNotificationEnhancer.markDismissed(LIVE_ISLAND_ID);
        int foregroundType = Build.VERSION.SDK_INT >= 34 ? ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE : 0;
        try {
            ServiceCompat.startForeground(this, NOTIFICATION_ID, idleNotification(text), foregroundType);
        } catch (RuntimeException ignored) {
            // Android 12+ background FGS restrictions or OEM notification quirks must not crash inference.
        }
    }

    private void scheduleStuckCancelWatchdog(long generationId) {
        if (generationId <= 0L) return;
        monitorExecutor.schedule(() -> {
            if (("litert-lm".equals(activeRuntime) || "llama.cpp".equals(activeRuntime))
                && activeGenerationId.get() == generationId) {
                // Notify the cancelled active request and any queued next request BEFORE terminating
                // so a queued turn retries on the same GPU backend instead of falsely quarantining GPU.
                File currentFile = activeRequestFile.get();
                if (currentFile != null) {
                    try {
                        Files.write(
                            new File(currentFile.getPath() + ".error").toPath(),
                            "local_inference_cancelled".getBytes(StandardCharsets.US_ASCII)
                        );
                    } catch (Throwable ignored) {}
                }
                sendReceiverEvent(activeEventReceiver.get(), EVENT_FINISHED, Bundle.EMPTY);
                for (PendingRequest pending : pendingRequests.values()) {
                    try {
                        Files.write(
                            new File(pending.requestFile.getPath() + ".error").toPath(),
                            LiteRtSessionPolicy.ERROR_PROCESS_RESTARTING.getBytes(StandardCharsets.US_ASCII)
                        );
                    } catch (Throwable ignored) {}
                    sendReceiverEvent(pending.eventReceiver, EVENT_FINISHED, Bundle.EMPTY);
                }
                // Fallback only if the vendor delegate hangs inside native decode and ignores cancelProcess().
                android.os.Process.killProcess(android.os.Process.myPid());
            }
        }, CANCEL_WATCHDOG_MS, TimeUnit.MILLISECONDS);
    }

    private void unloadAllModels() {
        if (ggufBridgeReady) {
            try { GgufRunner.unload(); } catch (Throwable ignored) {}
        }
        try { LiteRtLmRunner.unload(); } catch (Throwable ignored) {}
        try { MediaPipeTextEmbeddingRunner.unload(); } catch (Throwable ignored) {}
        clearLoadedState();
    }

    private void clearLoadedState() {
        loadedRuntime = "";
        loadedModelPath = "";
        loadedEager = false;
        loadedModelBytes = 0L;
        loadedResidentBytes = 0L;
        loadedDurationMs = 0L;
        loadedAcceleration = new JSONObject();
    }

    private void stopWhenIdle(int startId) {
        // Serialize notification removal with onStartCommand and keep newer starts in foreground.
        mainHandler.post(() -> {
            if (stopSelfResult(startId)) {
                serviceStopped.set(true);
                activeIslandNotificationSnapshot = null;
                LiveIslandNotificationEnhancer.markDismissed(LIVE_ISLAND_ID);
                stopForeground(STOP_FOREGROUND_REMOVE);
            }
        });
    }

    @Override public void onTimeout(int startId, int fgsType) {
        // Android 15+ FGS timeout contract: cooperatively cancel native decode, clear notification,
        // and stop cleanly instead of crashing with RemoteServiceException.
        serviceStopped.set(true);
        activeIslandNotificationSnapshot = null;
        LiveIslandNotificationEnhancer.markDismissed(LIVE_ISLAND_ID);
        if ("litert-lm".equals(activeRuntime)) {
            LiteRtLmRunner.cancel("");
        } else if ("llama.cpp".equals(activeRuntime) && ggufBridgeReady) {
            GgufRunner.cancel("");
        }
        try {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } catch (RuntimeException ignored) {}
        stopSelf(startId);
    }

    @Override public IBinder onBind(Intent intent) { return null; }
    @Override public void onDestroy() {
        serviceStopped.set(true);
        activeIslandNotificationSnapshot = null;
        unregisterLiveIslandPreferencesReceiver();
        LiveIslandNotificationEnhancer.markDismissed(LIVE_ISLAND_ID);
        pendingRequests.clear();
        cancelledRequestIds.clear();
        // Cancel active inference before tearing down so unloadAllModels() cannot block behind
        // an in-flight infer() lock, and run model teardown off the main thread to prevent ANR.
        if ("litert-lm".equals(activeRuntime) || "litert-lm".equals(loadedRuntime)) {
            try { LiteRtLmRunner.cancel(""); } catch (Throwable ignored) {}
        }
        if (ggufBridgeReady) {
            try { GgufRunner.cancel(""); } catch (Throwable ignored) {}
        }
        monitorExecutor.shutdownNow();
        executor.shutdownNow();
        Thread unloadThread = new Thread(this::unloadAllModels, "local-model-unload");
        unloadThread.setDaemon(true);
        unloadThread.start();
        super.onDestroy();
    }

    private Notification.Builder baseActiveNotificationBuilder(String safeText, Integer progress, boolean indeterminate) {
        Notification.Builder builder = new Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_launcher_monochrome)
            .setContentTitle("Yachiyo Claw 本地模型")
            .setContentText(safeText)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(Notification.CATEGORY_PROGRESS)
            .setContentIntent(launchPendingIntent());
        android.graphics.drawable.Icon largeIcon = io.github.yachiyoclaw.liveisland.XiaomiHyperIslandPayload.resolveLargeAppIcon(this);
        if (largeIcon != null) {
            builder.setLargeIcon(largeIcon);
        }
        if (progress != null) {
            builder.setProgress(100, Math.max(0, Math.min(100, progress)), indeterminate);
        } else if (indeterminate) {
            builder.setProgress(0, 0, true);
        }
        return builder;
    }

    private LiveIslandSpec localModelLiveIslandSpec(String safeText, String safeShort, Integer progress, boolean indeterminate) {
        return LiveIslandSpec.forLocalModel(
            LIVE_ISLAND_ID,
            "Yachiyo Claw 本地模型",
            safeText,
            safeShort,
            progress,
            indeterminate,
            true
        );
    }

    private Notification activeIslandNotification(String text, String shortText, Integer progress, boolean indeterminate) {
        String safeText = text == null ? "" : text;
        String safeShort = shortText == null || shortText.isBlank() ? "推理中" : shortText;
        Notification.Builder builder = baseActiveNotificationBuilder(safeText, progress, indeterminate);
        LiveIslandNotificationEnhancer.enhance(
            this,
            builder,
            localModelLiveIslandSpec(safeText, safeShort, progress, indeterminate)
        );
        return LiveIslandNotificationEnhancer.buildAndVerify(builder);
    }

    private Notification idleNotification(String text) {
        String safeText = text == null ? "" : text;
        Notification.Builder builder = new Notification.Builder(this, IDLE_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_launcher_monochrome)
            .setContentTitle("Yachiyo Claw 本地模型")
            .setContentText(safeText)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(Notification.CATEGORY_SERVICE)
            .setContentIntent(launchPendingIntent());
        android.graphics.drawable.Icon largeIcon = io.github.yachiyoclaw.liveisland.XiaomiHyperIslandPayload.resolveLargeAppIcon(this);
        if (largeIcon != null) {
            builder.setLargeIcon(largeIcon);
        }
        return builder.build();
    }

    private PendingIntent launchPendingIntent() {
        Intent launch = new Intent(this, MainActivity.class)
            .setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP)
            .putExtra(YachiyoLiveIslandPlugin.EXTRA_LIVE_ISLAND_ID, LIVE_ISLAND_ID)
            .putExtra(YachiyoLiveIslandPlugin.EXTRA_LIVE_ISLAND_SCENE, LiveIslandScene.LOCAL_MODEL.getWireValue());
        return PendingIntent.getActivity(
            this,
            NOTIFICATION_ID,
            launch,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
    }

    private void run(File requestFile, String queuedRequestId, int startId, ResultReceiver eventReceiver) {
        pendingRequests.remove(requestFile.getAbsolutePath());
        activeRequestFile.set(requestFile);
        activeEventReceiver.set(eventReceiver);
        if (queuedRequestId != null && !queuedRequestId.isEmpty()) {
            activeRequestId.set(queuedRequestId);
        }
        PowerManager.WakeLock wakeLock = null;
        PerformanceHintManager.Session hintSession = null;
        int previousThreadPriority = Integer.MIN_VALUE;
        long workStartedNanos = System.nanoTime();
        try {
            previousThreadPriority = android.os.Process.getThreadPriority(android.os.Process.myTid());
            android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_DISPLAY);
        } catch (Throwable ignored) {
            previousThreadPriority = Integer.MIN_VALUE;
        }
        try {
            PowerManager powerManager = getSystemService(PowerManager.class);
            if (powerManager != null) {
                wakeLock = powerManager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, getPackageName() + ":local-model");
                wakeLock.acquire(TimeUnit.MINUTES.toMillis(30));
            }
        } catch (Throwable ignored) {
            wakeLock = null;
        }
        if (Build.VERSION.SDK_INT >= 31) {
            try {
                PerformanceHintManager hintManager = getSystemService(PerformanceHintManager.class);
                if (hintManager != null) {
                    hintSession = hintManager.createHintSession(new int[] { android.os.Process.myTid() }, 16_666_667L);
                }
            } catch (Throwable ignored) {
                // OEM ADPF HAL quirks must never crash the inference worker thread.
                hintSession = null;
            }
        }
        File resultTemp = new File(requestFile.getPath() + ".result.tmp");
        File resultFile = new File(requestFile.getPath() + ".result");
        File errorFile = new File(requestFile.getPath() + ".error");
        File heartbeatFile = new File(requestFile.getPath() + ".heartbeat");
        File progressFile = new File(requestFile.getPath() + ".progress");
        File streamFile = new File(requestFile.getPath() + ".stream");
        streamFile.delete();
        AtomicReference<String> stage = new AtomicReference<>("starting");
        AtomicReference<String> lastPushedStage = new AtomicReference<>("");
        AtomicInteger lastPushedPercent = new AtomicInteger(-1);
        AtomicBoolean lastPushedIndeterminate = new AtomicBoolean(false);
        final long opStartedAt = SystemClock.elapsedRealtime();
        ScheduledFuture<?> monitor = monitorExecutor.scheduleAtFixedRate(() -> {
            try {
                Files.write(heartbeatFile.toPath(), Long.toString(System.currentTimeMillis()).getBytes(StandardCharsets.US_ASCII));
                String currentStage = stage.get();
                boolean indeterminate = false;
                int percent;
                if ("llama.cpp".equals(activeRuntime)) {
                    percent = Math.round(GgufRunner.loadProgress() * 100.0F);
                    // mmap loads report no callback progress until weights are touched.
                    indeterminate = "loading".equals(currentStage) && percent <= 0;
                } else if ("ready".equals(currentStage) || "generating".equals(currentStage)) {
                    percent = 100;
                } else {
                    percent = 15;
                }
                if ("litert-lm".equals(activeRuntime) && "loading".equals(currentStage)) {
                    // LiteRT-LM engine initialization (OpenCL shader/NPU graph compile) exposes no
                    // progress callback. Report an indeterminate state with a slow bounded creep so
                    // the UI never shows a frozen bar.
                    indeterminate = true;
                    long elapsedSeconds = (SystemClock.elapsedRealtime() - opStartedAt) / 1000L;
                    percent = (int) Math.min(90L, 15L + elapsedSeconds / 2L);
                }
                int clampedPercent = Math.max(0, Math.min(100, percent));
                if (eventReceiver != null) {
                    boolean changed = !currentStage.equals(lastPushedStage.get())
                        || clampedPercent != lastPushedPercent.get()
                        || indeterminate != lastPushedIndeterminate.get();
                    if (changed) {
                        lastPushedStage.set(currentStage);
                        lastPushedPercent.set(clampedPercent);
                        lastPushedIndeterminate.set(indeterminate);
                        Bundle progressBundle = new Bundle(3);
                        progressBundle.putString(KEY_STAGE, currentStage);
                        progressBundle.putInt(KEY_PERCENT, clampedPercent);
                        progressBundle.putBoolean(KEY_INDETERMINATE, indeterminate);
                        sendReceiverEvent(eventReceiver, EVENT_PROGRESS, progressBundle);
                    }
                } else {
                    JSONObject progress = new JSONObject()
                        .put("stage", currentStage)
                        .put("percent", clampedPercent)
                        .put("indeterminate", indeterminate);
                    Files.write(progressFile.toPath(), progress.toString().getBytes(StandardCharsets.UTF_8));
                }
            } catch (Throwable ignored) {
                // The caller also has an overall timeout; progress reporting must never abort inference.
            }
        }, 0L, 250L, TimeUnit.MILLISECONDS);
        try {
            if (queuedRequestId != null && !queuedRequestId.isEmpty() && cancelledRequestIds.remove(queuedRequestId)) {
                throw new IllegalStateException("local_inference_cancelled");
            }
            JSONObject request = new JSONObject(new String(Files.readAllBytes(requestFile.toPath()), StandardCharsets.UTF_8));
            String op = request.optString("op", "chat");
            String modelPath = request.getString("modelPath");
            String requestId = request.optString("requestId");
            activeRequestId.set(requestId == null ? "" : requestId);
            if (requestId != null && !requestId.isEmpty() && cancelledRequestIds.remove(requestId)) {
                throw new IllegalStateException("local_inference_cancelled");
            }
            JSONObject configuration = request.optJSONObject("configuration");
            if (configuration == null) configuration = new JSONObject();
            String selectedBackend = configuration.optString("selectedBackend", AccelerationPolicy.BACKEND_CPU);
            int cpuThreads = Math.max(1, configuration.optInt("cpuThreads", AccelerationRuntimeSupport.preferredCpuThreads()));
            int gpuLayers = Math.max(0, configuration.optInt("gpuLayers", 0));
            boolean declaredNpuCompatible = configuration.optBoolean("declaredNpuCompatible", false);
            long totalRamBytes = request.optLong("totalRamBytes", 0L);
            int requestedContextTokens = request.optInt("maxContextTokens", 0);
            int liteRtContextTokens = LocalModelMemoryPolicy.recommendedLiteRtContextTokens(totalRamBytes, requestedContextTokens);
            int ggufContextTokens = LocalModelMemoryPolicy.recommendedGgufContextTokens(totalRamBytes, requestedContextTokens);
            boolean enableThinking = request.optBoolean("enableThinking", false);
            boolean ephemeral = request.optBoolean("ephemeral", false);
            String sessionId = request.optString("sessionId", "");
            boolean binderTransport = eventReceiver != null;
            JSONObject result;
            if ("benchmark".equals(op)) {
                stage.set("benchmarking");
                // Free any resident model before benchmarking so large models never double-allocate RAM.
                unloadAllModels();
                result = benchmark(request, modelPath);
            } else if ("embed".equals(op)) {
                stage.set("embedding");
                JSONArray vectors = MediaPipeTextEmbeddingRunner.embed(this, modelPath, request.getJSONArray("texts"));
                result = new JSONObject().put("embeddings", vectors);
            } else if ("load".equals(op)) {
                stage.set("loading");
                promoteActiveIsland("正在加载本地模型…", "加载中", null, true);
                long loadStartedAt = SystemClock.elapsedRealtime();
                boolean eager = request.optBoolean("eager", false);
                if (LocalModelFormat.isLiteRtLm("", modelPath)) {
                    activeRuntime = "litert-lm";
                    activeGenerationId.incrementAndGet();
                    LiteRtLmRunner.load(this, modelPath, selectedBackend, declaredNpuCompatible, cpuThreads, liteRtContextTokens);
                    loadedRuntime = "litert-lm";
                    eager = true;
                } else if (LocalModelFormat.isRunnableGgufPath(modelPath)) {
                    prepareGgufRuntime();
                    GgufRunner.load(modelPath, request.optString("requestId"), eager, gpuLayers, cpuThreads);
                    loadedRuntime = "llama.cpp";
                } else throw new IllegalArgumentException("local_model_not_chat_model");
                loadedModelPath = modelPath;
                loadedEager = eager;
                loadedModelBytes = new File(modelPath).length();
                loadedDurationMs = Math.max(0L, SystemClock.elapsedRealtime() - loadStartedAt);
                loadedResidentBytes = processResidentBytes();
                loadedAcceleration = accelerationResult(configuration, cpuThreads, loadedResidentBytes, binderTransport);
                stage.set("ready");
                demoteToIdleForeground("本地模型已加载到内存");
                result = runtimeResult(true);
            } else if ("status".equals(op)) {
                boolean loaded = !loadedModelPath.isEmpty() && loadedModelPath.equals(modelPath);
                JSONArray modelPaths = request.optJSONArray("modelPaths");
                if (!loaded && modelPaths != null) for (int index = 0; index < modelPaths.length(); index++) {
                    if (loadedModelPath.equals(modelPaths.optString(index))) { loaded = true; break; }
                }
                stage.set(loaded ? "ready" : "idle");
                result = runtimeResult(loaded);
            } else {
                JSONArray messages = request.getJSONArray("messages");
                JSONObject tools = request.optJSONObject("tools");
                if (tools == null) tools = new JSONObject();
                int defaultMaxTokens = ephemeral ? 384 : 2048;
                int rawMaxTokens = request.optInt("maxTokens", defaultMaxTokens);
                int maxTokens = rawMaxTokens > 0 ? rawMaxTokens : defaultMaxTokens;
                boolean startsPreOpenedThinking = request.optBoolean("startsPreOpenedThinking", false);
                boolean retainedEagerLoad = loadedModelPath.equals(modelPath) && loadedEager;
                StreamDeltaBatcher deltaBatcher = binderTransport
                    ? new StreamDeltaBatcher((kind, chunk) -> {
                        Bundle deltaBundle = new Bundle(2);
                        deltaBundle.putString(KEY_KIND, kind);
                        deltaBundle.putString(KEY_DELTA, chunk);
                        sendReceiverEvent(eventReceiver, EVENT_DELTA, deltaBundle);
                    })
                    : null;
                ThinkingStreamSplitter.DeltaConsumer binderDeltaConsumer = deltaBatcher == null ? null
                    : (kind, piece) -> {
                        long nowMs = SystemClock.elapsedRealtime();
                        if (ThinkingStreamSplitter.KIND_RESET.equals(kind)) {
                            deltaBatcher.flush(nowMs);
                            Bundle resetBundle = new Bundle(2);
                            resetBundle.putString(KEY_KIND, ThinkingStreamSplitter.KIND_RESET);
                            resetBundle.putString(KEY_DELTA, "");
                            sendReceiverEvent(eventReceiver, EVENT_DELTA, resetBundle);
                        } else {
                            deltaBatcher.append(kind, piece, nowMs);
                        }
                    };
                JSONArray events;
                JSONObject liteRtResult = null;
                if (LocalModelFormat.isLiteRtLm("", modelPath)) {
                    activeRuntime = "litert-lm";
                    activeGenerationId.incrementAndGet();
                    boolean warm = loadedModelPath.equals(modelPath);
                    stage.set(warm ? "generating" : "loading");
                    promoteActiveIsland(
                        warm ? "本地模型正在推理生成…" : "正在加载本地模型…",
                        warm ? "推理中" : "加载中",
                        null,
                        true
                    );
                    LiteRtLmRunner.DeltaListener deltaListener = binderDeltaConsumer == null ? null
                        : binderDeltaConsumer::accept;
                    liteRtResult = LiteRtLmRunner.infer(
                        this, modelPath, messages, tools, requestId, maxTokens,
                        selectedBackend, declaredNpuCompatible, cpuThreads,
                        deltaBatcher == null ? streamFile.getAbsolutePath() : "",
                        liteRtContextTokens, enableThinking, sessionId, ephemeral, deltaListener);
                    if (deltaBatcher != null) deltaBatcher.flush(SystemClock.elapsedRealtime());
                    events = liteRtResult.getJSONArray("events");
                    loadedRuntime = "litert-lm";
                    retainedEagerLoad = true;
                } else if (LocalModelFormat.isRunnableGgufPath(modelPath)) {
                    prepareGgufRuntime();
                    boolean warm = loadedModelPath.equals(modelPath);
                    stage.set(warm ? "generating" : "loading");
                    promoteActiveIsland(
                        warm ? "本地模型正在推理生成…" : "正在加载本地模型…",
                        warm ? "推理中" : "加载中",
                        null,
                        true
                    );
                    JSONArray preparedMessages = LocalToolProtocol.prepareMessages(messages, tools, ggufContextTokens);
                    ThinkingStreamSplitter thinkingSplitter = binderDeltaConsumer == null
                        ? null
                        : new ThinkingStreamSplitter(enableThinking, startsPreOpenedThinking);
                    GgufRunner.TokenCallback tokenCallback = binderDeltaConsumer == null ? null
                        : chunk -> thinkingSplitter.push(chunk, binderDeltaConsumer);
                    String text = GgufRunner.infer(
                        modelPath, preparedMessages, maxTokens, requestId, gpuLayers, cpuThreads,
                        deltaBatcher == null ? streamFile.getAbsolutePath() : null,
                        enableThinking, ephemeral, tokenCallback, ggufContextTokens);
                    if (thinkingSplitter != null) {
                        thinkingSplitter.finish(binderDeltaConsumer);
                    }
                    if (deltaBatcher != null) deltaBatcher.flush(SystemClock.elapsedRealtime());
                    ThinkingStreamSplitter.Result split = ThinkingStreamSplitter.split(text, enableThinking, startsPreOpenedThinking);
                    JSONArray parsed = LocalToolProtocol.parseEvents(split.text(), tools, requestId);
                    if (enableThinking && !split.reasoning().isEmpty()) {
                        events = new JSONArray();
                        events.put(new JSONObject().put("type", "reasoning").put("text", split.reasoning()));
                        for (int index = 0; index < parsed.length(); index++) {
                            events.put(parsed.get(index));
                        }
                    } else {
                        events = parsed;
                    }
                    loadedRuntime = "llama.cpp";
                }
                else throw new IllegalArgumentException("local_model_not_chat_model");
                loadedModelPath = modelPath;
                loadedEager = retainedEagerLoad;
                if (!retainedEagerLoad) loadedDurationMs = 0L;
                loadedModelBytes = new File(modelPath).length();
                loadedResidentBytes = processResidentBytes();
                loadedAcceleration = accelerationResult(configuration, cpuThreads, loadedResidentBytes, binderTransport);
                if (liteRtResult != null) {
                    loadedAcceleration.put("firstTokenMs", liteRtResult.optLong("firstTokenMs"))
                        .put("firstTextMs", liteRtResult.optLong("firstTextMs"))
                        .put("prefillTokensPerSecond", liteRtResult.optDouble("prefillTokensPerSecond", 0.0))
                        .put("decodeTokensPerSecond", liteRtResult.optDouble("decodeTokensPerSecond", 0.0))
                        .put("inputTokens", liteRtResult.optInt("inputTokens", 0))
                        .put("outputTokens", liteRtResult.optInt("outputTokens", 0))
                        .put("reusedConversation", liteRtResult.optBoolean("reusedConversation"))
                        .put("speculativeDecoding", liteRtResult.optBoolean("speculativeDecoding"));
                }
                stage.set("ready");
                demoteToIdleForeground(loadedEager ? "本地模型已完整加载到内存" : "本地模型已就绪（按需映射）");
                result = new JSONObject().put("events", events)
                    .put("acceleration", loadedAcceleration);
            }
            // Write then rename so the UI process never observes a half-written result file.
            Files.write(resultTemp.toPath(), result.toString().getBytes(StandardCharsets.UTF_8));
            Files.move(resultTemp.toPath(), resultFile.toPath(), StandardCopyOption.REPLACE_EXISTING);
            sendReceiverEvent(eventReceiver, EVENT_FINISHED, Bundle.EMPTY);
        } catch (Throwable error) {
            // Only Java-level faults land here; a native SIGSEGV kills just this process and is detected by the caller.
            try { Files.write(errorFile.toPath(), safe(error).getBytes(StandardCharsets.US_ASCII)); } catch (Exception ignored) {}
            sendReceiverEvent(eventReceiver, EVENT_FINISHED, Bundle.EMPTY);
        } finally {
            if (previousThreadPriority != Integer.MIN_VALUE) {
                try { android.os.Process.setThreadPriority(previousThreadPriority); } catch (Throwable ignored) {}
            }
            if (hintSession != null) {
                try {
                    hintSession.reportActualWorkDuration(Math.max(1L, System.nanoTime() - workStartedNanos));
                    hintSession.close();
                } catch (Throwable ignored) {}
            }
            if (wakeLock != null && wakeLock.isHeld()) {
                try { wakeLock.release(); } catch (Throwable ignored) {}
            }
            monitor.cancel(true);
            activeRuntime = "";
            activeRequestId.set("");
            activeRequestFile.set(null);
            activeEventReceiver.set(null);
            resultTemp.delete();
            heartbeatFile.delete();
            progressFile.delete();
            // Do not delete streamFile here: the UI process drains any final trailing bytes after seeing resultFile
            // and deletes streamFile in its own finally block.
            requestFile.delete();
            if (loadedModelPath.isEmpty()) {
                stopWhenIdle(startId);
            } else if (pendingRequests.isEmpty()) {
                // Ensure error/cancel exits never leave the Super Island stuck in active state.
                demoteToIdleForeground(loadedEager ? "本地模型已完整加载到内存" : "本地模型已就绪");
            }
        }
    }

    private static void sendReceiverEvent(ResultReceiver receiver, int eventCode, Bundle payload) {
        if (receiver == null) return;
        try {
            receiver.send(eventCode, payload);
        } catch (Throwable ignored) {
            // Caller process may have restarted or timed out; IPC notification must never fail inference.
        }
    }

    private static String safe(Throwable error) { String value = error.getMessage(); return value != null && value.matches("[A-Za-z0-9._-]{1,120}") ? value : "local_inference_failed"; }

    private JSONObject runtimeResult(boolean loaded) throws org.json.JSONException {
        return new JSONObject()
            .put("loaded", loaded)
            .put("runtime", loaded ? loadedRuntime : "")
            .put("eager", loaded && loadedEager)
            .put("modelBytes", loaded ? loadedModelBytes : 0L)
            .put("residentBytes", loaded ? loadedResidentBytes : 0L)
            .put("loadDurationMs", loaded ? loadedDurationMs : 0L)
            .put("acceleration", loaded ? loadedAcceleration : new JSONObject());
    }

    private JSONObject benchmark(JSONObject request, String modelPath) throws Exception {
        String backend = AccelerationPolicy.normalizeBackend(request.optString("backend"));
        int cpuThreads = Math.max(1, request.optInt("cpuThreads", AccelerationRuntimeSupport.preferredCpuThreads()));
        boolean npuCompatible = request.optBoolean("declaredNpuCompatible", false);
        String benchmarkMode = AccelerationPolicy.normalizeMode(request.optString("benchmarkMode"));
        String benchmarkPhase = request.optString("benchmarkPhase", "verify");
        JSONObject result;
        if (LocalModelFormat.isLiteRtLm("", modelPath)) {
            activeRuntime = "litert-lm";
            result = LiteRtLmRunner.benchmarkBackend(
                this, modelPath, backend, npuCompatible, cpuThreads, benchmarkMode, benchmarkPhase);
            result.put("gpuLayers", 0).put("cpuThreads", cpuThreads);
        } else if (LocalModelFormat.isRunnableGgufPath(modelPath)) {
            prepareGgufRuntime();
            int layerCount = GgufRunner.layerCount(modelPath);
            int percent = Math.max(0, Math.min(100, request.optInt("gpuLayerPercent", 0)));
            int layers = AccelerationPolicy.BACKEND_GPU.equals(backend)
                ? Math.max(1, (int) Math.floor(layerCount * percent / 100.0d)) : 0;
            long loadStarted = SystemClock.elapsedRealtime();
            GgufRunner.load(modelPath, "benchmark-load", false, layers, cpuThreads);
            long initializationMs = Math.max(0L, SystemClock.elapsedRealtime() - loadStarted);
            JSONArray messages = new JSONArray().put(new JSONObject()
                .put("role", "user").put("content", "Reply with a concise factual sentence about Android."));
            int benchmarkTokens = "verify".equals(benchmarkPhase)
                || AccelerationPolicy.MODE_EXTREME.equals(benchmarkMode) ? 32 : 12;
            GgufRunner.infer(modelPath, messages, benchmarkTokens, "benchmark-infer", layers, cpuThreads, null, false);
            result = GgufRunner.runtimeMetrics()
                .put("initializationMs", initializationMs)
                .put("backend", layers > 0 ? AccelerationPolicy.BACKEND_GPU : AccelerationPolicy.BACKEND_CPU)
                .put("gpuLayers", layers)
                .put("cpuThreads", cpuThreads);
            if (layers > 0 && !result.optString("activeBackend").contains("GPU")) {
                throw new IllegalStateException("gpu_benchmark_fell_back");
            }
        } else {
            throw new IllegalArgumentException("local_model_not_chat_model");
        }
        return result
            .put("modelPath", modelPath)
            .put("residentBytes", processResidentBytes())
            .put("thermalStatus", AccelerationRuntimeSupport.thermalStatus(this));
    }

    private JSONObject accelerationResult(JSONObject configuration, int cpuThreads, long residentBytes, boolean binderTransport) throws Exception {
        JSONObject profile = configuration.optJSONObject("profile");
        JSONObject result = profile == null || profile.optJSONObject("selected") == null
            ? new JSONObject() : new JSONObject(profile.optJSONObject("selected").toString());
        result.put("requestedBackend", configuration.optString("requestedBackend", AccelerationPolicy.BACKEND_AUTO));
        result.put("mode", configuration.optString("mode", AccelerationPolicy.MODE_AUTO));
        result.put("modelVariant", configuration.optString("modelVariant"));
        result.put("thermalStatus", AccelerationRuntimeSupport.thermalStatus(this));
        result.put("cpuThreads", cpuThreads);
        result.put("residentBytes", residentBytes);
        result.put("ipcTransport", binderTransport ? "binder" : "file");
        String policyFallback = configuration.optString("policyFallbackReason");
        if ("litert-lm".equals(loadedRuntime)) {
            result.put("activeBackend", LiteRtLmRunner.activeBackend());
            result.put("speculativeDecoding", LiteRtLmRunner.speculativeDecodingActive());
            String runtimeFallback = LiteRtLmRunner.fallbackReason();
            result.put("fallbackReason", runtimeFallback == null || runtimeFallback.isBlank() ? policyFallback : runtimeFallback);
        } else if ("llama.cpp".equals(loadedRuntime)) {
            JSONObject runtime = GgufRunner.runtimeMetrics();
            for (java.util.Iterator<String> keys = runtime.keys(); keys.hasNext();) {
                String key = keys.next();
                result.put(key, runtime.opt(key));
            }
            if (result.optString("fallbackReason").isBlank()) result.put("fallbackReason", policyFallback);
        }
        return result;
    }

    private void prepareGgufRuntime() {
        if (!ggufBridgeReady) {
            // Loading a large native bridge may briefly block its first caller. Keep the heartbeat
            // independent until class initialization has completed so a cold start is not a crash.
            GgufRunner.loadProgress();
            ggufBridgeReady = true;
        }
        activeRuntime = "llama.cpp";
        activeGenerationId.incrementAndGet();
    }

    private static long processResidentBytes() {
        Debug.MemoryInfo memory = new Debug.MemoryInfo();
        Debug.getMemoryInfo(memory);
        return Math.max(0L, memory.getTotalPss()) * 1024L;
    }
}
