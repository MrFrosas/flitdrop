package app.flitdrop.android

import android.app.Application
import android.app.LocaleManager
import android.content.Context
import android.content.res.Configuration
import android.os.Build
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.distinctUntilChangedBy
import kotlinx.coroutines.launch

/** Les pièces de l'app, créées une fois. */
class App : Application() {
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    val prefs by lazy { Prefs(this) }
    val computers by lazy { Computers(this) }
    val lan by lazy { Lan(this) }
    val nearby by lazy { Nearby(this) }
    val peers by lazy { Peers(this) }
    val sender by lazy { Sender(this) }
    val receiver by lazy { Receiver(this) }
    val notifs by lazy { Notifs(this) }
    val updates by lazy { Updates(this) }
    val pro by lazy { Pro(this, shopOf(this)) }

    /** L'app est-elle à l'écran ? */
    val visible = MutableStateFlow(false)

    /** Textes des notifications, dans la langue choisie pour l'app : hors écran, Android peut l'oublier. */
    val words: Context get() {
        val l = if (Build.VERSION.SDK_INT >= 33) getSystemService(LocaleManager::class.java).applicationLocales else return this
        return if (l.isEmpty) this else createConfigurationContext(Configuration(resources.configuration).apply { setLocales(l) })
    }

    override fun onCreate() {
        super.onCreate()
        ProcessLifecycleOwner.get().lifecycle.addObserver(object : DefaultLifecycleObserver {
            override fun onStart(owner: LifecycleOwner) {
                visible.value = true
                scope.launch { sender.onAppOpened() }
                scope.launch { updates.check() }
                pro.refresh()
                if (prefs.stayReady.value) ReceiveService.start(this@App)
            }

            override fun onStop(owner: LifecycleOwner) {
                visible.value = false
            }
        })
        // lu hors du fil principal : le coffre du téléphone peut être lent
        scope.launch {
            receiver.start()
            computers.all.distinctUntilChangedBy { l -> l.map { it.id + it.name + it.platform } }
                .collect { Shortcuts.publish(this@App, it) }
        }
    }
}

val Context.app: App get() = applicationContext as App
