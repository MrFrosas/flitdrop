package app.flitdrop.android

import android.annotation.SuppressLint
import android.provider.Settings
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.ReceiveChannel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONObject
import java.io.IOException
import java.net.InetSocketAddress
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlin.math.abs

/** Refus clair de l'ordinateur ; `code` est la clé stable du serveur. */
class Refused(val code: String, val status: Int) : IOException("$status $code") {
    /** Refus d'un morceau : sa réponse n'est pas chiffrée, elle peut venir d'une autre machine. */
    var fromChunk = false
}

class Unreachable : IOException("unreachable")

data class Endpoint(val route: Route, val host: String)

enum class Link { Unknown, Ready, Away }

private val JSON = "application/json".toMediaType()

/** Appel OkHttp suspendu ; annuler la coroutine coupe la connexion. */
suspend fun <T> Call.await(read: (Response) -> T): T = suspendCancellableCoroutine { c ->
    c.invokeOnCancellation { cancel() }
    enqueue(object : Callback {
        override fun onFailure(call: Call, e: IOException) { if (c.isActive) c.resumeWithException(e) }
        override fun onResponse(call: Call, response: Response) {
            val r = runCatching { response.use(read) }
            if (c.isActive) r.fold({ c.resume(it) }, { c.resumeWithException(if (it is IOException) it else IOException(it)) })
        }
    })
}

fun Response.json(): JSONObject = runCatching {
    // réponse bornée : l'ordinateur ne renvoie que de petits messages, et la
    // liste de ses textes (1 Mo au plus par texte)
    val src = body.source()
    src.request(MAX_JSON)
    if (src.buffer.size >= MAX_JSON) JSONObject() else JSONObject(src.buffer.readUtf8())
}.getOrDefault(JSONObject())

private const val MAX_JSON = 24L * 1024 * 1024

/**
 * Conversation avec un ordinateur relié, comme packages/core/src/peer.ts :
 * on essaie toutes ses adresses, et seule une réponse que notre clé ouvre
 * prouve que c'est bien lui.
 */
class Peer(private val app: App, val id: String, private val fresh: Computer? = null) {
    @Volatile private var good: Endpoint? = null
    @Volatile private var skew = 0L
    val link = MutableStateFlow(Link.Unknown)

    /** Pendant la liaison, l'ordinateur n'est pas encore enregistré. */
    val computer: Computer get() = app.computers[id] ?: fresh ?: throw Refused("deviceUnknown", 403)

    fun aad(purpose: String, extra: String = "") = "wd1|$id|$purpose" + if (extra.isEmpty()) "" else "|$extra"

    fun endpoint(): Endpoint = good ?: throw Unreachable()

    /** Oublie le chemin actuel : la prochaine requête les essaiera tous. */
    fun lost() { good = null }

    fun request(ep: Endpoint, path: String): Request.Builder = Request.Builder().url("http://${ep.host}$path").header("x-wd-device", id)

    fun envelope(purpose: String, obj: JSONObject): RequestBody {
        obj.put("ts", System.currentTimeMillis() + skew).put("jti", randomToken())
        return JSONObject().put("p", Aead.sealJson(B64.dec(computer.key), obj, aad(purpose))).toString().toRequestBody(JSON)
    }

    suspend fun call(purpose: String, path: String, obj: JSONObject = JSONObject(), timeoutS: Long = 10): JSONObject {
        good?.let { ep ->
            try {
                return at(ep, purpose, path, obj, timeoutS)
            } catch (e: Refused) {
                throw e
            } catch (e: IOException) {
                good = null
            }
        }
        var last: IOException = Unreachable()
        for (ep in probe()) {
            try {
                val r = at(ep, purpose, path, obj, timeoutS)
                good = ep
                link.value = Link.Ready
                return r
            } catch (e: Refused) {
                // peut-être une autre machine à cette adresse : on essaie les
                // suivantes ; une vraie réponse de transfert est définitive
                last = e
                if (e.status !in setOf(403, 404, 409)) {
                    good = ep
                    throw e
                }
            } catch (e: IOException) {
                if (last !is Refused) last = e
            }
        }
        if (last !is Refused) {
            link.value = Link.Away
            throw Unreachable()
        }
        throw last
    }

    private suspend fun at(ep: Endpoint, purpose: String, path: String, obj: JSONObject, timeoutS: Long, retry: Boolean = true): JSONObject {
        val client = ep.route.client.newBuilder().callTimeout(timeoutS, TimeUnit.SECONDS).readTimeout(timeoutS, TimeUnit.SECONDS).build()
        val sentKey = computer.key
        var clock = 0L
        val (status, json) = client.newCall(request(ep, path).post(envelope(purpose, obj)).build()).await { r ->
            clock = r.headers.getDate("Date")?.time ?: 0L
            r.code to r.json()
        }
        if (status == 200) {
            val p = json.str("p") ?: throw IOException("réponse illisible")
            return runCatching { Aead.openJson(B64.dec(sentKey), p, aad("$purpose:res")) }.getOrElse { throw IOException("autre machine") }
        }
        val code = json.str("code") ?: json.str("error") ?: "internal"
        // horloge du téléphone fausse de plus de 2 minutes : l'ordinateur
        // refuse tout. On se cale sur la sienne, sans toucher au téléphone.
        if (retry && code == "authRefused" && clock > 0 && abs(clock - System.currentTimeMillis() - skew) > 60_000) {
            skew = clock - System.currentTimeMillis()
            return at(ep, purpose, path, obj, timeoutS, false)
        }
        throw Refused(code, status)
    }

    /** Toutes les adresses connues, sur tous les réseaux, en même temps : les
     *  premières qui acceptent une connexion sortent les premières. */
    private fun probe(): ReceiveChannel<Endpoint> {
        val c = computer
        val hosts = (c.hosts + app.nearby.hostsOf(c.instanceId)).distinct()
        val out = Channel<Endpoint>(Channel.UNLIMITED)
        app.scope.launch(Dispatchers.IO) {
            app.lan.routes().flatMap { r -> hosts.map { Endpoint(r, it) } }.map { ep -> launch { if (reachable(ep)) out.trySend(ep) } }.joinAll()
            out.close()
        }
        return out
    }

    private fun reachable(ep: Endpoint): Boolean = runCatching {
        val (h, p) = ep.host.substringBeforeLast(':') to ep.host.substringAfterLast(':').toInt()
        val ip = ep.route.network?.getByName(h) ?: java.net.InetAddress.getByName(h)
        ep.route.sockets.createSocket().use { it.connect(InetSocketAddress(ip, p), 2500) }
    }.isSuccess

    /**
     * Se présente à l'ordinateur et apprend son nom, ses adresses et ce qu'il
     * sait faire. Au tout premier hello, il donne une nouvelle clé : elle est
     * enregistrée AVANT d'être utilisée (sinon une coupure nous enfermerait
     * dehors), puis la requête suivante la confirme.
     */
    suspend fun hello(prev: JSONObject? = null): Computer {
        val obj = JSONObject().put("deviceLabel", deviceName()).put("platform", "android").put("hw", hardware())
        if (prev != null) obj.put("prev", prev)
        val before = computer
        val r = call("hello", "/api/phone/hello", obj, 8)
        if (r.str("instanceId") != before.instanceId) {
            good = null
            throw Refused("wrongPc", 409)
        }
        val next = before.copy(
            key = r.str("newKey")?.takeIf(Computer::validKey) ?: before.key,
            hosts = cleanHosts(listOfNotNull(good?.host) + r.optJSONArray("hosts").strings() + before.hosts),
            name = (r.str("desktopName") ?: before.name).take(60),
            platform = r.str("platform")?.takeIf { it in setOf("mac", "windows", "linux") } ?: "computer",
            features = r.optJSONArray("features").strings().toSet(),
            maxFileMB = r.optLong("maxFileMB", 8192),
            removed = false,
        )
        val saved = if (fresh != null && app.computers[id] == null) app.computers.put(next) else app.computers.update(id) { next }
        if (!saved && next.key != before.key) throw SaveFailed()
        link.value = Link.Ready
        return next
    }

    private fun deviceName(): String {
        val given = Settings.Global.getString(app.contentResolver, Settings.Global.DEVICE_NAME)
        return (given?.takeIf { it.isNotBlank() } ?: android.os.Build.MODEL ?: "Android").take(40)
    }

    /** Empreinte propre à cette app sur ce téléphone (Android en donne une
     *  différente à chaque app) : l'ordinateur ne l'affiche ainsi qu'une fois. */
    @SuppressLint("HardwareIds")
    private fun hardware(): String {
        val a = Settings.Secure.getString(app.contentResolver, Settings.Secure.ANDROID_ID).orEmpty()
        return "app-" + B64.enc(sha256("flitdrop-hw|$a".toByteArray())).take(32)
    }
}

class SaveFailed : IOException("save")

class Peers(private val app: App) {
    private val map = ConcurrentHashMap<String, Peer>()
    operator fun get(id: String): Peer = map.getOrPut(id) { Peer(app, id) }
    fun adopt(p: Peer) { map[p.id] = p }

    /** L'ordinateur ne connaît plus ce téléphone : on le montre, sans effacer. */
    fun noteRefusal(id: String, e: Throwable): Boolean {
        if (e !is Refused || e.code !in REMOVED) return false
        app.computers.update(id) { it.copy(removed = true) }
        return true
    }

    private companion object { val REMOVED = setOf("deviceUnknown", "authRefused", "pairingExpired") }
}
