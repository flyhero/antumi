package app.antumi.android

import android.content.Intent
import android.net.ConnectivityManager
import android.net.Network
import android.net.Uri
import android.os.Handler
import android.os.Looper
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import app.antumi.push.PairedNotices
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class AntumiAndroidModule : Module() {
    companion object {
        const val OPEN_CONVERSATION_NOTICE = PairedNotices.OPEN_NOTICE
    }

    private val handler = Handler(Looper.getMainLooper())
    private val timers = mutableMapOf<Int, Runnable>()
    private var serviceOwner: Int? = null
    private var tappedNotice: String? = null
    // What the system's default-network callback last said; null until the first callback.
    private var reliableNetwork: Boolean? = null
    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) = announce(true)
        override fun onLost(network: Network) = announce(false)
        private fun announce(available: Boolean) {
            reliableNetwork = available
            sendEvent("network", mapOf("available" to available))
        }
    }
    private val notices by lazy { ConversationNotices(requireNotNull(appContext.reactContext).applicationContext) }
    private val taskReviews by lazy { PairedNotices(requireNotNull(appContext.reactContext).applicationContext) }
    private val computerNotices by lazy { ComputerNotices(requireNotNull(appContext.reactContext).applicationContext) }

    private fun noticeToken(intent: Intent?) = notices.token(intent) ?: taskReviews.token(intent)

    override fun definition() = ModuleDefinition {
        Name("AntumiAndroid")
        Events("timer", "connectionService", "conversationNoticeTapped", "network")

        OnCreate {
            runCatching {
                requireNotNull(appContext.reactContext).getSystemService(ConnectivityManager::class.java)
                    .registerDefaultNetworkCallback(networkCallback)
            }
        }

        Function("scheduleTimer") { id: Int, delay: Int ->
            handler.post {
                timers.remove(id)?.let(handler::removeCallbacks)
                val timer = Runnable {
                    timers.remove(id)
                    sendEvent("timer", mapOf("id" to id))
                }
                timers[id] = timer
                handler.postDelayed(timer, delay.toLong().coerceAtLeast(0))
            }
        }

        Function("cancelTimer") { id: Int ->
            handler.post { timers.remove(id)?.let(handler::removeCallbacks) }
        }

        AsyncFunction("startConnection") { owner: Int, channel: String, title: String, body: String ->
            val context = appContext.reactContext ?: return@AsyncFunction false
            val activity = appContext.currentActivity as? LifecycleOwner
            if (activity?.lifecycle?.currentState != Lifecycle.State.RESUMED) {
                return@AsyncFunction false
            }
            serviceOwner = owner
            ConnectionService.start(context, owner, channel, title, body) { type, available ->
                val event = mutableMapOf<String, Any>("owner" to owner, "type" to type)
                if (available != null) event["available"] = available
                sendEvent("connectionService", event)
            }
        }.runOnQueue(expo.modules.kotlin.functions.Queues.MAIN)

        AsyncFunction("stopConnection") { owner: Int ->
            appContext.reactContext?.let { ConnectionService.stop(it, owner) }
            if (serviceOwner == owner) serviceOwner = null
        }.runOnQueue(expo.modules.kotlin.functions.Queues.MAIN)

        AsyncFunction("canNotify") { channel: String -> notices.allowed(channel) }
            .runOnQueue(expo.modules.kotlin.functions.Queues.MAIN)
        AsyncFunction("showNotice") { computer: String, pairedAt: Double, conversation: String, channel: String, title: String, body: String ->
            notices.show(computer, pairedAt, conversation, channel, title, body)
            Unit
        }.runOnQueue(expo.modules.kotlin.functions.Queues.MAIN)
        AsyncFunction("showFailureNotice") { computer: String, pairedAt: Double, conversation: String, channel: String, body: String, id: String ->
            notices.showFailure(computer, pairedAt, conversation, channel, body, id)
        }.runOnQueue(expo.modules.kotlin.functions.Queues.MAIN)
        AsyncFunction("showTaskReview") { computer: String, pairedAt: Double, task: String, channel: String, id: String ->
            if (notices.allowed(channel)) taskReviews.showTask(computer, pairedAt, task, id, ConversationNotices.CHANNEL)
        }.runOnQueue(expo.modules.kotlin.functions.Queues.MAIN)
        AsyncFunction("clearNotices") { computer: String, conversation: String ->
            notices.clear(computer, conversation)
        }.runOnQueue(expo.modules.kotlin.functions.Queues.MAIN)
        AsyncFunction("takeNotice") {
            val token = tappedNotice ?: noticeToken(appContext.currentActivity?.intent)
            tappedNotice = null
            token?.let { notices.take(it) ?: taskReviews.take(it) }
        }.runOnQueue(expo.modules.kotlin.functions.Queues.MAIN)

        AsyncFunction("installUpdate") { contentUri: String ->
            val activity = requireNotNull(appContext.currentActivity)
            activity.startActivity(Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(Uri.parse(contentUri), "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            })
        }.runOnQueue(expo.modules.kotlin.functions.Queues.MAIN)
        AsyncFunction("canNotifyComputer") { channel: String -> computerNotices.allowed(channel) }
            .runOnQueue(expo.modules.kotlin.functions.Queues.MAIN)
        AsyncFunction("showComputerNotice") { computer: String, channel: String, title: String, body: String ->
            computerNotices.show(computer, channel, title, body)
        }.runOnQueue(expo.modules.kotlin.functions.Queues.MAIN)
        // A cheaper, reliable presence: the module remembers what the system's network callbacks
        // last said, so a caller does not mistake a just-lost network for a computer gone.
        AsyncFunction("networkKnown") { reliableNetwork != null }
            .runOnQueue(expo.modules.kotlin.functions.Queues.MAIN)
        AsyncFunction("clearComputerNotices") { computer: String ->
            computerNotices.clear(computer)
        }.runOnQueue(expo.modules.kotlin.functions.Queues.MAIN)
        // Whether the phone has a network at all: the system's callback when it has spoken, else a
        // look at the default network. Neither says anything about the internet.
        AsyncFunction("networkAvailable") {
            reliableNetwork ?: (appContext.reactContext?.getSystemService(ConnectivityManager::class.java)?.activeNetwork != null)
        }.runOnQueue(expo.modules.kotlin.functions.Queues.MAIN)

        OnNewIntent { intent ->
            noticeToken(intent)?.let {
                tappedNotice = it
                sendEvent("conversationNoticeTapped")
            }
        }

        OnDestroy {
            runCatching {
                appContext.reactContext?.getSystemService(ConnectivityManager::class.java)
                    ?.unregisterNetworkCallback(networkCallback)
            }
            handler.post {
                timers.values.forEach(handler::removeCallbacks)
                timers.clear()
                val owner = serviceOwner
                if (owner != null) appContext.reactContext?.let { ConnectionService.stop(it, owner) }
                serviceOwner = null
            }
        }
    }
}
