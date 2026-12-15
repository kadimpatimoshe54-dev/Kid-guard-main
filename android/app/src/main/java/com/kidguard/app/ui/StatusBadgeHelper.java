package com.kidguard.app.ui;

import android.graphics.Color;

public final class StatusBadgeHelper {

    public static final int COLOR_MASTER_OFF = Color.parseColor("#D32F2F"); // Red
    public static final int COLOR_STREAM_ACTIVE = Color.parseColor("#2E7D32"); // Green
    public static final int COLOR_SYNC_ACTIVE = Color.parseColor("#ED6C02"); // Amber
    public static final int COLOR_IDLE = Color.parseColor("#757575"); // Grey

    private StatusBadgeHelper() {
    }

    public static int resolveColor(boolean masterOn, boolean streamActive, boolean syncActive) {
        if (!masterOn) {
            return COLOR_MASTER_OFF;
        }
        if (streamActive) {
            return COLOR_STREAM_ACTIVE;
        }
        if (syncActive) {
            return COLOR_SYNC_ACTIVE;
        }
        return COLOR_IDLE;
    }

    public static String resolveLabel(boolean masterOn, boolean camOn, boolean micOn,
                                      boolean mirrorOn, boolean locOn, boolean syncOn) {
        if (!masterOn) {
            return "OFF";
        }
        if (camOn) return "Cam";
        if (micOn) return "Mic";
        if (mirrorOn) return "Mirror";
        if (locOn) return "Loc";
        return syncOn ? "Sync" : "Idle";
    }
}
