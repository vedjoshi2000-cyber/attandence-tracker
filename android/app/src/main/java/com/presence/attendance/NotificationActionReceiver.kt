package com.presence.attendance

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationManagerCompat

class NotificationActionReceiver : BroadcastReceiver() {
    companion object {
        const val ACTION_APPLIED = "com.presence.attendance.ACTION_APPLIED"
        const val EXTRA_SLOT_ID = "slotId"
        const val EXTRA_SUBJECT_ID = "subjectId"
        const val EXTRA_STATUS = "status"
        const val EXTRA_NOTIF_ID = "notifId"
    }

    override fun onReceive(context: Context, intent: Intent) {
        val slotId = intent.getStringExtra(EXTRA_SLOT_ID) ?: ""
        val subjectId = intent.getStringExtra(EXTRA_SUBJECT_ID) ?: return
        val status = intent.getStringExtra(EXTRA_STATUS) ?: return
        val notifId = intent.getIntExtra(EXTRA_NOTIF_ID, 0)

        if (notifId != 0) {
            NotificationManagerCompat.from(context).cancel(notifId)
        }

        ScheduleManager.queuePendingAction(context, slotId, subjectId, status)

        // Notify MainActivity if it's currently open in foreground
        val uiIntent = Intent(ACTION_APPLIED).apply {
            setPackage(context.packageName)
        }
        context.sendBroadcast(uiIntent)
    }
}
