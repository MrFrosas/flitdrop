package app.flitdrop.android

import android.app.Service
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.ServiceCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.launch

/**
 * Deux rôles : finir une réception commencée quand on quitte l'app, et, si la
 * personne l'a demandé dans les réglages, rester prêt à recevoir.
 */
class ReceiveService : Service() {
    private val scope = CoroutineScope(Dispatchers.Main.immediate)
    private val awake by lazy { Awake(this) }
    private var last = 0

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        scope.launch {
            combine(app.receiver.works, app.receiver.active, app.prefs.stayReady) { w, n, stay -> Triple(w.filter { it.live }, n, stay) }.collect { (w, n, stay) ->
                app.receiver.serviceOn.value = stay
                if (n > 0) awake.on() else awake.off()
                if (n == 0 && !stay) {
                    delay(300)
                    if (app.receiver.active.value == 0 && !app.prefs.stayReady.value) stopSelf(last)
                } else {
                    app.notifs.update(Notifs.RECEIVING, if (w.isEmpty()) app.notifs.ready() else app.notifs.progress(w))
                }
            }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        last = startId
        val stay = app.prefs.stayReady.value
        if (stay) atBoot(this, true)
        val ok = runCatching {
            ServiceCompat.startForeground(
                this, Notifs.RECEIVING, app.receiver.works.value.filter { it.live }.let { if (it.isEmpty() && stay) app.notifs.ready() else app.notifs.progress(it) },
                if (Build.VERSION.SDK_INT >= 29) ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE else 0,
            )
        }.isSuccess
        if (!ok) stopSelf(startId)
        return if (stay) START_STICKY else START_NOT_STICKY
    }

    override fun onDestroy() {
        app.receiver.serviceOn.value = false
        awake.off()
        scope.cancel()
        super.onDestroy()
    }

    companion object {
        fun start(context: Context) {
            // refusé si l'app n'est plus à l'écran : la réception continue tant
            // que le système laisse l'app en vie, et reprendra à l'ouverture
            runCatching { context.startForegroundService(Intent(context, ReceiveService::class.java)) }
        }

        /** Réveil après un redémarrage du téléphone, seulement si la personne l'a voulu. */
        private fun atBoot(context: Context, on: Boolean) {
            context.packageManager.setComponentEnabledSetting(
                ComponentName(context, BootReceiver::class.java),
                if (on) PackageManager.COMPONENT_ENABLED_STATE_ENABLED else PackageManager.COMPONENT_ENABLED_STATE_DEFAULT, PackageManager.DONT_KILL_APP,
            )
        }

        fun setStayReady(context: Context, on: Boolean) {
            context.app.prefs.setStayReady(on)
            atBoot(context, on)
            if (on) start(context)
        }
    }
}

/** Après un redémarrage du téléphone, seulement si « Rester prêt à recevoir » est activé. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        if (intent?.action in setOf(Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED) && context.app.prefs.stayReady.value) ReceiveService.start(context)
    }
}

/** Boutons des notifications. */
class ActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            CANCEL -> {
                context.app.sender.cancelAll()
                context.app.receiver.cancelAll()
            }
            COPY -> {
                copy(context, intent.getStringExtra("text").orEmpty())
                context.app.notifs.dismiss(intent.getIntExtra("id", 0))
            }
        }
    }

    companion object {
        const val CANCEL = "app.flitdrop.android.CANCEL"
        const val COPY = "app.flitdrop.android.COPY"
    }
}
