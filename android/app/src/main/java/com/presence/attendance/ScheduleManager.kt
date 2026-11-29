package com.presence.attendance

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import org.json.JSONArray
import org.json.JSONObject
import java.util.Calendar

object ScheduleManager {
    private const val PREFS_NAME = "presence_native_prefs"
    private const val KEY_SCHEDULE_JSON = "schedule_payload_json"
    private const val KEY_PENDING_ACTIONS = "pending_actions_json"

    fun saveAndSchedule(context: Context, payloadJson: String) {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val oldJson = prefs.getString(KEY_SCHEDULE_JSON, null)
        if (oldJson != null) {
            cancelAllFromPayload(context, oldJson)
        }
        prefs.edit().putString(KEY_SCHEDULE_JSON, payloadJson).apply()
        scheduleAllFromPayload(context, payloadJson)
    }

    fun rescheduleStored(context: Context) {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val payloadJson = prefs.getString(KEY_SCHEDULE_JSON, null) ?: return
        scheduleAllFromPayload(context, payloadJson)
    }

    private fun cancelAllFromPayload(context: Context, payloadJson: String) {
        val alarmManager = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager
        val slots = parseSlots(payloadJson)
        for (i in 0 until slots.length()) {
            val slot = slots.optJSONObject(i) ?: continue
            val slotId = slot.optString("id")
            if (slotId.isEmpty()) continue
            val pi = buildAlarmPendingIntent(context, slot, PendingIntent.FLAG_NO_CREATE)
            if (pi != null) {
                alarmManager.cancel(pi)
                pi.cancel()
            }
        }
    }

    private fun scheduleAllFromPayload(context: Context, payloadJson: String) {
        val obj = try {
            JSONObject(payloadJson)
        } catch (_: Exception) {
            return
        }
        if (!obj.optBoolean("enabled", true)) return
        val slots = obj.optJSONArray("slots") ?: return

        for (i in 0 until slots.length()) {
            val slot = slots.optJSONObject(i) ?: continue
            scheduleSlotNextOccurrence(context, slot)
        }
    }

    fun scheduleSlotNextOccurrence(context: Context, slot: JSONObject) {
        val slotId = slot.optString("id")
        val endTime = slot.optString("endTime")
        if (slotId.isEmpty() || endTime.isEmpty()) return

        val parts = endTime.split(":")
        val hour = parts.getOrNull(0)?.toIntOrNull() ?: return
        val minute = parts.getOrNull(1)?.toIntOrNull() ?: 0
        val jsDay = slot.optInt("day", -1) // 0=Sun..6=Sat
        if (jsDay !in 0..6) return

        val calDay = jsDay + 1 // Calendar.SUNDAY=1 .. Calendar.SATURDAY=7
        val target = Calendar.getInstance().apply {
            set(Calendar.DAY_OF_WEEK, calDay)
            set(Calendar.HOUR_OF_DAY, hour)
            set(Calendar.MINUTE, minute)
            set(Calendar.SECOND, 0)
            set(Calendar.MILLISECOND, 0)
            if (timeInMillis <= System.currentTimeMillis()) {
                add(Calendar.WEEK_OF_YEAR, 1)
            }
        }

        val alarmManager = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager
        val pi = buildAlarmPendingIntent(context, slot, PendingIntent.FLAG_UPDATE_CURRENT) ?: return

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && !alarmManager.canScheduleExactAlarms()) {
            alarmManager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, target.timeInMillis, pi)
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            alarmManager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, target.timeInMillis, pi)
        } else {
            alarmManager.setExact(AlarmManager.RTC_WAKEUP, target.timeInMillis, pi)
        }
    }

    private fun parseSlots(payloadJson: String): JSONArray {
        return try {
            JSONObject(payloadJson).optJSONArray("slots") ?: JSONArray()
        } catch (_: Exception) {
            JSONArray()
        }
    }

    private fun buildAlarmPendingIntent(context: Context, slot: JSONObject, baseFlag: Int): PendingIntent? {
        val slotId = slot.optString("id")
        val intent = Intent(context, ClassAlarmReceiver::class.java).apply {
            putExtra("slotJson", slot.toString())
        }
        return PendingIntent.getBroadcast(
            context,
            slotId.hashCode(),
            intent,
            baseFlag or PendingIntent.FLAG_IMMUTABLE
        )
    }

    fun queuePendingAction(context: Context, slotId: String, subjectId: String, status: String) {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val arr = try {
            JSONArray(prefs.getString(KEY_PENDING_ACTIONS, "[]"))
        } catch (_: Exception) {
            JSONArray()
        }
        arr.put(JSONObject().apply {
            put("slotId", slotId)
            put("subjectId", subjectId)
            put("status", status)
        })
        prefs.edit().putString(KEY_PENDING_ACTIONS, arr.toString()).apply()
    }

    fun consumePendingActions(context: Context): String {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val raw = prefs.getString(KEY_PENDING_ACTIONS, "[]") ?: "[]"
        prefs.edit().putString(KEY_PENDING_ACTIONS, "[]").apply()
        return raw
    }
}
