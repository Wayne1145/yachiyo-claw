package io.github.yachiyoclaw.scheduler;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.os.Build;
import androidx.core.app.NotificationCompat;
import androidx.work.ForegroundInfo;
import io.github.yachiyoclaw.MainActivity;
import io.github.yachiyoclaw.R;
import io.github.yachiyoclaw.liveisland.XiaomiHyperIslandPayload;
import java.util.Locale;

/** Notification content is deliberately generic and never includes a prompt, credential or result. */
final class YachiyoSchedulerNotification {
    public static final String EXTRA_SCHEDULE_ID = "yachiyo_schedule_id";
    public static final String EXTRA_EXECUTION_ID = "yachiyo_execution_id";

    private static final String CHANNEL_ID = "yachiyo-scheduler-status";
    private static final String CHANNEL_ALERTS_ID = "yachiyo-scheduler-alerts";
    private static final int CHANNEL_IMPORTANCE = NotificationManager.IMPORTANCE_LOW;
    private static final int CHANNEL_ALERTS_IMPORTANCE = NotificationManager.IMPORTANCE_DEFAULT;

    private enum Kind {
        RUNNING,
        AWAITING_FOREGROUND,
        COMPLETED,
        FAILED,
    }

    private YachiyoSchedulerNotification() {}

    static ForegroundInfo foregroundInfo(Context context, String executionId) {
        return foregroundInfo(context, null, executionId);
    }

    static ForegroundInfo foregroundInfo(Context context, String scheduleId, String executionId) {
        Notification notification = build(context, scheduleId, executionId, Kind.RUNNING);
        int notificationId = notificationId(executionId);
        if (Build.VERSION.SDK_INT >= 34) {
            return new ForegroundInfo(
                notificationId,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_SHORT_SERVICE
            );
        }
        return new ForegroundInfo(notificationId, notification);
    }

    static void post(Context context, String executionId) {
        post(context, null, executionId);
    }

    static void post(Context context, String scheduleId, String executionId) {
        postKind(context, scheduleId, executionId, Kind.AWAITING_FOREGROUND);
    }

    static void postCompleted(Context context, String scheduleId, String executionId, boolean succeeded) {
        postKind(context, scheduleId, executionId, succeeded ? Kind.COMPLETED : Kind.FAILED);
    }

    private static void postKind(Context context, String scheduleId, String executionId, Kind kind) {
        NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) return;
        try {
            manager.notify(notificationId(executionId), build(context, scheduleId, executionId, kind));
        } catch (RuntimeException ignored) {
            // Notification permission or OEM restrictions cannot invalidate durable scheduler state.
        }
    }

    private static Notification build(Context context, String scheduleId, String executionId, Kind kind) {
        ensureChannels(context);
        boolean ongoing = kind == Kind.RUNNING;
        String channelId = ongoing ? CHANNEL_ID : CHANNEL_ALERTS_ID;
        Intent launchIntent = new Intent(context, MainActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        if (scheduleId != null && !scheduleId.trim().isEmpty()) {
            launchIntent.putExtra(EXTRA_SCHEDULE_ID, scheduleId.trim());
        }
        if (executionId != null && !executionId.trim().isEmpty()) {
            launchIntent.putExtra(EXTRA_EXECUTION_ID, executionId.trim());
        }
        PendingIntent pendingIntent = PendingIntent.getActivity(
            context,
            notificationId(executionId),
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, channelId)
            .setSmallIcon(R.drawable.ic_launcher_monochrome)
            .setContentTitle(localizedTitle(kind))
            .setContentText(localizedBody(kind))
            .setContentIntent(pendingIntent)
            .setAutoCancel(!ongoing)
            .setOngoing(ongoing)
            .setOnlyAlertOnce(ongoing)
            .setCategory(ongoing ? NotificationCompat.CATEGORY_SERVICE : NotificationCompat.CATEGORY_REMINDER)
            .setPriority(ongoing ? NotificationCompat.PRIORITY_LOW : NotificationCompat.PRIORITY_DEFAULT);
        Bitmap largeIcon = XiaomiHyperIslandPayload.resolveLargeAppIconBitmap(context);
        if (largeIcon != null) {
            builder.setLargeIcon(largeIcon);
        }
        return builder.build();
    }

    private static boolean isChineseLocale() {
        String lang = Locale.getDefault().getLanguage();
        return "zh".equalsIgnoreCase(lang);
    }

    private static String localizedTitle(Kind kind) {
        if (!isChineseLocale()) {
            switch (kind) {
                case RUNNING:
                    return "Yachiyo Claw";
                case AWAITING_FOREGROUND:
                    return "Scheduled task ready";
                case COMPLETED:
                    return "Scheduled task completed";
                case FAILED:
                    return "Scheduled task failed";
                default:
                    return "Yachiyo Claw";
            }
        }
        switch (kind) {
            case RUNNING:
                return "八千代定时任务";
            case AWAITING_FOREGROUND:
                return "定时任务待继续";
            case COMPLETED:
                return "定时任务已完成";
            case FAILED:
                return "定时任务执行失败";
            default:
                return "八千代定时任务";
        }
    }

    private static String localizedBody(Kind kind) {
        if (!isChineseLocale()) {
            switch (kind) {
                case RUNNING:
                    return "Running a scheduled task in the background.";
                case AWAITING_FOREGROUND:
                    return "A scheduled task needs the app to continue. Tap to open.";
                case COMPLETED:
                    return "A background scheduled task finished. Tap to view results.";
                case FAILED:
                    return "A background scheduled task failed. Tap to review details.";
                default:
                    return "Running a scheduled task in the background.";
            }
        }
        switch (kind) {
            case RUNNING:
                return "正在后台执行定时任务。";
            case AWAITING_FOREGROUND:
                return "定时任务需要打开应用继续执行，点击查看。";
            case COMPLETED:
                return "后台定时任务已执行完成，点击查看结果。";
            case FAILED:
                return "后台定时任务执行失败，点击查看详情或重试。";
            default:
                return "正在后台执行定时任务。";
        }
    }

    private static void ensureChannels(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) return;
        boolean zh = isChineseLocale();
        NotificationChannel statusChannel = new NotificationChannel(
            CHANNEL_ID,
            zh ? "定时任务后台状态" : "Yachiyo Claw background tasks",
            CHANNEL_IMPORTANCE
        );
        statusChannel.setDescription(
            zh ? "后台任务运行状态，不包含任何提示词、密钥或结果。" : "Background task status; no task content is included."
        );
        manager.createNotificationChannel(statusChannel);

        NotificationChannel alertsChannel = new NotificationChannel(
            CHANNEL_ALERTS_ID,
            zh ? "定时任务结果提醒" : "Yachiyo Claw task notifications",
            CHANNEL_ALERTS_IMPORTANCE
        );
        alertsChannel.setDescription(
            zh ? "定时任务完成、失败或待前台继续提醒，不包含任务正文。" : "Scheduled task completion and handoff alerts; no task content is included."
        );
        manager.createNotificationChannel(alertsChannel);
    }

    private static int notificationId(String executionId) {
        if (executionId == null || executionId.isEmpty()) return 1;
        int result = executionId.hashCode();
        return result == 0 ? 1 : result;
    }
}
