package com.presence.attendance

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat

object NotificationHelper {
    const val CHANNEL_CHECKINS = "presence_class_checkins"
    const val CHANNEL_ALERTS = "presence_threshold_alerts"

    fun ensureChannels(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

        val checkinChannel = NotificationChannel(
            CHANNEL_CHECKINS,
            "Post-Class Check-Ins",
            NotificationManager.IMPORTANCE_HIGH
        ).apply {
            description = "Asks right after each scheduled class whether you attended, missed, or it was cancelled."
        }

        val alertChannel = NotificationChannel(
            CHANNEL_ALERTS,
            "75% Attendance Alerts",
            NotificationManager.IMPORTANCE_HIGH
        ).apply {
            description = "Notifies immediately when any subject drops to or below your 75% threshold."
        }

        nm.createNotificationChannel(checkinChannel)
        nm.createNotificationChannel(alertChannel)
    }

    fun showPostClassNotification(
        context: Context,
        slotId: String,
        subjectId: String,
        subjectName: String,
        startTime: String,
        endTime: String
    ) {
        ensureChannels(context)
        val notifId = slotId.hashCode()

        val openIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val openPending = PendingIntent.getActivity(
            context,
            notifId,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        fun actionPending(status: String, reqOffset: Int): PendingIntent {
            val intent = Intent(context, NotificationActionReceiver::class.java).apply {
                putExtra(NotificationActionReceiver.EXTRA_SLOT_ID, slotId)
                putExtra(NotificationActionReceiver.EXTRA_SUBJECT_ID, subjectId)
                putExtra(NotificationActionReceiver.EXTRA_STATUS, status)
                putExtra(NotificationActionReceiver.EXTRA_NOTIF_ID, notifId)
            }
            return PendingIntent.getBroadcast(
                context,
                notifId + reqOffset,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
        }

        val builder = NotificationCompat.Builder(context, CHANNEL_CHECKINS)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle("$subjectName ended ($endTime)")
            .setContentText("Class $startTime–$endTime finished. Did you attend?")
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(openPending)
            .addAction(0, "Attended", actionPending("present", 1))
            .addAction(0, "Missed", actionPending("absent", 2))
            .addAction(0, "Cancelled", actionPending("off", 3))

        try {
            NotificationManagerCompat.from(context).notify(notifId, builder.build())
        } catch (_: SecurityException) {
            // Permission not granted yet
        }
    }

    fun showThresholdAlert(context: Context, title: String, body: String) {
        ensureChannels(context)
        val openIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val openPending = PendingIntent.getActivity(
            context,
            title.hashCode(),
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val builder = NotificationCompat.Builder(context, CHANNEL_ALERTS)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(openPending)

        try {
            NotificationManagerCompat.from(context).notify(title.hashCode(), builder.build())
        } catch (_: SecurityException) {
            // Permission not granted yet
        }
    }
}
