package com.kidguard.app.plugin;

import android.app.Activity;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.Manifest;
import android.media.projection.MediaProjectionManager;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;
import android.util.Log;
import androidx.activity.result.ActivityResult;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import com.getcapacitor.PermissionState;
import com.kidguard.app.MainActivity;
import com.kidguard.app.control.KidGuardController;
import com.kidguard.app.service.CameraForegroundService;
import com.kidguard.app.service.AudioForegroundService;
import com.kidguard.app.service.HeartbeatFirebaseMessagingService;
import com.kidguard.app.service.HeartbeatForegroundService;
import com.kidguard.app.service.HeartbeatRecoveryManager;
import com.kidguard.app.service.HeartbeatWorkScheduler;
import com.kidguard.app.service.MediaProjectionForegroundService;
import com.kidguard.app.service.NativeStreamBridge;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

@CapacitorPlugin(
    name = "NativeScreenCapture",
    permissions = {
        @Permission(alias = "notifications", strings = { Manifest.permission.POST_NOTIFICATIONS }),
        @Permission(alias = "streaming", strings = {
            Manifest.permission.CAMERA,
            Manifest.permission.RECORD_AUDIO
        }),
        @Permission(alias = "audio", strings = { Manifest.permission.RECORD_AUDIO }),
        @Permission(alias = "location", strings = {
            Manifest.permission.ACCESS_FINE_LOCATION,
            Manifest.permission.ACCESS_COARSE_LOCATION
        })
    }
)
public class NativeScreenCapturePlugin extends Plugin {

    private static final String TAG = "NativeScreenCapturePlugin";

    private BroadcastReceiver screenCaptureReceiver;
    private boolean screenCaptureReceiverRegistered;
    private boolean projectionStartPending;

    @Override
    public void load() {
        Context context = getContext();
        if (context == null) {
            Log.e(TAG, "Unable to register screen capture receiver because plugin context is unavailable.");
            return;
        }

        IntentFilter filter = new IntentFilter(MediaProjectionForegroundService.ACTION_EVENT);
        filter.addAction(MediaProjectionForegroundService.ACTION_FRAME);
        filter.addAction(CameraForegroundService.ACTION_EVENT);
        screenCaptureReceiver =
            new BroadcastReceiver() {
                @Override
                public void onReceive(Context context, Intent intent) {
                    if (CameraForegroundService.ACTION_EVENT.equals(intent.getAction())) {
                        JSObject event = new JSObject();
                        event.put("status", intent.getStringExtra(CameraForegroundService.EXTRA_STATUS));
                        String message = intent.getStringExtra("message");
                        if (message != null) event.put("message", message);
                        String commandId = intent.getStringExtra("commandId");
                        if (commandId != null) event.put("commandId", commandId);
                        String cameraFacing = intent.getStringExtra(CameraForegroundService.EXTRA_CAMERA_FACING);
                        if (cameraFacing != null) event.put("cameraFacing", cameraFacing);
                        String mode = intent.getStringExtra(CameraForegroundService.EXTRA_MODE);
                        if (mode != null) event.put("mode", mode);
                        notifyListeners("cameraStatus", event);
                        return;
                    }
                    if (MediaProjectionForegroundService.ACTION_FRAME.equals(intent.getAction())) {
                        JSObject frame = new JSObject();
                        String jpeg = intent.getStringExtra(MediaProjectionForegroundService.EXTRA_FRAME);
                        frame.put("dataUrl", "data:image/jpeg;base64," + jpeg);
                        frame.put("timestamp", intent.getLongExtra(MediaProjectionForegroundService.EXTRA_TIMESTAMP, 0));
                        notifyListeners("frame", frame);
                        return;
                    }

                    JSObject event = new JSObject();
                    String status = intent.getStringExtra(MediaProjectionForegroundService.EXTRA_STATUS);
                    if ("started".equals(status) || "error".equals(status) || "stopped".equals(status)) {
                        projectionStartPending = false;
                    }
                    event.put("status", status);
                    String message = intent.getStringExtra(MediaProjectionForegroundService.EXTRA_MESSAGE);
                    if (message != null) event.put("message", message);
                    notifyListeners("status", event);
                }
            };
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                context.registerReceiver(screenCaptureReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
            } else {
                context.registerReceiver(screenCaptureReceiver, filter);
            }
            screenCaptureReceiverRegistered = true;
        } catch (RuntimeException error) {
            screenCaptureReceiver = null;
            Log.e(TAG, "Unable to register screen capture receiver.", error);
        }
    }

    @PluginMethod
    public void requestCameraNotificationPermission(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            JSObject result = new JSObject();
            result.put("granted", true);
            call.resolve(result);
            return;
        }
        if (getPermissionState("notifications") == PermissionState.GRANTED) {
            JSObject result = new JSObject();
            result.put("granted", true);
            call.resolve(result);
            return;
        }
        requestPermissionForAlias("notifications", call, "cameraNotificationPermissionResult");
    }

    @PermissionCallback
    private void cameraNotificationPermissionResult(PluginCall call) {
        JSObject result = new JSObject();
        result.put("granted", getPermissionState("notifications") == PermissionState.GRANTED);
        call.resolve(result);
    }

    @PluginMethod
    public void requestStreamingPermissions(PluginCall call) {
        if (getPermissionState("streaming") == PermissionState.GRANTED) {
            JSObject result = new JSObject();
            result.put("granted", true);
            call.resolve(result);
            return;
        }
        requestPermissionForAlias("streaming", call, "streamingPermissionResult");
    }

    @PermissionCallback
    private void streamingPermissionResult(PluginCall call) {
        JSObject result = new JSObject();
        result.put("granted", getPermissionState("streaming") == PermissionState.GRANTED);
        call.resolve(result);
    }

    @PluginMethod
    public void requestAudioPermission(PluginCall call) {
        if (getPermissionState("audio") == PermissionState.GRANTED) {
            JSObject result = new JSObject();
            result.put("granted", true);
            call.resolve(result);
            return;
        }
        requestPermissionForAlias("audio", call, "audioPermissionResult");
    }

    @PluginMethod
    public void requestLocationPermission(PluginCall call) {
        Context context = getContext();
        if (context == null) {
            call.reject("Unable to request location permission because plugin context is unavailable.");
            return;
        }
        if (isPermissionGranted(context, Manifest.permission.ACCESS_FINE_LOCATION) &&
                isPermissionGranted(context, Manifest.permission.ACCESS_COARSE_LOCATION)) {
            JSObject result = new JSObject();
            result.put("granted", true);
            call.resolve(result);
            return;
        }
        requestPermissionForAlias("location", call, "locationPermissionResult");
    }

    @PermissionCallback
    private void locationPermissionResult(PluginCall call) {
        Context context = getContext();
        boolean granted = context != null &&
                isPermissionGranted(context, Manifest.permission.ACCESS_FINE_LOCATION) &&
                isPermissionGranted(context, Manifest.permission.ACCESS_COARSE_LOCATION);
        JSObject result = new JSObject();
        result.put("granted", granted);
        call.resolve(result);
    }

    @PluginMethod
    public void getBackgroundSetupStatus(PluginCall call) {
        Context context = getContext();
        if (context == null) {
            call.reject("Unable to read background setup status because plugin context is unavailable.");
            return;
        }
        PowerManager powerManager = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
        boolean locationGranted =
                context.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) ==
                        android.content.pm.PackageManager.PERMISSION_GRANTED ||
                context.checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) ==
                        android.content.pm.PackageManager.PERMISSION_GRANTED;
        boolean preciseLocationGranted =
                isPermissionGranted(context, Manifest.permission.ACCESS_FINE_LOCATION) &&
                isPermissionGranted(context, Manifest.permission.ACCESS_COARSE_LOCATION);
        boolean locationAlwaysGranted = Build.VERSION.SDK_INT < Build.VERSION_CODES.Q
                ? locationGranted
                : context.checkSelfPermission(Manifest.permission.ACCESS_BACKGROUND_LOCATION) ==
                        android.content.pm.PackageManager.PERMISSION_GRANTED;

        JSObject result = new JSObject();
        result.put(
                "batteryOptimizationIgnored",
                Build.VERSION.SDK_INT < Build.VERSION_CODES.M ||
                        (powerManager != null && powerManager.isIgnoringBatteryOptimizations(context.getPackageName()))
        );
        result.put("cameraGranted", isPermissionGranted(context, Manifest.permission.CAMERA));
        result.put("microphoneGranted", isPermissionGranted(context, Manifest.permission.RECORD_AUDIO));
        result.put("locationGranted", preciseLocationGranted);
        result.put("locationAlwaysGranted", locationAlwaysGranted);
        result.put(
                "notificationsGranted",
                Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
                        isPermissionGranted(context, Manifest.permission.POST_NOTIFICATIONS)
        );
        call.resolve(result);
    }

    @PluginMethod
    public void getHeartbeatServiceStatus(PluginCall call) {
        JSObject result = new JSObject();
        result.put("active", HeartbeatForegroundService.isForegroundActive());
        call.resolve(result);
    }

    @PluginMethod
    public void getProtectionControlState(PluginCall call) {
        KidGuardController controller = getKidGuardController(call);
        if (controller == null) return;
        call.resolve(protectionControlState(controller));
    }

    @PluginMethod
    public void setProtectionMaster(PluginCall call) {
        Boolean enabled = call.getBoolean("enabled");
        if (enabled == null) {
            call.reject("The master switch state is required.");
            return;
        }
        KidGuardController controller = getKidGuardController(call);
        if (controller == null) return;
        try {
            controller.setMasterOn(enabled, CameraForegroundService.isAppVisible());
            call.resolve(protectionControlState(controller));
        } catch (RuntimeException error) {
            call.reject("Unable to apply the master switch: " + error.getMessage(), error);
        }
    }

    @PluginMethod
    public void applyProtectionSubSwitches(PluginCall call) {
        Boolean heartbeat = call.getBoolean("heartbeat");
        Boolean camera = call.getBoolean("camera");
        Boolean microphone = call.getBoolean("microphone");
        Boolean mirror = call.getBoolean("mirror");
        Boolean location = call.getBoolean("location");
        if (heartbeat == null || camera == null || microphone == null ||
                mirror == null || location == null) {
            call.reject("All protection switch states are required.");
            return;
        }
        KidGuardController controller = getKidGuardController(call);
        if (controller == null) return;
        try {
            controller.applySubSwitches(
                    heartbeat,
                    camera,
                    microphone,
                    mirror,
                    location,
                    CameraForegroundService.isAppVisible()
            );
            call.resolve(protectionControlState(controller));
        } catch (RuntimeException error) {
            call.reject("Unable to apply protection switches: " + error.getMessage(), error);
        }
    }

    private KidGuardController getKidGuardController(PluginCall call) {
        Activity activity = getActivity();
        if (!(activity instanceof MainActivity)) {
            call.reject("Protection controls are unavailable because the main activity is missing.");
            return null;
        }
        KidGuardController controller = ((MainActivity) activity).getKidGuardController();
        if (controller == null) {
            call.reject("Protection controls are not initialized yet.");
            return null;
        }
        return controller;
    }

    private JSObject protectionControlState(KidGuardController controller) {
        JSObject result = new JSObject();
        result.put("masterOn", controller.isMasterOn());
        result.put("heartbeatOn", controller.isHeartbeatOn());
        result.put("cameraOn", controller.isCameraOn());
        result.put("microphoneOn", controller.isMicOn());
        result.put("mirrorOn", controller.isMirrorOn());
        result.put("locationOn", controller.isLocationOn());
        result.put("statusLabel", controller.getStatusLabel());
        result.put(
                "statusColor",
                String.format(Locale.ROOT, "#%06X", 0xFFFFFF & controller.getStatusColor())
        );
        result.put("lastError", controller.getLastError());
        return result;
    }

    @PluginMethod
    public void requestBatteryOptimizationExemption(PluginCall call) {
        Context context = getContext();
        if (context == null) {
            call.reject("Unable to open battery optimization settings because plugin context is unavailable.");
            return;
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
            call.resolve();
            return;
        }

        Activity activity = getActivity();
        if (activity == null) {
            call.reject("Unable to open battery optimization settings because the activity is unavailable.");
            return;
        }

        PowerManager powerManager = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
        if (powerManager != null &&
                powerManager.isIgnoringBatteryOptimizations(context.getPackageName())) {
            call.resolve();
            return;
        }

        try {
            Intent request = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS)
                    .setData(Uri.parse("package:" + context.getPackageName()));
            activity.startActivity(request);
            call.resolve();
        } catch (RuntimeException requestError) {
            try {
                activity.startActivity(
                        new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
                );
                call.resolve();
            } catch (RuntimeException settingsError) {
                settingsError.addSuppressed(requestError);
                call.reject(
                        "Unable to open Android battery optimization settings: " + settingsError.getMessage(),
                        settingsError
                );
            }
        }
    }

    @PluginMethod
    public void openAppSettings(PluginCall call) {
        Context context = getContext();
        if (context == null) {
            call.reject("Unable to open KidGuard app settings because plugin context is unavailable.");
            return;
        }
        Activity activity = getActivity();
        if (activity == null) {
            call.reject("Unable to open KidGuard app settings because the activity is unavailable.");
            return;
        }
        try {
            Intent settingsIntent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
                    .setData(Uri.parse("package:" + context.getPackageName()));
            activity.startActivity(settingsIntent);
            call.resolve();
        } catch (RuntimeException error) {
            call.reject("Unable to open KidGuard app settings: " + error.getMessage(), error);
        }
    }

    private static boolean isPermissionGranted(Context context, String permission) {
        return context.checkSelfPermission(permission) ==
                android.content.pm.PackageManager.PERMISSION_GRANTED;
    }

    @PermissionCallback
    private void audioPermissionResult(PluginCall call) {
        JSObject result = new JSObject();
        result.put("granted", getPermissionState("audio") == PermissionState.GRANTED);
        call.resolve(result);
    }

    @PluginMethod
    public void startCameraService(PluginCall call) {
        startMediaService(call, CameraForegroundService.class, "camera");
    }

    @PluginMethod
    public void startAudioService(PluginCall call) {
        startMediaService(call, AudioForegroundService.class, "audio");
    }

    private void startMediaService(
            PluginCall call,
            Class<? extends CameraForegroundService> serviceClass,
            String mode
    ) {
        if (call.getString("deviceId") == null ||
                !isValidFirebaseUid(call.getString("uid")) ||
                call.getString("apiKey") == null ||
                call.getString("databaseURL") == null ||
                call.getString("refreshToken") == null ||
                call.getString("iceServers") == null) {
            call.reject("Authenticated camera-stream configuration is missing.");
            return;
        }
        Context context = getContext();
        if (context == null) {
            call.reject("Unable to start the native " + mode + " stream because plugin context is unavailable.");
            return;
        }
        boolean enabled = "camera".equals(mode)
                ? KidGuardController.isCameraEnabled(context)
                : KidGuardController.isMicEnabled(context);
        if (!enabled) {
            call.reject("Enable the " + mode + " switch on the child device before starting this stream.");
            return;
        }
        if (!KidGuardController.hasAllRequiredPermissions(context)) {
            call.reject("Complete the required permission setup before starting this stream.");
            return;
        }
        String deviceId = call.getString("deviceId").trim().toUpperCase(Locale.ROOT);
        if (CameraForegroundService.maintainActiveStream(
                mode,
                deviceId,
                call.getString("cameraFacing")
        )) {
            call.resolve();
            return;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE &&
                !CameraForegroundService.isAppVisible()) {
            call.reject("Open KidGuard on the child device before starting camera or microphone streaming.");
            return;
        }
        if ("camera".equals(mode) &&
                !isPermissionGranted(context, Manifest.permission.CAMERA)) {
            call.reject("Camera permission is required to start camera streaming.");
            return;
        }
        boolean hasMic = isPermissionGranted(context, Manifest.permission.RECORD_AUDIO);
        boolean requireAudio = Boolean.TRUE.equals(call.getBoolean("requireAudioPermission", false));
        if (("audio".equals(mode) || requireAudio) && !hasMic) {
            call.reject("Microphone permission is required to start audio streaming.");
            return;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                !isPermissionGranted(context, Manifest.permission.POST_NOTIFICATIONS)) {
            Log.w(TAG, "Notification permission is not granted on Android 13+.");
        }
        try {
            Map<String, Object> args = getStreamArguments(call);
            args.put(CameraForegroundService.EXTRA_HAS_AUDIO_PERMISSION, hasMic);
            boolean started = serviceClass == AudioForegroundService.class
                    ? NativeStreamBridge.startAudioService(context, args)
                    : NativeStreamBridge.startCameraService(context, args);
            if (!started) {
                call.reject("Unable to start the native " + mode + " stream service.");
                return;
            }
            call.resolve();
        } catch (RuntimeException error) {
            call.reject("Unable to keep the media stream active in the background: " + error.getMessage(), error);
        }
    }

    private Map<String, Object> getStreamArguments(PluginCall call) {
        Map<String, Object> args = new HashMap<>();
        args.put("deviceId", call.getString("deviceId"));
        args.put("uid", call.getString("uid"));
        args.put("parentUid", call.getString("parentUid"));
        args.put("apiKey", call.getString("apiKey"));
        args.put("databaseURL", call.getString("databaseURL"));
        args.put("refreshToken", call.getString("refreshToken"));
        args.put("iceServers", call.getString("iceServers"));
        args.put("cameraFacing", call.getString("cameraFacing"));
        return args;
    }

    @PluginMethod
    public void stopCameraService(PluginCall call) {
        try {
            requestMediaServiceStop(call, CameraForegroundService.class, "camera");
        } catch (Throwable error) {
            Log.e(TAG, "Unable to stop the native camera stream.", error);
            rejectMediaServiceStop(call, "camera", error);
        }
    }

    @PluginMethod
    public void stopAudioService(PluginCall call) {
        requestMediaServiceStop(call, AudioForegroundService.class, "audio");
    }

    private void requestMediaServiceStop(
            PluginCall call,
            Class<? extends CameraForegroundService> serviceClass,
            String mode
    ) {
        try {
            Context context = getContext();
            if (context == null) {
                call.reject("Unable to stop the native " + mode + " stream because plugin context is unavailable.");
                return;
            }
            boolean stopped = serviceClass == AudioForegroundService.class
                    ? NativeStreamBridge.stopAudioService(context)
                    : NativeStreamBridge.stopCameraService(context);
            if (!stopped) {
                call.reject("Unable to stop the native " + mode + " stream service.");
                return;
            }
            CameraForegroundService.clearSavedStreamConfiguration(context, mode);
            call.resolve();
        } catch (Throwable error) {
            Log.e(TAG, "Unable to stop the native " + mode + " stream cleanly.", error);
            rejectMediaServiceStop(call, mode, error);
        }
    }

    private void rejectMediaServiceStop(PluginCall call, String mode, Throwable error) {
        String message = "Unable to stop the native " + mode + " stream cleanly: " + error.getMessage();
        try {
            if (error instanceof Exception) {
                call.reject(message, (Exception) error);
            } else {
                call.reject(message, new RuntimeException(error));
            }
        } catch (Throwable rejectError) {
            Log.e(TAG, "Unable to report the native " + mode + " stream stop failure.", rejectError);
        }
    }

    @PluginMethod
    public void getActiveStreams(PluginCall call) {
        String rawDeviceId = call.getString("deviceId");
        String deviceId = rawDeviceId == null
                ? ""
                : rawDeviceId.trim().toUpperCase(Locale.ROOT);
        JSObject result = new JSObject();
        result.put("camera", CameraForegroundService.isStreamingFor("camera", deviceId));
        result.put("audio", CameraForegroundService.isStreamingFor("audio", deviceId));
        result.put("screen", MediaProjectionForegroundService.isCaptureActiveFor(deviceId));
        call.resolve(result);
    }

    @PluginMethod
    public void startHeartbeatService(PluginCall call) {
        String pairingCode = call.getString("pairingCode");
        String deviceId = call.getString("deviceId");
        String uid = call.getString("uid");
        String idToken = call.getString("idToken");
        String refreshToken = call.getString("refreshToken");
        String apiKey = call.getString("apiKey");
        String databaseURL = call.getString("databaseURL");
        if (deviceId == null || !deviceId.trim().matches("[A-Za-z0-9_-]{4,128}") ||
                !isValidFirebaseUid(uid) ||
                idToken == null || idToken.trim().isEmpty() ||
                refreshToken == null || refreshToken.trim().isEmpty() ||
                apiKey == null || apiKey.trim().isEmpty() ||
                databaseURL == null || databaseURL.trim().isEmpty()) {
            call.reject("A stable device ID and authenticated heartbeat configuration are required.");
            return;
        }

        Context context = getContext();
        if (context == null) {
            call.reject("Unable to schedule the device heartbeat sync because plugin context is unavailable.");
            return;
        }
        if (!KidGuardController.isMasterEnabled(context) ||
                !KidGuardController.isHeartbeatEnabled(context)) {
            call.reject("Heartbeat sync is disabled by the protection switches.");
            return;
        }

        String parentUid = call.getString("parentUid");
        try {
            HeartbeatRecoveryManager.setRecoveryEnabled(context, true);
            HeartbeatRecoveryManager.saveCode(context, call.getString("pairingCode"));
            HeartbeatRecoveryManager.saveDeviceId(context, deviceId);
            HeartbeatRecoveryManager.saveUid(context, uid);
            HeartbeatRecoveryManager.saveParentUid(
                    context,
                    parentUid == null ? "" : parentUid.trim()
            );
            HeartbeatRecoveryManager.saveToken(context, idToken);
            HeartbeatRecoveryManager.saveRefreshToken(context, refreshToken);
            HeartbeatRecoveryManager.saveApiKey(context, apiKey);
            HeartbeatRecoveryManager.saveDatabaseURL(context, databaseURL);
            HeartbeatRecoveryManager.saveIceServers(context, call.getString("iceServers"));
            if (!HeartbeatRecoveryManager.hasValidRecoverySession(context) ||
                    HeartbeatRecoveryManager.getApiKey(context).isEmpty()) {
                throw new IllegalStateException("Heartbeat credentials could not be securely stored.");
            }
            HeartbeatFirebaseMessagingService.registerCurrentToken(context);
            HeartbeatRecoveryManager.resumeRecovery(context);
            HeartbeatWorkScheduler.ensureScheduled(context);
            HeartbeatForegroundService.start(context);
            call.resolve();
        } catch (RuntimeException error) {
            Log.w(TAG, "Heartbeat configuration could not be persisted or started.", error);
            HeartbeatRecoveryManager.setRecoveryEnabled(context, false);
            call.reject("Unable to persist or start the device heartbeat: " + error.getMessage(), error);
        }
    }

    @PluginMethod
    public void stopHeartbeatService(PluginCall call) {
        stopAllChildServices();
        call.resolve();
    }

    @PluginMethod
    public void stopAllChildServices(PluginCall call) {
        stopAllChildServices();
        call.resolve();
    }

    private void stopAllChildServices() {
        Context context = getContext();
        if (context == null) {
            Log.w(TAG, "Unable to stop child services because the plugin context is unavailable.");
            return;
        }

        try {
            HeartbeatRecoveryManager.setRecoveryEnabled(context, false);
        } catch (RuntimeException error) {
            Log.e(TAG, "Unable to disable heartbeat recovery.", error);
        }
        try {
            CameraForegroundService.clearSavedStreamConfigurations(context);
        } catch (RuntimeException error) {
            Log.e(TAG, "Unable to clear saved camera stream configurations.", error);
        }
        HeartbeatForegroundService.stop(context);
        requestStopService(context, CameraForegroundService.class, CameraForegroundService.ACTION_STOP);
        requestStopService(context, AudioForegroundService.class, CameraForegroundService.ACTION_STOP);
        try {
            context.stopService(new Intent(context, MediaProjectionForegroundService.class));
        } catch (RuntimeException error) {
            Log.e(TAG, "Unable to stop the media projection service.", error);
        }
    }

    private void requestStopService(Context context, Class<?> serviceClass, String action) {
        Intent serviceIntent = new Intent(context, serviceClass).setAction(action);
        try {
            context.startService(serviceIntent);
        } catch (RuntimeException error) {
            Log.w(TAG, "Unable to deliver explicit stop to " + serviceClass.getSimpleName() + ".", error);
            context.stopService(new Intent(context, serviceClass));
        }
    }

    private static boolean isValidFirebaseUid(String uid) {
        return uid != null && uid.trim().matches("[A-Za-z0-9_-]{1,128}");
    }

    @PluginMethod
    public void switchCamera(PluginCall call) {
        String cameraFacing = call.getString("cameraFacing");
        if (!"front".equals(cameraFacing) && !"back".equals(cameraFacing)) {
            call.reject("A valid camera facing is required.");
            return;
        }
        String deviceId = call.getString("deviceId");
        String normalizedDeviceId = deviceId == null
                ? ""
                : deviceId.trim().toUpperCase(Locale.ROOT);
        if (!normalizedDeviceId.matches("[A-Z0-9_-]{4,128}")) {
            call.reject("A valid device ID is required to switch the camera.");
            return;
        }
        if (!CameraForegroundService.isStreamingFor("camera", normalizedDeviceId)) {
            call.reject("The camera stream is not active for this device.");
            return;
        }
        Context context = getContext();
        if (context == null) {
            call.reject("Unable to switch the camera because plugin context is unavailable.");
            return;
        }
        try {
            Map<String, Object> args = new HashMap<>();
            args.put("deviceId", normalizedDeviceId);
            args.put("cameraFacing", cameraFacing);
            args.put("commandId", call.getString("commandId"));
            if (!NativeStreamBridge.switchCamera(context, args)) {
                call.reject("Unable to request a native camera switch.");
                return;
            }
            call.resolve();
        } catch (RuntimeException error) {
            call.reject("Unable to request a native camera switch: " + error.getMessage(), error);
        }
    }

    @PluginMethod
    public void startCapture(PluginCall call) {
        String deviceId = call.getString("deviceId");
        String normalizedDeviceId = deviceId == null
                ? ""
                : deviceId.trim().toUpperCase(Locale.ROOT);
        if (!normalizedDeviceId.matches("[A-Z0-9_-]{4,128}") ||
                !isValidFirebaseUid(call.getString("uid")) ||
                !hasText(call.getString("apiKey")) ||
                !hasText(call.getString("databaseURL")) ||
                !hasText(call.getString("refreshToken")) ||
                !hasText(call.getString("iceServers"))) {
            call.reject("Authenticated screen-stream configuration is missing.");
            return;
        }
        Context context = getContext();
        if (context == null) {
            call.reject("Unable to start screen capture because plugin context is unavailable.");
            return;
        }
        if (!KidGuardController.isMirrorEnabled(context)) {
            call.reject("Enable the screen-mirroring switch on the child device before sharing.");
            return;
        }
        if (!KidGuardController.hasAllRequiredPermissions(context)) {
            call.reject("Complete the required permission setup before sharing the screen.");
            return;
        }
        if (projectionStartPending) {
            call.reject("A screen capture request is already in progress.");
            return;
        }
        if (MediaProjectionForegroundService.isCaptureActive()) {
            if (!MediaProjectionForegroundService.isCaptureActiveFor(normalizedDeviceId)) {
                call.reject("A screen capture is already active for another device.");
                return;
            }
            JSObject started = new JSObject();
            started.put("started", true);
            started.put("status", "started");
            call.resolve(started);
            return;
        }
        Activity activity = getActivity();
        if (activity == null) {
            call.reject("Unable to request screen capture consent because the activity is unavailable.");
            return;
        }
        MediaProjectionManager manager =
            (MediaProjectionManager) context.getSystemService(Context.MEDIA_PROJECTION_SERVICE);
        if (manager == null) {
            call.reject("Android screen capture is unavailable on this device.");
            return;
        }
        projectionStartPending = true;
        try {
            startActivityForResult(call, manager.createScreenCaptureIntent(), "handleProjectionConsent");
        } catch (RuntimeException error) {
            projectionStartPending = false;
            call.reject("Unable to request Android screen capture consent: " + error.getMessage(), error);
        }
    }

    @ActivityCallback
    private void handleProjectionConsent(PluginCall call, ActivityResult result) {
        if (call == null) {
            projectionStartPending = false;
            return;
        }
        if (result == null ||
                result.getResultCode() != android.app.Activity.RESULT_OK ||
                result.getData() == null) {
            projectionStartPending = false;
            JSObject denied = new JSObject();
            denied.put("started", false);
            denied.put("status", "denied");
            call.resolve(denied);
            notifyStatus("denied", null);
            return;
        }

        Context context = getContext();
        if (context == null) {
            projectionStartPending = false;
            call.reject("Unable to start screen capture because plugin context is unavailable.");
            return;
        }

        Intent serviceIntent = new Intent(context, MediaProjectionForegroundService.class);
        serviceIntent.setAction(MediaProjectionForegroundService.ACTION_START);
        serviceIntent.putExtra(MediaProjectionForegroundService.EXTRA_RESULT_CODE, result.getResultCode());
        serviceIntent.putExtra(MediaProjectionForegroundService.EXTRA_RESULT_DATA, result.getData());
        serviceIntent.putExtra(CameraForegroundService.EXTRA_DEVICE_ID,
                call.getString("deviceId").trim().toUpperCase(Locale.ROOT));
        putStringExtra(call, serviceIntent, CameraForegroundService.EXTRA_UID, "uid");
        putStringExtra(call, serviceIntent, CameraForegroundService.EXTRA_PARENT_UID, "parentUid");
        putStringExtra(call, serviceIntent, CameraForegroundService.EXTRA_API_KEY, "apiKey");
        putStringExtra(call, serviceIntent, CameraForegroundService.EXTRA_DATABASE_URL, "databaseURL");
        putStringExtra(call, serviceIntent, CameraForegroundService.EXTRA_REFRESH_TOKEN, "refreshToken");
        putStringExtra(call, serviceIntent, CameraForegroundService.EXTRA_ICE_SERVERS, "iceServers");
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                ContextCompat.startForegroundService(context, serviceIntent);
            } else {
                context.startService(serviceIntent);
            }
            JSObject started = new JSObject();
            started.put("started", true);
            started.put("status", "starting");
            call.resolve(started);
        } catch (RuntimeException error) {
            projectionStartPending = false;
            call.reject("Unable to start screen sharing: " + error.getMessage(), error);
        }
    }

    @PluginMethod
    public void stopCapture(PluginCall call) {
        Context context = getContext();
        if (context == null) {
            call.reject("Unable to stop screen capture because plugin context is unavailable.");
            return;
        }
        Intent serviceIntent = new Intent(context, MediaProjectionForegroundService.class);
        serviceIntent.setAction(MediaProjectionForegroundService.ACTION_STOP);
        try {
            context.startService(serviceIntent);
            call.resolve();
        } catch (RuntimeException error) {
            call.reject("Unable to stop screen capture cleanly: " + error.getMessage(), error);
        }
    }

    private void notifyStatus(String status, String message) {
        JSObject event = new JSObject();
        event.put("status", status);
        if (message != null) event.put("message", message);
        notifyListeners("status", event);
    }

    private void putStringExtra(PluginCall call, Intent intent, String extra, String key) {
        String value = call.getString(key);
        if (value != null) intent.putExtra(extra, value);
    }

    private static boolean hasText(String value) {
        return value != null && !value.trim().isEmpty();
    }

    @Override
    protected void handleOnDestroy() {
        projectionStartPending = false;
        Context context = getContext();
        if (screenCaptureReceiver != null && screenCaptureReceiverRegistered && context != null) {
            try {
                context.unregisterReceiver(screenCaptureReceiver);
            } catch (IllegalArgumentException error) {
                Log.w(TAG, "Screen capture receiver was already unregistered.", error);
            }
        }
        screenCaptureReceiver = null;
        screenCaptureReceiverRegistered = false;
    }
}
