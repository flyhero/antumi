package app.antumi.android

import android.app.Application
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.ResolveInfo
import app.antumi.push.PushNotifications
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.shadows.ShadowSystemClock
import java.time.Duration
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28], manifest = Config.NONE)
class ConversationNoticesTest {
    private lateinit var context: Application
    private lateinit var manager: NotificationManager
    private lateinit var notices: ConversationNotices

    @Before
    fun setUp() {
        context = RuntimeEnvironment.getApplication()
        manager = context.getSystemService(NotificationManager::class.java)
        notices = ConversationNotices(context)
        val launcher = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
            .setPackage(context.packageName)
        shadowOf(context.packageManager).addResolveInfoForIntentNoDefaults(launcher, ResolveInfo().apply {
            activityInfo = ActivityInfo().apply {
                packageName = context.packageName
                name = "app.antumi.android.TestMainActivity"
            }
        })
    }

    @Test
    fun checkingLocalPermissionFirstLeavesThePushChannelForUnifiedPush() {
        assertTrue(notices.allowed("Conversation notifications"))
        assertNull(manager.getNotificationChannel("conversation-alerts"))
        PushNotifications.show(context, "pc", "other-chat", "waiting", "Push")
        post("A")
        val local = manager.activeNotifications.single { it.notification.channelId == "local-conversation-alerts" }.notification.channelId
        assertEquals(NotificationManager.IMPORTANCE_DEFAULT, manager.getNotificationChannel(local).importance)
        val push = manager.getNotificationChannel("conversation-alerts")
        assertEquals(NotificationManager.IMPORTANCE_HIGH, push.importance)
        assertEquals("conversation-alerts", manager.activeNotifications.single { it.notification.channelId == "conversation-alerts" }.notification.channelId)
    }

    @Test
    fun checkingPermissionHonorsAUserDisabledLocalChannel() {
        manager.createNotificationChannel(NotificationChannel(
            "local-conversation-alerts", "Conversation notifications", NotificationManager.IMPORTANCE_NONE
        ))
        assertFalse(notices.allowed("Conversation notifications"))
        post("blocked")
        assertEquals(0, manager.activeNotifications.size)
    }

    @Test
    fun replacementKeepsADeliveredIntentConsumableAfterModuleRecreation() {
        post("A")
        manager.activeNotifications.single().notification.contentIntent.send()
        val tapA = shadowOf(context).nextStartedActivity
        post("B")
        val tapB = postedIntent()
        val recreated = ConversationNotices(context)
        assertEquals("B", manager.activeNotifications.single().notification.extras.getString("android.text"))
        val tokenA = recreated.token(tapA)
        assertNotNull(tokenA)
        assertEquals(mapOf("computer" to "pc", "pairedAt" to 7.0, "conversation" to "chat"), recreated.take(requireNotNull(tokenA)))
        assertNull(recreated.take(tokenA))
        assertNotNull(recreated.token(tapB))
    }

    @Test
    fun clearRevokesPostedAndReplacedTokensOnlyForMatchingTargets() {
        post("A")
        val tapA = postedIntent()
        post("B")
        val tapB = postedIntent()
        notices.show("other", 8.0, "chat", "Conversation notifications", "finished", "Antumi", "Other")
        notices.clear("pc", "chat")
        assertNull(notices.token(tapA))
        assertNull(notices.token(tapB))
        assertNotNull(notices.token(postedIntent()))
        notices.clear("", "")
        assertEquals(0, manager.activeNotifications.size)
        assertEquals(0, context.getSharedPreferences("conversation-notices", Context.MODE_PRIVATE).all.size)
    }

    @Test
    fun replacementHistoryStaysBounded() {
        notices.show("other", 8.0, "chat", "Conversation notifications", "finished", "Antumi", "Other")
        val otherTap = postedIntent()
        repeat(70) { post(it.toString()) }
        assertEquals(2, manager.activeNotifications.size)
        assertEquals(64, context.getSharedPreferences("conversation-notices", Context.MODE_PRIVATE).all.size)
        assertNotNull(notices.token(otherTap))
    }

    @Test
    fun localThenPushForTheSameAlertUpdatesOneSlotWithoutRealerting() {
        post("A")
        val first = postedIntent()
        PushNotifications.show(context, "pc", "chat", "finished", "Push")
        val active = manager.activeNotifications.single().notification
        assertTrue(active.flags and Notification.FLAG_ONLY_ALERT_ONCE != 0)
        assertEquals(first, postedIntent())
        post("Next local turn")
        assertFalse(manager.activeNotifications.single().notification.flags and Notification.FLAG_ONLY_ALERT_ONCE != 0)
    }

    @Test
    fun pushThenLocalForTheSameAlertUpdatesOneSlotWithoutRealerting() {
        PushNotifications.show(context, "pc", "chat", "finished", "Push")
        post("A")
        val active = manager.activeNotifications.single().notification
        assertTrue(active.flags and Notification.FLAG_ONLY_ALERT_ONCE != 0)
        assertNotNull(notices.token(postedIntent()))
    }

    @Test
    fun differentAlertAndClearingLocalDoNotSilencePush() {
        post("A")
        PushNotifications.show(context, "pc", "chat", "waiting", "Push")
        notices.clear("pc", "chat")
        val active = manager.activeNotifications.single().notification
        assertFalse(active.flags and Notification.FLAG_ONLY_ALERT_ONCE != 0)
        assertEquals("conversation-alerts", active.channelId)
    }

    @Test
    fun aLatePushStillShowsWithoutSilencingTheNextAlert() {
        post("A")
        ShadowSystemClock.advanceBy(Duration.ofSeconds(6))
        PushNotifications.show(context, "pc", "chat", "finished", "Push after the matching window")
        val active = manager.activeNotifications.single().notification
        assertEquals("conversation-alerts", active.channelId)
        assertFalse(active.flags and Notification.FLAG_ONLY_ALERT_ONCE != 0)
    }

    private fun post(text: String) {
        notices.show("pc", 7.0, "chat", "Conversation notifications", "finished", "Antumi", text)
    }

    private fun postedIntent(): Intent =
        shadowOf(manager.activeNotifications.single().notification.contentIntent).savedIntent
}
