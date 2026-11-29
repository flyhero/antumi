package app.antumi.android

import android.app.Application
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.ResolveInfo
import app.antumi.push.PushNotifications
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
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
        PushNotifications.show(context, "pc", "chat", "waiting", "Push")
        post("A")
        val local = manager.activeNotifications.single { it.tag != null }.notification.channelId
        assertEquals(NotificationManager.IMPORTANCE_DEFAULT, manager.getNotificationChannel(local).importance)
        val push = manager.getNotificationChannel("conversation-alerts")
        assertEquals(NotificationManager.IMPORTANCE_HIGH, push.importance)
        assertEquals("conversation-alerts", manager.activeNotifications.single { it.tag == null }.notification.channelId)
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

    private fun post(text: String) {
        notices.show("pc", 7.0, "chat", "Conversation notifications", "Antumi", text)
    }

}
