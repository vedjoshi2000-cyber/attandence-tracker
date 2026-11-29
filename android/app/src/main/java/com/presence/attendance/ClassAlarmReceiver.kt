package com.presence.attendance

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import org.json.JSONObject

class ClassAlarmReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val slotStr = intent.getStringExtra("slotJson") ?: return
        val slot = try {
            JSONObject(slotStr)
        } catch (_: Exception) {
            return
        }

        val slotId = slot.optString("id")
        val subjectId = slot.optString("subjectId")
        val subjectName = slot.optString("subjectName", "Class")
        val startTime = slot.optString("startTime", "")
        val endTime = slot.optString("endTime", "")

        NotificationHelper.showPostClassNotification(
            context,
            slotId,
            subjectId,
            subjectName,
            startTime,
            endTime
        )

        // Schedule next week's occurrence
        ScheduleManager.scheduleSlotNextOccurrence(context, slot)
    }
}
