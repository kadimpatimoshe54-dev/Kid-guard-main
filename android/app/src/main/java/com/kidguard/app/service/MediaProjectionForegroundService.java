package com.kidguard.app.service;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.PixelFormat;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.Looper;
import android.util.Base64;
import android.util.DisplayMetrics;
import android.util.Log;
import android.view.WindowManager;
import androidx.core.app.NotificationCompat;
import com.kidguard.app.MainActivity;
import com.kidguard.app.R;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import org.json.JSONObject;

public class MediaProjectionForegroundService extends Service {

    public static final String ACTION_START = "com.kidguard.app.screen_capture.START";
    public static final String ACTION_STOP = "com.kidguard.app.screen_capture.STOP";
    public static final String ACTION_EVENT = "com.kidguard.app.screen_capture.EVENT";
    public static final String ACTION_FRAME = "com.kidguard.app.screen_capture.FRAME";
    public static final String EXTRA_DEVICE_ID = "deviceId";
    public static final String EXTRA_RESULT_CODE = "resultCode";
    public static final String EXTRA_RESULT_DATA = "resultData";
    public static final String EXTRA_STATUS = "status";
    public static final String EXTRA_MESSAGE = "message";
    public static final String EXTRA_FRAME = "frame";
    public static final String EXTRA_TIMESTAMP = "timestamp";

    private static final String TAG = "KidGuardScreenCapture";
    private static final String CHANNEL_ID = "screen_capture_quiet_v3";
    private static final int NOTIFICATION_ID = 4102;
    private static final long FRAME_INTERVAL_MS = 1000;
    private static final long COMMAND_POLL_INTERVAL_MS = 2000;
    private static final int MAX_FRAME_WIDTH = 480;
    private static final String DEVICE_ID_REGEX = "[A-Z0-9_-]{4,128}";

    private static volatile boolean captureActive;
    private static volatile String activeDeviceId;

    private final AtomicBoolean frameWritePending = new AtomicBoolean();
    private final AtomicBoolean databaseReconnectPending = new AtomicBoolean();
    private final AtomicBoolean commandPollPending = new AtomicBoolean();
    private final Handler commandHandler = new Handler(Looper.getMainLooper());

    private ExecutorService rtdbExecutor = Executors.newSingleThreadExecutor();
    private MediaProjection mediaProjection;
    private MediaProjection.Callback projectionCallback;
    private VirtualDisplay virtualDisplay;
    private ImageReader imageReader;
    private HandlerThread captureThread;
    private Handler captureHandler;

    private volatile boolean stopping;
    private volatile boolean stopStateWritePending;
    private long lastFrameAt;
    private String deviceId;
    private String parentUid;
    private FirebaseRtdbRestClient database;
    private String lastCommandId = "";

    private final Runnable commandPoll = new Runnable() {
        @Override
        public void run() {
            if (stopping) return;
            pollStopCommand();
            commandHandler.postDelayed(this, COMMAND_POLL_INTERVAL_MS);
        }
    };

    public static boolean isCaptureActive() {
        return captureActive;
    }

    public static boolean isCaptureActiveFor(String targetDeviceId) {
        String normalized = normalizeDeviceId(targetDeviceId);
        return normalized != null && captureActive && normalized.equals(activeDeviceId);
    }

    private static String normalizeDeviceId(String raw) {
        if (raw == null) return null;
        String trimmed = raw.trim();
        return trimmed.matches(DEVICE_ID_REGEX) ? trimmed : null;
    }

    private ExecutorService ensureRtdbExecutor() {
        ExecutorService current = this.rtdbExecutor;
        if (current == null || current.isShutdown() || current.isTerminated()) {
            current = Executors.newSingleThreadExecutor();
            this.rtdbExecutor = current;
        }
        return current;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null || ACTION_STOP.equals(intent.getAction())) {
            if (mediaProjection != null) {
                sendStatus("stopped", null);
            }
            stopCapture(true, true);
            return START_NOT_STICKY;
        }

        if (!ACTION_START.equals(intent.getAction())) {
            if (mediaProjection == null) {
                stopSelf(startId);
            }
            return START_NOT_STICKY;
        }

        String incomingDeviceId = normalizeDeviceId(intent.getStringExtra(EXTRA_DEVICE_ID));
        if (incomingDeviceId == null) {
            reportError("A valid device ID is required to start screen sharing.");
            if (mediaProjection == null) {
                stopSelf(startId);
            }
            return START_NOT_STICKY;
        }

        if (mediaProjection != null && !stopping) {
            if (!incomingDeviceId.equals(activeDeviceId)) {
                stopCapture(true, false);
            } else {
                return START_NOT_STICKY;
            }
        }

        stopping = false;
        stopStateWritePending = false;
        databaseReconnectPending.set(false);
        ensureRtdbExecutor();

        this.deviceId = incomingDeviceId;
        String incomingParentUid = intent.getStringExtra(CameraForegroundService.EXTRA_PARENT_UID);
        if (incomingParentUid != null && !incomingParentUid.trim().isEmpty()) {
            parentUid = incomingParentUid.trim();
        } else if (parentUid == null) {
            parentUid = "";
        }

        String uid = intent.getStringExtra(CameraForegroundService.EXTRA_UID);
        String apiKey = intent.getStringExtra(CameraForegroundService.EXTRA_API_KEY);
        String databaseUrl = intent.getStringExtra(CameraForegroundService.EXTRA_DATABASE_URL);
        String refreshToken = intent.getStringExtra(CameraForegroundService.EXTRA_REFRESH_TOKEN);

        if (!isValidConfig(this.deviceId, uid, apiKey, databaseUrl, refreshToken)) {
            reportError("Authenticated screen-stream configuration is missing.");
            stopSelf(startId);
            return START_NOT_STICKY;
        }

        try {
            database = new FirebaseRtdbRestClient(apiKey, databaseUrl, refreshToken, uid);
        } catch (IllegalArgumentException error) {
            reportError(error.getMessage());
            stopSelf(startId);
            return START_NOT_STICKY;
        }

        int resultCode = intent.getIntExtra(EXTRA_RESULT_CODE, 0);
        Intent resultData = getResultData(intent);
        if (resultData == null) {
            reportError("Screen sharing permission data was missing.");
            stopSelf(startId);
            return START_NOT_STICKY;
        }

        try {
            startForegroundCompat();
            MediaProjectionManager manager =
                    (MediaProjectionManager) getSystemService(Context.MEDIA_PROJECTION_SERVICE);
            mediaProjection = manager == null ? null : manager.getMediaProjection(resultCode, resultData);
            if (mediaProjection == null) {
                reportError("Android did not create a screen capture session.");
                stopCapture(false, true);
                return START_NOT_STICKY;
            }

            activeDeviceId = this.deviceId;
            captureActive = true;
            startCapture();
            commandHandler.removeCallbacks(commandPoll);
            commandHandler.post(commandPoll);
        } catch (RuntimeException error) {
            Log.e(TAG, "Unable to initialize screen sharing.", error);
            reportError("Unable to initialize screen sharing: " + error.getMessage());
            stopCapture(true, true);
        }
        return START_NOT_STICKY;
    }

    private boolean isValidConfig(
            String devId,
            String uid,
            String apiKey,
            String dbUrl,
            String refreshToken
    ) {
        return devId != null && devId.matches(DEVICE_ID_REGEX)
                && uid != null && uid.matches("[A-Za-z0-9_-]{1,128}")
                && apiKey != null && !apiKey.trim().isEmpty()
                && dbUrl != null && !dbUrl.trim().isEmpty()
                && refreshToken != null && !refreshToken.trim().isEmpty();
    }

    private Intent getResultData(Intent intent) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            return intent.getParcelableExtra(EXTRA_RESULT_DATA, Intent.class);
        }
        return intent.getParcelableExtra(EXTRA_RESULT_DATA);
    }

    private void startForegroundCompat() {
        createNotificationChannel();
        Notification notification = buildNotification();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                    NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
            );
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }
    }

    private void startCapture() {
        DisplayMetrics metrics = new DisplayMetrics();
        WindowManager windowManager = (WindowManager) getSystemService(WINDOW_SERVICE);
        if (windowManager == null) {
            reportError("Unable to read display dimensions.");
            stopCapture(true, true);
            return;
        }
        windowManager.getDefaultDisplay().getRealMetrics(metrics);

        int width = Math.max(1, metrics.widthPixels);
        int height = Math.max(1, metrics.heightPixels);
        int density = Math.max(1, metrics.densityDpi);

        captureThread = new HandlerThread("KidGuardScreenCapture");
        captureThread.start();
        captureHandler = new Handler(captureThread.getLooper());
        imageReader = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 2);
        imageReader.setOnImageAvailableListener(this::onImageAvailable, captureHandler);

        projectionCallback = new MediaProjection.Callback() {
            @Override
            public void onStop() {
                if (!stopping) {
                    sendStatus("stopped", null);
                    stopCapture(true, true);
                }
            }
        };
        mediaProjection.registerCallback(projectionCallback, captureHandler);
        virtualDisplay = mediaProjection.createVirtualDisplay(
                "KidGuardScreenCapture",
                width,
                height,
                density,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                imageReader.getSurface(),
                null,
                captureHandler
        );
        sendStatus("started", null);
    }

    private void onImageAvailable(ImageReader reader) {
        long now = System.currentTimeMillis();
        if (stopping || now - lastFrameAt < FRAME_INTERVAL_MS || frameWritePending.get()) {
            Image pending = reader.acquireLatestImage();
            if (pending != null) pending.close();
            return;
        }

        Image image = reader.acquireLatestImage();
        if (image == null) return;
        try {
            String encodedFrame = encodeScaledJpeg(image);
            Intent frameIntent = new Intent(ACTION_FRAME);
            frameIntent.setPackage(getPackageName());
            frameIntent.putExtra(EXTRA_FRAME, encodedFrame);
            frameIntent.putExtra(EXTRA_TIMESTAMP, now);
            sendBroadcast(frameIntent);
            publishFrame(encodedFrame, now);
            lastFrameAt = now;
        } catch (RuntimeException error) {
            Log.e(TAG, "Failed to encode a screen frame.", error);
            reportError("Could not encode the captured screen frame.");
            stopCapture(true, true);
        } finally {
            image.close();
        }
    }

    private String encodeScaledJpeg(Image image) {
        Image.Plane plane = image.getPlanes()[0];
        ByteBuffer buffer = plane.getBuffer();
        int width = image.getWidth();
        int height = image.getHeight();
        int pixelStride = plane.getPixelStride();
        int rowStride = plane.getRowStride();
        int paddedWidth = rowStride / pixelStride;

        Bitmap padded = Bitmap.createBitmap(paddedWidth, height, Bitmap.Config.ARGB_8888);
        padded.copyPixelsFromBuffer(buffer);
        Bitmap frame = paddedWidth == width
                ? padded
                : Bitmap.createBitmap(padded, 0, 0, width, height);
        if (frame != padded) padded.recycle();

        int outputWidth = Math.min(width, MAX_FRAME_WIDTH);
        int outputHeight = Math.max(1, Math.round(height * (outputWidth / (float) width)));
        Bitmap scaled = Bitmap.createScaledBitmap(frame, outputWidth, outputHeight, true);
        if (scaled != frame) frame.recycle();

        ByteArrayOutputStream output = new ByteArrayOutputStream();
        scaled.compress(Bitmap.CompressFormat.JPEG, 45, output);
        scaled.recycle();
        return Base64.encodeToString(output.toByteArray(), Base64.NO_WRAP);
    }

    private void publishFrame(String jpeg, long timestamp) {
        FirebaseRtdbRestClient client = database;
        String targetDeviceId = this.deviceId;
        if (stopping || client == null || targetDeviceId == null
                || !frameWritePending.compareAndSet(false, true)) {
            return;
        }
        try {
            ensureRtdbExecutor().execute(() -> {
                try {
                    if (stopping) return;
                    JSONObject payload = new JSONObject();
                    payload.put("frame", "data:image/jpeg;base64," + jpeg);
                    payload.put("timestamp", timestamp);
                    payload.put("status", "streaming");
                    payload.put("isSharing", true);
                    payload.put("fps", 1);
                    payload.put("source", "native_media_projection");
                    payload.put("updatedAt", timestamp);
                    payload.put("parentUid", parentUid);
                    payload.put("deviceId", targetDeviceId);
                    client.patch("devices/" + targetDeviceId + "/screen", payload);
                    if (!stopping && databaseReconnectPending.compareAndSet(true, false)) {
                        sendStatus("reconnected", null);
                    }
                } catch (IOException error) {
                    if (!FirebaseRtdbRestClient.isTransientFailure(error)) {
                        Log.e(TAG, "Screen frame sync failed with a non-retryable response.", error);
                        reportError("Screen frames could not be synchronized: " + error.getMessage());
                        stopCapture(true, true);
                    } else if (!stopping && databaseReconnectPending.compareAndSet(false, true)) {
                        Log.w(TAG, "Screen frame sync failed; the next frame will retry.", error);
                        sendStatus("reconnecting", "Screen sync is temporarily unavailable; retrying.");
                    }
                } catch (Exception error) {
                    Log.e(TAG, "Failed to prepare a captured screen frame for RTDB.", error);
                    reportError("Screen frames could not be synchronized.");
                    stopCapture(true, true);
                } finally {
                    frameWritePending.set(false);
                }
            });
        } catch (RuntimeException error) {
            frameWritePending.set(false);
            Log.e(TAG, "Screen frame write could not be queued.", error);
        }
    }

    private void pollStopCommand() {
        FirebaseRtdbRestClient client = database;
        String targetDeviceId = this.deviceId;
        if (stopping || client == null || targetDeviceId == null
                || !commandPollPending.compareAndSet(false, true)) {
            return;
        }
        try {
            ensureRtdbExecutor().execute(() -> {
                try {
                    if (stopping) return;
                    JSONObject command = client.get("devices/" + targetDeviceId + "/control");
                    if (command == null) return;
                    String name = command.optString("cmd", command.optString("command", ""));
                    String commandId = command.optString("commandId", command.optString("id", ""));
                    boolean unacknowledged = !command.optBoolean("acknowledged", true)
                            || !command.optBoolean("ack", true);
                    boolean startCommand = "startScreenShare".equalsIgnoreCase(name);
                    boolean stopCommand = "stopScreenShare".equalsIgnoreCase(name);
                    if ((!startCommand && !stopCommand)
                            || commandId.isEmpty()
                            || commandId.equals(lastCommandId)
                            || !unacknowledged) {
                        return;
                    }
                    lastCommandId = commandId;
                    JSONObject ack = new JSONObject();
                    ack.put("acknowledged", true);
                    ack.put("ack", true);
                    ack.put("executedAt", System.currentTimeMillis());
                    ack.put("parentUid", parentUid);
                    ack.put("deviceId", targetDeviceId);
                    client.patch("devices/" + targetDeviceId + "/control", ack);
                    if (stopCommand) {
                        stopCapture(true, true);
                    } else if (!stopping) {
                        JSONObject status = new JSONObject();
                        status.put("status", "streaming");
                        status.put("isSharing", true);
                        status.put("updatedAt", System.currentTimeMillis());
                        status.put("parentUid", parentUid);
                        status.put("deviceId", targetDeviceId);
                        client.patch("devices/" + targetDeviceId + "/screen", status);
                    }
                } catch (Exception error) {
                    if (!stopping) Log.w(TAG, "Screen-share command poll failed.", error);
                } finally {
                    commandPollPending.set(false);
                }
            });
        } catch (RuntimeException error) {
            commandPollPending.set(false);
            if (!stopping) Log.e(TAG, "Screen-share stop command could not be queued.", error);
        }
    }

    private void stopCapture(boolean stopProjection, boolean publishStopState) {
        if (stopping) return;
        stopping = true;
        commandHandler.removeCallbacks(commandPoll);
        captureActive = false;
        activeDeviceId = null;

        boolean stopUpdateQueued = false;
        String permanentDeviceId = normalizeDeviceId(this.deviceId);
        FirebaseRtdbRestClient client = database;

        if (publishStopState && client != null && permanentDeviceId != null) {
            try {
                JSONObject payload = new JSONObject();
                payload.put("status", "stopped");
                payload.put("isSharing", false);
                payload.put("frame", JSONObject.NULL);
                payload.put("stoppedAt", System.currentTimeMillis());
                payload.put("parentUid", parentUid);
                payload.put("deviceId", permanentDeviceId);

                ExecutorService targetExecutor = ensureRtdbExecutor();
                stopStateWritePending = true;
                targetExecutor.execute(() -> {
                    try {
                        client.patch("devices/" + permanentDeviceId + "/screen", payload);
                    } catch (Exception error) {
                        Log.e(TAG, "Failed to publish screen stop state.", error);
                    } finally {
                        client.clearCredentials();
                        stopStateWritePending = false;
                        if (!targetExecutor.isShutdown()) {
                            targetExecutor.shutdown();
                        }
                    }
                });
                stopUpdateQueued = true;
            } catch (Exception error) {
                stopStateWritePending = false;
                Log.e(TAG, "Failed to prepare screen stop state.", error);
            }
        }

        if (!stopUpdateQueued) {
            if (client != null) {
                client.clearCredentials();
            }
            ExecutorService targetExecutor = rtdbExecutor;
            if (targetExecutor != null
                    && !targetExecutor.isShutdown()
                    && !targetExecutor.isTerminated()) {
                targetExecutor.shutdown();
            }
        }

        releaseProjectionResources(stopProjection);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } else {
            stopForeground(true);
        }
        stopSelf();
    }

    private void releaseProjectionResources(boolean stopProjection) {
        if (virtualDisplay != null) {
            virtualDisplay.release();
            virtualDisplay = null;
        }
        if (imageReader != null) {
            imageReader.setOnImageAvailableListener(null, null);
            imageReader.close();
            imageReader = null;
        }
        if (mediaProjection != null) {
            MediaProjection projection = mediaProjection;
            mediaProjection = null;
            if (projectionCallback != null) {
                projection.unregisterCallback(projectionCallback);
                projectionCallback = null;
            }
            if (stopProjection) {
                projection.stop();
            }
        }
        if (captureThread != null) {
            captureThread.quitSafely();
            captureThread = null;
            captureHandler = null;
        }
    }

    private void reportError(String message) {
        Log.e(TAG, message);
        sendStatus("error", message);
    }

    private void sendStatus(String status, String message) {
        Intent event = new Intent(ACTION_EVENT);
        event.setPackage(getPackageName());
        event.putExtra(EXTRA_STATUS, status);
        if (message != null) event.putExtra(EXTRA_MESSAGE, message);
        sendBroadcast(event);
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                "Screen sharing",
                NotificationManager.IMPORTANCE_MIN
        );
        channel.setDescription("Shows when KidGuard screen sharing is active.");
        channel.setSound(null, null);
        channel.enableVibration(false);
        channel.setShowBadge(false);
        channel.setLockscreenVisibility(Notification.VISIBILITY_SECRET);
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager != null) manager.createNotificationChannel(channel);
    }

    private Notification buildNotification() {
        Intent stopIntent = new Intent(this, MediaProjectionForegroundService.class);
        stopIntent.setAction(ACTION_STOP);
        int pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            pendingFlags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent stopPendingIntent = PendingIntent.getService(this, 0, stopIntent, pendingFlags);

        Intent openIntent = new Intent(this, MainActivity.class);
        int openFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            openFlags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent contentPendingIntent = PendingIntent.getActivity(this, 1, openIntent, openFlags);

        return new NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_kidguard)
                .setContentTitle("Screen sharing is active")
                .setContentText("KidGuard is sharing this screen. Tap Stop to end.")
                .setContentIntent(contentPendingIntent)
                .setOngoing(true)
                .setSilent(true)
                .setOnlyAlertOnce(true)
                .setShowWhen(false)
                .setVisibility(NotificationCompat.VISIBILITY_SECRET)
                .setPriority(NotificationCompat.PRIORITY_MIN)
                .setCategory(NotificationCompat.CATEGORY_SERVICE)
                .addAction(0, "Stop sharing", stopPendingIntent)
                .build();
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        if (mediaProjection != null) {
            sendStatus("task_removed", null);
        }
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        commandHandler.removeCallbacks(commandPoll);
        if (!stopping && (mediaProjection != null || imageReader != null)) {
            sendStatus("error", "Screen capture service ended unexpectedly.");
            stopCapture(true, false);
        }
        if (database != null && !stopStateWritePending) {
            database.clearCredentials();
        }
        if (!stopStateWritePending && rtdbExecutor != null && !rtdbExecutor.isShutdown()) {
            rtdbExecutor.shutdown();
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}