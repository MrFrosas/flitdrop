package app.flitdrop.android

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import java.net.Inet4Address
import kotlin.coroutines.resume

data class Found(val tag: String, val name: String, val platform: String, val hosts: List<String>)

/**
 * Ordinateurs Flitdrop annoncés sur le réseau (Bonjour, _flitdrop._tcp). Sert à
 * ne pas taper d'adresse, et à retrouver un ordinateur dont l'adresse a changé.
 * Ne tourne que quelques secondes, à la demande.
 */
class Nearby(context: Context) {
    private val app = context.app
    private val nsd = context.getSystemService(NsdManager::class.java)
    private val found = MutableStateFlow<Map<String, Found>>(emptyMap())
    val all: StateFlow<Map<String, Found>> = found.asStateFlow()
    private var job: Job? = null

    fun hostsOf(instanceId: String): List<String> = found.value[instanceTag(instanceId)]?.hosts.orEmpty()

    /** Cherche pendant `ms` ; un nouvel appel pendant ce temps ne fait rien. */
    @Synchronized
    fun look(ms: Long = 8000) {
        if (job?.isActive == true || !app.lan.allowed()) return
        job = app.scope.launch { search(ms) }
    }

    private suspend fun CoroutineScope.search(ms: Long) {
        val seen = Channel<NsdServiceInfo>(Channel.UNLIMITED)
        val listener = object : NsdManager.DiscoveryListener {
            override fun onServiceFound(s: NsdServiceInfo) { seen.trySend(s) }
            override fun onServiceLost(s: NsdServiceInfo) {}
            override fun onDiscoveryStarted(type: String) {}
            override fun onDiscoveryStopped(type: String) {}
            override fun onStartDiscoveryFailed(type: String, code: Int) {}
            override fun onStopDiscoveryFailed(type: String, code: Int) {}
        }
        if (runCatching { nsd.discoverServices("_flitdrop._tcp", NsdManager.PROTOCOL_DNS_SD, listener) }.isFailure) return
        // un nom à la fois : Android 8 à 13 refusent deux résolutions ensemble
        val resolver = launch(Dispatchers.IO) { for (s in seen) withTimeoutOrNull(4000) { resolve(s) }?.let(::add) }
        try {
            delay(ms)
        } finally {
            resolver.cancel()
            runCatching { nsd.stopServiceDiscovery(listener) }
        }
    }

    @Suppress("DEPRECATION")
    private suspend fun resolve(s: NsdServiceInfo): NsdServiceInfo? = suspendCancellableCoroutine { c ->
        runCatching {
            nsd.resolveService(s, object : NsdManager.ResolveListener {
                override fun onServiceResolved(r: NsdServiceInfo) { if (c.isActive) c.resume(r) }
                override fun onResolveFailed(r: NsdServiceInfo, code: Int) { if (c.isActive) c.resume(null) }
            })
        }.onFailure { if (c.isActive) c.resume(null) }
    }

    @Suppress("DEPRECATION")
    private fun add(s: NsdServiceInfo) {
        fun txt(k: String) = s.attributes[k]?.let { String(it) }.orEmpty()
        val tag = txt("i").takeIf { Regex("[0-9a-f]{16}").matches(it) } ?: return
        val ips = (if (android.os.Build.VERSION.SDK_INT >= 34) s.hostAddresses else listOfNotNull(s.host)).filterIsInstance<Inet4Address>()
        val hosts = cleanHosts(ips.map { "${it.hostAddress}:${s.port}" })
        if (hosts.isEmpty()) return
        found.update { it + (tag to Found(tag, txt("n").ifBlank { s.serviceName }.take(60), txt("p"), hosts)) }
    }
}
