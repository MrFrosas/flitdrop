package app.flitdrop.android

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Build
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import okhttp3.ConnectionPool
import okhttp3.Dispatcher
import okhttp3.Dns
import okhttp3.OkHttpClient
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import javax.net.SocketFactory

/** Un chemin vers le réseau local : un wifi ou un câble précis, ou celui par défaut. */
class Route(val network: Network?, val client: OkHttpClient) {
    val sockets: SocketFactory get() = network?.socketFactory ?: SocketFactory.getDefault()
}

/**
 * Réseaux du téléphone. Sur un wifi sans Internet, Android envoie tout par la
 * 4G : on passe donc explicitement par le wifi, puis par le chemin par défaut
 * (partage de connexion du téléphone, VPN).
 */
class Lan(private val context: Context) {
    private val cm = context.getSystemService(ConnectivityManager::class.java)
    private val nets = ConcurrentHashMap.newKeySet<Network>()
    private val clients = ConcurrentHashMap<Network, Route>()

    private val gen = MutableStateFlow(0)

    /** Change à chaque réseau trouvé ou perdu : réveille ce qui attend. */
    val changes: StateFlow<Int> = gen.asStateFlow()

    private val base = OkHttpClient.Builder()
        .connectTimeout(4, TimeUnit.SECONDS)
        .readTimeout(90, TimeUnit.SECONDS)
        .writeTimeout(25, TimeUnit.SECONDS)
        .followRedirects(false)
        .proxy(java.net.Proxy.NO_PROXY)
        .dispatcher(Dispatcher().apply { maxRequests = 32; maxRequestsPerHost = 16 })
        // l'ordinateur ferme une connexion inactive au bout de 5 s
        .connectionPool(ConnectionPool(8, 4, TimeUnit.SECONDS))
        .build()
    private val default = Route(null, base)

    init {
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                nets += network
                gen.update { it + 1 }
            }

            override fun onLost(network: Network) {
                nets -= network
                clients -= network
                gen.update { it + 1 }
            }
        }
        for (t in listOf(NetworkCapabilities.TRANSPORT_WIFI, NetworkCapabilities.TRANSPORT_ETHERNET)) {
            val req = NetworkRequest.Builder().removeCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET).addTransportType(t).build()
            runCatching { cm.registerNetworkCallback(req, if (t == NetworkCapabilities.TRANSPORT_WIFI) cb else copyOf(cb)) }
        }
    }

    private fun copyOf(cb: ConnectivityManager.NetworkCallback) = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) = cb.onAvailable(network)
        override fun onLost(network: Network) = cb.onLost(network)
    }

    fun routes(): List<Route> = nets.map { n ->
        clients.getOrPut(n) {
            Route(n, base.newBuilder().socketFactory(n.socketFactory).dns(Dns { h -> n.getAllByName(h).toList() }).build())
        }
    } + default

    /** Depuis Android 17, parler au réseau local demande l'accord de la personne. */
    fun allowed(): Boolean =
        Build.VERSION.SDK_INT < 37 || context.checkSelfPermission(Manifest.permission.ACCESS_LOCAL_NETWORK) == PackageManager.PERMISSION_GRANTED
}
