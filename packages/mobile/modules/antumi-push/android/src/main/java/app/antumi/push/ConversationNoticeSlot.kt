package app.antumi.push

import android.app.Notification
import android.app.NotificationManager
import android.os.SystemClock

object ConversationNoticeSlot {
  private const val ID = 101
  private const val TOKEN = "app.antumi.notice.token"
  private const val ALERT = "app.antumi.notice.alert"
  private const val POSTED = "app.antumi.notice.posted"
  private const val MATCHED = "app.antumi.notice.matched"
  // PC 0.22.2 supplies no turn ID in Web Push. Only match nearby, visible, opposite-path alerts.
  private const val MATCH_MS = 5_000L

  private fun tag(computer: String, conversation: String) = "antumi:$computer:$conversation"

  @Synchronized
  fun post(manager: NotificationManager, computer: String, conversation: String, alert: String, token: String?, notice: Notification) {
    val tag = tag(computer, conversation)
    val previous = manager.activeNotifications.firstOrNull { it.tag == tag && it.id == ID }?.notification
    val now = SystemClock.elapsedRealtime()
    val match = previous != null && (previous.extras.getString(TOKEN) == null) != (token == null) &&
      previous.extras.getString(ALERT) == alert && !previous.extras.getBoolean(MATCHED) &&
      now - previous.extras.getLong(POSTED) in 0L..MATCH_MS

    // Keep the pairing-checked tap when a push arrives after the local notice.
    val shown = if (match && token == null) requireNotNull(previous) else notice
    if (match) shown.flags = shown.flags or Notification.FLAG_ONLY_ALERT_ONCE
    if (token != null) shown.extras.putString(TOKEN, token)
    shown.extras.putString(ALERT, alert)
    shown.extras.putLong(POSTED, now)
    shown.extras.putBoolean(MATCHED, match)
    manager.notify(tag, ID, shown)
  }

  @Synchronized
  fun clearLocal(manager: NotificationManager, computer: String, conversation: String, token: String) {
    val tag = tag(computer, conversation)
    if (manager.activeNotifications.any { it.tag == tag && it.id == ID && it.notification.extras.getString(TOKEN) == token }) {
      manager.cancel(tag, ID)
    }
    manager.cancel(token, ID) // Local notices from earlier app versions used the token as their tag.
  }
}
