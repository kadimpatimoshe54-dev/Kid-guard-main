package com.kidguard.app.service;

import android.content.Context;
import android.content.Intent;
import android.util.Log;

import androidx.core.content.ContextCompat;

import java.util.Map;

public final class NativeStreamBridge {
    private static final String TAG = "NativeStreamBridge";

    private NativeStreamBridge() {}

    public static boolean startCameraService(Context context, Map<?, ?> args) {
        if (context == null || args == null) return false;
        try {
            Context applicationContext = context.getApplicationContext();
            Intent intent = new Intent(applicationContext, CameraForegroundService.class);
            intent.setAction(CameraForegroundService.ACTION_START);
            intent.putExtra(CameraForegroundService.EXTRA_MODE, "camera");
            putCommonExtras(intent, args);
            Object facing = args.get("cameraFacing");
            intent.putExtra(
                    CameraForegroundService.EXTRA_CAMERA_FACING,
                    facing != null ? String.valueOf(facing) : "back"
            );
            Log.i(TAG, "camera_start_dispatch facing=" +
                    (facing != null ? String.valueOf(facing) : "back"));
            ContextCompat.startForegroundService(applicationContext, intent);
            Log.i(TAG, "camera_start_requested");
            return true;
        } catch (Throwable error) {
            Log.e(TAG, "Unable to start camera service.", error);
            return false;
        }
    }

    public static boolean stopCameraService(Context context) {
        if (context == null) return false;
        try {
            boolean stopped = CameraForegroundService.stopExistingStream(context, "camera");
            Log.i(TAG, "camera_stop_requested active=" + stopped);
            return stopped;
        } catch (Throwable error) {
            Log.e(TAG, "Unable to request camera service stop.", error);
            return false;
        }
    }

    public static boolean switchCamera(Context context, Map<?, ?> args) {
        if (context == null || args == null) return false;
        try {
            Context applicationContext = context.getApplicationContext();
            Intent intent = new Intent(applicationContext, CameraForegroundService.class);
            intent.setAction(CameraForegroundService.ACTION_SWITCH_CAMERA);
            intent.putExtra(CameraForegroundService.EXTRA_MODE, "camera");
            putIfPresent(intent, CameraForegroundService.EXTRA_DEVICE_ID, args.get("deviceId"));
            putIfPresent(intent, CameraForegroundService.EXTRA_CAMERA_FACING, args.get("cameraFacing"));
            putIfPresent(intent, "commandId", args.get("commandId"));
            Log.i(TAG, "camera_switch_dispatch");
            ContextCompat.startForegroundService(applicationContext, intent);
            return true;
        } catch (Throwable error) {
            Log.e(TAG, "Unable to switch camera.", error);
            return false;
        }
    }

    public static boolean startAudioService(Context context, Map<?, ?> args) {
        if (context == null || args == null) return false;
        try {
            Context applicationContext = context.getApplicationContext();
            Intent intent = new Intent(applicationContext, AudioForegroundService.class);
            intent.setAction(CameraForegroundService.ACTION_START);
            intent.putExtra(CameraForegroundService.EXTRA_MODE, "audio");
            putCommonExtras(intent, args);
            Log.i(TAG, "audio_start_dispatch");
            ContextCompat.startForegroundService(applicationContext, intent);
            Log.i(TAG, "audio_start_requested");
            return true;
        } catch (Throwable error) {
            Log.e(TAG, "Unable to start audio service.", error);
            return false;
        }
    }

    public static boolean stopAudioService(Context context) {
        if (context == null) return false;
        try {
            boolean stopped = CameraForegroundService.stopExistingStream(context, "audio");
            Log.i(TAG, "audio_stop_requested active=" + stopped);
            return stopped;
        } catch (Throwable error) {
            Log.e(TAG, "Unable to stop audio service.", error);
            return false;
        }
    }

    private static void putCommonExtras(Intent intent, Map<?, ?> args) {
        putIfPresent(intent, CameraForegroundService.EXTRA_DEVICE_ID, args.get("deviceId"));
        putIfPresent(intent, CameraForegroundService.EXTRA_UID, args.get("uid"));
        putIfPresent(intent, CameraForegroundService.EXTRA_PARENT_UID, args.get("parentUid"));
        putIfPresent(intent, CameraForegroundService.EXTRA_API_KEY, args.get("apiKey"));
        putIfPresent(intent, CameraForegroundService.EXTRA_DATABASE_URL, args.get("databaseURL"));
        putIfPresent(intent, CameraForegroundService.EXTRA_REFRESH_TOKEN, args.get("refreshToken"));
        putIfPresent(intent, CameraForegroundService.EXTRA_ICE_SERVERS, args.get("iceServers"));
        Object hasAudioPermission = args.get(CameraForegroundService.EXTRA_HAS_AUDIO_PERMISSION);
        if (hasAudioPermission instanceof Boolean) {
            intent.putExtra(CameraForegroundService.EXTRA_HAS_AUDIO_PERMISSION,
                    (Boolean) hasAudioPermission);
        } else if (hasAudioPermission instanceof CharSequence) {
            String value = hasAudioPermission.toString().trim();
            if ("true".equalsIgnoreCase(value)) {
                intent.putExtra(CameraForegroundService.EXTRA_HAS_AUDIO_PERMISSION, true);
            } else if ("false".equalsIgnoreCase(value)) {
                intent.putExtra(CameraForegroundService.EXTRA_HAS_AUDIO_PERMISSION, false);
            }
        }
    }

    private static void putIfPresent(Intent intent, String key, Object value) {
        if (value != null) {
            intent.putExtra(key, String.valueOf(value));
        }
    }
}
