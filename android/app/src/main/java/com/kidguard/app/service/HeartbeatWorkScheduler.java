package com.kidguard.app.service;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.SystemClock;
import android.util.Log;

import androidx.work.BackoffPolicy;
import androidx.work.Data;
import androidx.work.ExistingPeriodicWorkPolicy;
import androidx.work.ExistingWorkPolicy;
import androidx.work.OneTimeWorkRequest;
import androidx.work.OutOfQuotaPolicy;
import androidx.work.PeriodicWorkRequest;
import androidx.work.WorkManager;

import com.kidguard.app.control.KidGuardController;
import com.kidguard.app.receiver.HeartbeatWakeupReceiver;

import java.nio.charset.StandardCharsets;
import java.util.UUID;
import java.util.concurrent.TimeUnit;

public final class HeartbeatWorkScheduler {
    private static final String TAG = "HeartbeatWorkScheduler";
    private static final String WORK_TAG = "kidguard-heartbeat-sync";
    private static final String RECOVERY_WORK = "kidguard-heartbeat-recovery";
    private static final String PERIODIC_WORK = "kidguard-heartbeat-periodic";
    private static final String ALARM_WAKE_WORK = "kidguard-heartbeat-alarm-wake";
    private static final String WAKEUP_ACTION = "com.kidguard.app.heartbeat.WAKEUP";
    private static final long WAKEUP_INTERVAL_MS = TimeUnit.MINUTES.toMillis(5);

    private HeartbeatWorkScheduler() {}

    public static void ensureScheduled(Context context) {
        if (context == null) return;
        try {
            WorkManager workManager = WorkManager.getInstance(context.getApplicationContext());
            PeriodicWorkRequest periodic = new PeriodicWorkRequest.Builder(
                    HeartbeatRecoveryWorker.class,
                    15,
                    TimeUnit.MINUTES
            ).addTag(WORK_TAG)
                    .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
                    .build();
            workManager.enqueueUniquePeriodicWork(
                    PERIODIC_WORK,
                    ExistingPeriodicWorkPolicy.UPDATE,
                    periodic
            );

            OneTimeWorkRequest recovery = new OneTimeWorkRequest.Builder(
                    HeartbeatRecoveryWorker.class
            ).addTag(WORK_TAG)
                    .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
                    .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
                    .build();
            workManager.enqueueUniqueWork(RECOVERY_WORK, ExistingWorkPolicy.KEEP, recovery);
        } catch (RuntimeException error) {
            Log.w(TAG, "Unable to schedule child-service recovery work.", error);
        }
        scheduleWakeupAlarm(context.getApplicationContext());
    }

    public static void cancel(Context context) {
        if (context == null) return;
        Context appContext = context.getApplicationContext();
        cancelWakeupAlarm(appContext);
        try {
            WorkManager workManager = WorkManager.getInstance(appContext);
            workManager.cancelUniqueWork(RECOVERY_WORK);
            workManager.cancelUniqueWork(PERIODIC_WORK);
            workManager.cancelAllWorkByTag(WORK_TAG);
        } catch (RuntimeException error) {
            Log.w(TAG, "Unable to cancel child-service recovery work.", error);
        }
    }

    public static void onWakeupAlarm(Context context) {
        if (context == null) return;
        Context appContext = context.getApplicationContext();
        if (!KidGuardController.isHeartbeatEnabled(appContext) ||
                !HeartbeatRecoveryManager.isRecoveryEnabled(appContext) ||
                HeartbeatRecoveryManager.isRecoveryPaused(appContext) ||
                !HeartbeatRecoveryManager.hasValidRecoverySession(appContext)) {
            return;
        }

        scheduleWakeupAlarm(appContext);
        try {
            OneTimeWorkRequest wake = new OneTimeWorkRequest.Builder(
                    HeartbeatRecoveryWorker.class
            ).addTag(WORK_TAG)
                    .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
                    .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
                    .build();
            WorkManager.getInstance(appContext)
                    .enqueueUniqueWork(ALARM_WAKE_WORK, ExistingWorkPolicy.KEEP, wake);
        } catch (RuntimeException error) {
            Log.e(TAG, "Unable to enqueue the alarm heartbeat wake work.", error);
        }
        try {
            if (!HeartbeatForegroundService.start(appContext)) {
                Log.w(TAG, "Heartbeat foreground service did not start; alarm wake work remains enqueued.");
            }
        } catch (RuntimeException error) {
            Log.w(TAG, "Heartbeat foreground service could not start; alarm wake work remains enqueued.", error);
        }
    }

    public static boolean enqueueWake(Context context, String commandId) {
        if (context == null || commandId == null || commandId.trim().isEmpty()) return false;
        try {
            String normalizedCommandId = commandId.trim();
            String uniqueName = RECOVERY_WORK + "-wake-" + UUID.nameUUIDFromBytes(
                    normalizedCommandId.getBytes(StandardCharsets.UTF_8)
            );
            OneTimeWorkRequest wake = new OneTimeWorkRequest.Builder(
                    HeartbeatRecoveryWorker.class
            ).addTag(WORK_TAG)
                    .setInputData(new Data.Builder()
                    .putString(HeartbeatRecoveryWorker.KEY_COMMAND_ID, normalizedCommandId)
                    .build())
                    .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
                    .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
                    .build();
            WorkManager.getInstance(context.getApplicationContext())
                    .enqueueUniqueWork(uniqueName, ExistingWorkPolicy.KEEP, wake);
            return true;
        } catch (RuntimeException error) {
            Log.e(TAG, "Unable to enqueue the FCM heartbeat wake work.", error);
            return false;
        }
    }

    private static void scheduleWakeupAlarm(Context context) {
        AlarmManager alarmManager =
                (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (alarmManager == null) {
            Log.w(TAG, "Unable to schedule heartbeat wakeup; AlarmManager is unavailable.");
            return;
        }
        try {
            alarmManager.setAndAllowWhileIdle(
                    AlarmManager.ELAPSED_REALTIME_WAKEUP,
                    SystemClock.elapsedRealtime() + WAKEUP_INTERVAL_MS,
                    wakeupPendingIntent(context)
            );
        } catch (RuntimeException error) {
            Log.w(TAG, "Unable to schedule the heartbeat wakeup alarm.", error);
        }
    }

    private static void cancelWakeupAlarm(Context context) {
        AlarmManager alarmManager =
                (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (alarmManager == null) return;
        try {
            PendingIntent pendingIntent = wakeupPendingIntent(context);
            alarmManager.cancel(pendingIntent);
            pendingIntent.cancel();
        } catch (RuntimeException error) {
            Log.w(TAG, "Unable to cancel the heartbeat wakeup alarm.", error);
        }
    }

    private static PendingIntent wakeupPendingIntent(Context context) {
        Intent intent = new Intent(context, HeartbeatWakeupReceiver.class)
                .setAction(WAKEUP_ACTION);
        return PendingIntent.getBroadcast(
                context,
                0,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
    }
}
