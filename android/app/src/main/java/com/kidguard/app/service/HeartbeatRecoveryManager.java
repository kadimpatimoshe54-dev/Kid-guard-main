package com.kidguard.app.service;

import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import android.util.Log;

import androidx.annotation.Nullable;
import androidx.core.content.ContextCompat;

import com.kidguard.app.control.KidGuardController;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.net.URL;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;

public final class HeartbeatRecoveryManager {
    private static final String TAG = "KidGuardHeartbeat";
    private static final String QUEUED_FOREGROUND_MESSAGE =
            "Start request is queued until KidGuard is opened on the child device.";
    private static final String RECOVERY_ENABLED_KEY = "recoveryEnabled";
    private static final String RECOVERY_PAUSED_KEY = "recoveryPaused";
    private static final String FCM_TOKEN_KEY = "fcmToken";
    private static final String REMOTE_COMMAND_DECISION_ID_KEY = "remoteCommandDecisionId";
    private static final String REMOTE_COMMAND_DECISION_KEY = "remoteCommandDecision";
    private static final String DB_URL =
            "https://kidguard-3b499-default-rtdb.asia-southeast1.firebasedatabase.app";
    private static final AtomicBoolean syncInProgress = new AtomicBoolean();
    private static final AtomicLong sessionGeneration = new AtomicLong();
    private static FirebaseRtdbRestClient cachedClient;
    private static String cachedApiKey;
    private static String cachedDatabaseUrl;
    private static String cachedUid;

    private HeartbeatRecoveryManager() {}

    public static boolean runOneShotSync(Context context, String expectedCommandId) {
        if (context == null) return false;
        Context appContext = context.getApplicationContext();
        if (!isRecoveryEnabled(appContext) || isRecoveryPaused(appContext)) return true;

        String deviceId = getDeviceId(appContext);
        String uid = getUid(appContext);
        String refreshToken = getRefreshToken(appContext);
        if (!isValidDeviceId(deviceId) || !isValidUid(uid) || refreshToken.isEmpty()) {
            Log.w(TAG, "One-shot heartbeat sync skipped because recovery credentials are incomplete.");
            return false;
        }

        if (!syncInProgress.compareAndSet(false, true)) {
            Log.i(TAG, "One-shot heartbeat sync is already running.");
            return false;
        }
        long syncGeneration = sessionGeneration.get();
        try {
            final FirebaseRtdbRestClient client;
            try {
                client = getClient(
                        getApiKey(appContext),
                        getDatabaseURL(appContext),
                        refreshToken,
                        uid
                );
            } catch (IllegalArgumentException error) {
                Log.w(TAG, "Unable to initialize the one-shot heartbeat sync.", error);
                return false;
            }

            try {
                executeOneShotAttempt(
                        appContext,
                        client,
                        deviceId,
                        expectedCommandId,
                        syncGeneration
                );
                return true;
            } catch (IOException error) {
                if (isUnauthorizedOrAuthFailure(error)) {
                    Log.w(TAG, "One-shot heartbeat auth failed; resetting the cached client and retrying once.");
                    resetCachedClient();
                    try {
                        FirebaseRtdbRestClient retryClient = getClient(
                                getApiKey(appContext),
                                getDatabaseURL(appContext),
                                refreshToken,
                                uid
                        );
                        executeOneShotAttempt(
                                appContext,
                                retryClient,
                                deviceId,
                                expectedCommandId,
                                syncGeneration
                        );
                        return true;
                    } catch (IOException | JSONException | RuntimeException retryError) {
                        Log.w(TAG, "One-shot RTDB heartbeat sync failed after auth retry.", retryError);
                        return false;
                    }
                }
                Log.w(TAG, "One-shot RTDB heartbeat sync failed.", error);
                return false;
            } catch (JSONException | RuntimeException error) {
                Log.w(TAG, "One-shot RTDB heartbeat sync failed.", error);
                return false;
            }
        } finally {
            syncInProgress.set(false);
        }
    }

    private static void executeOneShotAttempt(
            Context appContext,
            FirebaseRtdbRestClient client,
            String deviceId,
            String expectedCommandId,
            long syncGeneration
    ) throws IOException, JSONException {
        JSONObject heartbeat = heartbeatPayload(System.currentTimeMillis());
        client.patch("devices/" + deviceId, heartbeat);
        if (!isCurrentSession(appContext, syncGeneration)) return;

        String parentUid = getParentUid(appContext);
        if (!parentUid.isEmpty()) {
            try {
                client.patch("parents/" + parentUid + "/children/" + deviceId, heartbeat);
            } catch (IOException | RuntimeException parentError) {
                Log.w(TAG, "Parent child heartbeat patch failed; keeping device beat.", parentError);
            }
        }
        if (!isCurrentSession(appContext, syncGeneration)) return;

        pollControlCommands(appContext, client, deviceId, expectedCommandId);
        String rotatedRefreshToken = client.getRefreshToken();
        if (!rotatedRefreshToken.trim().isEmpty() &&
                isCurrentSession(appContext, syncGeneration)) {
            saveRefreshToken(appContext, rotatedRefreshToken);
        }
        Log.i(TAG, "One-shot RTDB heartbeat sync succeeded.");
    }

    private static boolean isUnauthorizedOrAuthFailure(IOException error) {
        String message = error.getMessage();
        if (message == null) return false;
        String normalized = message.toLowerCase(Locale.ROOT);
        return normalized.contains("http 401") ||
                normalized.contains("http 403") ||
                normalized.contains("unauthorized") ||
                normalized.contains("forbidden") ||
                normalized.contains("permission denied") ||
                normalized.contains("invalid refresh") ||
                normalized.contains("token refresh failed");
    }

    private static void pollControlCommands(
            Context context,
            FirebaseRtdbRestClient client,
            String deviceId,
            String expectedCommandId
    ) throws IOException, JSONException {
        JSONObject control = client.get("devices/" + deviceId + "/control");
        if (control == null) return;
        boolean hasAckFields = control.has("ack") && control.has("acknowledged");
        boolean acknowledged = hasAckFields
                ? control.optBoolean("ack", false) && control.optBoolean("acknowledged", false)
                : control.optBoolean("ack", false) ||
                    control.optBoolean("acknowledged", false);
        if (acknowledged) return;

        String rawCmd = control.optString("cmd", control.optString("command", "")).trim();
        if (rawCmd.isEmpty()) return;

        String cmdId = control.optString(
                "commandId",
                control.optString("id", "")
        ).trim();
        if (expectedCommandId != null &&
                !expectedCommandId.trim().equals(cmdId)) return;
        String normalizedCommand = rawCmd.toUpperCase(Locale.US);
        String dispatchError = null;
        if (isMediaStartCommand(normalizedCommand)) {
            String decision = getRemoteCommandDecision(context, cmdId);
            if ("declined".equals(decision)) {
                dispatchError = "The child declined the camera or microphone request.";
            } else if (!"approved".equals(decision)) {
                if (cmdId.isEmpty()) {
                    dispatchError =
                            "Cannot request child approval because this media command has no command ID.";
                } else if (!RemoteCommandApprovalNotification.show(
                        context,
                        deviceId,
                        cmdId,
                        rawCmd
                )) {
                    dispatchError =
                            "Could not display the child approval prompt. Check KidGuard's notification permission and try again.";
                } else {
                    return;
                }
            }
        }
        if (dispatchError == null) {
            dispatchError = dispatchControlCommand(context, deviceId, normalizedCommand, control);
        }

        boolean queuedForeground = QUEUED_FOREGROUND_MESSAGE.equals(dispatchError);
        JSONObject ackPayload = new JSONObject()
                .put("ack", true)
                .put("acknowledged", true)
                .put("ackAt", System.currentTimeMillis())
                .put("status", queuedForeground
                        ? "queued_foreground"
                        : dispatchError == null ? "accepted" : "failed")
                .put("error", dispatchError == null ? JSONObject.NULL : dispatchError)
                .put("lastError", dispatchError == null || queuedForeground
                        ? JSONObject.NULL
                        : dispatchError);
        client.patch("devices/" + deviceId + "/control", ackPayload);
        clearRemoteCommandDecision(context, cmdId);
    }

    private static boolean isMediaStartCommand(String command) {
        return "START_CAMERA".equals(command) ||
                "START_STREAM".equals(command) ||
                "STARTCAMERA".equals(command) ||
                "STARTSTREAM".equals(command) ||
                "CAMERA_ON".equals(command) ||
                "OPEN_CAMERA".equals(command) ||
                "START_AUDIO".equals(command) ||
                "STARTAUDIO".equals(command) ||
                "START_AUDIO_STREAM".equals(command) ||
                "STARTAUDIOSTREAM".equals(command) ||
                "START_MIC".equals(command) ||
                "AUDIO_ON".equals(command) ||
                "MIC_ON".equals(command);
    }

    private static String dispatchControlCommand(
            Context context,
            String deviceId,
            String cmd,
            JSONObject control
    ) {
        if (isCameraStartCommand(cmd) && !KidGuardController.isCameraEnabled(context)) {
            return "Camera control is disabled on the child device.";
        }
        if (isAudioStartCommand(cmd) && !KidGuardController.isMicEnabled(context)) {
            return "Microphone control is disabled on the child device.";
        }
        if (isLocationStartCommand(cmd) && !KidGuardController.isLocationEnabled(context)) {
            return "Location sync is disabled on the child device.";
        }
        if ((isCameraStartCommand(cmd) ||
                isAudioStartCommand(cmd) ||
                isLocationStartCommand(cmd)) &&
                !KidGuardController.hasAllRequiredPermissions(context)) {
            return "Complete the required permission setup on the child device first.";
        }
        String facing = control.optString("facing", control.optString("cameraFacing", "environment"));
        String iceServers = control.optString("iceServers", getIceServers(context));
        if (!iceServers.trim().isEmpty()) saveIceServers(context, iceServers.trim());
        String dispatchError = null;
        switch (cmd) {
            case "START_CAMERA":
            case "START_STREAM":
            case "STARTCAMERA":
            case "STARTSTREAM":
            case "CAMERA_ON":
            case "OPEN_CAMERA":
                dispatchError = sendServiceIntent(
                        context,
                        CameraForegroundService.class,
                        CameraForegroundService.ACTION_START,
                        deviceId,
                        facing,
                        "camera",
                        iceServers,
                        null
                );
                break;
            case "STOP_CAMERA":
            case "STOP_STREAM":
            case "STOPCAMERA":
            case "STOPSTREAM":
            case "CAMERA_OFF":
            case "CLOSE_CAMERA":
                dispatchError = sendServiceIntent(
                        context,
                        CameraForegroundService.class,
                        CameraForegroundService.ACTION_STOP,
                        deviceId,
                        facing,
                        "camera",
                        iceServers,
                        null
                );
                break;
            case "SWITCHCAMERA":
            case "SWITCH_CAMERA":
                dispatchError = sendServiceIntent(
                        context,
                        CameraForegroundService.class,
                        CameraForegroundService.ACTION_SWITCH_CAMERA,
                        deviceId,
                        control.optString("cameraFacing", facing),
                        "camera",
                        iceServers,
                        control.optString("commandId", control.optString("id", ""))
                );
                break;
            case "START_AUDIO":
            case "STARTAUDIO":
            case "START_AUDIO_STREAM":
            case "STARTAUDIOSTREAM":
            case "START_MIC":
            case "AUDIO_ON":
            case "MIC_ON":
                dispatchError = sendServiceIntent(
                        context,
                        AudioForegroundService.class,
                        CameraForegroundService.ACTION_START,
                        deviceId,
                        null,
                        "audio",
                        iceServers,
                        null
                );
                break;
            case "STOP_AUDIO":
            case "STOPAUDIO":
            case "STOP_AUDIO_STREAM":
            case "STOPAUDIOSTREAM":
            case "STOP_MIC":
            case "AUDIO_OFF":
            case "MIC_OFF":
                dispatchError = sendServiceIntent(
                        context,
                        AudioForegroundService.class,
                        CameraForegroundService.ACTION_STOP,
                        deviceId,
                        null,
                        "audio",
                        iceServers,
                        null
                );
                break;
            case "STARTSCREENSHARE":
            case "START_SCREEN_SHARE":
            case "START_SCREEN":
            case "START_MIRROR":
            case "SCREEN_ON":
                dispatchError =
                        "Screen sharing must be started in KidGuard on the child phone and confirmed there.";
                Log.w(TAG, "Ignoring remote screen-start because Android requires on-device user consent.");
                break;
            case "STOPSCREENSHARE":
            case "STOP_SCREEN_SHARE":
            case "STOP_SCREEN":
            case "STOP_MIRROR":
            case "SCREEN_OFF":
                dispatchError = sendServiceIntent(
                        context,
                        MediaProjectionForegroundService.class,
                        MediaProjectionForegroundService.ACTION_STOP,
                        deviceId,
                        null,
                        "screen",
                        iceServers,
                        null
                );
                break;
            case "GET_LOCATION":
            case "SYNC_LOCATION":
            case "SYNCLOCATION":
            case "START_LOCATION":
            case "STARTLOCATION":
                dispatchError = sendServiceIntent(
                        context,
                        LocationForegroundService.class,
                        LocationForegroundService.ACTION_START,
                        deviceId,
                        null,
                        "location",
                        iceServers,
                        control.optString("commandId", control.optString("id", ""))
                );
                break;
            case "STOP_LOCATION":
            case "STOPLOCATION":
                dispatchError = sendServiceIntent(
                        context,
                        LocationForegroundService.class,
                        LocationForegroundService.ACTION_STOP,
                        deviceId,
                        null,
                        "location",
                        iceServers,
                        control.optString("commandId", control.optString("id", ""))
                );
                break;
            case "SYNC_APP_USAGE":
            case "SYNCAPPUSAGE":
            case "SYNC_CALL_LOGS":
            case "SYNCCALLLOGS":
                Log.d(TAG, "Telemetry sync command is handled by the active child app: " + cmd);
                break;
            default:
                dispatchError = "Unsupported child-device command: " + cmd;
                Log.w(TAG, dispatchError);
                break;
        }
        return dispatchError;
    }

    private static boolean isCameraStartCommand(String command) {
        return "START_CAMERA".equals(command) ||
                "START_STREAM".equals(command) ||
                "STARTCAMERA".equals(command) ||
                "STARTSTREAM".equals(command) ||
                "CAMERA_ON".equals(command) ||
                "OPEN_CAMERA".equals(command) ||
                "SWITCHCAMERA".equals(command) ||
                "SWITCH_CAMERA".equals(command);
    }

    private static boolean isAudioStartCommand(String command) {
        return "START_AUDIO".equals(command) ||
                "STARTAUDIO".equals(command) ||
                "START_AUDIO_STREAM".equals(command) ||
                "STARTAUDIOSTREAM".equals(command) ||
                "START_MIC".equals(command) ||
                "AUDIO_ON".equals(command) ||
                "MIC_ON".equals(command);
    }

    private static boolean isLocationStartCommand(String command) {
        return "GET_LOCATION".equals(command) ||
                "SYNC_LOCATION".equals(command) ||
                "SYNCLOCATION".equals(command) ||
                "START_LOCATION".equals(command) ||
                "STARTLOCATION".equals(command);
    }

    private static String sendServiceIntent(
            Context context,
            Class<? extends Service> serviceClass,
            String action,
            String deviceId,
            @Nullable String facing,
            String mode,
            String iceServers,
            String commandId
    ) {
        String code = deviceId.trim().toUpperCase(Locale.US);
        boolean mediaStreamStart =
                CameraForegroundService.ACTION_START.equals(action) &&
                        ("camera".equals(mode) || "audio".equals(mode));
        if (CameraForegroundService.ACTION_STOP.equals(action) ||
                LocationForegroundService.ACTION_STOP.equals(action) ||
                MediaProjectionForegroundService.ACTION_STOP.equals(action)) {
            if (CameraForegroundService.class.equals(serviceClass) ||
                    AudioForegroundService.class.equals(serviceClass)) {
                CameraForegroundService.stopExistingStream(context, mode);
            } else {
                context.stopService(new Intent(context, serviceClass));
            }
            return null;
        }
        if (mediaStreamStart &&
                CameraForegroundService.maintainActiveStream(mode, code, facing)) {
            return null;
        }
        if (CameraForegroundService.ACTION_START.equals(action)) {
            if ("audio".equals(mode) &&
                    ContextCompat.checkSelfPermission(
                            context,
                            android.Manifest.permission.RECORD_AUDIO
                    ) !=
                            android.content.pm.PackageManager.PERMISSION_GRANTED) {
                return "Microphone permission is not granted on the child phone.";
            }
            if ("camera".equals(mode) &&
                    ContextCompat.checkSelfPermission(
                            context,
                            android.Manifest.permission.CAMERA
                    ) !=
                            android.content.pm.PackageManager.PERMISSION_GRANTED) {
                return "Camera permission is not granted on the child phone.";
            }
            if ("location".equals(mode) &&
                    ContextCompat.checkSelfPermission(
                            context,
                            android.Manifest.permission.ACCESS_FINE_LOCATION
                    ) !=
                                    android.content.pm.PackageManager.PERMISSION_GRANTED &&
                    ContextCompat.checkSelfPermission(
                            context,
                            android.Manifest.permission.ACCESS_COARSE_LOCATION
                    ) !=
                                    android.content.pm.PackageManager.PERMISSION_GRANTED) {
                return "Location permission is not granted on the child phone.";
            }
        }
        if (CameraForegroundService.ACTION_SWITCH_CAMERA.equals(action) &&
                !CameraForegroundService.isStreamingFor("camera", code)) {
            return "Cannot switch camera because no camera stream is active on the child phone.";
        }

        if (mediaStreamStart && !CameraForegroundService.isAppVisible()) {
            CameraForegroundService.queuePendingStart(
                    context,
                    mode,
                    code,
                    facing,
                    iceServers
            );
            Log.i(TAG, "Queued native " + mode + " stream start until KidGuard is visible.");
            return QUEUED_FOREGROUND_MESSAGE;
        }

        Intent serviceIntent = new Intent(context, serviceClass);
        serviceIntent.setAction(action);
        serviceIntent.putExtra(CameraForegroundService.EXTRA_DEVICE_ID, code);
        serviceIntent.putExtra(CameraForegroundService.EXTRA_UID, getUid(context));
        serviceIntent.putExtra(CameraForegroundService.EXTRA_PARENT_UID, getParentUid(context));
        serviceIntent.putExtra(CameraForegroundService.EXTRA_REFRESH_TOKEN, getRefreshToken(context));
        serviceIntent.putExtra(CameraForegroundService.EXTRA_API_KEY, getApiKey(context));
        serviceIntent.putExtra(CameraForegroundService.EXTRA_DATABASE_URL, getDatabaseURL(context));
        serviceIntent.putExtra(CameraForegroundService.EXTRA_MODE, mode);
        serviceIntent.putExtra(CameraForegroundService.EXTRA_ICE_SERVERS, iceServers);
        if (commandId != null && !commandId.trim().isEmpty()) {
            serviceIntent.putExtra("commandId", commandId.trim());
        }
        if (facing != null && !facing.trim().isEmpty()) {
            serviceIntent.putExtra(CameraForegroundService.EXTRA_CAMERA_FACING, facing.trim());
        }
        try {
            if (mediaStreamStart) {
                Log.i(TAG, "Dispatching native " + mode + " stream start to " +
                        serviceClass.getSimpleName() + ".");
            }
            if (CameraForegroundService.ACTION_START.equals(action) ||
                    MediaProjectionForegroundService.ACTION_START.equals(action) ||
                    LocationForegroundService.ACTION_START.equals(action)) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    ContextCompat.startForegroundService(context, serviceIntent);
                } else {
                    context.startService(serviceIntent);
                }
            } else {
                context.startService(serviceIntent);
            }
            return null;
        } catch (Exception error) {
            Log.w(TAG, "Unable to dispatch command to " + serviceClass.getSimpleName(), error);
            String detail = error.getMessage();
            return "Android could not start " + serviceClass.getSimpleName() +
                    (detail == null || detail.trim().isEmpty() ? "." : ": " + detail);
        }
    }

    private static JSONObject heartbeatPayload(long now) throws JSONException {
        return new JSONObject()
                .put("online", true)
                .put("isOnline", true)
                .put("lastHeartbeat", now)
                .put("lastSeen", now)
                .put("ts", now)
                .put("presence/online", true)
                .put("presence/heartbeatAt", now)
                .put("presence/lastSeen", now);
    }

    private static SharedPreferences preferences(Context context) {
        Context storageContext = Build.VERSION.SDK_INT >= Build.VERSION_CODES.N
                ? context.createDeviceProtectedStorageContext()
                : context;
        return storageContext.getSharedPreferences("hb", Context.MODE_PRIVATE);
    }

    private static boolean isCurrentSession(Context context, long generation) {
        return generation == sessionGeneration.get() &&
                isRecoveryEnabled(context) &&
                !isRecoveryPaused(context);
    }

    private static void saveSecureString(Context context, String key, String value) {
        if (context == null || value == null) return;
        HeartbeatSecurePreferences.putString(preferences(context), key, value.trim());
    }

    private static String getSecureString(Context context, String key, String defaultValue) {
        if (context == null) return defaultValue;
        String value = HeartbeatSecurePreferences.getString(preferences(context), key, defaultValue);
        return value != null ? value.trim() : defaultValue;
    }

    private static synchronized FirebaseRtdbRestClient getClient(
            String apiKey,
            String databaseUrl,
            String refreshToken,
            String uid
    ) {
        if (cachedClient == null ||
                !apiKey.equals(cachedApiKey) ||
                !databaseUrl.equals(cachedDatabaseUrl) ||
                !uid.equals(cachedUid) ||
                !refreshToken.equals(cachedClient.getRefreshToken())) {
            if (cachedClient != null) cachedClient.clearCredentials();
            cachedClient = new FirebaseRtdbRestClient(apiKey, databaseUrl, refreshToken, uid);
            cachedApiKey = apiKey;
            cachedDatabaseUrl = databaseUrl;
            cachedUid = uid;
        }
        return cachedClient;
    }

    private static synchronized void resetCachedClient() {
        if (cachedClient != null) cachedClient.clearCredentials();
        cachedClient = null;
        cachedApiKey = null;
        cachedDatabaseUrl = null;
        cachedUid = null;
    }

    public static void saveCode(Context context, String code) {
        saveSecureString(context, "c", code);
    }

    public static String getCode(Context context) {
        return getSecureString(context, "c", "");
    }

    public static void saveDeviceId(Context context, String deviceId) {
        if (context == null || deviceId == null) return;
        saveSecureString(context, "deviceId", deviceId.toUpperCase(Locale.US));
    }

    public static String getDeviceId(Context context) {
        return getSecureString(context, "deviceId", "").toUpperCase(Locale.US);
    }

    public static void setRecoveryEnabled(Context context, boolean enabled) {
        if (context == null) return;
        if (!preferences(context).edit().putBoolean(RECOVERY_ENABLED_KEY, enabled).commit()) {
            Log.e(TAG, "Unable to persist the heartbeat recovery state.");
        }
    }

    public static boolean isRecoveryEnabled(Context context) {
        return context != null &&
                preferences(context).getBoolean(RECOVERY_ENABLED_KEY, true);
    }

    public static boolean isRecoveryPaused(Context context) {
        return context != null &&
                preferences(context).getBoolean(RECOVERY_PAUSED_KEY, false);
    }

    public static void pauseRecovery(Context context) {
        if (context == null) return;
        if (!preferences(context).edit().putBoolean(RECOVERY_PAUSED_KEY, true).commit()) {
            Log.e(TAG, "Unable to persist the heartbeat recovery pause.");
        }
    }

    public static void resumeRecovery(Context context) {
        if (context == null) return;
        if (!preferences(context).edit().remove(RECOVERY_PAUSED_KEY).commit()) {
            Log.e(TAG, "Unable to clear the heartbeat recovery pause.");
        }
    }

    public static void saveFcmToken(Context context, String token) {
        if (context == null || token == null || token.trim().isEmpty()) return;
        saveSecureString(context, FCM_TOKEN_KEY, token);
    }

    public static String getFcmToken(Context context) {
        return getSecureString(context, FCM_TOKEN_KEY, "");
    }

    public static void setRemoteCommandDecision(
            Context context,
            String commandId,
            boolean approved
    ) {
        if (context == null || commandId == null || commandId.trim().isEmpty()) return;
        boolean saved = preferences(context).edit()
                .putString(REMOTE_COMMAND_DECISION_ID_KEY, commandId.trim())
                .putString(REMOTE_COMMAND_DECISION_KEY, approved ? "approved" : "declined")
                .commit();
        if (!saved) Log.e(TAG, "Unable to persist the child decision for a parent request.");
    }

    public static boolean hasRemoteCommandDecision(Context context) {
        return context != null &&
                preferences(context).contains(REMOTE_COMMAND_DECISION_ID_KEY);
    }

    private static String getRemoteCommandDecision(Context context, String commandId) {
        if (context == null || commandId == null || commandId.trim().isEmpty()) return null;
        SharedPreferences prefs = preferences(context);
        if (!commandId.trim().equals(prefs.getString(REMOTE_COMMAND_DECISION_ID_KEY, ""))) {
            return null;
        }
        return prefs.getString(REMOTE_COMMAND_DECISION_KEY, null);
    }

    private static void clearRemoteCommandDecision(Context context, String commandId) {
        if (context == null || commandId == null || commandId.trim().isEmpty()) return;
        SharedPreferences prefs = preferences(context);
        if (commandId.trim().equals(prefs.getString(REMOTE_COMMAND_DECISION_ID_KEY, ""))) {
            prefs.edit()
                    .remove(REMOTE_COMMAND_DECISION_ID_KEY)
                    .remove(REMOTE_COMMAND_DECISION_KEY)
                    .apply();
        }
    }

    public static boolean hasValidRecoverySession(Context context) {
        return context != null &&
                isValidDeviceId(getDeviceId(context)) &&
                isValidUid(getUid(context)) &&
                !getRefreshToken(context).isEmpty();
    }

    public static void saveUid(Context context, String uid) {
        saveSecureString(context, "uid", uid);
    }

    public static String getUid(Context context) {
        return getSecureString(context, "uid", "");
    }

    public static void saveParentUid(Context context, String parentUid) {
        saveSecureString(context, "parentUid", parentUid);
    }

    public static String getParentUid(Context context) {
        return getSecureString(context, "parentUid", "");
    }

    public static void saveToken(Context context, String token) {
        saveSecureString(context, "t", token);
    }

    public static String getToken(Context context) {
        return getSecureString(context, "t", "");
    }

    public static void saveRefreshToken(Context context, String refreshToken) {
        if (context == null || refreshToken == null ||
                refreshToken.trim().isEmpty() || !isRecoveryEnabled(context)) return;
        saveSecureString(context, "rt", refreshToken);
    }

    public static String getRefreshToken(Context context) {
        return getSecureString(context, "rt", "");
    }

    public static void saveApiKey(Context context, String apiKey) {
        saveSecureString(context, "ak", apiKey);
    }

    public static String getApiKey(Context context) {
        return getSecureString(context, "ak", "");
    }

    public static void saveDatabaseURL(Context context, String databaseURL) {
        saveSecureString(context, "dbUrl", databaseURL);
    }

    public static String getDatabaseURL(Context context) {
        if (context == null) return DB_URL;
        String value = getSecureString(context, "dbUrl", DB_URL);
        if (value == null || value.trim().isEmpty()) return DB_URL;

        String databaseURL = value.trim();
        if (!isValidDatabaseURL(databaseURL)) {
            Log.w(TAG, "Invalid Firebase database URL; using the default database URL.");
            return DB_URL;
        }
        return databaseURL.replaceAll("/+$", "");
    }

    public static void saveIceServers(Context context, String iceServers) {
        saveSecureString(context, "iceServers", iceServers);
    }

    public static String getIceServers(Context context) {
        return getSecureString(context, "iceServers", "");
    }

    public static void clearSessionCredentials(Context context) {
        if (context == null) return;
        sessionGeneration.incrementAndGet();
        RemoteCommandApprovalNotification.clearShownCommandId();
        SharedPreferences.Editor editor = preferences(context).edit()
                .putBoolean(RECOVERY_ENABLED_KEY, false)
                .remove(RECOVERY_PAUSED_KEY);
        HeartbeatSecurePreferences.remove(
                editor,
                "c",
                "deviceId",
                "uid",
                "parentUid",
                "t",
                "rt",
                "ak",
                "dbUrl",
                "iceServers",
                FCM_TOKEN_KEY,
                REMOTE_COMMAND_DECISION_ID_KEY,
                REMOTE_COMMAND_DECISION_KEY
        );
        boolean saved = editor.commit();
        synchronized (HeartbeatRecoveryManager.class) {
            if (cachedClient != null) cachedClient.clearCredentials();
            cachedClient = null;
            cachedApiKey = null;
            cachedDatabaseUrl = null;
            cachedUid = null;
        }
        if (!saved) Log.e(TAG, "Unable to clear the saved heartbeat session.");
    }

    private static boolean isValidDatabaseURL(String databaseURL) {
        try {
            URL url = new URL(databaseURL);
            String protocol = url.getProtocol();
            return ("https".equalsIgnoreCase(protocol) || "http".equalsIgnoreCase(protocol))
                    && !url.getHost().isEmpty();
        } catch (IOException error) {
            return false;
        }
    }

    private static boolean isValidDeviceId(String deviceId) {
        return deviceId != null && deviceId.matches("[A-Z0-9_-]{4,128}");
    }

    private static boolean isValidUid(String uid) {
        return uid != null && uid.matches("[A-Za-z0-9_-]{1,128}");
    }

}