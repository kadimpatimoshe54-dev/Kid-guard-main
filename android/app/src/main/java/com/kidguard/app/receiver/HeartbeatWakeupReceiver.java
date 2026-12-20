package com.kidguard.app.receiver;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

import com.kidguard.app.service.HeartbeatWorkScheduler;

public final class HeartbeatWakeupReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null) return;
        HeartbeatWorkScheduler.onWakeupAlarm(context);
    }
}
