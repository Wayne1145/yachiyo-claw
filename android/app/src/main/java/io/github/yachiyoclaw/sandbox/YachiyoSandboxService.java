package io.github.yachiyoclaw.sandbox;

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
import android.graphics.drawable.Icon;
import android.os.Build;
import android.os.IBinder;
import android.os.SystemClock;
import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;
import io.github.yachiyoclaw.MainActivity;
import io.github.yachiyoclaw.R;
import io.github.yachiyoclaw.liveisland.LiveIslandNotificationEnhancer;
import io.github.yachiyoclaw.liveisland.LiveIslandScene;
import io.github.yachiyoclaw.liveisland.LiveIslandSpec;
import io.github.yachiyoclaw.liveisland.XiaomiHyperIslandPayload;
import io.github.yachiyoclaw.liveisland.YachiyoLiveIslandPlugin;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

/** Owns persistent PRoot jobs outside the Activity/WebView lifecycle. */
public final class YachiyoSandboxService extends Service {
    static final String ACTION_START = "io.github.yachiyoclaw.sandbox.START";
    static final String ACTION_STOP = "io.github.yachiyoclaw.sandbox.STOP";
    static final String EXTRA_JOB_ID = "jobId";
    private static final String CHANNEL_ID = "yachiyo_sandbox_jobs";
    private static final int NOTIFICATION_ID = 4102;

    private final ExecutorService executor = Executors.newCachedThreadPool();
    private final Map<String, Process> active = new ConcurrentHashMap<>();
    private final Set<String> launching = ConcurrentHashMap.newKeySet();
    private SandboxJobStore store;
    private BroadcastReceiver liveIslandPrefsReceiver;
    private volatile String currentNotificationText = "Linux 沙箱后台任务正在运行";

    @Override public void onCreate() {
        super.onCreate();
        store = new SandboxJobStore(this);
        createChannel();
        registerLiveIslandPreferencesReceiver();
        if (!promoteToForeground(currentNotificationText)) {
            // If Android 12+ background FGS restriction rejects startForeground, exit immediately
            // rather than waiting 5s for ForegroundServiceDidNotStartInTimeException.
            stopSelf();
            return;
        }
        try { store.reconcile(System.currentTimeMillis()); } catch (Exception ignored) {}
        executor.execute(this::recoverQueuedJobs);
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null) {
            if (!promoteToForeground("Linux 沙箱后台任务正在运行")) {
                stopSelf(startId);
                return START_NOT_STICKY;
            }
            return START_STICKY;
        }
        String action = intent.getAction();
        String id = intent.getStringExtra(EXTRA_JOB_ID);
        if (ACTION_STOP.equals(action)) {
            if (id != null && id.matches("[A-Za-z0-9_-]{8,80}")) {
                stopJob(id);
            } else {
                stopIfIdle();
            }
            return START_NOT_STICKY;
        }
        if (!promoteToForeground("Linux 沙箱后台任务正在运行")) {
            stopSelf(startId);
            return START_NOT_STICKY;
        }
        if (id == null || !id.matches("[A-Za-z0-9_-]{8,80}")) return START_STICKY;
        if (ACTION_START.equals(action)) scheduleJob(id);
        return START_STICKY;
    }

    @Override public void onTimeout(int startId, int fgsType) {
        LiveIslandNotificationEnhancer.markDismissed("sandbox-jobs");
        try {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } catch (RuntimeException ignored) {}
        stopSelf(startId);
    }

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override public void onDestroy() {
        // Android may recreate this START_STICKY service. Never turn Activity destruction into job cancellation.
        unregisterLiveIslandPreferencesReceiver();
        LiveIslandNotificationEnhancer.markDismissed("sandbox-jobs");
        executor.shutdown();
        super.onDestroy();
    }

    static void start(Context context, String id) {
        Intent intent = new Intent(context, YachiyoSandboxService.class).setAction(ACTION_START).putExtra(EXTRA_JOB_ID, id);
        try {
            context.startForegroundService(intent);
        } catch (IllegalStateException foregroundBlocked) {
            try {
                context.startService(intent);
            } catch (IllegalStateException | SecurityException ignored) {
                // Job remains persisted as queued and can be recovered on next foreground resume.
            }
        }
    }

    static void stop(Context context, String id) {
        // Never use startForegroundService() for a stop command: if the service is already
        // stopped or app is in background, FGS startup would throw or miss the 5s startForeground window.
        Intent intent = new Intent(context, YachiyoSandboxService.class).setAction(ACTION_STOP).putExtra(EXTRA_JOB_ID, id);
        try {
            context.startService(intent);
        } catch (IllegalStateException | SecurityException ignored) {
            // Service is not running or background dispatch is restricted; store status handles cancellation.
        }
    }

    private void registerLiveIslandPreferencesReceiver() {
        unregisterLiveIslandPreferencesReceiver();
        BroadcastReceiver receiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                if (intent == null || !LiveIslandNotificationEnhancer.ACTION_PREFERENCES_CHANGED.equals(intent.getAction())) {
                    return;
                }
                if (!LiveIslandNotificationEnhancer.isEnabled(YachiyoSandboxService.this)) {
                    String safeText = currentNotificationText == null ? "" : currentNotificationText;
                    LiveIslandNotificationEnhancer.emitOemEndFrameIfNeeded(
                        YachiyoSandboxService.this,
                        NOTIFICATION_ID,
                        baseNotificationBuilder(safeText),
                        sandboxLiveIslandSpec(safeText)
                    );
                }
                refreshForegroundNotification();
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

    private void refreshForegroundNotification() {
        try {
            NotificationManager manager = getSystemService(NotificationManager.class);
            if (manager != null) {
                manager.notify(NOTIFICATION_ID, notification(currentNotificationText));
            }
        } catch (RuntimeException ignored) {}
    }

    private boolean promoteToForeground(String text) {
        currentNotificationText = text == null ? "" : text;
        int serviceType = Build.VERSION.SDK_INT >= 34 ? ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE : 0;
        try {
            ServiceCompat.startForeground(this, NOTIFICATION_ID, notification(currentNotificationText), serviceType);
            return true;
        } catch (RuntimeException ignored) {
            // Caller calls stopSelf() cleanly so Android never triggers a 5s FGS timeout crash.
            return false;
        }
    }

    private void runJob(String id) {
        SandboxJobStore.JobLease lease = null;
        Process process = null;
        try {
            SandboxJobStore.Job job = store.get(id);
            if (job == null || !SandboxJobStore.STATE_QUEUED.equals(job.state)) return;
            lease = store.tryOwn(id);
            if (lease == null) return;
            job = store.get(id);
            if (job == null || !SandboxJobStore.STATE_QUEUED.equals(job.state)) return;
            File workspace = validateWorkspace(job.workspace);
            RuntimeFiles runtime = resolveRuntime(job.runtimeId);
            ProcessBuilder builder = SandboxProcessFactory.create(
                this,
                runtime.rootfs,
                runtime.runtimeDirectory,
                workspace,
                store.decryptCommand(job),
                runtime.config
            );
            builder.redirectOutput(ProcessBuilder.Redirect.appendTo(store.stdout(id)));
            builder.redirectError(ProcessBuilder.Redirect.appendTo(store.stderr(id)));
            // Persist the owner before starting the guest, so recovery cannot replay a started command.
            SandboxJobStore.Job claim = store.update(id, SandboxJobStore.STATE_RUNNING, 0L, null, System.currentTimeMillis());
            if (claim == null || !SandboxJobStore.STATE_RUNNING.equals(claim.state)) return;
            process = builder.start();
            active.put(id, process);
            long pid = SandboxProcessControl.pid(process);
            SandboxJobStore.Job started = store.update(id, SandboxJobStore.STATE_RUNNING, pid, null, System.currentTimeMillis());
            if (started == null || !SandboxJobStore.STATE_RUNNING.equals(started.state)) return;
            boolean completed = false;
            boolean outputLimitExceeded = false;
            long deadline = SystemClock.elapsedRealtime() + job.timeoutMs;
            long remaining;
            while ((remaining = deadline - SystemClock.elapsedRealtime()) > 0L) {
                if (process.waitFor(Math.min(500L, remaining), TimeUnit.MILLISECONDS)) {
                    completed = true;
                    break;
                }
                // The child can exit just after a timed wait returns false.
                // Let the next wait collect its real status; a vanished /proc
                // entry is normal termination, not evidence of a crash.
                if (store.outputBytes(id) > SandboxJobStore.MAX_OUTPUT_BYTES_PER_STREAM * 2L) {
                    outputLimitExceeded = true;
                    break;
                }
            }
            if (!completed) {
                SandboxProcessControl.terminate(process);
                process.waitFor(2, TimeUnit.SECONDS);
            }
            int exitCode = completed ? process.exitValue() : outputLimitExceeded ? 125 : 124;
            if (outputLimitExceeded) appendError(id, "sandbox_output_limit_exceeded");
            store.update(id, exitCode == 0 ? SandboxJobStore.STATE_SUCCEEDED : SandboxJobStore.STATE_FAILED, pid, exitCode, System.currentTimeMillis());
        } catch (Exception error) {
            appendError(id, safeError(error));
            try { store.update(id, SandboxJobStore.STATE_FAILED, 0L, 1, System.currentTimeMillis()); } catch (Exception ignored) {}
        } finally {
            if (process != null && process.isAlive()) {
                SandboxProcessControl.terminate(process);
            }
            // Release only after the terminal registry write. A poll between child exit and that write sees a live owner.
            if (lease != null) try { lease.close(); } catch (java.io.IOException ignored) {}
            active.remove(id);
            launching.remove(id);
            stopIfIdle();
        }
    }

    private void recoverQueuedJobs() {
        try {
            for (SandboxJobStore.Job job : store.list()) {
                if (SandboxJobStore.STATE_QUEUED.equals(job.state)) scheduleJob(job.id);
            }
        } catch (Exception ignored) {
            // A later explicit START can retry registry access.
        } finally {
            stopIfIdle();
        }
    }

    private void scheduleJob(String id) {
        if (!launching.add(id)) return;
        try {
            executor.execute(() -> runJob(id));
        } catch (java.util.concurrent.RejectedExecutionException error) {
            launching.remove(id);
            stopIfIdle();
        }
    }

    private RuntimeFiles resolveRuntime(String runtimeId) throws Exception {
        if (UbuntuDistribution.RUNTIME_ID.equals(runtimeId)) {
            UbuntuDistribution.Spec distribution = UbuntuDistribution.current(getApplicationInfo().nativeLibraryDir);
            if (distribution == null) throw new IllegalStateException("ubuntu_abi_unsupported");
            UbuntuDistributionInstaller installer = new UbuntuDistributionInstaller(this, distribution);
            if (!installer.isInstalled()) throw new IllegalStateException("ubuntu_not_installed");
            // Android may purge code_cache at any time; restore the PRoot runtime
            // libraries before launching or a recovered job dies with a link error.
            installer.prepareRuntimeFiles();
            installer.prepareToolchainConfiguration();
            syncGuestDnsQuietly(installer.rootfsDirectory());
            return new RuntimeFiles(installer.rootfsDirectory(), installer.runtimeDirectory(), SandboxProcessFactory.RuntimeConfig.ubuntu());
        }
        SandboxDistribution.Spec distribution = SandboxDistribution.current(getApplicationInfo().nativeLibraryDir);
        if (distribution == null) throw new IllegalStateException("sandbox_abi_unsupported");
        AlpineSandboxInstaller installer = new AlpineSandboxInstaller(this, distribution);
        // Background jobs only require the bundled Alpine rootfs. The optional
        // developer toolchain adds Node/Python/Git but must not gate BusyBox,
        // file operations, or static preview servers.
        if (!installer.isInstalled()) {
            throw new IllegalStateException("sandbox_not_ready");
        }
        installer.prepareRuntimeFiles();
        syncGuestDnsQuietly(installer.rootfsDirectory());
        return new RuntimeFiles(installer.rootfsDirectory(), installer.runtimeDirectory(), SandboxProcessFactory.RuntimeConfig.alpine());
    }

    private void syncGuestDnsQuietly(File rootfs) {
        try {
            GuestDns.sync(this, rootfs);
        } catch (Exception ignored) {
            // A stale resolv.conf must not block job startup.
        }
    }

    private void stopJob(String id) {
        Process process = active.remove(id);
        long pid = process == null ? 0L : SandboxProcessControl.pid(process);
        try { store.update(id, SandboxJobStore.STATE_CANCELLED, pid, 130, System.currentTimeMillis()); } catch (Exception ignored) {}
        if (process != null) SandboxProcessControl.terminate(process);
        stopIfIdle();
    }

    private File validateWorkspace(String value) throws Exception {
        File root = new File(getFilesDir(), "linux-sandbox/workspaces").getCanonicalFile();
        File workspace = new File(value).getCanonicalFile();
        if (!workspace.toPath().startsWith(root.toPath())) throw new IllegalStateException("sandbox_workspace_outside_root");
        if (!workspace.isDirectory() && !workspace.mkdirs()) throw new IllegalStateException("sandbox_workspace_unavailable");
        return workspace;
    }

    private void stopIfIdle() {
        if (active.isEmpty() && launching.isEmpty()) {
            LiveIslandNotificationEnhancer.markDismissed("sandbox-jobs");
            stopSelf();
        }
    }

    private void appendError(String id, String message) {
        try (java.io.FileOutputStream output = new java.io.FileOutputStream(store.stderr(id), true)) {
            output.write((message + "\n").getBytes(StandardCharsets.UTF_8));
        } catch (Exception ignored) {}
    }

    private static String safeError(Exception error) {
        String message = error.getMessage();
        return message != null && message.matches("[A-Za-z0-9._-]{1,120}") ? message : "sandbox_background_job_failed";
    }

    private void createChannel() {
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager == null) return;
        NotificationChannel channel = new NotificationChannel(CHANNEL_ID, "Linux 沙箱任务", NotificationManager.IMPORTANCE_DEFAULT);
        channel.setSound(null, null);
        channel.enableVibration(false);
        channel.enableLights(false);
        channel.setShowBadge(false);
        channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        manager.createNotificationChannel(channel);
    }

    private Notification.Builder baseNotificationBuilder(String safeText) {
        Intent launchIntent = new Intent(this, MainActivity.class);
        launchIntent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        launchIntent.putExtra(YachiyoLiveIslandPlugin.EXTRA_LIVE_ISLAND_ID, "sandbox-jobs");
        launchIntent.putExtra(YachiyoLiveIslandPlugin.EXTRA_LIVE_ISLAND_SCENE, LiveIslandScene.BUILD.getWireValue());
        PendingIntent pendingIntent = PendingIntent.getActivity(
            this,
            NOTIFICATION_ID,
            launchIntent,
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT
        );
        Notification.Builder builder = new Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_launcher_monochrome)
            .setContentTitle("Yachiyo Claw")
            .setContentText(safeText)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(Notification.CATEGORY_PROGRESS)
            .setProgress(100, 0, true)
            .setContentIntent(pendingIntent);
        Icon largeIcon = XiaomiHyperIslandPayload.resolveLargeAppIcon(this);
        if (largeIcon != null) {
            builder.setLargeIcon(largeIcon);
        }
        return builder;
    }

    private static LiveIslandSpec sandboxLiveIslandSpec(String safeText) {
        return LiveIslandSpec.forSandboxBuild(
            "sandbox-jobs",
            "Yachiyo Claw 沙箱",
            safeText,
            "运行中",
            true
        );
    }

    private Notification notification(String text) {
        String safeText = text == null ? "" : text;
        Notification.Builder builder = baseNotificationBuilder(safeText);
        LiveIslandNotificationEnhancer.enhance(
            this,
            builder,
            sandboxLiveIslandSpec(safeText)
        );
        return LiveIslandNotificationEnhancer.buildAndVerify(builder);
    }

    private record RuntimeFiles(File rootfs, File runtimeDirectory, SandboxProcessFactory.RuntimeConfig config) {}
}
