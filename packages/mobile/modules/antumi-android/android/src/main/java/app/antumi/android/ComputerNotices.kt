package app.antumi.android

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.os.Build

// The computer's own offline and recovery notices, in a channel of their own so the user can turn
// them off without touching conversation alerts. Keyed by the computer, so a recovery replaces its
// outage and unpairing can clear it.
internal class ComputerNotices(private val context: Context) {
    private val manager = context.getSystemService(NotificationManager::class.java)

    fun allowed(channelName: String): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(CHANNEL, channelName, NotificationManager.IMPORTANCE_DEFAULT)
            channel.lockscreenVisibility = Notification.VISIBILITY_PRIVATE
            manager.createNotificationChannel(channel)
            if (manager.getNotificationChannel(CHANNEL)?.importance == NotificationManager.IMPORTANCE_NONE) return false
        }
        return manager.areNotificationsEnabled()
    }

    // True only when the system took the notice: a denied permission or a closed channel is not
    // reported, so the phone does not mark the outage as told.
    fun show(computer: String, channelName: String, title: String, body: String): Boolean {
        if (!allowed(channelName)) return false
        val launch = context.packageManager.getLaunchIntentForPackage(context.packageName) ?: return false
        val tap = PendingIntent.getActivity(context, 0, launch, PendingIntent.FLAG_IMMUTABLE)
        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(context, CHANNEL)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(context)
        }
        return try {
            manager.notify(computer, ID, builder.setSmallIcon(R.drawable.ic_antumi_notification)
                .setContentTitle(title).setContentText(body).setVisibility(Notification.VISIBILITY_PRIVATE)
                .setContentIntent(tap).setAutoCancel(true).build())
            true
        } catch (error: SecurityException) {
            // Not allowed after all: the outage stays untold rather than falsely reported.
            false
        }
    }

    fun clear(computer: String) {
        if (computer.isEmpty()) return
        manager.cancel(computer, ID)
    }

    companion object {
        const val CHANNEL = "computer-offline-alerts"
        private const val ID = 102
    }
}
