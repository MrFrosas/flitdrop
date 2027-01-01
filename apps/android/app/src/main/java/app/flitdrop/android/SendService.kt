package app.flitdrop.android

import android.app.Service
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.ServiceCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.launch

/** Garde le processeur et le wifi éveillés pendant un transfert, écran éteint. */
class Awake(context: Context) {
    private val cpu = context.getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "flitdrop:transfer").apply { setReferenceCounted(false) }

    @Suppress("DEPRECATION")
    private val wifi = context.applicationContext.getSystemService(WifiManager::class.java).createWifiLock(
        if (Build.VERSION.SDK_INT >= 29) WifiManager.WIFI_MODE_FULL_LOW_LATENCY else WifiManager.WIFI_MODE_FULL_HIGH_PERF, "flitdrop:transfer",
    ).apply { setReferenceCounted(false) }

    fun on() {
        runCatching { cpu.acquire(3 * 3600_000L) }
        runCatching { wifi.acquire() }
    }

    fun off() {
        runCatching { if (cpu.isHeld) cpu.release() }
        runCatching { if (wifi.isHeld) wifi.release() }
    }
}

/**
 * Porte les envois quand l'app n'est plus à l'écran. L'intention de départ
 * contient l'accès aux fichiers partagés : Android la redonne au service s'il
 * a dû le tuer, et l'envoi reprend.
 */
class SendService : Service() {
    private val scope = CoroutineScope(Dispatchers.Main.immediate)
    private val awake by lazy { Awake(this) }
    private var last = 0

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        scope.launch {
            combine(app.sender.works, app.sender.active) { w, n -> w.filter { it.live } to n }.collect { (w, n) ->
                if (n > 0 && w.isNotEmpty()) app.notifs.update(Notifs.SENDING, app.notifs.progress(w))
            }
        }
        scope.launch {
            app.sender.active.collect { n ->
                if (n > 0) return@collect awake.on()
                awake.off()
                // laisse à un lot tout juste ajouté le temps de démarrer
                delay(400)
                if (app.sender.active.value == 0) stopSelf(last)
            }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        last = startId
        val ok = runCatching {
            ServiceCompat.startForeground(
                this, Notifs.SENDING, app.notifs.progress(app.sender.works.value.filter { it.live }),
                if (Build.VERSION.SDK_INT >= 29) android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE else 0,
            )
        }.isSuccess
        val id = intent?.getStringExtra("batch")
        if (id != null) app.sender.run(id)
        if (!ok || app.sender.active.value == 0) stopSelf(startId)
        return START_REDELIVER_INTENT
    }

    override fun onDestroy() {
        awake.off()
        scope.cancel()
        super.onDestroy()
    }

    companion object {
        /** À appeler quand l'app (ou sa feuille de partage) est à l'écran. */
        fun start(context: Context, batch: String, uris: List<Uri>) {
            val i = Intent(context, SendService::class.java).putExtra("batch", batch)
            if (uris.isNotEmpty()) {
                // l'accès aux fichiers suit l'intention jusqu'au service
                i.clipData = ClipData.newRawUri(null, uris[0]).apply { uris.drop(1).forEach { addItem(ClipData.Item(it)) } }
                i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            runCatching { context.startForegroundService(i) }.onFailure {
                // accès non transmissible (rare) : l'envoi part quand même, tant
                // que l'app reste ouverte
                if (it is SecurityException) runCatching { context.startForegroundService(Intent(context, SendService::class.java).putExtra("batch", batch)) }
            }
        }
    }
}
