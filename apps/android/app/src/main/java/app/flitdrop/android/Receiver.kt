package app.flitdrop.android

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.BatteryManager
import android.os.PowerManager
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.Response
import org.json.JSONArray
import org.json.JSONObject
import java.io.EOFException
import java.io.IOException
import java.security.GeneralSecurityException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit

/** Dernier texte copié sur un ordinateur, s'il partage son presse-papiers. */
data class PcClip(val computerId: String, val computer: String, val text: String)

/**
 * Réception. L'ordinateur n'appelle jamais le téléphone : c'est l'app qui
 * demande ce qui l'attend, toutes les quelques secondes quand elle est ouverte
 * (ou « prête à recevoir »), et jamais sinon.
 */
class Receiver(private val app: App) {
    private val file = SecureFile(app, "received")
    /** Éléments déjà reçus, par ordinateur : « ordinateur|élément ». */
    private val seen = LinkedHashSet<String>()
    private val state = MutableStateFlow<List<Work>>(emptyList())
    val works: StateFlow<List<Work>> = state.asStateFlow()
    private val running = MutableStateFlow(0)
    val active: StateFlow<Int> = running.asStateFlow()
    private val clip = MutableStateFlow<PcClip?>(null)
    val pcClip: StateFlow<PcClip?> = clip.asStateFlow()

    private val tags = ConcurrentHashMap<String, String>()
    private val jobs = ConcurrentHashMap<String, Job>()
    // les morceaux font 4 Mio, taille choisie par l'ordinateur : on en ouvre
    // autant à la fois que la mémoire le permet
    private val frames = (bufferBudget / Aead.footprint(FRAME)).toInt()
    private val inFlight = (frames / 2).coerceIn(1, 3)
    private val together = Semaphore(if (frames >= 2) 2 else 1)
    /** Essais ratés, pour espacer les suivants. */
    private val failures = ConcurrentHashMap<String, Pair<Int, Long>>()

    /** Service « prêt à recevoir » en marche, et téléphone en veille ou non. */
    val serviceOn = MutableStateFlow(false)
    private val awake = MutableStateFlow(true)

    init {
        runCatching {
            val o = JSONObject(file.read() ?: "{}")
            seen += o.optJSONArray("seen").strings()
        }
    }

    fun start() {
        val pm = app.getSystemService(PowerManager::class.java)
        val bm = app.getSystemService(BatteryManager::class.java)
        val watch = object : BroadcastReceiver() {
            override fun onReceive(c: Context?, i: Intent?) { awake.value = pm.isInteractive || bm.isCharging }
        }
        app.registerReceiver(watch, IntentFilter().apply {
            addAction(Intent.ACTION_SCREEN_ON); addAction(Intent.ACTION_SCREEN_OFF); addAction(Intent.ACTION_POWER_CONNECTED); addAction(Intent.ACTION_POWER_DISCONNECTED)
        })
        app.scope.launch {
            combine(app.visible, serviceOn, app.computers.all.map { l -> l.filter { !it.removed }.map { it.id } }.distinctUntilChanged()) { v, s, ids -> Triple(v, s, ids) }
                .distinctUntilChanged().collectLatest { (visible, service, ids) ->
                    if ((!visible && !service) || ids.isEmpty()) return@collectLatest
                    coroutineScope { ids.forEach { launch { listen(it, visible) } } }
                }
        }
    }

    private suspend fun listen(id: String, visible: Boolean) = coroutineScope {
        val peer = app.peers[id]
        var wait = 2000L
        if (visible) runCatching { peer.hello() }.onFailure { rethrow(it); app.peers.noteRefusal(id, it) }
        while (isActive) {
            val gen = app.lan.changes.value
            val ok = app.lan.allowed() && try {
                poll(peer, visible)
                true
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (app.peers.noteRefusal(id, e)) return@coroutineScope
                app.nearby.look()
                false
            }
            wait = if (ok) (if (visible) 3000 else 5000) else minOf(wait * 3 / 2, if (visible) 6000 else 30_000)
            withTimeoutOrNull(wait) { app.lan.changes.first { it != gen } }
            // écran éteint et sur batterie : on laisse le téléphone dormir ; ce
            // qui attend arrive dès qu'on le reprend en main
            if (!visible) withTimeoutOrNull(15 * 60_000) { awake.first { it } }
        }
    }

    private fun rethrow(e: Throwable) { if (e is CancellationException) throw e }

    private suspend fun poll(peer: Peer, visible: Boolean) {
        val r = peer.call("outbox", "/api/phone/outbox", JSONObject().apply { tags[peer.id]?.let { put("since", it) } }, 8)
        peer.link.value = Link.Ready
        if (!r.optBoolean("unchanged")) {
            last[peer.id] = r.optJSONArray("items") ?: JSONArray()
            r.str("v")?.let { tags[peer.id] = it }
        }
        last[peer.id]?.let { take(peer, it) }
        if (visible) runCatching { readClip(peer) }.onFailure(::rethrow)
    }

    private val last = ConcurrentHashMap<String, JSONArray>()
    private val clipTags = ConcurrentHashMap<String, String>()

    private suspend fun readClip(peer: Peer) {
        val r = peer.call("cliphistory", "/api/phone/cliphistory", JSONObject().apply { clipTags[peer.id]?.let { put("since", it) } }, 8)
        if (r.optBoolean("unchanged")) return
        r.str("v")?.let { clipTags[peer.id] = it }
        val items = r.optJSONArray("items") ?: JSONArray()
        // seulement ce qui a été copié sur l'ordinateur lui-même
        val text = (0 until items.length()).mapNotNull { items.optJSONObject(it) }.firstOrNull()?.takeIf { it.optString("kind") == "text" && it.optString("source") == "pc" }?.str("text")
        if (text != null) clip.value = PcClip(peer.id, peer.computer.label, text) else clip.update { c -> c?.takeIf { it.computerId != peer.id } }
    }

    private suspend fun take(peer: Peer, items: JSONArray) {
        // du plus ancien au plus récent
        for (o in (0 until items.length()).mapNotNull { items.optJSONObject(it) }.sortedBy { it.optString("createdAt") }) {
            val id = o.str("id") ?: continue
            val key = "${peer.id}|$id"
            if (key in seen || jobs[key]?.isActive == true) continue
val fail = failures[key]
            if (fail != null && (fail.first >= 6 || System.currentTimeMillis() - fail.second < 3000L * (1 shl fail.first))) continue
            if (o.optString("kind") == "text") {
                val text = o.str("text") ?: continue
                remember(key)
                val w = Work(key, true, peer.id, peer.computer.label, text.trim().take(80), Kind.ofText(text), 1, 1, phase = Phase.Done, text = text)
                show(w)
                app.notifs.received(w)
            } else {
                running.update { it + 1 }
                if (running.value == 1) ReceiveService.start(app)
                jobs[key] = app.scope.launch {
                    try {
                        together.withPermit { download(peer, o, key) }
                    } finally {
                        jobs.remove(key)
                        running.update { it - 1 }
                    }
                }
            }
        }
    }

    fun cancel(id: String) {
        jobs[id]?.cancel()
        remember(id)
        state.update { l -> l.filter { it.id != id } }
    }

    fun cancelAll() = jobs.keys.toList().forEach(::cancel)

    fun retry(id: String) {
        failures.remove(id)
        state.update { l -> l.filter { it.id != id } }
    }

    fun clear() = state.update { l -> l.filter { it.live } }

    private fun show(w: Work) = state.update { l -> if (l.any { it.id == w.id }) l.map { if (it.id == w.id) w.copy(at = it.at) else it } else (listOf(w) + l).take(30) }

    private fun remember(key: String) {
        val text = synchronized(seen) {
            seen += key
            while (seen.size > 1000) seen.remove(seen.first())
            JSONObject().put("seen", JSONArray(seen.toList())).toString()
        }
        app.scope.launch(Dispatchers.IO) { file.write(text) }
    }

    private suspend fun download(peer: Peer, o: JSONObject, key: String) {
        val id = o.getString("id")
        val name = o.str("name") ?: "Flitdrop"
        val size = o.optLong("size")
        var w = Work(key, true, peer.id, peer.computer.label, name, Kind.of(name, o.str("mime")), 1, total = size)
        show(w)
        var out: Incoming? = null
        try {
            var at = 0L
            var frame = 0
            var lastProgress = System.currentTimeMillis()
            var from = 0L
            val meter = app.scope.launch {
                var before = 0L
                var rate = 0.0
                while (isActive) {
                    delay(300)
                    val v = maxOf(0L, from - before) / 0.3
                    rate = if (rate == 0.0) v else rate * 0.85 + v * 0.15
                    before = from
                    w = w.copy(bytes = from, rate = rate)
                    show(w)
                }
            }
            try {
                while (true) {
                    val dst = out ?: withContext(Dispatchers.IO) { Incoming.create(app, name, o.str("mime")) }.also { out = it }
                    val resumable = "dlresume" in peer.computer.features && o.str("tag") != null
                    if (!resumable) { at = 0; frame = 0 }
                    try {
                        val req = JSONObject().put("itemId", id)
                        if (resumable) req.put("tag", o.str("tag")).put("from", frame)
                        pull(peer, id, req, frame, at, dst) { f, pos -> frame = f; at = pos; from = pos; lastProgress = System.currentTimeMillis() }
                        if (size > 0 && at != size) throw IOException("incomplet")
                        break
                    } catch (e: Refused) {
                        // le fichier a changé sur l'ordinateur : repris de zéro à la prochaine demande
                        if (e.code != "fileChanged") throw e
                        out?.discard(); out = null
                        tags.remove(peer.id)
                        failures[key] = 1 to System.currentTimeMillis()
                        state.update { l -> l.filter { it.id != key } }
                        return
                    } catch (e: IOException) {
                        if (full(e)) throw e
                        if (System.currentTimeMillis() - lastProgress > 10 * 60_000) throw e
                        peer.lost()
                        w = w.copy(phase = Phase.Waiting)
                        reach(peer)
                        w = w.copy(phase = Phase.Running)
                    }
                }
            } finally {
                meter.cancel()
            }
            val uri = withContext(Dispatchers.IO) { out!!.commit() }
            out = null
            remember(key)
            failures.remove(key)
            w = w.copy(phase = Phase.Done, done = 1, bytes = size, uri = uri.toString(), mime = app.contentResolver.getType(uri) ?: o.str("mime"))
            show(w)
            app.notifs.received(w)
            runCatching { peer.call("report", "/api/phone/report", JSONObject().put("event", "transfer_ok").put("direction", "pc_to_phone").put("itemId", id)) }
        } catch (e: Exception) {
            out?.discard()
            rethrow(e)
            val n = (failures[key]?.first ?: 0) + 1
            failures[key] = n to System.currentTimeMillis()
            if (e is Refused && e.code in setOf("itemNotFound", "fileGone")) remember(key)
            show(w.copy(phase = Phase.Failed, error = messageOf(e), rate = 0.0))
        }
    }

    private suspend fun reach(peer: Peer) {
        var wait = 1000L
        val until = System.currentTimeMillis() + 10 * 60_000
        while (true) {
            val gen = app.lan.changes.value
            try {
                peer.hello()
                return
            } catch (e: Refused) {
                throw e
            } catch (e: IOException) {
                if (System.currentTimeMillis() > until) throw e
            }
            app.nearby.look()
            withTimeoutOrNull(wait) { app.lan.changes.first { it != gen } }
            wait = minOf(wait * 3 / 2, 10_000)
        }
    }

    private class Frame(val index: Int, val at: Long, val buf: ByteArray, val len: Int)

    /**
     * Lit les trames scellées (longueur sur 4 octets, puis nonce, chiffré, tag),
     * les déchiffre à plusieurs et les écrit à leur place. Une trame déplacée ou
     * modifiée est refusée : son numéro fait partie de ce qui est authentifié.
     */
    private suspend fun pull(peer: Peer, id: String, req: JSONObject, first: Int, start: Long, out: Incoming, progress: (Int, Long) -> Unit) = coroutineScope {
        val ep = peer.endpoint()
        val key = B64.dec(peer.computer.key)
        val call = ep.route.client.newBuilder().readTimeout(40, TimeUnit.SECONDS).build()
            .newCall(peer.request(ep, "/api/phone/outbox/$id/download").post(peer.envelope("download", req)).build())
        // annuler coupe la connexion, même au milieu d'une lecture bloquante
        val cutter = launch { try { awaitCancellation() } finally { call.cancel() } }
        try {
            withContext(Dispatchers.IO) {
                call.execute().use { r ->
                    if (r.code != 200) throw refusal(r)
                    val src = r.body.source()
                    val pool = Channel<ByteArray>(Channel.UNLIMITED)
                    val plains = Channel<ByteArray>(Channel.UNLIMITED)
                    repeat(inFlight) { pool.trySend(ByteArray(0)); plains.trySend(ByteArray(0)) }
                    val opening = ArrayDeque<Pair<Frame, kotlinx.coroutines.Deferred<Int>>>()
                    suspend fun settle() {
                        val (f, job) = opening.removeFirst()
                        val n = job.await()
                        pool.trySend(f.buf)
                        progress(f.index + 1, f.at + n)
                    }
                    var index = first
                    var at = start
                    while (!src.exhausted()) {
                        val len = src.readInt()
                        if (len < Aead.OVERHEAD || len > FRAME + Aead.OVERHEAD) throw IOException("trame")
                        while (opening.size >= inFlight) settle()
                        var buf = pool.receive()
                        if (buf.size < len) buf = ByteArray(len)
                        src.readFully(buf, len)
                        val f = Frame(index++, at, buf, len)
                        at += len - Aead.OVERHEAD
                        opening += f to async(Dispatchers.Default) {
                            var plain = plains.receive()
                            val n = f.len - Aead.OVERHEAD
                            if (plain.size < n) plain = ByteArray(n)
                            try {
                                Aead.open(key, f.buf, f.len, peer.aad("dl", "$id|${f.index}").toByteArray(), plain)
                            } catch (e: GeneralSecurityException) {
                                throw IOException("trame refusée", e)
                            }
                            withContext(Dispatchers.IO) { out.write(plain, n, f.at) }
                            plains.trySend(plain)
                            n
                        }
                    }
                    while (opening.isNotEmpty()) settle()
                }
            }
        } catch (e: EOFException) {
            throw IOException(e)
        } finally {
            cutter.cancel()
        }
    }

    private fun okio.BufferedSource.readFully(b: ByteArray, len: Int) {
        var o = 0
        while (o < len) {
            val n = read(b, o, len - o)
            if (n < 0) throw EOFException()
            o += n
        }
    }

    private fun refusal(r: Response) = Refused(r.json().str("code") ?: "internal", r.code)

    private companion object {
        const val FRAME = 4 * 1024 * 1024
    }
}
