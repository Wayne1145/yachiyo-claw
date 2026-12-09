package io.github.yachiyoclaw.download;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.graphics.drawable.Icon;
import androidx.work.ForegroundInfo;
import androidx.work.ListenableWorker;
import io.github.yachiyoclaw.MainActivity;
import io.github.yachiyoclaw.liveisland.LiveIslandNotificationEnhancer;
import io.github.yachiyoclaw.liveisland.LiveIslandSpec;
import io.github.yachiyoclaw.liveisland.XiaomiHyperIslandPayload;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.TimeUnit;

/** One independent silent live notification per active transfer. */
public final class DownloadNotifications {
    private static final String CHANNEL = "yachiyo_downloads";
    private static final String ID_PREFS = "yachiyo-download-notification-ids";
    private static final int FIRST_ID = 12_000;
    private static final int ID_CAPACITY = 1_000_000;
    private DownloadNotifications() {}

    public static void show(Context context, String id, String title, long bytes, long total) {
        show(context, id, title, bytes, total, 0);
    }

    private static void ensureChannel(NotificationManager manager) {
        if (manager == null) return;
        NotificationChannel channel = new NotificationChannel(CHANNEL, "下载任务", NotificationManager.IMPORTANCE_DEFAULT);
        channel.setSound(null, null);
        channel.enableVibration(false);
        channel.enableLights(false);
        channel.setShowBadge(false);
        channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        manager.createNotificationChannel(channel);
    }

    private static void notifyQuietly(NotificationManager manager, int notificationId, Notification notification) {
        if (manager == null) return;
        try {
            manager.notify(notificationId, notification);
        } catch (RuntimeException ignored) {
            // Revoked POST_NOTIFICATIONS or OEM notification throttling must never fail a transfer.
        }
    }

    private static Notification buildTransferNotification(
        Context context,
        String id,
        String title,
        long bytes,
        long total,
        long bytesPerSecond,
        PendingIntent pending
    ) {
        int percent = total > 0 ? (int) Math.min(100, Math.max(0, bytes) * 100 / total) : 0;
        boolean indeterminate = total <= 0;
        String safeTitle = title == null || title.isBlank() ? "下载任务" : title;
        String detailText = progressText(bytes, total, bytesPerSecond);
        String shortChip = indeterminate ? "连接中" : (percent + "%");
        Notification.Builder builder = new Notification.Builder(context, CHANNEL)
            .setSmallIcon(android.R.drawable.stat_sys_download)
            .setContentTitle(safeTitle)
            .setContentText(detailText)
            .setProgress(100, percent, indeterminate)
            .setOnlyAlertOnce(true)
            .setOngoing(true)
            .setContentIntent(pending);
        attachLargeAppIcon(context, builder);
        LiveIslandNotificationEnhancer.enhance(
            context,
            builder,
            LiveIslandSpec.forDownload(
                "download-" + (id == null ? "task" : id),
                safeTitle,
                detailText,
                shortChip,
                indeterminate ? null : Integer.valueOf(percent),
                indeterminate,
                true,
                null
            )
        );
        return LiveIslandNotificationEnhancer.buildAndVerify(builder);
    }

    public static void show(Context context, String id, String title, long bytes, long total, long bytesPerSecond) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        ensureChannel(manager);
        int notificationId = notificationId(context, id);
        PendingIntent pending = downloadsIntent(context, notificationId);
        notifyQuietly(manager, notificationId, buildTransferNotification(context, id, title, bytes, total, bytesPerSecond, pending));
    }

    /**
     * Promotes a WorkManager Worker to foreground safely by awaiting its ListenableFuture so async
     * Android 12+ ForegroundServiceStartNotAllowedException is caught and degrades cleanly to a
     * regular progress notification. Call once per worker run (never inside high-frequency progress loops).
     */
    public static void promoteForeground(
        ListenableWorker worker,
        Context context,
        String id,
        String title,
        long bytes,
        long total
    ) {
        try {
            worker.setForegroundAsync(foreground(context, id, title, bytes, total))
                .get(5, TimeUnit.SECONDS);
        } catch (Throwable ignored) {
            show(context, id, title, bytes, total, 0);
        }
    }

    public static ForegroundInfo foreground(Context context, String id, String title, long bytes, long total) {
        return foreground(context, id, title, bytes, total, 0);
    }

    public static ForegroundInfo foreground(Context context, String id, String title, long bytes, long total, long bytesPerSecond) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        ensureChannel(manager);
        int notificationId = notificationId(context, id);
        PendingIntent pending = downloadsIntent(context, notificationId);
        Notification notification = buildTransferNotification(context, id, title, bytes, total, bytesPerSecond, pending);
        return new ForegroundInfo(notificationId, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
    }

    static boolean isUpdateTaskId(String id) {
        return id != null && id.startsWith("update-");
    }

    static String completeContentText(String id) {
        return isUpdateTaskId(id) ? "下载完成，点击安装更新" : "下载完成";
    }

    static String completeShortChip(String id) {
        return isUpdateTaskId(id) ? "安装" : "完成";
    }

    public static void complete(Context context, String id, String title) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        ensureChannel(manager);
        int notificationId = notificationId(context, id);
        PendingIntent pending = completeIntent(context, notificationId, id);
        String safeTitle = title == null || title.isBlank() ? "下载任务" : title;
        String contentText = completeContentText(id);
        String shortChip = completeShortChip(id);
        Notification.Builder builder = new Notification.Builder(context, CHANNEL)
            .setSmallIcon(android.R.drawable.stat_sys_download_done)
            .setContentTitle(safeTitle)
            .setContentText(contentText)
            .setContentIntent(pending)
            .setAutoCancel(true);
        attachLargeAppIcon(context, builder);
        LiveIslandNotificationEnhancer.enhance(
            context,
            builder,
            LiveIslandSpec.forDownload(
                "download-" + (id == null ? "task" : id),
                safeTitle,
                contentText,
                shortChip,
                100,
                false,
                false,
                "#10B981"
            )
        );
        notifyQuietly(manager, notificationId, LiveIslandNotificationEnhancer.buildAndVerify(builder));
    }

    public static void failed(Context context, String id, String title) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        ensureChannel(manager);
        int notificationId = notificationId(context, id);
        String safeTitle = title == null || title.isBlank() ? "下载任务" : title;
        Notification.Builder builder = new Notification.Builder(context, CHANNEL)
            .setSmallIcon(android.R.drawable.stat_notify_error)
            .setContentTitle(safeTitle)
            .setContentText("下载失败，点击查看详情")
            .setContentIntent(downloadsIntent(context, notificationId))
            .setAutoCancel(true);
        attachLargeAppIcon(context, builder);
        LiveIslandNotificationEnhancer.enhance(
            context,
            builder,
            LiveIslandSpec.forDownload(
                "download-" + (id == null ? "task" : id),
                safeTitle,
                "下载失败，点击查看详情",
                "失败",
                null,
                false,
                false,
                "#EF4444"
            )
        );
        notifyQuietly(manager, notificationId, LiveIslandNotificationEnhancer.buildAndVerify(builder));
    }

    private static void attachLargeAppIcon(Context context, Notification.Builder builder) {
        Icon largeIcon = XiaomiHyperIslandPayload.resolveLargeAppIcon(context);
        if (largeIcon != null) {
            builder.setLargeIcon(largeIcon);
        }
    }

    public static void cancel(Context context, String id) {
        LiveIslandNotificationEnhancer.markDismissed("download-" + (id == null ? "task" : id));
        Integer notificationId = existingNotificationId(context, id);
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (notificationId != null && manager != null) {
            try { manager.cancel(notificationId); } catch (RuntimeException ignored) {}
        }
    }

    /** Cancels the last notification before making its numeric id available to a future task. */
    static synchronized void cancelAndRelease(Context context, String id) {
        LiveIslandNotificationEnhancer.markDismissed("download-" + (id == null ? "task" : id));
        SharedPreferences prefs = idPreferences(context);
        if (prefs.contains(id)) {
            int notificationId = prefs.getInt(id, 0);
            NotificationManager manager = context.getSystemService(NotificationManager.class);
            if (notificationId > 0 && manager != null) {
                try { manager.cancel(notificationId); } catch (RuntimeException ignored) {}
            }
            prefs.edit().remove(id).commit();
        }
    }

    private static PendingIntent downloadsIntent(Context context, int requestCode) {
        Intent launch = new Intent(context, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP).putExtra("openDownloads", true);
        return PendingIntent.getActivity(context, requestCode, launch, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private static PendingIntent completeIntent(Context context, int requestCode, String id) {
        Intent launch = new Intent(context, MainActivity.class)
            .setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
            .putExtra("openDownloads", true);
        if (isUpdateTaskId(id)) {
            launch.putExtra("openUpdate", true);
        }
        return PendingIntent.getActivity(context, requestCode, launch, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private static synchronized Integer existingNotificationId(Context context, String id) {
        SharedPreferences prefs = idPreferences(context);
        return prefs.contains(id) ? prefs.getInt(id, 0) : null;
    }

    private static synchronized int notificationId(Context context, String id) {
        SharedPreferences prefs = idPreferences(context);
        if (prefs.contains(id)) return prefs.getInt(id, FIRST_ID);
        Map<String, Integer> assigned = new HashMap<>();
        for (Map.Entry<String, ?> entry : prefs.getAll().entrySet()) {
            if (entry.getValue() instanceof Integer) assigned.put(entry.getKey(), (Integer) entry.getValue());
        }
        int allocated = allocateId(id, assigned);
        if (!prefs.edit().putInt(id, allocated).commit()) throw new IllegalStateException("download_notification_id_persist_failed");
        return allocated;
    }

    /** Pure collision-resolving allocator used by the persistent mapping and JVM tests. */
    static int allocateId(String id, Map<String, Integer> assigned) {
        Integer existing = assigned.get(id);
        if (existing != null) return existing;
        Set<Integer> occupied = new HashSet<>(assigned.values());
        int offset = Math.floorMod(id.hashCode(), ID_CAPACITY);
        for (int probe = 0; probe < ID_CAPACITY; probe++) {
            int candidate = FIRST_ID + (offset + probe) % ID_CAPACITY;
            if (!occupied.contains(candidate)) return candidate;
        }
        throw new IllegalStateException("download_notification_id_exhausted");
    }

    static String progressText(long bytes, long total, long bytesPerSecond) {
        if (total <= 0) return "正在连接";
        int percent = (int) Math.min(100, Math.max(0, bytes) * 100 / total);
        StringBuilder text = new StringBuilder().append(percent).append('%');
        if (bytesPerSecond > 0) text.append(" · ").append(formatBytes(bytesPerSecond)).append("/s");
        text.append(" · ").append(formatBytes(Math.max(0, bytes))).append(" / ").append(formatBytes(total));
        return text.toString();
    }

    private static String formatBytes(long value) {
        if (value < 1024) return value + " B";
        String[] units = { "KB", "MB", "GB", "TB" };
        double amount = value;
        int unit = -1;
        do {
            amount /= 1024.0;
            unit++;
        } while (amount >= 1024.0 && unit < units.length - 1);
        return String.format(Locale.ROOT, amount >= 100 ? "%.0f %s" : amount >= 10 ? "%.1f %s" : "%.2f %s", amount, units[unit]);
    }

    private static SharedPreferences idPreferences(Context context) {
        return context.getApplicationContext().getSharedPreferences(ID_PREFS, Context.MODE_PRIVATE);
    }
}
