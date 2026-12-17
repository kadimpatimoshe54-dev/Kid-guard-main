package com.kidguard.app.control;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.PowerManager;
import android.util.Log;

import androidx.core.content.ContextCompat;

import com.kidguard.app.service.CameraForegroundService;
import com.kidguard.app.service.HeartbeatForegroundService;
import com.kidguard.app.service.HeartbeatRecoveryManager;
import com.kidguard.app.service.HeartbeatWorkScheduler;
import com.kidguard.app.service.LocationForegroundService;
import com.kidguard.app.service.MediaProjectionForegroundService;
import com.kidguard.app.service.NativeStreamBridge;
import com.kidguard.app.ui.StatusBadgeHelper;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

public final class KidGuardController {
    private static final String TAG = "KidGuardController";
    private static final String PREFS_NAME = "kidguard_unified_prefs";
    private static final String KEY_MASTER = "master_enabled";
    private static final String KEY_HEARTBEAT = "sub_heartbeat";
    private static final String KEY_CAMERA = "sub_camera";
    private static final String KEY_MIC = "sub_mic";
    private static final String KEY_MIRROR = "sub_mirror";
    private static final String KEY_LOCATION = "sub_location";

    public interface ScreenProjectionConsentRequester {
        void requestConsent(Intent consentIntent);
    }

    private final Context appContext;
    private final SharedPreferences prefs;
    private final ScreenProjectionConsentRequester projectionConsentRequester;
    private volatile boolean projectionConsentPending;
    private volatile String lastError = "";

    public KidGuardController(
            Context context,
            ScreenProjectionConsentRequester projectionConsentRequester
    ) {
        if (context == null) throw new IllegalArgumentException("A context is required.");
        appContext = context.getApplicationContext();
        prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        this.projectionConsentRequester = projectionConsentRequester;
    }

    public static String[] requiredPermissions() {
        List<String> permissions = new ArrayList<>();
        permissions.add(Manifest.permission.CAMERA);
        permissions.add(Manifest.permission.RECORD_AUDIO);
        permissions.add(Manifest.permission.ACCESS_FINE_LOCATION);
        permissions.add(Manifest.permission.ACCESS_COARSE_LOCATION);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            permissions.add(Manifest.permission.POST_NOTIFICATIONS);
        }
        return permissions.toArray(new String[0]);
    }

    public static boolean isMasterEnabled(Context context) {
        return getPreferences(context).getBoolean(KEY_MASTER, true);
    }

    public static boolean isHeartbeatEnabled(Context context) {
        return getPreferences(context).getBoolean(KEY_HEARTBEAT, true);
    }

    public static boolean isCameraEnabled(Context context) {
        return getPreferences(context).getBoolean(KEY_CAMERA, false);
    }

    public static boolean isMicEnabled(Context context) {
        return getPreferences(context).getBoolean(KEY_MIC, false);
    }

    public static boolean isMirrorEnabled(Context context) {
        return getPreferences(context).getBoolean(KEY_MIRROR, false);
    }

    public static boolean isLocationEnabled(Context context) {
        return getPreferences(context).getBoolean(KEY_LOCATION, false);
    }

    private static SharedPreferences getPreferences(Context context) {
        Context appContext = context.getApplicationContext();
        return appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    public boolean hasAllPermissions() {
        return hasAllRequiredPermissions(appContext);
    }

    public static boolean hasAllRequiredPermissions(Context context) {
        if (context == null) return false;
        Context appContext = context.getApplicationContext();
        for (String permission : requiredPermissions()) {
            if (ContextCompat.checkSelfPermission(appContext, permission) !=
                    PackageManager.PERMISSION_GRANTED) {
                return false;
            }
        }
        return true;
    }

    public boolean isMasterOn() {
        return prefs.getBoolean(KEY_MASTER, true);
    }

    public boolean isHeartbeatOn() {
        return prefs.getBoolean(KEY_HEARTBEAT, true);
    }

    public boolean isCameraOn() {
        return prefs.getBoolean(KEY_CAMERA, false);
    }

    public boolean isMicOn() {
        return prefs.getBoolean(KEY_MIC, false);
    }

    public boolean isMirrorOn() {
        return prefs.getBoolean(KEY_MIRROR, false);
    }

    public boolean isLocationOn() {
        return prefs.getBoolean(KEY_LOCATION, false);
    }

    public synchronized void setMasterOn(boolean enabled, boolean isScreenOn) {
        prefs.edit().putBoolean(KEY_MASTER, enabled).apply();
        lastError = "";
        if (!enabled) {
            applySubSwitches(
                    isHeartbeatOn(),
                    isCameraOn(),
                    isMicOn(),
                    isMirrorOn(),
                    isLocationOn(),
                    isScreenOn
            );
            return;
        }
        applySubSwitches(
                isHeartbeatOn(),
                isCameraOn(),
                isMicOn(),
                isMirrorOn(),
                isLocationOn(),
                isScreenOn
        );
    }

    public synchronized void applySubSwitches(
            boolean heartbeat,
            boolean camera,
            boolean mic,
            boolean mirror,
            boolean location,
            boolean isScreenOn
    ) {
        boolean screenInteractive = isDeviceScreenInteractive();
        boolean permissionsGranted = hasPermissionsForSubSwitches(camera, mic, mirror, location);
        if ((camera || mic || mirror || location) && !permissionsGranted) {
            lastError =
                    "Grant the permissions required by enabled services.";
            throw new IllegalStateException(
                    "Grant the permissions required by enabled services."
            );
        }

        prefs.edit()
                .putBoolean(KEY_HEARTBEAT, heartbeat)
                .putBoolean(KEY_CAMERA, camera)
                .putBoolean(KEY_MIC, mic)
                .putBoolean(KEY_MIRROR, mirror)
                .putBoolean(KEY_LOCATION, location)
                .apply();
        lastError = "";

        try {
            if (heartbeat) startHeartbeatService(); else stopHeartbeatService();
            if (camera) {
                if (screenInteractive) {
                    startCameraStream();
                } else {
                    CameraForegroundService.queuePendingStart(
                            appContext,
                            "camera",
                            HeartbeatRecoveryManager.getDeviceId(appContext),
                            "back",
                            HeartbeatRecoveryManager.getIceServers(appContext)
                    );
                }
            } else {
                stopCameraStream();
            }
            if (mic) {
                if (screenInteractive) {
                    startMicStream();
                } else {
                    CameraForegroundService.queuePendingStart(
                            appContext,
                            "audio",
                            HeartbeatRecoveryManager.getDeviceId(appContext),
                            null,
                            HeartbeatRecoveryManager.getIceServers(appContext)
                    );
                }
            } else {
                stopMicStream();
            }
            if (mirror) startMirrorStream(); else stopMirrorStream();
            if (location) startLocationSync(); else stopLocationSync();
        } catch (RuntimeException error) {
            lastError = error.getMessage() == null
                    ? "Unable to apply protection switches."
                    : error.getMessage();
            throw error;
        }
    }

    private boolean isDeviceScreenInteractive() {
        PowerManager powerManager =
                (PowerManager) appContext.getSystemService(Context.POWER_SERVICE);
        return powerManager == null || powerManager.isInteractive();
    }

    private boolean hasPermissionsForSubSwitches(
            boolean camera,
            boolean mic,
            boolean mirror,
            boolean location
    ) {
        if (camera && ContextCompat.checkSelfPermission(
                appContext,
                Manifest.permission.CAMERA
        ) != PackageManager.PERMISSION_GRANTED) {
            return false;
        }
        if (mic && ContextCompat.checkSelfPermission(
                appContext,
                Manifest.permission.RECORD_AUDIO
        ) != PackageManager.PERMISSION_GRANTED) {
            return false;
        }
        if (location && (
                ContextCompat.checkSelfPermission(
                        appContext,
                        Manifest.permission.ACCESS_FINE_LOCATION
                ) != PackageManager.PERMISSION_GRANTED ||
                ContextCompat.checkSelfPermission(
                        appContext,
                        Manifest.permission.ACCESS_COARSE_LOCATION
                ) != PackageManager.PERMISSION_GRANTED)) {
            return false;
        }
        boolean mirrorOnly = mirror && !camera && !mic && !location;
        return mirrorOnly ||
                Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
                ContextCompat.checkSelfPermission(
                        appContext,
                        Manifest.permission.POST_NOTIFICATIONS
                ) == PackageManager.PERMISSION_GRANTED;
    }

    public synchronized void stopEverything() {
        projectionConsentPending = false;
        CameraForegroundService.cancelPendingStarts();
        RuntimeException failure = null;
        failure = stopAndCollect(failure, this::stopCameraStream, "camera");
        failure = stopAndCollect(failure, this::stopMicStream, "microphone");
        failure = stopAndCollect(failure, this::stopMirrorStream, "screen mirroring");
        failure = stopAndCollect(failure, this::stopLocationSync, "location");
        failure = stopAndCollect(failure, this::stopHeartbeatService, "heartbeat");
        if (failure != null) {
            lastError = failure.getMessage();
            throw failure;
        }
    }

    public void onScreenProjectionConsentResult(int resultCode, Intent resultData) {
        synchronized (this) {
            if (!projectionConsentPending) {
                Log.w(TAG, "Ignoring an unexpected screen-projection consent result.");
                return;
            }
            projectionConsentPending = false;
            if (resultCode != Activity.RESULT_OK || resultData == null) {
                prefs.edit().putBoolean(KEY_MIRROR, false).apply();
                lastError = "Screen-sharing permission was not granted.";
                return;
            }
            if (!isMirrorOn()) {
                lastError = "Screen sharing was disabled before Android consent completed.";
                return;
            }
            try {
                startMirrorStream(resultCode, resultData);
                lastError = "";
            } catch (RuntimeException error) {
                lastError = error.getMessage() == null
                        ? "Unable to start screen sharing."
                        : error.getMessage();
                Log.e(TAG, "Unable to start the consented screen-sharing session.", error);
            }
        }
    }

    public int getStatusColor() {
        if (!isMasterOn()) {
            return StatusBadgeHelper.resolveColor(false, false, false);
        }
        String deviceId = HeartbeatRecoveryManager.getDeviceId(appContext);
        boolean streamActive =
                CameraForegroundService.isStreamingFor("camera", deviceId) ||
                CameraForegroundService.isStreamingFor("audio", deviceId) ||
                MediaProjectionForegroundService.isCaptureActiveFor(deviceId);
        return StatusBadgeHelper.resolveColor(isMasterOn(), streamActive,
                HeartbeatForegroundService.isForegroundActive());
    }

    public String getStatusLabel() {
        if (!isMasterOn()) {
            return "";
        }
        return StatusBadgeHelper.resolveLabel(
                isMasterOn(),
                isCameraOn(),
                isMicOn(),
                isMirrorOn(),
                isLocationOn(),
                isHeartbeatOn()
        );
    }

    public String getLastError() {
        if (!isMasterOn()) {
            return "";
        }
        return lastError;
    }

    private void startHeartbeatService() {
        if (!HeartbeatRecoveryManager.hasValidRecoverySession(appContext) ||
                HeartbeatRecoveryManager.getApiKey(appContext).isEmpty()) {
            throw new IllegalStateException("Pair this device before enabling heartbeat sync.");
        }
        HeartbeatRecoveryManager.setRecoveryEnabled(appContext, true);
        HeartbeatRecoveryManager.resumeRecovery(appContext);
        HeartbeatWorkScheduler.ensureScheduled(appContext);
        if (!HeartbeatForegroundService.start(appContext)) {
            throw new IllegalStateException("Unable to start the heartbeat foreground service.");
        }
    }

    private void stopHeartbeatService() {
        HeartbeatRecoveryManager.pauseRecovery(appContext);
        HeartbeatWorkScheduler.cancel(appContext);
        appContext.stopService(new Intent(appContext, HeartbeatForegroundService.class));
    }

    private void startCameraStream() {
        requireStreamCredentials();
        Map<String, Object> args = streamArguments();
        args.put(CameraForegroundService.EXTRA_MODE, "camera");
        args.put(CameraForegroundService.EXTRA_CAMERA_FACING, "back");
        args.put(
                CameraForegroundService.EXTRA_HAS_AUDIO_PERMISSION,
                ContextCompat.checkSelfPermission(appContext, Manifest.permission.RECORD_AUDIO) ==
                        PackageManager.PERMISSION_GRANTED
        );
        if (!NativeStreamBridge.startCameraService(appContext, args)) {
            throw new IllegalStateException("Unable to start the camera foreground service.");
        }
    }

    private void stopCameraStream() {
        CameraForegroundService.cancelPendingStart("camera");
        if (!NativeStreamBridge.stopCameraService(appContext)) {
            throw new IllegalStateException("Unable to stop the camera foreground service.");
        }
        CameraForegroundService.clearSavedStreamConfiguration(appContext, "camera");
    }

    private void startMicStream() {
        requireStreamCredentials();
        Map<String, Object> args = streamArguments();
        args.put(CameraForegroundService.EXTRA_MODE, "audio");
        args.put(CameraForegroundService.EXTRA_HAS_AUDIO_PERMISSION, true);
        if (!NativeStreamBridge.startAudioService(appContext, args)) {
            throw new IllegalStateException("Unable to start the microphone foreground service.");
        }
    }

    private void stopMicStream() {
        CameraForegroundService.cancelPendingStart("audio");
        if (!NativeStreamBridge.stopAudioService(appContext)) {
            throw new IllegalStateException("Unable to stop the microphone foreground service.");
        }
        CameraForegroundService.clearSavedStreamConfiguration(appContext, "audio");
    }

    private void startMirrorStream() {
        if (MediaProjectionForegroundService.isCaptureActiveFor(
                HeartbeatRecoveryManager.getDeviceId(appContext))) {
            return;
        }
        if (projectionConsentRequester == null) {
            throw new IllegalStateException(
                    "Screen sharing must be started through an Activity consent flow."
            );
        }
        MediaProjectionManager manager =
                (MediaProjectionManager) appContext.getSystemService(Context.MEDIA_PROJECTION_SERVICE);
        if (manager == null) {
            throw new IllegalStateException("Android screen capture is unavailable on this device.");
        }
        projectionConsentPending = true;
        try {
            projectionConsentRequester.requestConsent(manager.createScreenCaptureIntent());
        } catch (RuntimeException error) {
            projectionConsentPending = false;
            throw error;
        }
    }

    private void startMirrorStream(int resultCode, Intent resultData) {
        requireStreamCredentials();
        Intent serviceIntent = new Intent(appContext, MediaProjectionForegroundService.class)
                .setAction(MediaProjectionForegroundService.ACTION_START)
                .putExtra(MediaProjectionForegroundService.EXTRA_RESULT_CODE, resultCode)
                .putExtra(MediaProjectionForegroundService.EXTRA_RESULT_DATA, resultData)
                .putExtra(CameraForegroundService.EXTRA_DEVICE_ID,
                        HeartbeatRecoveryManager.getDeviceId(appContext))
                .putExtra(CameraForegroundService.EXTRA_UID, HeartbeatRecoveryManager.getUid(appContext))
                .putExtra(CameraForegroundService.EXTRA_PARENT_UID,
                        HeartbeatRecoveryManager.getParentUid(appContext))
                .putExtra(CameraForegroundService.EXTRA_API_KEY,
                        HeartbeatRecoveryManager.getApiKey(appContext))
                .putExtra(CameraForegroundService.EXTRA_DATABASE_URL,
                        HeartbeatRecoveryManager.getDatabaseURL(appContext))
                .putExtra(CameraForegroundService.EXTRA_REFRESH_TOKEN,
                        HeartbeatRecoveryManager.getRefreshToken(appContext))
                .putExtra(CameraForegroundService.EXTRA_ICE_SERVERS,
                        HeartbeatRecoveryManager.getIceServers(appContext));
        ContextCompat.startForegroundService(appContext, serviceIntent);
    }

    private void stopMirrorStream() {
        if (projectionConsentPending) {
            projectionConsentPending = false;
        }
        Intent stopIntent = new Intent(appContext, MediaProjectionForegroundService.class)
                .setAction(MediaProjectionForegroundService.ACTION_STOP);
        appContext.startService(stopIntent);
    }

    private void startLocationSync() {
        requireStreamCredentials();
        Intent startIntent = new Intent(appContext, LocationForegroundService.class)
                .setAction(LocationForegroundService.ACTION_START);
        ContextCompat.startForegroundService(appContext, startIntent);
    }

    private void stopLocationSync() {
        Intent stopIntent = new Intent(appContext, LocationForegroundService.class)
                .setAction(LocationForegroundService.ACTION_STOP);
        appContext.startService(stopIntent);
    }

    private Map<String, Object> streamArguments() {
        Map<String, Object> args = new HashMap<>();
        args.put("deviceId", HeartbeatRecoveryManager.getDeviceId(appContext));
        args.put("uid", HeartbeatRecoveryManager.getUid(appContext));
        args.put("parentUid", HeartbeatRecoveryManager.getParentUid(appContext));
        args.put("apiKey", HeartbeatRecoveryManager.getApiKey(appContext));
        args.put("databaseURL", HeartbeatRecoveryManager.getDatabaseURL(appContext));
        args.put("refreshToken", HeartbeatRecoveryManager.getRefreshToken(appContext));
        args.put("iceServers", HeartbeatRecoveryManager.getIceServers(appContext));
        return args;
    }

    private void requireStreamCredentials() {
        if (!HeartbeatRecoveryManager.hasValidRecoverySession(appContext) ||
                HeartbeatRecoveryManager.getApiKey(appContext).isEmpty() ||
                HeartbeatRecoveryManager.getIceServers(appContext).trim().isEmpty()) {
            throw new IllegalStateException("Pair this device before enabling streaming or location sync.");
        }
    }

    private RuntimeException stopAndCollect(
            RuntimeException failure,
            Runnable stopAction,
            String serviceName
    ) {
        try {
            stopAction.run();
        } catch (RuntimeException error) {
            Log.e(TAG, "Unable to stop the " + serviceName + " service.", error);
            if (failure == null) {
                return new IllegalStateException(
                        "Unable to stop the " + serviceName + " service.",
                        error
                );
            }
            failure.addSuppressed(error);
        }
        return failure;
    }
}
