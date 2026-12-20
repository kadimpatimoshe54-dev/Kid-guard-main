package com.kidguard.app.service;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.util.Log;

import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;

import com.kidguard.app.R;

import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.atomic.AtomicBoolean;

public final class HeartbeatForegroundService extends Service {
    public static final String ACTION_START = "com.kidguard.app.heartbeat.START";
    public static final String ACTION_STOP = "com.kidguard.app.heartbeat.STOP";
    public static final String ACTION_WAKE_HEARTBEAT = "WAKE_HEARTBEAT";
    public static final String EXTRA_ACTION = "action";
    public static final String EXTRA_DEVICE_ID = "deviceId";
    public static final String EXTRA_COMMAND_ID = "commandId";
    public static final String EXTRA_COMMAND = "command";

    private static final String TAG = "HeartbeatForegroundService";
    private static final String CHANNEL_ID = "kidguard_heartbeat_quiet_v3";
    private static final int NOTIFICATION_ID = 1044;
    private static final long HEARTBEAT_INTERVAL_MS = 15_000L;
    private static volatile boolean foregroundActive;

    private ExecutorService executor;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final AtomicBoolean syncRunning = new AtomicBoolean();
    private final ConcurrentLinkedQueue<String> pendingCommandIds = new ConcurrentLinkedQueue<>();
    private final Runnable heartbeatRunnable = this::runHeartbeat;
    private boolean heartbeatScheduled;
    private volatile boolean stopRequested;
    private volatile boolean destroyed;

    @Override
    public void onCreate() {
        super.onCreate();
        foregroundActive = false;
        createNotificationChannel();
        executor = Executors.newSingleThreadExecutor();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        boolean wasForegroundActive = foregroundActive;
        try {
            startForegroundWithNotification();
        } catch (RuntimeException error) {
            Log.e(TAG, "Unable to promote the heartbeat service to the foreground.", error);
            foregroundActive = false;
            stopSelfResult(startId);
            return START_NOT_STICKY;
        }

        String action = intent != null ? intent.getAction() : null;
        Log.i(TAG, "onStartCommand action=" +
                (action == null ? "sticky restart" : action));
        if (ACTION_STOP.equals(action)) {
            stopRequested = true;
            handler.removeCallbacks(heartbeatRunnable);
            pendingCommandIds.clear();
            HeartbeatWorkScheduler.cancel(this);
            HeartbeatRecoveryManager.clearSessionCredentials(this);
            foregroundActive = false;
            stopSelfResult(startId);
            return START_NOT_STICKY;
        }

        if (!HeartbeatRecoveryManager.isRecoveryEnabled(this) ||
                HeartbeatRecoveryManager.isRecoveryPaused(this) ||
                !HeartbeatRecoveryManager.hasValidRecoverySession(this)) {
            Log.w(TAG, "Heartbeat service is not starting because the paired session is unavailable.");
            foregroundActive = false;
            stopSelfResult(startId);
            return START_NOT_STICKY;
        }

        if (action != null &&
                !ACTION_START.equals(action) &&
                !ACTION_WAKE_HEARTBEAT.equals(action)) {
            Log.w(TAG, "Ignoring unsupported heartbeat service action " + action + ".");
            foregroundActive = false;
            stopSelfResult(startId);
            return START_NOT_STICKY;
        }

        stopRequested = false;

        String extraAction = intent != null ? intent.getStringExtra(EXTRA_ACTION) : null;
        if (ACTION_WAKE_HEARTBEAT.equals(action) || ACTION_WAKE_HEARTBEAT.equals(extraAction)) {
            String deviceId = intent.getStringExtra(EXTRA_DEVICE_ID);
            String commandId = intent.getStringExtra(EXTRA_COMMAND_ID);
            String command = intent.getStringExtra(EXTRA_COMMAND);
            if (deviceId != null &&
                    deviceId.trim().equalsIgnoreCase(HeartbeatRecoveryManager.getDeviceId(this)) &&
                    commandId != null && !commandId.trim().isEmpty() &&
                    command != null && !command.trim().isEmpty()) {
                pendingCommandIds.offer(commandId.trim());
            } else {
                Log.w(TAG, "Ignoring a heartbeat wake without matching command details.");
            }
        }

        ensureRecoveryScheduled();
        scheduleHeartbeat(
                wasForegroundActive && pendingCommandIds.isEmpty()
                        ? HEARTBEAT_INTERVAL_MS
                        : 0
        );
        return START_STICKY;
    }

    public static boolean start(Context context) {
        if (context == null) return false;
        Intent intent = new Intent(context, HeartbeatForegroundService.class)
                .setAction(ACTION_START);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                ContextCompat.startForegroundService(context, intent);
            } else {
                context.startService(intent);
            }
            return true;
        } catch (RuntimeException error) {
            Log.e(TAG, "Unable to start the persistent heartbeat service.", error);
            return false;
        }
    }

    public static void stop(Context context) {
        if (context == null) return;
        Intent intent = new Intent(context, HeartbeatForegroundService.class)
                .setAction(ACTION_STOP);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                ContextCompat.startForegroundService(context, intent);
            } else {
                context.startService(intent);
            }
        } catch (RuntimeException error) {
            Log.e(TAG, "Unable to deliver the explicit heartbeat stop action.", error);
        }
    }

    private void scheduleHeartbeat(long delayMs) {
        if (stopRequested || destroyed) return;
        if (delayMs == 0 && heartbeatScheduled) {
            handler.removeCallbacks(heartbeatRunnable);
            heartbeatScheduled = false;
        }
        if (heartbeatScheduled) return;
        heartbeatScheduled = true;
        handler.postDelayed(heartbeatRunnable, delayMs);
    }

    private void runHeartbeat() {
        heartbeatScheduled = false;
        if (stopRequested || destroyed) return;
        if (!HeartbeatRecoveryManager.isRecoveryEnabled(this)) {
            stopRequested = true;
            stopSelf();
            return;
        }
        if (HeartbeatRecoveryManager.isRecoveryPaused(this)) {
            scheduleHeartbeat(HEARTBEAT_INTERVAL_MS);
            return;
        }
        if (!HeartbeatRecoveryManager.hasValidRecoverySession(this)) {
            Log.e(TAG, "Heartbeat credentials are unavailable; stopping the foreground service.");
            stopRequested = true;
            stopSelf();
            return;
        }
        if (!syncRunning.compareAndSet(false, true)) {
            scheduleHeartbeat(1_000L);
            return;
        }

        String commandId = pendingCommandIds.poll();
        try {
            executor.execute(() -> {
                try {
                    if (!HeartbeatRecoveryManager.runOneShotSync(this, commandId)) {
                        Log.w(TAG, "Heartbeat sync failed; recovery work remains scheduled.");
                        ensureRecoveryScheduled();
                    } else if (!stopRequested && HeartbeatRecoveryManager.isRecoveryEnabled(this)) {
                        CameraForegroundService.onHeartbeat(this, null);
                    }
                } catch (RuntimeException error) {
                    Log.e(TAG, "Heartbeat sync failed unexpectedly.", error);
                } finally {
                    handler.post(() -> {
                        syncRunning.set(false);
                        if (!stopRequested && !destroyed) {
                            scheduleHeartbeat(
                                    pendingCommandIds.isEmpty() ? HEARTBEAT_INTERVAL_MS : 0
                            );
                        }
                    });
                }
            });
        } catch (RejectedExecutionException error) {
            syncRunning.set(false);
            Log.e(TAG, "Heartbeat sync could not be queued.", error);
            scheduleHeartbeat(HEARTBEAT_INTERVAL_MS);
        }
    }

    private void ensureRecoveryScheduled() {
        if (!stopRequested &&
                HeartbeatRecoveryManager.isRecoveryEnabled(this) &&
                !HeartbeatRecoveryManager.isRecoveryPaused(this) &&
                HeartbeatRecoveryManager.hasValidRecoverySession(this)) {
            HeartbeatWorkScheduler.ensureScheduled(this);
        }
    }

    private void startForegroundWithNotification() {
        Notification notification = new NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_kidguard)
                .setContentTitle("Active")
                .setContentText("ON")
                .setStyle(null)
                .setOngoing(true)
                .setSilent(true)
                .setOnlyAlertOnce(true)
                .setShowWhen(false)
                .setVisibility(NotificationCompat.VISIBILITY_SECRET)
                .setPriority(NotificationCompat.PRIORITY_MIN)
                .setCategory(NotificationCompat.CATEGORY_SERVICE)
                .build();

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(
                    NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            );
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }
        foregroundActive = true;
    }

    public static boolean isForegroundActive() {
        return foregroundActive;
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;

        NotificationManager manager =
                (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager != null) {
            NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID,
                    "KidGuard Background Sync",
                    NotificationManager.IMPORTANCE_MIN
            );
            channel.setSound(null, null);
            channel.enableVibration(false);
            channel.setShowBadge(false);
            channel.setLockscreenVisibility(Notification.VISIBILITY_SECRET);
            manager.createNotificationChannel(channel);
        }
    }

    @Override
    public void onDestroy() {
        destroyed = true;
        foregroundActive = false;
        handler.removeCallbacks(heartbeatRunnable);
        ensureRecoveryScheduled();
        if (executor != null) executor.shutdownNow();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } else {
            stopForeground(true);
        }
        super.onDestroy();
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        ensureRecoveryScheduled();
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onTimeout(int startId, int foregroundServiceType) {
        Log.w(TAG, "Android stopped the heartbeat service after its foreground-service time limit.");
        ensureRecoveryScheduled();
        stopSelf(startId);
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
