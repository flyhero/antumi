package app.antumi.android

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import app.antumi.push.ConversationNoticeSlot
import org.json.JSONObject
import java.util.UUID

internal class ConversationNotices(private val context: Context) {
    private val manager = context.getSystemService(NotificationManager::class.java)
    private val targets = context.getSharedPreferences("conversation-notices", Context.MODE_PRIVATE)

    fun allowed(channelName: String): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(CHANNEL, channelName, NotificationManager.IMPORTANCE_DEFAULT)
            channel.lockscreenVisibility = Notification.VISIBILITY_PRIVATE
            manager.createNotificationChannel(channel)
            if (manager.getNotificationChannel(CHANNEL)?.importance == NotificationManager.IMPORTANCE_NONE) return false
        }
        return manager.areNotificationsEnabled()
    }

    fun show(computer: String, pairedAt: Double, conversation: String, channelName: String, alert: String, title: String, body: String) {
        if (!allowed(channelName)) return
        val launch = context.packageManager.getLaunchIntentForPackage(context.packageName) ?: return
        val token = UUID.randomUUID().toString()
        launch.action = AntumiAndroidModule.OPEN_CONVERSATION_NOTICE
        launch.data = Uri.Builder().scheme("antumi-notification").authority("conversation").appendPath(token).build()
        val tap = PendingIntent.getActivity(context, 0, launch, PendingIntent.FLAG_IMMUTABLE)
        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(context, CHANNEL)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(context)
        }
        val saved = JSONObject()
            .put("computer", computer)
            .put("pairedAt", pairedAt)
            .put("conversation", conversation)
            .put("postedAt", System.currentTimeMillis())
        val edit = targets.edit().putString(token, saved.toString())
        val previous = entries()
        for ((old, target) in previous) {
            if (target.optBoolean("replaced") ||
                target.optString("computer") != computer || target.optString("conversation") != conversation
            ) continue
            manager.cancel(old, LEGACY_ID)
            // Android may already be delivering the old tap. Keep its target until JS takes it.
            edit.putString(old, target.put("replaced", true).toString())
        }
        previous.sortedWith(compareBy<Pair<String, JSONObject>> { it.second.optBoolean("replaced") }
            .thenByDescending { it.second.optLong("postedAt") })
            .drop(MAX_TARGETS - 1).forEach { (old, target) ->
                ConversationNoticeSlot.clearLocal(manager, target.optString("computer"), target.optString("conversation"), old)
                edit.remove(old)
            }
        if (!edit.commit()) return
        ConversationNoticeSlot.post(manager, computer, conversation, alert, token, builder.setSmallIcon(R.drawable.ic_antumi_notification)
            .setContentTitle(title).setContentText(body).setVisibility(Notification.VISIBILITY_PRIVATE)
            .setContentIntent(tap).setAutoCancel(true).build())
    }

    fun token(intent: Intent?): String? = intent?.takeIf {
        it.action == AntumiAndroidModule.OPEN_CONVERSATION_NOTICE && it.data?.scheme == "antumi-notification" && it.data?.authority == "conversation"
    }?.data?.lastPathSegment?.takeIf { targets.contains(it) }

    fun take(token: String): Map<String, Any>? {
        val target = entry(targets.getString(token, null)) ?: return null
        if (!targets.edit().remove(token).commit()) return null
        return mapOf(
            "computer" to target.getString("computer"),
            "pairedAt" to target.getDouble("pairedAt"),
            "conversation" to target.getString("conversation")
        )
    }

    fun clear(computer: String, conversation: String) {
        val edit = targets.edit()
        for ((token, target) in entries()) {
            if (computer.isNotEmpty() && computer != target.optString("computer")) continue
            if (conversation.isNotEmpty() && conversation != target.optString("conversation")) continue
            ConversationNoticeSlot.clearLocal(manager, target.optString("computer"), target.optString("conversation"), token)
            edit.remove(token)
        }
        edit.apply()
    }

    private fun entries() = targets.all.mapNotNull { (token, value) ->
        entry(value as? String)?.let { token to it }
    }

    private fun entry(raw: String?): JSONObject? = raw?.let { runCatching { JSONObject(it) }.getOrNull() }

    companion object {
        private const val CHANNEL = "local-conversation-alerts"
        private const val LEGACY_ID = 101
        private const val MAX_TARGETS = 64
    }
}
