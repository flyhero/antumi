package app.antumi.android

import android.os.Handler
import android.os.Looper
import com.facebook.react.common.LifecycleState
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class AntumiAndroidModule : Module() {
    private val handler = Handler(Looper.getMainLooper())
    private val timers = mutableMapOf<Int, Runnable>()
    private var serviceOwner: Int? = null

    override fun definition() = ModuleDefinition {
        Name("AntumiAndroid")
        Events("timer", "connectionService")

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
            if (context.lifecycleState != LifecycleState.RESUMED || appContext.currentActivity == null) {
                return@AsyncFunction false
            }
            serviceOwner = owner
            ConnectionService.start(context, owner, channel, title, body) { type ->
                sendEvent("connectionService", mapOf("owner" to owner, "type" to type))
            }
        }.runOnQueue(expo.modules.kotlin.functions.Queues.MAIN)

        AsyncFunction("stopConnection") { owner: Int ->
            appContext.reactContext?.let { ConnectionService.stop(it, owner) }
            if (serviceOwner == owner) serviceOwner = null
        }.runOnQueue(expo.modules.kotlin.functions.Queues.MAIN)

        OnDestroy {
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
