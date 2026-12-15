package com.kidguard.app;

import android.content.Context;
import android.content.Intent;
import android.os.Bundle;

import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;

import com.getcapacitor.BridgeActivity;
import com.kidguard.app.control.KidGuardController;
import com.kidguard.app.plugin.NativeScreenCapturePlugin;
import com.kidguard.app.service.CameraForegroundService;
import com.kidguard.app.service.CrashReporter;
import com.kidguard.app.service.HeartbeatFirebaseMessagingService;
import com.kidguard.app.service.HeartbeatForegroundService;
import com.kidguard.app.service.HeartbeatRecoveryManager;
import com.kidguard.app.service.HeartbeatWorkScheduler;

public class MainActivity extends BridgeActivity {
  private ActivityResultLauncher<Intent> projectionConsentLauncher;
  private KidGuardController kidGuardController;

  @Override
  protected void onCreate(Bundle savedInstanceState) {
    CrashReporter.install(this);
    registerPlugin(NativeScreenCapturePlugin.class);
    super.onCreate(savedInstanceState);
    projectionConsentLauncher = registerForActivityResult(
        new ActivityResultContracts.StartActivityForResult(),
        result -> {
          if (kidGuardController != null) {
            kidGuardController.onScreenProjectionConsentResult(
                result.getResultCode(),
                result.getData()
            );
          }
        }
    );
    kidGuardController = new KidGuardController(
        this,
        consentIntent -> projectionConsentLauncher.launch(consentIntent)
    );
  }

  public KidGuardController getKidGuardController() {
    return kidGuardController;
  }

  @Override
  public void onResume() {
    super.onResume();
    Context context = getApplicationContext();
    boolean heartbeatEnabled =
        KidGuardController.isMasterEnabled(context) &&
        KidGuardController.isHeartbeatEnabled(context);
    if (heartbeatEnabled) {
      HeartbeatRecoveryManager.resumeRecovery(context);
    } else {
      HeartbeatRecoveryManager.pauseRecovery(context);
    }
    if (heartbeatEnabled &&
        HeartbeatRecoveryManager.isRecoveryEnabled(context) &&
        HeartbeatRecoveryManager.hasValidRecoverySession(context)) {
      HeartbeatWorkScheduler.ensureScheduled(context);
      HeartbeatForegroundService.start(context);
    }
    HeartbeatFirebaseMessagingService.registerCurrentToken(context);
    if (KidGuardController.isMasterEnabled(context) &&
        (KidGuardController.isCameraEnabled(context) || KidGuardController.isMicEnabled(context))) {
      CameraForegroundService.onAppBecameVisible(context);
    } else {
      CameraForegroundService.cancelPendingStarts();
    }
  }
}
