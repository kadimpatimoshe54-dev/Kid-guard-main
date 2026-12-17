package com.kidguard.app.service;

import android.app.ActivityManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.media.projection.MediaProjection;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.util.Log;

import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;

import com.kidguard.app.MainActivity;
import com.kidguard.app.R;
import com.kidguard.app.control.KidGuardController;

import org.json.JSONArray;
import org.json.JSONObject;
import org.webrtc.AudioSource;
import org.webrtc.AudioTrack;
import org.webrtc.Camera2Enumerator;
import org.webrtc.CameraEnumerator;
import org.webrtc.CameraVideoCapturer;
import org.webrtc.DefaultVideoDecoderFactory;
import org.webrtc.DefaultVideoEncoderFactory;
import org.webrtc.EglBase;
import org.webrtc.IceCandidate;
import org.webrtc.MediaConstraints;
import org.webrtc.PeerConnection;
import org.webrtc.PeerConnectionFactory;
import org.webrtc.RtpParameters;
import org.webrtc.RtpReceiver;
import org.webrtc.ScreenCapturerAndroid;
import org.webrtc.SdpObserver;
import org.webrtc.SessionDescription;
import org.webrtc.SurfaceTextureHelper;
import org.webrtc.VideoCapturer;
import org.webrtc.VideoSource;
import org.webrtc.VideoTrack;

import java.nio.charset.StandardCharsets;
import java.security.Key;
import java.security.KeyStore;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.atomic.AtomicLong;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

public class CameraForegroundService extends Service {
    // 1. Class Declaration & START_STICKY / Service Constants
    public static final String ACTION_START = "com.kidguard.app.camera_service.START";
    public static final String ACTION_RESTORE = "com.kidguard.app.camera_service.RESTORE";
    public static final String ACTION_STOP = "com.kidguard.app.camera_service.STOP";
    public static final String ACTION_SWITCH_CAMERA = "com.kidguard.app.camera_service.SWITCH_CAMERA";
    public static final String ACTION_EVENT = "com.kidguard.app.camera_service.EVENT";
    public static final String EXTRA_STATUS = "status";
    public static final String EXTRA_DEVICE_ID = "deviceId";
    public static final String EXTRA_UID = "uid";
    public static final String EXTRA_PARENT_UID = "parentUid";
    public static final String EXTRA_API_KEY = "apiKey";
    public static final String EXTRA_DATABASE_URL = "databaseURL";
    public static final String EXTRA_REFRESH_TOKEN = "refreshToken";
    public static final String EXTRA_ICE_SERVERS = "iceServers";
    public static final String EXTRA_CAMERA_FACING = "cameraFacing";
    public static final String EXTRA_HAS_AUDIO_PERMISSION = "hasAudioPermission";
    public static final String EXTRA_MODE = "mode";
    public static final String EXTRA_RESULT_CODE = "resultCode";
    public static final String EXTRA_RESULT_DATA = "resultData";

    private static final String TAG = "KidGuardCameraService";
    private static final String CHANNEL_ID = "camera_stream_quiet_v2";
    private static final String FALLBACK_CHANNEL_ID = "kidguard_foreground_fallback";
    private static final int CAMERA_NOTIFICATION_ID = 4103;
    private static final int AUDIO_NOTIFICATION_ID = 4104;
    private static final int SCREEN_NOTIFICATION_ID = 4105;
    private static final long SIGNAL_POLL_MS = 1200L;
    private static final int ICE_CANDIDATE_SLOT_COUNT = 32;
    private static final long WAKE_LOCK_TIMEOUT_MS = 60 * 60 * 1000L;
    private static final long WAKE_LOCK_RENEW_WINDOW_MS = 10 * 60 * 1000L;
    private static final String RESTART_PREFS = "native_camera_service";
    private static final String CAMERA_RESTART_CONFIG_KEY = "encrypted_config";
    private static final String AUDIO_RESTART_CONFIG_KEY = "encrypted_audio_config";
    private static final String RESTART_KEY_ALIAS = "native_camera_service_config";
    private static boolean peerConnectionFactoryInitialized;
    private static final ConcurrentHashMap<String, String> ACTIVE_STREAMS = new ConcurrentHashMap<>();
    private static final ConcurrentHashMap<String, CameraForegroundService> ACTIVE_SERVICE_INSTANCES =
            new ConcurrentHashMap<>();
        private static volatile Intent pendingCameraStartIntent;
        private static volatile Intent pendingAudioStartIntent;
    private static volatile boolean pendingCameraRecovery;
    private static volatile boolean pendingAudioRecovery;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private BroadcastReceiver screenStateReceiver;
    private boolean screenStateReceiverRegistered;
    private final Map<String, String> receivedCandidates = new ConcurrentHashMap<>();
    private final AtomicLong candidateSequence = new AtomicLong();
    private ExecutorService signalingExecutor = Executors.newSingleThreadExecutor();
    private PowerManager.WakeLock wakeLock;
    private volatile long wakeLockAcquiredAt;
    private String deviceId;
    private String mode;
    private String cameraFacing;
    private boolean hasAudioPermission;
    private String uid;
    private String parentUid;
    private volatile String lastCommandId = "";
    private volatile boolean stopped = true;
    private volatile boolean starting;
    private volatile boolean pausedForScreenOff;
    private boolean foregroundStartFailed;
    private volatile boolean remoteDescriptionSet;
    private volatile String lastRemoteOfferSdp = "";
    private volatile String pendingRemoteOfferSdp = "";
    private volatile long lastStreamStatusUpdateAt;
    private volatile String lastPublishedStreamStatus = "";
    private FirebaseRtdbRestClient database;
    private PeerConnectionFactory factory;
    private volatile PeerConnection peerConnection;
    private EglBase eglBase;
    private SurfaceTextureHelper textureHelper;
    private volatile VideoCapturer capturer;
    private VideoSource videoSource;
    private AudioSource audioSource;
    private VideoTrack videoTrack;
    private AudioTrack audioTrack;
    private MediaProjection.Callback projectionCallback;
    private Runnable signalingPoll;

    public static boolean isStreamingFor(String streamMode, String deviceId) {
        if (deviceId == null || !deviceId.equals(ACTIVE_STREAMS.get(streamMode))) return false;
        CameraForegroundService service = ACTIVE_SERVICE_INSTANCES.get(streamMode);
        return service != null && service.isActiveFor(streamMode, deviceId);
    }

    public static boolean stopExistingStream(Context context, String streamMode) {
        if (context == null || !isRestartableMode(streamMode)) return false;

        cancelPendingStart(streamMode);
        CameraForegroundService service = ACTIVE_SERVICE_INSTANCES.get(streamMode);
        if (service != null) {
            service.stopStreaming("stopped", true, true);
            return true;
        }

        Context appContext = context.getApplicationContext();
        Class<? extends CameraForegroundService> serviceClass =
                "audio".equals(streamMode) ? AudioForegroundService.class : CameraForegroundService.class;
        Intent stopIntent = new Intent(appContext, serviceClass).setAction(ACTION_STOP);
        appContext.stopService(stopIntent);
        return true;
    }

    public static boolean maintainActiveStream(String streamMode, String deviceId, String cameraFacing) {
        CameraForegroundService service = ACTIVE_SERVICE_INSTANCES.get(streamMode);
        if (service == null || !service.isActiveFor(streamMode, deviceId)) return false;

        service.renewWakeLockIfNeeded();
        service.refreshStreamStatusFromHeartbeat();
        service.runOnSignalingExecutor(() -> {
            if (!service.isActiveFor(streamMode, deviceId)) return;
            if ("camera".equals(streamMode) &&
                    cameraFacing != null && !cameraFacing.trim().isEmpty() &&
                    !cameraFacing.equals(service.cameraFacing)) {
                service.switchCamera(cameraFacing, null, false);
            }
            service.pollSignaling();
        });
        return true;
    }

    public static void onHeartbeat(Context context, String ignoredArg) {
        if (context == null) return;
        try {
            if (!HeartbeatRecoveryManager.isRecoveryEnabled(context) ||
                    HeartbeatRecoveryManager.isRecoveryPaused(context) ||
                    !HeartbeatRecoveryManager.hasValidRecoverySession(context)) {
                return;
            }

            for (CameraForegroundService service : ACTIVE_SERVICE_INSTANCES.values()) {
                if (service == null || !service.isActiveFor(service.mode, service.deviceId)) continue;
                service.renewWakeLockIfNeeded();
                service.refreshStreamStatusFromHeartbeat();
            }
        } catch (SecurityException | IllegalStateException error) {
            Log.w(TAG, "Skipped unsafe background media foreground action on heartbeat.", error);
        } catch (RuntimeException error) {
            Log.e(TAG, "Error during CameraForegroundService.onHeartbeat.", error);
        }
    }

    private boolean isActiveFor(String streamMode, String activeDeviceId) {
        return !stopped && streamMode != null && streamMode.equals(mode) &&
                activeDeviceId != null && activeDeviceId.equals(deviceId) &&
                (starting || peerConnection != null);
    }

    public static boolean isAppVisible() {
        ActivityManager.RunningAppProcessInfo processInfo =
                new ActivityManager.RunningAppProcessInfo();
        ActivityManager.getMyMemoryState(processInfo);
        return processInfo.importance ==
                        ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND ||
                processInfo.importance ==
                        ActivityManager.RunningAppProcessInfo.IMPORTANCE_VISIBLE;
    }

    public static boolean isScreenOn(Context context) {
        if (context == null) return false;
        PowerManager powerManager =
                (PowerManager) context.getApplicationContext().getSystemService(Context.POWER_SERVICE);
        return powerManager != null && powerManager.isInteractive();
    }

    public static boolean restartSavedStream(Context context, String streamMode) {
        if (context == null || (!"camera".equals(streamMode) && !"audio".equals(streamMode))) {
            return true;
        }
        CameraForegroundService service = ACTIVE_SERVICE_INSTANCES.get(streamMode);
        if (service != null && service.isActiveFor(streamMode, service.deviceId)) return true;
        boolean screenOn = isScreenOn(context);
        if (!screenOn && service != null && service.pausedForScreenOff) return true;
        boolean pendingRecovery = "audio".equals(streamMode)
                ? pendingAudioRecovery
                : pendingCameraRecovery;
        if (!HeartbeatRecoveryManager.isRecoveryEnabled(context) && !pendingRecovery) {
            return true;
        }
        String key = restartConfigKey(streamMode);
        String encryptedConfig = context.getSharedPreferences(RESTART_PREFS, MODE_PRIVATE)
                .getString(key, null);
        if (encryptedConfig == null) return true;
        if (!screenOn) {
            if ("audio".equals(streamMode)) pendingAudioRecovery = true;
            else pendingCameraRecovery = true;
        }

        Class<? extends CameraForegroundService> serviceClass =
                "audio".equals(streamMode) ? AudioForegroundService.class : CameraForegroundService.class;
        Intent serviceIntent = new Intent(context.getApplicationContext(), serviceClass)
                .setAction(ACTION_RESTORE);
        try {
            ContextCompat.startForegroundService(context.getApplicationContext(), serviceIntent);
            return true;
        } catch (RuntimeException error) {
            if ("audio".equals(streamMode)) pendingAudioRecovery = true;
            else pendingCameraRecovery = true;
            Log.w(TAG, "Unable to restart the saved " + streamMode + " stream.", error);
            return false;
        }
    }

    public static void onAppBecameVisible(Context context) {
        if (context == null || !isScreenOn(context)) return;
        Intent cameraStartIntent = pendingCameraStartIntent;
        if (!KidGuardController.isCameraEnabled(context)) {
            cancelPendingStart("camera");
        } else if (cameraStartIntent != null) {
            pendingCameraStartIntent = null;
            pendingCameraRecovery = false;
            startPendingStream(context, "camera", cameraStartIntent);
        } else if (pendingCameraRecovery) {
            if (restartSavedStream(context.getApplicationContext(), "camera")) {
                pendingCameraRecovery = false;
            }
        }
        Intent audioStartIntent = pendingAudioStartIntent;
        if (!KidGuardController.isMicEnabled(context)) {
            cancelPendingStart("audio");
        } else if (audioStartIntent != null) {
            pendingAudioStartIntent = null;
            pendingAudioRecovery = false;
            startPendingStream(context, "audio", audioStartIntent);
        } else if (pendingAudioRecovery) {
            if (restartSavedStream(context.getApplicationContext(), "audio")) {
                pendingAudioRecovery = false;
            }
        }
        for (CameraForegroundService service : ACTIVE_SERVICE_INSTANCES.values()) {
            if (service != null) service.refreshStreamStatusFromHeartbeat();
        }
    }

    public static void cancelPendingStarts() {
        pendingCameraStartIntent = null;
        pendingAudioStartIntent = null;
        pendingCameraRecovery = false;
        pendingAudioRecovery = false;
    }

    public static void cancelPendingStart(String streamMode) {
        if ("audio".equals(streamMode)) {
            pendingAudioStartIntent = null;
            pendingAudioRecovery = false;
        } else if ("camera".equals(streamMode)) {
            pendingCameraStartIntent = null;
            pendingCameraRecovery = false;
        }
    }

    public static void queuePendingStart(
            Context context,
            String streamMode,
            String deviceId,
            String cameraFacing,
            String iceServers
    ) {
        if (context == null || !isRestartableMode(streamMode) ||
                deviceId == null || deviceId.trim().isEmpty()) return;

        Context appContext = context.getApplicationContext();
        Class<? extends CameraForegroundService> serviceClass =
                "audio".equals(streamMode) ? AudioForegroundService.class : CameraForegroundService.class;
        Intent startIntent = new Intent(appContext, serviceClass)
                .setAction(ACTION_START)
                .putExtra(EXTRA_DEVICE_ID, deviceId)
                .putExtra(EXTRA_UID, HeartbeatRecoveryManager.getUid(appContext))
                .putExtra(EXTRA_PARENT_UID, HeartbeatRecoveryManager.getParentUid(appContext))
                .putExtra(EXTRA_REFRESH_TOKEN, HeartbeatRecoveryManager.getRefreshToken(appContext))
                .putExtra(EXTRA_API_KEY, HeartbeatRecoveryManager.getApiKey(appContext))
                .putExtra(EXTRA_DATABASE_URL, HeartbeatRecoveryManager.getDatabaseURL(appContext))
                .putExtra(EXTRA_MODE, streamMode)
                .putExtra(EXTRA_ICE_SERVERS, iceServers);
        if (cameraFacing != null && !cameraFacing.trim().isEmpty()) {
            startIntent.putExtra(EXTRA_CAMERA_FACING, cameraFacing.trim());
        }

        if ("audio".equals(streamMode)) {
            pendingAudioStartIntent = startIntent;
        } else {
            pendingCameraStartIntent = startIntent;
        }
    }

    private static void startPendingStream(Context context, String streamMode, Intent startIntent) {
        try {
            ContextCompat.startForegroundService(context.getApplicationContext(), startIntent);
        } catch (RuntimeException error) {
            Log.w(TAG, "Unable to start the queued " + streamMode + " stream.", error);
        }
    }

    public static void clearSavedStreamConfigurations(Context context) {
        if (context == null) return;
        context.getSharedPreferences(RESTART_PREFS, MODE_PRIVATE)
                .edit()
                .remove(CAMERA_RESTART_CONFIG_KEY)
                .remove(AUDIO_RESTART_CONFIG_KEY)
                .commit();
    }

    public static void clearSavedStreamConfiguration(Context context, String streamMode) {
        if (context == null || !isRestartableMode(streamMode)) return;
        context.getSharedPreferences(RESTART_PREFS, MODE_PRIVATE)
                .edit()
                .remove(restartConfigKey(streamMode))
                .commit();
    }

    private synchronized ExecutorService ensureSignalingExecutor() {
        if (signalingExecutor == null || signalingExecutor.isShutdown() || signalingExecutor.isTerminated()) {
            signalingExecutor = Executors.newSingleThreadExecutor();
        }
        return signalingExecutor;
    }

    private void runOnSignalingExecutor(Runnable task) {
        if (stopped || task == null) return;
        try {
            ensureSignalingExecutor().execute(task);
        } catch (RejectedExecutionException error) {
            Log.w(TAG, "Signaling executor is shutting down; skipping task.", error);
        }
    }

    // 4. Partial WakeLock (acquireWakeLock() & renewWakeLockIfNeeded())
    private synchronized void acquireWakeLock() {
        try {
            if (wakeLock == null) {
                PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
                if (pm != null) {
                    wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, TAG + ":StreamWakeLock");
                    wakeLock.setReferenceCounted(false);
                }
            }
            if (wakeLock != null && !wakeLock.isHeld()) {
                wakeLock.acquire(WAKE_LOCK_TIMEOUT_MS);
                wakeLockAcquiredAt = System.currentTimeMillis();
            }
        } catch (Exception error) {
            Log.w(TAG, "Unable to acquire partial wake lock.", error);
        }
    }

    private synchronized void renewWakeLockIfNeeded() {
        if (stopped) return;
        long now = System.currentTimeMillis();
        if (wakeLock == null || !wakeLock.isHeld()) {
            acquireWakeLock();
            return;
        }
        if (now - wakeLockAcquiredAt >= (WAKE_LOCK_TIMEOUT_MS - WAKE_LOCK_RENEW_WINDOW_MS)) {
            try {
                wakeLock.acquire(WAKE_LOCK_TIMEOUT_MS);
                wakeLockAcquiredAt = now;
            } catch (Exception error) {
                Log.w(TAG, "Unable to renew partial wake lock.", error);
            }
        }
    }

    private synchronized void releaseWakeLock() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) {
                wakeLock.release();
            }
        } catch (Exception error) {
            Log.w(TAG, "Unable to release partial wake lock.", error);
        } finally {
            wakeLockAcquiredAt = 0L;
        }
    }

    private void pauseForScreenOff() {
        synchronized (this) {
            if (!isRestartableMode(mode) || stopped) return;
            stopped = true;
            starting = false;
            pausedForScreenOff = true;
            if ("audio".equals(mode)) pendingAudioRecovery = true;
            else pendingCameraRecovery = true;
            if (signalingPoll != null) {
                mainHandler.removeCallbacks(signalingPoll);
                signalingPoll = null;
            }
            lastRemoteOfferSdp = "";
            pendingRemoteOfferSdp = "";
            remoteDescriptionSet = false;
            receivedCandidates.clear();
            releaseWakeLock();

            FirebaseRtdbRestClient client = database;
            String path = deviceId == null ? null : streamPath();
            JSONObject pendingStatus = new JSONObject();
            try {
                pendingStatus.put("status", "pending");
                pendingStatus.put("updatedAt", System.currentTimeMillis());
                pendingStatus.put("parentUid", parentUid);
                pendingStatus.put("deviceId", deviceId);
            } catch (Exception error) {
                Log.e(TAG, "Unable to prepare pending stream status for screen-off.", error);
            }

            try {
                ensureSignalingExecutor().execute(() -> {
                    try {
                        disposeStreamResources(true);
                    } catch (RuntimeException error) {
                        Log.e(TAG, "Unable to fully dispose stream resources after screen-off.", error);
                    }
                    if (client != null && path != null) {
                        try {
                            client.patch(path, pendingStatus);
                            lastStreamStatusUpdateAt = System.currentTimeMillis();
                            lastPublishedStreamStatus = "pending";
                        } catch (Exception error) {
                            Log.e(TAG, "Unable to mark the stream pending after screen-off.", error);
                        }
                    }
                    sendStatus("pending", null);
                });
            } catch (RejectedExecutionException error) {
                Log.e(TAG, "Unable to queue screen-off stream cleanup.", error);
                try {
                    disposeStreamResources(true);
                } catch (RuntimeException cleanupError) {
                    Log.e(TAG, "Unable to fully dispose stream resources after screen-off.", cleanupError);
                }
                if (client != null && path != null) {
                    try {
                        client.patch(path, pendingStatus);
                    } catch (Exception updateError) {
                        Log.e(TAG, "Unable to mark the stream pending after screen-off.", updateError);
                    }
                }
                sendStatus("pending", null);
            }
            HeartbeatWorkScheduler.ensureScheduled(this);
        }
    }

    private void queuePendingStreamStatus() {
        FirebaseRtdbRestClient client = database;
        if (client == null || deviceId == null || mode == null) return;
        String path = streamPath();
        JSONObject pendingStatus = new JSONObject();
        try {
            pendingStatus.put("status", "pending");
            pendingStatus.put("updatedAt", System.currentTimeMillis());
            pendingStatus.put("parentUid", parentUid);
            pendingStatus.put("deviceId", deviceId);
        } catch (Exception error) {
            Log.e(TAG, "Unable to prepare pending stream status while the screen is off.", error);
            return;
        }

        try {
            ensureSignalingExecutor().execute(() -> {
                try {
                    client.patch(path, pendingStatus);
                    lastStreamStatusUpdateAt = System.currentTimeMillis();
                    lastPublishedStreamStatus = "pending";
                    sendStatus("pending", null);
                } catch (Exception error) {
                    Log.e(TAG, "Unable to mark the stream pending while the screen is off.", error);
                }
            });
        } catch (RejectedExecutionException error) {
            Log.e(TAG, "Unable to queue pending stream status.", error);
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        IntentFilter filter = new IntentFilter();
        filter.addAction(Intent.ACTION_SCREEN_ON);
        filter.addAction(Intent.ACTION_SCREEN_OFF);
        screenStateReceiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                if (intent == null) return;
                if (Intent.ACTION_SCREEN_OFF.equals(intent.getAction())) {
                    pauseForScreenOff();
                } else if (Intent.ACTION_SCREEN_ON.equals(intent.getAction())) {
                    onAppBecameVisible(getApplicationContext());
                }
            }
        };
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                registerReceiver(screenStateReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
            } else {
                registerReceiver(screenStateReceiver, filter);
            }
            screenStateReceiverRegistered = true;
        } catch (RuntimeException error) {
            Log.e(TAG, "Unable to register screen-state receiver.", error);
        }
    }

    @Override
    public synchronized int onStartCommand(Intent intent, int flags, int startId) {
        foregroundStartFailed = false;
        String action = intent == null ? ACTION_RESTORE : intent.getAction();
        if (ACTION_STOP.equals(action)) {
            stopStreaming("stopped", true, true);
            return START_NOT_STICKY;
        }

        String expectedMode = this instanceof AudioForegroundService ? "audio" : "camera";
        String requestedMode = intent == null ? null : intent.getStringExtra(EXTRA_MODE);
        boolean hasRequestedMode = requestedMode != null && !requestedMode.trim().isEmpty();
        boolean requestedModeMatches = !hasRequestedMode ||
                expectedMode.equals(requestedMode.trim());
        if (ACTION_START.equals(action) && !requestedModeMatches) {
            mode = expectedMode;
            String commandId = intent.getStringExtra("commandId");
            sendStatus("error", "Unsupported native stream mode.", commandId);
            if (stopped) {
                stopStreaming("error", false, false);
            }
            return START_NOT_STICKY;
        }

        if (ACTION_START.equals(action)) {
            mode = hasRequestedMode && requestedModeMatches
                    ? requestedMode.trim()
                    : expectedMode;
        } else if (ACTION_RESTORE.equals(action) || stopped || mode == null) {
            mode = expectedMode;
        }
        boolean restoring = ACTION_RESTORE.equals(action);
        hasAudioPermission = restoring || intent == null ||
                intent.getBooleanExtra(EXTRA_HAS_AUDIO_PERMISSION, true);
        boolean foregroundPromoted = startForegroundSafe();
        Log.i(TAG, "onStartCommand action=" + action + " mode=" + mode +
                " foregroundPromoted=" + foregroundPromoted);

        if (!isScreenOn(this) && isRestartableMode(mode)) {
            if ("audio".equals(mode)) pendingAudioRecovery = true;
            else pendingCameraRecovery = true;
        }

        if (!(this instanceof AudioForegroundService) &&
                ContextCompat.checkSelfPermission(
                        this,
                        android.Manifest.permission.CAMERA
                ) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            String commandId = intent == null ? null : intent.getStringExtra("commandId");
            sendStatus("error", "Camera permission is required to start camera streaming.", commandId);
            stopStreaming("error", false, false);
            return START_NOT_STICKY;
        }

        if (!foregroundPromoted) {
            sendStatus("error", "Unable to start a safe foreground notification.");
            stopStreaming("error", false, false);
            return START_NOT_STICKY;
        }

        ensureSignalingExecutor();

        if (ACTION_SWITCH_CAMERA.equals(action)) {
            String requestedFacing = intent.getStringExtra(EXTRA_CAMERA_FACING);
            String requestedDeviceId = intent.getStringExtra(EXTRA_DEVICE_ID);
            if (requestedDeviceId != null) {
                requestedDeviceId = requestedDeviceId.trim().toUpperCase(Locale.ROOT);
            }
            String commandId = intent.getStringExtra("commandId");
            String extraMode = intent.getStringExtra(EXTRA_MODE);
            boolean modeMatches = (extraMode == null || extraMode.isEmpty() || "camera".equals(extraMode))
                    && "camera".equals(mode);
            if (!modeMatches ||
                    deviceId == null ||
                    !deviceId.equals(requestedDeviceId) ||
                    stopped ||
                    (!starting && !(capturer instanceof CameraVideoCapturer))) {
                sendCameraSwitchStatus("camera_switch_error", "Camera stream is not active.", commandId, null);
                if (!starting && peerConnection == null) {
                    stopStreaming("error", false, false);
                }
                return START_NOT_STICKY;
            }
            renewWakeLockIfNeeded();
            runOnSignalingExecutor(() -> switchCamera(requestedFacing, commandId, false));
            return isRestartableMode(mode) ? START_STICKY : START_NOT_STICKY;
        }

        if (!restoring && !ACTION_START.equals(action)) {
            stopStreaming("error", false, false);
            return START_NOT_STICKY;
        }

        if (!stopped && (starting || peerConnection != null)) {
            String requestedFacing = intent == null ? null : intent.getStringExtra(EXTRA_CAMERA_FACING);
            if ("camera".equals(mode) && requestedFacing != null && !requestedFacing.equals(cameraFacing)) {
                runOnSignalingExecutor(() -> switchCamera(requestedFacing, null, false));
            }
            renewWakeLockIfNeeded();
            if (!starting && peerConnection != null) {
                runOnSignalingExecutor(this::pollSignaling);
            }
            sendStatus(starting ? "starting" : "started", null);
            return isRestartableMode(mode) ? START_STICKY : START_NOT_STICKY;
        }

        boolean audioPermissionGranted = Build.VERSION.SDK_INT < Build.VERSION_CODES.M ||
                checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) ==
                        android.content.pm.PackageManager.PERMISSION_GRANTED;
        hasAudioPermission = audioPermissionGranted &&
                (restoring || intent.getBooleanExtra(EXTRA_HAS_AUDIO_PERMISSION, true));

        if (restoring) {
            try {
                intent = restoreCameraConfiguration();
            } catch (Exception error) {
                Log.e(TAG, "Unable to restore the encrypted camera configuration.", error);
                clearRestartConfiguration();
                sendStatus("error", "The saved camera stream configuration could not be restored.");
                stopStreaming("error", false, true);
                return START_NOT_STICKY;
            }
            if (intent == null) {
                stopStreaming("error", false, false);
                return START_NOT_STICKY;
            }
        }

        String requestedDeviceId = intent.getStringExtra(EXTRA_DEVICE_ID);
        deviceId = requestedDeviceId == null
                ? null
                : requestedDeviceId.trim().toUpperCase(Locale.ROOT);
        uid = intent.getStringExtra(EXTRA_UID);
        parentUid = intent.getStringExtra(EXTRA_PARENT_UID);
        if (parentUid == null) parentUid = "";
        mode = intent.getStringExtra(EXTRA_MODE) == null
                ? expectedMode
                : intent.getStringExtra(EXTRA_MODE);
        cameraFacing = intent.getStringExtra(EXTRA_CAMERA_FACING);
        audioPermissionGranted = ContextCompat.checkSelfPermission(
                this,
                android.Manifest.permission.RECORD_AUDIO
        ) == android.content.pm.PackageManager.PERMISSION_GRANTED;
        hasAudioPermission = intent.getBooleanExtra(EXTRA_HAS_AUDIO_PERMISSION, true) &&
                audioPermissionGranted;
        String refreshToken = intent.getStringExtra(EXTRA_REFRESH_TOKEN);
        String apiKey = intent.getStringExtra(EXTRA_API_KEY);
        String databaseUrl = intent.getStringExtra(EXTRA_DATABASE_URL);
        String iceServers = intent.getStringExtra(EXTRA_ICE_SERVERS);

        if (deviceId == null || !deviceId.matches("[A-Z0-9_-]{4,128}") ||
                uid == null || !uid.matches("[A-Za-z0-9_-]{1,128}") ||
                refreshToken == null || refreshToken.trim().isEmpty() ||
                apiKey == null || apiKey.trim().isEmpty() ||
                databaseUrl == null || databaseUrl.trim().isEmpty() ||
                iceServers == null || iceServers.trim().isEmpty()) {
            sendStatus("error", "Missing authenticated stream configuration.");
            clearRestartConfiguration();
            stopStreaming("error", false, true);
            return START_NOT_STICKY;
        }

        if (!isRestartableMode(mode) || ("audio".equals(mode) != (this instanceof AudioForegroundService))) {
            sendStatus("error", "Unsupported native stream mode.");
            clearRestartConfiguration();
            stopStreaming("error", false, true);
            return START_NOT_STICKY;
        }

        if ("audio".equals(mode) && !hasAudioPermission) {
            sendStatus("error", "Microphone permission is required to start audio streaming.");
            stopStreaming("error", false, false);
            return START_NOT_STICKY;
        }

        stopped = false;
        remoteDescriptionSet = false;
        lastRemoteOfferSdp = "";
        pendingRemoteOfferSdp = "";
        receivedCandidates.clear();
        lastCommandId = "";

        if ("camera".equals(mode) || "audio".equals(mode)) {
            try {
                persistRestartConfiguration(intent);
            } catch (Exception error) {
                Log.e(TAG, "Unable to persist the encrypted camera configuration.", error);
                sendStatus("error", "Unable to securely save the camera stream configuration.");
                stopStreaming("error", false, false);
                return START_NOT_STICKY;
            }
        } else if ("screen".equals(mode)) {
            clearRestartConfiguration();
        }

        try {
            FirebaseRtdbRestClient previousDatabase = database;
            database = new FirebaseRtdbRestClient(apiKey, databaseUrl, refreshToken, uid);
            if (previousDatabase != null) {
                try {
                    ensureSignalingExecutor().execute(previousDatabase::clearCredentials);
                } catch (RejectedExecutionException error) {
                    previousDatabase.clearCredentials();
                }
            }
        } catch (IllegalArgumentException error) {
            sendStatus("error", error.getMessage());
            stopStreaming("error", false, false);
            return START_NOT_STICKY;
        }

        if (!isScreenOn(this) && isRestartableMode(mode)) {
            stopped = true;
            starting = false;
            pausedForScreenOff = true;
            if ("audio".equals(mode)) pendingAudioRecovery = true;
            else pendingCameraRecovery = true;
            queuePendingStreamStatus();
            releaseWakeLock();
            HeartbeatWorkScheduler.ensureScheduled(this);
            return START_STICKY;
        }

        pausedForScreenOff = false;
        starting = true;
        ACTIVE_STREAMS.put(mode, deviceId);
        ACTIVE_SERVICE_INSTANCES.put(mode, this);
        Intent startIntent = intent;
        runOnSignalingExecutor(() -> startStreaming(startIntent));
        return isRestartableMode(mode) ? START_STICKY : START_NOT_STICKY;
    }

    private void startForegroundForCurrentMode() {
        if (mode == null) {
            mode = this instanceof AudioForegroundService ? "audio" : "camera";
        }
        createNotificationChannel();
        Notification notification = buildNotification();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            boolean microphonePermissionGranted = ContextCompat.checkSelfPermission(
                    this,
                    android.Manifest.permission.RECORD_AUDIO
            ) == android.content.pm.PackageManager.PERMISSION_GRANTED;
            if (this instanceof AudioForegroundService && !microphonePermissionGranted) {
                throw new SecurityException("Microphone permission is required for the audio foreground service.");
            }
            boolean cameraPermissionGranted = ContextCompat.checkSelfPermission(
                    this,
                    android.Manifest.permission.CAMERA
            ) == android.content.pm.PackageManager.PERMISSION_GRANTED;
            if (!(this instanceof AudioForegroundService) && !cameraPermissionGranted) {
                throw new SecurityException("Camera permission is required for the camera foreground service.");
            }
            int serviceType = this instanceof AudioForegroundService
                    ? ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
                    : ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA;
            startForeground(notificationId(), notification, serviceType);
        } else {
            startForeground(notificationId(), notification);
        }
        acquireWakeLock();
    }

    private boolean startForegroundSafe() {
        if (foregroundStartFailed) return false;
        try {
            startForegroundForCurrentMode();
            Log.i(TAG, "startForeground_ok mode=" + mode);
            return true;
        } catch (SecurityException error) {
            Log.e(TAG, "Camera or microphone foreground-service promotion was denied.", error);
            foregroundStartFailed = true;
            promoteSafeFallback();
            return false;
        } catch (RuntimeException error) {
            Log.e(TAG, "Unable to promote the stream service immediately.", error);
            foregroundStartFailed = true;
            promoteSafeFallback();
            return false;
        }
    }

    private void promoteSafeFallback() {
        try {
            startFallbackForeground();
            String type = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q ? "dataSync" : "legacy";
            Log.i(TAG, "startForeground_fallback_ok mode=" + mode + " type=" + type);
        } catch (RuntimeException fallbackError) {
            Log.e(TAG, "Unable to promote the fallback foreground notification.", fallbackError);
        }
        releaseWakeLock();
    }

    private void startFallbackForeground() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                    FALLBACK_CHANNEL_ID,
                    "KidGuard service",
                    NotificationManager.IMPORTANCE_MIN
            );
            channel.setSound(null, null);
            channel.enableVibration(false);
            channel.setShowBadge(false);
            channel.setLockscreenVisibility(Notification.VISIBILITY_SECRET);
            NotificationManager manager = getSystemService(NotificationManager.class);
            if (manager == null) {
                throw new IllegalStateException("NotificationManager is unavailable.");
            }
            manager.createNotificationChannel(channel);
        }

        Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, FALLBACK_CHANNEL_ID)
                : new Notification.Builder(this);
        Notification notification = builder
                .setSmallIcon(R.drawable.ic_stat_kidguard)
                .setContentTitle("KidGuard")
                .setContentText("Service is stopping")
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setVisibility(Notification.VISIBILITY_SECRET)
                .setCategory(Notification.CATEGORY_SERVICE)
                .build();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                    notificationId(),
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            );
        } else {
            startForeground(notificationId(), notification);
        }
    }

    private static boolean isRestartableMode(String streamMode) {
        return "camera".equals(streamMode) || "audio".equals(streamMode);
    }

    private static String restartConfigKey(String streamMode) {
        return "audio".equals(streamMode) ? AUDIO_RESTART_CONFIG_KEY : CAMERA_RESTART_CONFIG_KEY;
    }

    private int notificationId() {
        if ("audio".equals(mode)) return AUDIO_NOTIFICATION_ID;
        if ("screen".equals(mode)) return SCREEN_NOTIFICATION_ID;
        return CAMERA_NOTIFICATION_ID;
    }

    // 2. Encrypted Config Persistence (persistRestartConfiguration & restoreCameraConfiguration)
    private void persistRestartConfiguration(Intent intent) throws Exception {
        JSONObject config = new JSONObject();
        config.put(EXTRA_DEVICE_ID, deviceId);
        config.put(EXTRA_UID, intent.getStringExtra(EXTRA_UID));
        config.put(EXTRA_PARENT_UID, intent.getStringExtra(EXTRA_PARENT_UID));
        config.put(EXTRA_API_KEY, intent.getStringExtra(EXTRA_API_KEY));
        config.put(EXTRA_DATABASE_URL, intent.getStringExtra(EXTRA_DATABASE_URL));
        config.put(EXTRA_REFRESH_TOKEN, intent.getStringExtra(EXTRA_REFRESH_TOKEN));
        config.put(EXTRA_ICE_SERVERS, intent.getStringExtra(EXTRA_ICE_SERVERS));
        config.put(EXTRA_CAMERA_FACING, intent.getStringExtra(EXTRA_CAMERA_FACING));
        config.put(EXTRA_HAS_AUDIO_PERMISSION, intent.getBooleanExtra(EXTRA_HAS_AUDIO_PERMISSION, true));
        config.put(EXTRA_MODE, mode);

        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, getOrCreateRestartKey());
        byte[] ciphertext = cipher.doFinal(config.toString().getBytes(StandardCharsets.UTF_8));
        byte[] iv = cipher.getIV();
        byte[] encrypted = new byte[iv.length + ciphertext.length];
        System.arraycopy(iv, 0, encrypted, 0, iv.length);
        System.arraycopy(ciphertext, 0, encrypted, iv.length, ciphertext.length);

        boolean saved = getSharedPreferences(RESTART_PREFS, MODE_PRIVATE)
                .edit()
                .putString(restartConfigKey(mode), Base64.encodeToString(encrypted, Base64.NO_WRAP))
                .commit();
        if (!saved) {
            throw new IllegalStateException("Encrypted camera configuration could not be saved.");
        }
    }

    private Intent restoreCameraConfiguration() throws Exception {
        String expectedMode = this instanceof AudioForegroundService ? "audio" : "camera";
        SharedPreferences preferences = getSharedPreferences(RESTART_PREFS, MODE_PRIVATE);
        String encoded = preferences.getString(restartConfigKey(expectedMode), null);
        if (encoded == null) return null;

        byte[] encrypted = Base64.decode(encoded, Base64.NO_WRAP);
        int ivLength = 12;
        if (encrypted.length <= ivLength) {
            throw new IllegalArgumentException("Invalid encrypted configuration.");
        }
        byte[] iv = new byte[ivLength];
        byte[] ciphertext = new byte[encrypted.length - ivLength];
        System.arraycopy(encrypted, 0, iv, 0, ivLength);
        System.arraycopy(encrypted, ivLength, ciphertext, 0, ciphertext.length);

        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, getOrCreateRestartKey(), new GCMParameterSpec(128, iv));
        JSONObject config = new JSONObject(new String(cipher.doFinal(ciphertext), StandardCharsets.UTF_8));
        if (!expectedMode.equals(config.optString(EXTRA_MODE))) {
            throw new IllegalArgumentException("Saved stream mode does not match the service.");
        }

        Intent restored = new Intent(this, getClass());
        restored.setAction(ACTION_START);
        String savedDeviceId = config.optString(EXTRA_DEVICE_ID, config.optString("pairingCode", ""));
        if (savedDeviceId.trim().isEmpty()) {
            throw new IllegalArgumentException("Saved stream device ID is missing.");
        }
        restored.putExtra(EXTRA_DEVICE_ID, savedDeviceId);
        restored.putExtra(EXTRA_UID, config.getString(EXTRA_UID));
        restored.putExtra(EXTRA_PARENT_UID, config.getString(EXTRA_PARENT_UID));
        restored.putExtra(EXTRA_API_KEY, config.getString(EXTRA_API_KEY));
        restored.putExtra(EXTRA_DATABASE_URL, config.getString(EXTRA_DATABASE_URL));
        restored.putExtra(EXTRA_REFRESH_TOKEN, config.getString(EXTRA_REFRESH_TOKEN));
        restored.putExtra(EXTRA_ICE_SERVERS, config.getString(EXTRA_ICE_SERVERS));
        restored.putExtra(EXTRA_CAMERA_FACING, config.optString(EXTRA_CAMERA_FACING, "back"));
        restored.putExtra(EXTRA_HAS_AUDIO_PERMISSION, config.optBoolean(EXTRA_HAS_AUDIO_PERMISSION, true));
        restored.putExtra(EXTRA_MODE, expectedMode);
        return restored;
    }

    private SecretKey getOrCreateRestartKey() throws Exception {
        KeyStore keyStore = KeyStore.getInstance("AndroidKeyStore");
        keyStore.load(null);
        Key existingKey = keyStore.getKey(RESTART_KEY_ALIAS, null);
        if (existingKey instanceof SecretKey) return (SecretKey) existingKey;

        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(
                RESTART_KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setRandomizedEncryptionRequired(true)
                .build());
        return generator.generateKey();
    }

    private void clearRestartConfiguration() {
        getSharedPreferences(RESTART_PREFS, MODE_PRIVATE)
                .edit()
                .remove(restartConfigKey(this instanceof AudioForegroundService ? "audio" : "camera"))
                .apply();
    }

    private Intent getResultData(Intent intent) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            return intent.getParcelableExtra(EXTRA_RESULT_DATA, Intent.class);
        }
        return intent.getParcelableExtra(EXTRA_RESULT_DATA);
    }

    private void startStreaming(Intent intent) {
        if (stopped) return;
        try {
            Log.i(TAG, "webrtc_init mode=" + mode);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                if ("camera".equals(mode) &&
                        checkSelfPermission(android.Manifest.permission.CAMERA) !=
                                android.content.pm.PackageManager.PERMISSION_GRANTED) {
                    throw new IllegalStateException("Camera permission is required for camera streaming.");
                }
                if ("audio".equals(mode) &&
                        checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) !=
                                android.content.pm.PackageManager.PERMISSION_GRANTED) {
                    throw new IllegalStateException("Microphone permission is required for audio streaming.");
                }
            }

            EglBase sharedEglBase = ensureEglBase();
            initializePeerConnectionFactory();

            if (!"audio".equals(mode)) {
                textureHelper = SurfaceTextureHelper.create("KidGuardCapture", sharedEglBase.getEglBaseContext());
                videoSource = factory.createVideoSource(false);
                capturer = createCapturer(intent);
                if (capturer == null) {
                    throw new IllegalStateException("No supported Android media capturer was found.");
                }
                capturer.initialize(textureHelper, getApplicationContext(), videoSource.getCapturerObserver());
                capturer.startCapture(1280, 720, 20);
            }

            List<PeerConnection.IceServer> servers = parseIceServers(intent.getStringExtra(EXTRA_ICE_SERVERS));
            PeerConnection.RTCConfiguration config = new PeerConnection.RTCConfiguration(servers);
            config.sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN;
            config.iceTransportsType = PeerConnection.IceTransportsType.ALL;

            peerConnection = factory.createPeerConnection(config, new PeerConnection.Observer() {
                @Override public void onSignalingChange(PeerConnection.SignalingState state) {}
                @Override public void onIceConnectionChange(PeerConnection.IceConnectionState state) {
                    if (state == PeerConnection.IceConnectionState.CONNECTED ||
                            state == PeerConnection.IceConnectionState.COMPLETED) {
                        Log.i(TAG, "connected mode=" + mode);
                        sendStatus("connected", null);
                    } else if (state == PeerConnection.IceConnectionState.FAILED ||
                            state == PeerConnection.IceConnectionState.DISCONNECTED) {
                        lastRemoteOfferSdp = "";
                        pendingRemoteOfferSdp = "";
                        remoteDescriptionSet = false;
                        receivedCandidates.clear();
                        sendStatus("reconnecting", null);
                    } else {
                        sendStatus("connecting", null);
                    }
                }
                @Override public void onStandardizedIceConnectionChange(PeerConnection.IceConnectionState state) {}
                @Override public void onConnectionChange(PeerConnection.PeerConnectionState state) {}
                @Override public void onIceConnectionReceivingChange(boolean receiving) {}
                @Override public void onIceGatheringChange(PeerConnection.IceGatheringState state) {}
                @Override public void onIceCandidate(IceCandidate candidate) {
                    runOnSignalingExecutor(() -> publishCandidate(candidate));
                }
                @Override public void onIceCandidatesRemoved(IceCandidate[] candidates) {}
                @Override public void onAddStream(org.webrtc.MediaStream stream) {}
                @Override public void onRemoveStream(org.webrtc.MediaStream stream) {}
                @Override public void onDataChannel(org.webrtc.DataChannel channel) {}
                @Override public void onRenegotiationNeeded() {}
                @Override public void onAddTrack(RtpReceiver receiver, org.webrtc.MediaStream[] streams) {}
            });

            if (peerConnection == null) {
                throw new IllegalStateException("WebRTC peer connection could not be created.");
            }
            Log.i(TAG, "webrtc_peer_created mode=" + mode);

            if (videoSource != null) {
                videoTrack = factory.createVideoTrack("kidguard-video", videoSource);
                peerConnection.addTrack(videoTrack, Collections.singletonList("kidguard-stream"));
            }
            boolean canCaptureAudio = hasAudioPermission &&
                    ContextCompat.checkSelfPermission(
                            this,
                            android.Manifest.permission.RECORD_AUDIO
                    ) == android.content.pm.PackageManager.PERMISSION_GRANTED;
            if ("audio".equals(mode) && !canCaptureAudio) {
                throw new IllegalStateException("Microphone permission is required for audio streaming.");
            }
            if ("audio".equals(mode) && canCaptureAudio) {
                audioSource = factory.createAudioSource(new MediaConstraints());
                audioTrack = factory.createAudioTrack("kidguard-audio", audioSource);
                peerConnection.addTrack(audioTrack, Collections.singletonList("kidguard-stream"));
            }

            setVideoBitrate();
            long now = System.currentTimeMillis();
            JSONObject initialState = new JSONObject();
            String initialStatus = isScreenOn(this) ? "active" : "pending";
            initialState.put("status", initialStatus);
            initialState.put("mode", mode);
            initialState.put("parentUid", parentUid);
            initialState.put("deviceId", deviceId);
            initialState.put("startedAt", now);
            initialState.put("updatedAt", now);
            lastStreamStatusUpdateAt = now;
            lastPublishedStreamStatus = initialStatus;

            if (stopped) return;
            database.patch(streamPath(), initialState);
            if (stopped) return;

            sendStatus("started", null);
            sendStatus("waiting_for_offer", null);
            scheduleSignalingPoll();
        } catch (Exception error) {
            Log.e(TAG, "Native WebRTC startup failed.", error);
            fail(error.getMessage());
        } finally {
            starting = false;
        }
    }

    private synchronized void initializePeerConnectionFactory() {
        if (factory != null) return;
        EglBase sharedEglBase = ensureEglBase();
        if (!peerConnectionFactoryInitialized) {
            synchronized (CameraForegroundService.class) {
                if (!peerConnectionFactoryInitialized) {
                    PeerConnectionFactory.initialize(
                            PeerConnectionFactory.InitializationOptions.builder(getApplicationContext())
                                    .createInitializationOptions());
                    peerConnectionFactoryInitialized = true;
                }
            }
        }
        factory = PeerConnectionFactory.builder()
                .setVideoEncoderFactory(new DefaultVideoEncoderFactory(sharedEglBase.getEglBaseContext(), true, true))
                .setVideoDecoderFactory(new DefaultVideoDecoderFactory(sharedEglBase.getEglBaseContext()))
                .createPeerConnectionFactory();
    }

    private synchronized EglBase ensureEglBase() {
        if (eglBase == null) eglBase = EglBase.create();
        return eglBase;
    }

    private VideoCapturer createCapturer(Intent intent) {
        if ("screen".equals(mode)) {
            Intent resultData = getResultData(intent);
            projectionCallback = new MediaProjection.Callback() {
                @Override public void onStop() {
                    sendStatus("stopped", "Screen sharing permission was revoked.");
                    stopStreaming("stopped", true, true);
                }
            };
            return new ScreenCapturerAndroid(resultData, projectionCallback);
        }

        CameraEnumerator enumerator = new Camera2Enumerator(this);
        String[] devices = enumerator.getDeviceNames();
        boolean front = "front".equals(cameraFacing) || "user".equals(cameraFacing);
        for (String device : devices) {
            if (front == enumerator.isFrontFacing(device)) {
                VideoCapturer camera = enumerator.createCapturer(device, null);
                if (camera != null) return camera;
            }
        }
        for (String device : devices) {
            VideoCapturer camera = enumerator.createCapturer(device, null);
            if (camera != null) return camera;
        }
        return null;
    }

    private List<PeerConnection.IceServer> parseIceServers(String json) throws Exception {
        List<PeerConnection.IceServer> result = new ArrayList<>();
        JSONArray servers = new JSONArray(json);
        for (int i = 0; i < servers.length(); i++) {
            JSONObject server = servers.getJSONObject(i);
            Object urlsValue = server.opt("urls");
            if (urlsValue == null || JSONObject.NULL.equals(urlsValue)) continue;
            JSONArray urls = urlsValue instanceof JSONArray
                    ? (JSONArray) urlsValue : new JSONArray().put(urlsValue);
            String username = server.optString("username", "");
            String credential = server.optString("credential", "");
            for (int j = 0; j < urls.length(); j++) {
                String url = urls.optString(j, "");
                if (url == null || url.trim().isEmpty() || "null".equalsIgnoreCase(url.trim())) continue;
                url = url.trim();
                PeerConnection.IceServer.Builder builder = PeerConnection.IceServer.builder(url);
                if (!username.isEmpty()) builder.setUsername(username);
                if (!credential.isEmpty()) builder.setPassword(credential);
                result.add(builder.createIceServer());
            }
        }
        if (result.isEmpty()) {
            result.add(PeerConnection.IceServer.builder("stun:stun.l.google.com:19302").createIceServer());
        }
        return result;
    }

    private void setVideoBitrate() {
        if (peerConnection == null) return;
        for (org.webrtc.RtpSender sender : peerConnection.getSenders()) {
            if (sender.track() == null || !"video".equals(sender.track().kind())) continue;
            RtpParameters parameters = sender.getParameters();
            if (!parameters.encodings.isEmpty()) {
                parameters.encodings.get(0).maxBitrateBps = "screen".equals(mode) ? 1_200_000 : 650_000;
                sender.setParameters(parameters);
            }
        }
    }

    private void publishCandidate(IceCandidate candidate) {
        if (stopped || database == null || candidate == null) return;
        try {
            JSONObject value = new JSONObject();
            value.put("candidate", candidate.sdp);
            value.put("sdpMid", candidate.sdpMid);
            value.put("sdpMLineIndex", candidate.sdpMLineIndex);
            value.put("parentUid", parentUid);
            value.put("deviceId", deviceId);
            value.put("stage", 0);
            long slot = Math.floorMod(candidateSequence.getAndIncrement(), ICE_CANDIDATE_SLOT_COUNT);
            database.put(streamPath() + "/childCandidates/candidate_" + slot, value);
        } catch (Exception error) {
            Log.e(TAG, "Could not publish a WebRTC ICE candidate.", error);
        }
    }

    private void scheduleSignalingPoll() {
        if (stopped) return;
        if (signalingPoll != null) mainHandler.removeCallbacks(signalingPoll);
        signalingPoll = () -> runOnSignalingExecutor(this::pollSignaling);
        mainHandler.postDelayed(signalingPoll, SIGNAL_POLL_MS);
    }

    private void pollSignaling() {
        PeerConnection connection = peerConnection;
        if (stopped || database == null || connection == null ||
                connection.signalingState() == PeerConnection.SignalingState.CLOSED) {
            return;
        }
        renewWakeLockIfNeeded();
        try {
            JSONObject stream = database.get(streamPath());
            if (stream != null) {
                JSONObject offer = stream.optJSONObject("offer");
                if (offer != null &&
                        offer.optInt("stage", -1) == -1 &&
                        !offer.optString("sdp", "").trim().isEmpty()) {
                    answerRemoteOffer(
                            offer.optString("sdp", ""),
                            offer.optString("type", "offer")
                    );
                }
                JSONObject candidates = stream.optJSONObject("parentCandidates");
                if (candidates != null && remoteDescriptionSet) {
                    Iterator<String> keys = candidates.keys();
                    while (keys.hasNext()) {
                        PeerConnection activeConnection = peerConnection;
                        if (stopped || activeConnection == null ||
                                activeConnection.signalingState() ==
                                        PeerConnection.SignalingState.CLOSED) {
                            break;
                        }
                        String key = keys.next();
                        JSONObject item = candidates.optJSONObject(key);
                        if (item == null) continue;
                        String candidateValue = item.toString();
                        if (candidateValue.equals(receivedCandidates.get(key))) continue;
                        receivedCandidates.put(key, candidateValue);
                        activeConnection.addIceCandidate(new IceCandidate(
                                item.optString("sdpMid", null),
                                item.optInt("sdpMLineIndex"),
                                item.optString("candidate", "")
                        ));
                    }
                }
            }

            updateStreamStatusIfNeeded();

            JSONObject command = database.get("devices/" + deviceId + "/control");
            if (command != null) {
                String name = command.optString("cmd", command.optString("command", "")).trim();
                String commandId = command.optString("commandId", command.optString("id", "")).trim();
                boolean unacknowledged = !command.optBoolean("acknowledged", false) &&
                        !command.optBoolean("ack", false);
                boolean commandMatchesMode =
                        ("camera".equals(mode) && (
                                "stopStream".equalsIgnoreCase(name) ||
                                "stopCamera".equalsIgnoreCase(name) ||
                                "switchCamera".equalsIgnoreCase(name))) ||
                        ("audio".equals(mode) && (
                                "stopAudio".equalsIgnoreCase(name) ||
                                "stopAudioStream".equalsIgnoreCase(name))) ||
                        ("screen".equals(mode) && "stopScreenShare".equalsIgnoreCase(name));

                if (!commandId.isEmpty() && !commandId.equals(lastCommandId) &&
                        unacknowledged && commandMatchesMode) {
                    lastCommandId = commandId;
                    JSONObject ack = new JSONObject();
                    ack.put("acknowledged", true);
                    ack.put("ack", true);
                    ack.put("executedAt", System.currentTimeMillis());
                    ack.put("parentUid", parentUid);
                    ack.put("deviceId", deviceId);
                    database.patch("devices/" + deviceId + "/control", ack);

                    if ("stopStream".equalsIgnoreCase(name) ||
                            "stopCamera".equalsIgnoreCase(name) ||
                            "stopScreenShare".equalsIgnoreCase(name) ||
                            "stopAudio".equalsIgnoreCase(name) ||
                            "stopAudioStream".equalsIgnoreCase(name)) {
                        stopStreaming("stopped", true, true);
                        return;
                    }

                    if ("switchCamera".equalsIgnoreCase(name)) {
                        switchCamera(command.optString("cameraFacing", cameraFacing), commandId, true);
                    }
                }
            }
        } catch (Exception error) {
            Log.e(TAG, "Native WebRTC signaling poll failed: " + error.getMessage(), error);
            sendStatus("signaling_error", error.getMessage());
        }
        if (!stopped) scheduleSignalingPoll();
    }

    private void refreshStreamStatusFromHeartbeat() {
        runOnSignalingExecutor(() -> {
            try {
                updateStreamStatusIfNeeded();
            } catch (Exception error) {
                Log.e(TAG, "Unable to refresh the active stream status from heartbeat.", error);
            }
        });
    }

    private void updateStreamStatusIfNeeded() throws Exception {
        if (stopped || database == null) return;
        long now = System.currentTimeMillis();
        String statusValue = isScreenOn(this) ? "active" : "pending";
        if (statusValue.equals(lastPublishedStreamStatus) &&
                now - lastStreamStatusUpdateAt < 15_000L) return;
        JSONObject status = new JSONObject();
        status.put("status", statusValue);
        status.put("updatedAt", now);
        status.put("parentUid", parentUid);
        status.put("deviceId", deviceId);
        database.patch(streamPath(), status);
        lastStreamStatusUpdateAt = now;
        lastPublishedStreamStatus = statusValue;
    }

    private void answerRemoteOffer(String sdp, String type) {
        PeerConnection connection = peerConnection;
        if (connection == null || stopped || sdp == null || sdp.isEmpty() ||
                sdp.equals(lastRemoteOfferSdp) || sdp.equals(pendingRemoteOfferSdp) ||
                connection.signalingState() == PeerConnection.SignalingState.CLOSED) {
            return;
        }

        Log.i(TAG, "offer_received mode=" + mode);
        pendingRemoteOfferSdp = sdp;
        remoteDescriptionSet = false;
        receivedCandidates.clear();
        SessionDescription offer = new SessionDescription(
                SessionDescription.Type.fromCanonicalForm(type),
                sdp
        );
        connection.setRemoteDescription(new SdpObserver() {
            @Override public void onCreateSuccess(SessionDescription description) {}
            @Override public void onSetSuccess() {
                remoteDescriptionSet = true;
                lastRemoteOfferSdp = sdp;
                connection.createAnswer(new SdpObserver() {
                    @Override public void onCreateSuccess(SessionDescription answer) {
                        if (stopped) return;
                        Log.i(TAG, "answer_created mode=" + mode);
                        connection.setLocalDescription(new SdpObserver() {
                            @Override public void onCreateSuccess(SessionDescription description) {}
                            @Override public void onSetSuccess() {
                                runOnSignalingExecutor(() -> publishAnswer(answer, sdp));
                            }
                            @Override public void onCreateFailure(String error) {
                                pendingRemoteOfferSdp = "";
                                fail(error);
                            }
                            @Override public void onSetFailure(String error) {
                                pendingRemoteOfferSdp = "";
                                fail(error);
                            }
                        }, answer);
                    }
                    @Override public void onSetSuccess() {}
                    @Override public void onCreateFailure(String error) {
                        pendingRemoteOfferSdp = "";
                        fail(error);
                    }
                    @Override public void onSetFailure(String error) {
                        pendingRemoteOfferSdp = "";
                        fail(error);
                    }
                }, new MediaConstraints());
            }
            @Override public void onCreateFailure(String error) {
                pendingRemoteOfferSdp = "";
                fail(error);
            }
            @Override public void onSetFailure(String error) {
                pendingRemoteOfferSdp = "";
                fail(error);
            }
        }, offer);
    }

    private void publishAnswer(SessionDescription answer, String answeredOfferSdp) {
        if (stopped || database == null || !answeredOfferSdp.equals(pendingRemoteOfferSdp)) return;
        try {
            long now = System.currentTimeMillis();
            JSONObject payload = new JSONObject();
            payload.put("type", answer.type.canonicalForm());
            payload.put("sdp", answer.description);
            payload.put("answeredAt", now);
            payload.put("stage", 1);
            payload.put("parentUid", parentUid);
            payload.put("deviceId", deviceId);

            JSONObject update = new JSONObject();
            update.put("answer", payload);
            update.put("status", isScreenOn(this) ? "active" : "pending");
            update.put("updatedAt", now);
            update.put("parentUid", parentUid);
            update.put("deviceId", deviceId);
            database.patch(streamPath(), update);
            Log.i(TAG, "answer_published mode=" + mode);
            pendingRemoteOfferSdp = "";
            lastStreamStatusUpdateAt = now;
            lastPublishedStreamStatus = update.optString("status");
        } catch (Exception error) {
            pendingRemoteOfferSdp = "";
            fail("Unable to publish the WebRTC answer: " + error.getMessage());
        }
    }

    private void switchCamera(String requestedFacing, String commandId, boolean alreadyMarkedCommandId) {
        if (!alreadyMarkedCommandId && commandId != null && !commandId.isEmpty()) {
            if (commandId.equals(lastCommandId)) return;
            lastCommandId = commandId;
        }
        if (!(capturer instanceof CameraVideoCapturer) || stopped) {
            sendCameraSwitchStatus("camera_switch_error", "Camera stream is not active.", commandId, null);
            return;
        }
        boolean useFront = "front".equals(requestedFacing) || "user".equals(requestedFacing);
        String normalized = useFront ? "front" : "back";
        if (normalized.equals(cameraFacing)) {
            sendCameraSwitchStatus("camera_switched", null, commandId, normalized);
            return;
        }
        String cameraName = findFacingCamera(useFront);
        if (cameraName == null) {
            sendCameraSwitchStatus("camera_switch_error", "Requested camera lens is unavailable.", commandId, null);
            return;
        }
        try {
            ((CameraVideoCapturer) capturer).switchCamera(new CameraVideoCapturer.CameraSwitchHandler() {
                @Override public void onCameraSwitchDone(boolean isFrontCamera) {
                    cameraFacing = isFrontCamera ? "front" : "back";
                    String switchedFacing = cameraFacing;
                    runOnSignalingExecutor(() -> {
                        try {
                            if (database != null && deviceId != null) {
                                JSONObject update = new JSONObject();
                                update.put("cameraFacing", switchedFacing);
                                update.put("cameraSwitchedAt", System.currentTimeMillis());
                                database.patch(streamPath(), update);
                            }
                        } catch (Exception error) {
                            Log.e(TAG, "Unable to publish the active camera facing.", error);
                        }
                    });
                    sendCameraSwitchStatus("camera_switched", null, commandId, switchedFacing);
                }

                @Override public void onCameraSwitchError(String errorDescription) {
                    sendCameraSwitchStatus(
                            "camera_switch_error",
                            "Unable to switch camera: " + errorDescription,
                            commandId,
                            null
                    );
                }
            }, cameraName);
        } catch (Exception error) {
            sendCameraSwitchStatus("camera_switch_error", "Unable to switch camera.", commandId, null);
        }
    }

    private void sendCameraSwitchStatus(String status, String message, String commandId, String facing) {
        Intent event = new Intent(ACTION_EVENT);
        event.setPackage(getPackageName());
        event.putExtra(EXTRA_STATUS, status);
        if (mode != null) event.putExtra(EXTRA_MODE, mode);
        if (message != null) event.putExtra("message", message);
        if (commandId != null) event.putExtra("commandId", commandId);
        if (facing != null) event.putExtra(EXTRA_CAMERA_FACING, facing);
        sendBroadcast(event);
    }

    private String findFacingCamera(boolean front) {
        CameraEnumerator enumerator = new Camera2Enumerator(this);
        for (String name : enumerator.getDeviceNames()) {
            if (front == enumerator.isFrontFacing(name)) return name;
        }
        return null;
    }

    private String streamPath() {
        return "devices/" + deviceId +
                ("screen".equals(mode) ? "/screen" : "audio".equals(mode) ? "/audio" : "/stream");
    }

    private void fail(String message) {
        Log.e(TAG, "webrtc_error mode=" + mode + " message=" +
                (message == null ? "unknown" : message));
        sendStatus("error", message == null ? "Native streaming failed." : message);
        stopStreaming("error", true, true);
    }

    private synchronized void disposeStreamResources(boolean disposeFactory) {
        PeerConnection connection = peerConnection;
        peerConnection = null;
        if (connection != null) {
            try {
                connection.close();
            } catch (RuntimeException error) {
                Log.w(TAG, "Unable to close the WebRTC peer connection.", error);
            }
            try {
                connection.dispose();
            } catch (RuntimeException error) {
                Log.w(TAG, "Unable to dispose the WebRTC peer connection.", error);
            }
        }
        VideoCapturer activeCapturer = capturer;
        capturer = null;
        if (activeCapturer != null) {
            try {
                activeCapturer.stopCapture();
            } catch (InterruptedException error) {
                Thread.currentThread().interrupt();
            } catch (RuntimeException error) {
                Log.w(TAG, "Unable to stop the media capturer.", error);
            }
            try {
                activeCapturer.dispose();
            } catch (RuntimeException error) {
                Log.w(TAG, "Unable to dispose the media capturer.", error);
            }
        }

        if (videoTrack != null) {
            try { videoTrack.dispose(); } catch (RuntimeException error) {
                Log.w(TAG, "Unable to dispose the video track.", error);
            }
            videoTrack = null;
        }
        if (audioTrack != null) {
            try { audioTrack.dispose(); } catch (RuntimeException error) {
                Log.w(TAG, "Unable to dispose the audio track.", error);
            }
            audioTrack = null;
        }
        if (videoSource != null) {
            try { videoSource.dispose(); } catch (RuntimeException error) {
                Log.w(TAG, "Unable to dispose the video source.", error);
            }
            videoSource = null;
        }
        if (audioSource != null) {
            try { audioSource.dispose(); } catch (RuntimeException error) {
                Log.w(TAG, "Unable to dispose the audio source.", error);
            }
            audioSource = null;
        }
        if (textureHelper != null) {
            try { textureHelper.dispose(); } catch (RuntimeException error) {
                Log.w(TAG, "Unable to dispose the capture texture helper.", error);
            }
            textureHelper = null;
        }
        if (disposeFactory && factory != null) {
            try { factory.dispose(); } catch (RuntimeException error) {
                Log.w(TAG, "Unable to dispose the peer connection factory.", error);
            }
            factory = null;
        }
        if (eglBase != null) {
            try { eglBase.release(); } catch (RuntimeException error) {
                Log.w(TAG, "Unable to release EGL resources.", error);
            }
            eglBase = null;
        }
    }

    private synchronized void stopStreaming(
            String finalStatus,
            boolean publishStopState,
            boolean shouldClearRestartConfig
    ) {
        if (shouldClearRestartConfig && isRestartableMode(mode)) {
            cancelPendingStart(mode);
        }
        if (stopped) {
            if (shouldClearRestartConfig && isRestartableMode(mode)) {
                clearRestartConfiguration();
            }
            CameraForegroundService activeService =
                    mode == null ? null : ACTIVE_SERVICE_INSTANCES.get(mode);
            if (mode != null && (activeService == null || activeService == this)) {
                ACTIVE_SERVICE_INSTANCES.remove(mode, this);
                if (deviceId != null) ACTIVE_STREAMS.remove(mode, deviceId);
            }
            boolean stopUpdateQueued = false;
            if (publishStopState && database != null && deviceId != null && mode != null) {
                FirebaseRtdbRestClient client = database;
                JSONObject status = new JSONObject();
                try {
                    status.put("status", finalStatus);
                    status.put("updatedAt", System.currentTimeMillis());
                    status.put("parentUid", parentUid);
                    status.put("deviceId", deviceId);
                    String path = streamPath();
                    ensureSignalingExecutor().execute(() -> {
                        try {
                            client.patch(path, status);
                        } catch (Exception error) {
                            Log.e(TAG, "Unable to update stream stop status.", error);
                        } finally {
                            client.clearCredentials();
                        }
                    });
                    stopUpdateQueued = true;
                } catch (Exception error) {
                    if (client != null) client.clearCredentials();
                    Log.e(TAG, "Unable to prepare stream stop update.", error);
                }
            }
            if (database != null) {
                if (!stopUpdateQueued) database.clearCredentials();
                database = null;
            }
            releaseWakeLock();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(STOP_FOREGROUND_REMOVE);
            } else {
                stopForeground(true);
            }
            stopSelf();
            return;
        }
        Log.i(TAG, "stopped mode=" + mode + " status=" + finalStatus);
        stopped = true;
        starting = false;
        if (shouldClearRestartConfig && isRestartableMode(mode)) {
            clearRestartConfiguration();
        }
        if (mode != null && deviceId != null) {
            ACTIVE_STREAMS.remove(mode, deviceId);
            ACTIVE_SERVICE_INSTANCES.remove(mode, this);
        }
        if (signalingPoll != null) {
            mainHandler.removeCallbacks(signalingPoll);
            signalingPoll = null;
        }

        boolean stopUpdateQueued = false;
        try {
            if (publishStopState && database != null && deviceId != null && mode != null) {
                JSONObject status = new JSONObject();
                status.put("status", finalStatus);
                status.put("updatedAt", System.currentTimeMillis());
                status.put("parentUid", parentUid);
                status.put("deviceId", deviceId);

                FirebaseRtdbRestClient client = database;
                String path = streamPath();
                try {
                    ensureSignalingExecutor().execute(() -> {
                        try {
                            client.patch(path, status);
                        } catch (Exception error) {
                            Log.e(TAG, "Unable to update stream stop status.", error);
                        } finally {
                            client.clearCredentials();
                        }
                    });
                    stopUpdateQueued = true;
                } catch (RejectedExecutionException error) {
                    client.clearCredentials();
                }
            }
        } catch (Exception error) {
            Log.e(TAG, "Unable to prepare stream stop update.", error);
        }

        disposeStreamResources(false);

        if (database != null && !stopUpdateQueued) {
            database.clearCredentials();
        }
        database = null;

        releaseWakeLock();

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } else {
            stopForeground(true);
        }
        sendStatus(finalStatus, null);
        stopSelf();
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID, "KidGuard active streams", NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("Quiet notifications for active streams.");
        channel.setSound(null, null);
        channel.enableVibration(false);
        channel.setShowBadge(false);
        channel.setLockscreenVisibility(Notification.VISIBILITY_SECRET);
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager != null) manager.createNotificationChannel(channel);
    }

    private Notification buildNotification() {
        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent open = PendingIntent.getActivity(this, 1, openIntent, flags);

        return new NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_kidguard)
                .setContentTitle("KidGuard")
                .setContentText("Protection active")
                .setContentIntent(open)
                .setOngoing(true)
                .setSilent(true)
                .setOnlyAlertOnce(true)
                .setShowWhen(false)
                .setVisibility(NotificationCompat.VISIBILITY_SECRET)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setCategory(NotificationCompat.CATEGORY_SERVICE)
                .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
                .build();
    }

    private void sendStatus(String status, String message) {
        sendStatus(status, message, null);
    }

    private void sendStatus(String status, String message, String commandId) {
        Intent event = new Intent(ACTION_EVENT);
        event.setPackage(getPackageName());
        event.putExtra(EXTRA_STATUS, status);
        if (mode != null) event.putExtra(EXTRA_MODE, mode);
        if (message != null) event.putExtra("message", message);
        if (commandId != null && !commandId.trim().isEmpty()) {
            event.putExtra("commandId", commandId.trim());
        }
        sendBroadcast(event);
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        sendStatus("task_removed", null);
        if (!stopped && isRestartableMode(mode) && deviceId != null) {
            renewWakeLockIfNeeded();
            ACTIVE_STREAMS.put(mode, deviceId);
            ACTIVE_SERVICE_INSTANCES.put(mode, this);
            if (HeartbeatRecoveryManager.isRecoveryEnabled(this) &&
                    !HeartbeatRecoveryManager.isRecoveryPaused(this) &&
                    HeartbeatRecoveryManager.hasValidRecoverySession(this)) {
                HeartbeatWorkScheduler.ensureScheduled(this);
            }
        }
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        if (!stopped) {
            stopStreaming("error", false, false);
        }
        if (screenStateReceiverRegistered && screenStateReceiver != null) {
            try {
                unregisterReceiver(screenStateReceiver);
            } catch (IllegalArgumentException error) {
                Log.w(TAG, "Screen-state receiver was already unregistered.", error);
            }
            screenStateReceiverRegistered = false;
        }
        if (mode != null) {
            ACTIVE_SERVICE_INSTANCES.remove(mode, this);
            if (deviceId != null) ACTIVE_STREAMS.remove(mode, deviceId);
        }
        releaseWakeLock();
        if (database != null) {
            FirebaseRtdbRestClient client = database;
            database = null;
            try {
                ensureSignalingExecutor().execute(client::clearCredentials);
            } catch (RejectedExecutionException error) {
                client.clearCredentials();
            }
        }
        if (signalingExecutor != null && !signalingExecutor.isShutdown()) {
            signalingExecutor.shutdown();
        }
        if (factory != null) {
            factory.dispose();
            factory = null;
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}