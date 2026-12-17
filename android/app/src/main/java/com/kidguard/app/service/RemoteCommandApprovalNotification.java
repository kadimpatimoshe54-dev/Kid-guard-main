package com.kidguard.app.service;

import android.Manifest;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.util.Log;

import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;

import com.kidguard.app.MainActivity;
import com.kidguard.app.R;
import com.kidguard.app.control.KidGuardController;
import com.kidguard.app.receiver.RemoteCommandApprovalReceiver;

public final class RemoteCommandApprovalNotification {
    public static final String ACTION_APPROVE =
            "com.kidguard.app.remote_command.APPROVE";
    public static final String ACTION_DECLINE =
            "com.kidguard.app.remote_command.DECLINE";
    public static final String EXTRA_COMMAND_ID = "remoteCommandId";
    public static final String EXTRA_DEVICE_ID = "remoteDeviceId";

    private static final String TAG = "RemoteCommandApproval";
    private static final String CHANNEL_ID = "remote_command_requests_quiet_v2";
    private static final long REQUEST_TIMEOUT_MS = 5 * 60 * 1000L;
    private static final String PREFS_NAME = "remote_command_approval_prefs";
    private static final String KEY_PERMANENT_APPROVE = "permanent_approve_";
    private static final int APPROVAL_NOTIFICATION_ID = 4109;
    private static volatile String lastShownCommandId = null;

    private RemoteCommandApprovalNotification() {}

    public static synchronized boolean show(
            Context context,
            String deviceId,
            String commandId,
            String command
    ) {
        if (context == null || deviceId == null || commandId == null || command == null) {
            return false;
        }
        if (!KidGuardController.isMasterEnabled(context)) {
            Log.i(TAG, "Approval notification not posted because master protection is disabled.");
            return false;
        }
        String normalizedCommandId = commandId.trim();
        if (normalizedCommandId.isEmpty()) return false;
        if (isPermanentlyApproved(context, deviceId)) {
            HeartbeatRecoveryManager.setRemoteCommandDecision(context, normalizedCommandId, true);
            return true;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS)
                        != PackageManager.PERMISSION_GRANTED) {
            Log.w(TAG, "Approval notification not posted because notification permission is missing.");
            return false;
        }

        NotificationManager manager =
                (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) {
            Log.w(TAG, "Approval notification not posted because NotificationManager is unavailable.");
            return false;
        }
        if (normalizedCommandId.equals(lastShownCommandId)) {
            return true;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID,
                    "Parent access requests",
                    NotificationManager.IMPORTANCE_LOW
            );
            channel.setSound(null, null);
            channel.enableVibration(false);
            channel.setShowBadge(false);
            manager.createNotificationChannel(channel);
        }

        boolean audio = isAudioCommand(command);
        String media = audio ? "microphone" : "camera";
        int notificationId = notificationId(normalizedCommandId);

        Intent openIntent = new Intent(context, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent openPendingIntent = PendingIntent.getActivity(
                context,
                notificationId,
                openIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        PendingIntent approvePendingIntent = actionPendingIntent(
                context,
                ACTION_APPROVE,
                notificationId,
                deviceId,
                normalizedCommandId
        );
        PendingIntent declinePendingIntent = actionPendingIntent(
                context,
                ACTION_DECLINE,
                notificationId,
                deviceId,
                normalizedCommandId
        );

        NotificationCompat.Builder notification = new NotificationCompat.Builder(context, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_launcher)
                .setContentTitle("Parent requests " + media + " access")
                .setContentText("Choose Allow to open KidGuard and start the requested stream.")
                .setStyle(new NotificationCompat.BigTextStyle().bigText(
                        "A parent requested access to this device's " + media +
                                ". The stream will start only after you choose Allow."
                ))
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setCategory(NotificationCompat.CATEGORY_STATUS)
                .setAutoCancel(true)
                .setSilent(true)
                .setOnlyAlertOnce(true)
                .setShowWhen(false)
                .setTimeoutAfter(REQUEST_TIMEOUT_MS)
                .setContentIntent(openPendingIntent)
                .addAction(0, "Allow", approvePendingIntent)
                .addAction(0, "Decline", declinePendingIntent);

        try {
            NotificationManagerCompat.from(context).notify(notificationId, notification.build());
            lastShownCommandId = normalizedCommandId;
            return true;
        } catch (SecurityException error) {
            Log.w(TAG, "Approval notification could not be posted.", error);
            return false;
        }
    }

    public static void setPermanentApproval(Context context, String deviceId, boolean approved) {
        if (context == null || deviceId == null || deviceId.trim().isEmpty()) return;
        boolean saved = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putBoolean(permanentApprovalKey(deviceId), approved)
                .commit();
        if (!saved) {
            Log.e(TAG, "Unable to persist the permanent remote-command approval.");
        }
    }

    public static boolean isPermanentlyApproved(Context context, String deviceId) {
        if (context == null || deviceId == null || deviceId.trim().isEmpty()) return false;
        return context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .getBoolean(permanentApprovalKey(deviceId), false);
    }

    private static String permanentApprovalKey(String deviceId) {
        return KEY_PERMANENT_APPROVE + deviceId.trim().toUpperCase(java.util.Locale.ROOT);
    }

    public static int notificationId(String commandId) {
        return APPROVAL_NOTIFICATION_ID;
    }

    public static synchronized void clearShownCommandId() {
        lastShownCommandId = null;
    }

    private static PendingIntent actionPendingIntent(
            Context context,
            String action,
            int requestCode,
            String deviceId,
            String commandId
    ) {
        Intent intent = new Intent(context, RemoteCommandApprovalReceiver.class)
                .setAction(action)
                .setData(Uri.parse("kidguard://remote-command/" +
                        Uri.encode(commandId) + "/" + Uri.encode(action)))
                .putExtra(EXTRA_DEVICE_ID, deviceId)
                .putExtra(EXTRA_COMMAND_ID, commandId);
        return PendingIntent.getBroadcast(
                context,
                requestCode + (ACTION_APPROVE.equals(action) ? 1 : 2),
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
    }

    private static boolean isAudioCommand(String command) {
        String normalized = command.trim().replace('-', '_').toUpperCase(java.util.Locale.ROOT);
        return normalized.contains("AUDIO") || normalized.contains("MIC");
    }
}
