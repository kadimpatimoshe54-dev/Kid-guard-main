package com.kidguard.app.receiver;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

import com.kidguard.app.control.KidGuardController;
import com.kidguard.app.service.HeartbeatRecoveryManager;
import com.kidguard.app.service.HeartbeatWorkScheduler;

public class BootCompletedReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null || intent.getAction() == null) return;
        String action = intent.getAction();
        boolean lockedBoot = Intent.ACTION_LOCKED_BOOT_COMPLETED.equals(action);
        boolean bootAction = lockedBoot ||
                Intent.ACTION_BOOT_COMPLETED.equals(action) ||
                "android.intent.action.QUICKBOOT_POWERON".equals(action) ||
                Intent.ACTION_REBOOT.equals(action);
        if (bootAction) {
            if (lockedBoot) return;
            if (KidGuardController.isMasterEnabled(context) &&
                    KidGuardController.isHeartbeatEnabled(context) &&
                    HeartbeatRecoveryManager.isRecoveryEnabled(context) &&
                    !HeartbeatRecoveryManager.isRecoveryPaused(context) &&
                    HeartbeatRecoveryManager.hasValidRecoverySession(context)) {
                HeartbeatWorkScheduler.ensureScheduled(context);
            }
            return;
        }
    }

}
