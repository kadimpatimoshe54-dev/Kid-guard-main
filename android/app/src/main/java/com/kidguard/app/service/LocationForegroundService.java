package com.kidguard.app.service;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.util.Log;

import androidx.annotation.Nullable;
import androidx.core.app.ActivityCompat;
import androidx.core.app.NotificationCompat;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;

public class LocationForegroundService extends Service implements LocationListener {
    public static final String ACTION_START = "com.kidguard.app.location.START";
    public static final String ACTION_STOP = "com.kidguard.app.location.STOP";
    public static final String ACTION_SYNC = "com.kidguard.app.location.SYNC";

    private static final String TAG = "KidGuardLocation";
    private static final String CHANNEL_ID = "kidguard_location_quiet_v3";
    private static final int NOTIFICATION_ID = 1043;
    private static final long UPDATE_TIMEOUT_MS = 15_000L;

    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Runnable timeout = this::stopLocationRequests;
    private LocationManager locationManager;
    private ExecutorService io;
    private boolean listening;

    @Override
    public void onCreate() {
        super.onCreate();
        createChannel();
        io = Executors.newSingleThreadExecutor();
        locationManager = (LocationManager) getSystemService(Context.LOCATION_SERVICE);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null) return START_NOT_STICKY;
        String action = intent.getAction();
        if (ACTION_STOP.equals(action)) {
            stopLocationRequests();
            stopServiceCleanly();
            return START_NOT_STICKY;
        }
        if (!ACTION_START.equals(action) && !ACTION_SYNC.equals(action)) {
            return START_NOT_STICKY;
        }

        startForegroundSafe(notification());
        if (!hasLocationPermission()) {
            Log.w(TAG, "Location sync skipped because location permission is not granted.");
            stopServiceCleanly();
            return START_NOT_STICKY;
        }
        if (locationManager == null) {
            stopServiceCleanly();
            return START_NOT_STICKY;
        }

        Location lastLocation = getLastKnownLocation();
        if (lastLocation != null) publishLocation(lastLocation);

        try {
            listening = true;
            locationManager.requestLocationUpdates(
                    LocationManager.GPS_PROVIDER,
                    1_000L,
                    0f,
                    this,
                    Looper.getMainLooper()
            );
            handler.removeCallbacks(timeout);
            handler.postDelayed(timeout, UPDATE_TIMEOUT_MS);
        } catch (SecurityException | IllegalArgumentException error) {
            listening = false;
            Log.w(TAG, "Unable to start GPS location updates.", error);
            stopServiceCleanly();
        }
        return START_NOT_STICKY;
    }

    private boolean hasLocationPermission() {
        return ActivityCompat.checkSelfPermission(this, android.Manifest.permission.ACCESS_FINE_LOCATION)
                == PackageManager.PERMISSION_GRANTED
                || ActivityCompat.checkSelfPermission(this, android.Manifest.permission.ACCESS_COARSE_LOCATION)
                == PackageManager.PERMISSION_GRANTED;
    }

    @Nullable
    private Location getLastKnownLocation() {
        try {
            Location gps = locationManager.getLastKnownLocation(LocationManager.GPS_PROVIDER);
            Location network = locationManager.getLastKnownLocation(LocationManager.NETWORK_PROVIDER);
            if (gps == null) return network;
            if (network == null) return gps;
            return gps.getTime() >= network.getTime() ? gps : network;
        } catch (SecurityException | IllegalArgumentException error) {
            return null;
        }
    }

    @Override
    public void onLocationChanged(Location location) {
        if (location == null) return;
        publishLocation(location);
        handler.removeCallbacks(timeout);
        stopLocationRequests();
        stopServiceCleanly();
    }

    @Override
    public void onStatusChanged(String provider, int status, Bundle extras) {}

    @Override
    public void onProviderEnabled(String provider) {}

    @Override
    public void onProviderDisabled(String provider) {}

    private void publishLocation(Location location) {
        String deviceId = HeartbeatRecoveryManager.getDeviceId(this);
        if (deviceId.isEmpty()) return;
        FirebaseRtdbRestClient client;
        try {
            client = new FirebaseRtdbRestClient(
                    HeartbeatRecoveryManager.getApiKey(this),
                    HeartbeatRecoveryManager.getDatabaseURL(this),
                    HeartbeatRecoveryManager.getRefreshToken(this),
                    HeartbeatRecoveryManager.getUid(this)
            );
        } catch (IllegalArgumentException error) {
            Log.w(TAG, "Unable to initialize location sync.", error);
            return;
        }

        if (io == null || io.isShutdown()) {
            io = Executors.newSingleThreadExecutor();
        }
        try {
            io.execute(() -> {
                try {
                    long timestamp = location.getTime() > 0 ? location.getTime() : System.currentTimeMillis();
                    double latitude = location.getLatitude();
                    double longitude = location.getLongitude();
                    float accuracy = location.hasAccuracy() ? location.getAccuracy() : 10f;
                    float speed = location.hasSpeed() ? location.getSpeed() : 0f;
                    JSONObject payload = new JSONObject()
                            .put("lat", latitude)
                            .put("lng", longitude)
                            .put("latitude", latitude)
                            .put("longitude", longitude)
                            .put("accuracy", Math.round(accuracy))
                            .put("acc", Math.round(accuracy))
                            .put("speed", Math.round(speed * 3.6f * 10f) / 10f)
                            .put("address", "GPS Fix: " + latitude + ", " + longitude)
                            .put("timestamp", timestamp)
                            .put("updatedAt", timestamp)
                            .put("ts", timestamp);
                    client.patch("devices/" + deviceId + "/location", payload);
                    String parentUid = HeartbeatRecoveryManager.getParentUid(this);
                    if (!parentUid.isEmpty()) {
                        client.patch(
                                "parents/" + parentUid + "/children/" + deviceId + "/location",
                                payload
                        );
                    }
                    String rotatedRefreshToken = client.getRefreshToken();
                    if (!rotatedRefreshToken.isEmpty()) {
                        HeartbeatRecoveryManager.saveRefreshToken(this, rotatedRefreshToken);
                    }
                } catch (IOException | JSONException error) {
                    Log.w(TAG, "Unable to publish location fix.", error);
                }
            });
        } catch (RejectedExecutionException error) {
            Log.w(TAG, "Location publication could not be queued.", error);
        }
    }

    private void stopLocationRequests() {
        handler.removeCallbacks(timeout);
        if (listening && locationManager != null) {
            locationManager.removeUpdates(this);
        }
        listening = false;
    }

    private void stopServiceCleanly() {
        stopLocationRequests();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } else {
            stopForeground(true);
        }
        stopSelf();
    }

    private void startForegroundSafe(Notification notification) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(NOTIFICATION_ID, notification,
                    android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION);
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager manager =
                    (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (manager != null) {
                NotificationChannel channel = new NotificationChannel(
                        CHANNEL_ID,
                        "KidGuard Location",
                        NotificationManager.IMPORTANCE_MIN
                );
                channel.setSound(null, null);
                channel.enableVibration(false);
                channel.setShowBadge(false);
                channel.setLockscreenVisibility(Notification.VISIBILITY_SECRET);
                manager.createNotificationChannel(channel);
            }
        }
    }

    private Notification notification() {
        return new NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.ic_menu_mylocation)
                .setContentTitle("KidGuard Location Sync")
                .setContentText("Requesting a current location fix")
                .setOngoing(true)
                .setSilent(true)
                .setOnlyAlertOnce(true)
                .setShowWhen(false)
                .setVisibility(NotificationCompat.VISIBILITY_SECRET)
                .setPriority(NotificationCompat.PRIORITY_MIN)
                .setCategory(NotificationCompat.CATEGORY_SERVICE)
                .build();
    }

    @Override
    public void onDestroy() {
        stopLocationRequests();
        if (io != null) {
            io.shutdown();
            io = null;
        }
        super.onDestroy();
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
