package app.flitdrop.android

import android.net.Uri
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody
import okio.BufferedSink
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ConcurrentLinkedQueue

enum class Phase { Running, Waiting, Paused, Limit, Failed, Done, Cancelled }

/** Ce qu'on montre d'un envoi ou d'une réception. */
data class Work(
    val id: String, val incoming: Boolean, val computerId: String, val computer: String, val title: String, val kind: Kind,
    val count: Int, val done: Int = 0, val bytes: Long = 0, val total: Long = 0, val rate: Double = 0.0,
    val phase: Phase = Phase.Running, val error: String? = null, val failed: Int = 0,
    val uri: String? = null, val mime: String? = null, val text: String? = null, val at: Long = System.currentTimeMillis(),
) {
    val fraction get() = if (total > 0) (bytes.toDouble() / total).coerceIn(0.0, 1.0).toFloat() else 0f
    val secondsLeft get() = if (rate > 1 && total > bytes) ((total - bytes) / rate).toLong() else -1L
    val live get() = phase == Phase.Running || phase == Phase.Waiting
}

enum class Kind(val icon: Int) {
    Photo(R.drawable.f_photo), Video(R.drawable.f_video), Audio(R.drawable.f_audio), Pdf(R.drawable.f_pdf), Doc(R.drawable.f_doc), Sheet(R.drawable.f_sheet),
    Zip(R.drawable.f_zip), App(R.drawable.f_app), Text(R.drawable.f_text), Link(R.drawable.f_link), File(R.drawable.f_file);

    companion object {
        fun of(name: String, mime: String?): Kind {
            val m = mime.orEmpty()
            val ext = name.substringAfterLast('.', "").lowercase()
            return when {
                m.startsWith("image/") -> Photo
                m.startsWith("video/") -> Video
                m.startsWith("audio/") -> Audio
                ext == "pdf" || m.endsWith("/pdf") -> Pdf
                ext in setOf("zip", "rar", "7z", "gz", "tar") -> Zip
                ext in setOf("xls", "xlsx", "csv", "ods", "numbers") -> Sheet
                ext in setOf("doc", "docx", "odt", "txt", "md", "rtf", "pages", "ppt", "pptx") -> Doc
                ext in setOf("exe", "msi", "dmg", "apk", "pkg", "deb") -> App
                ext in setOf("jpg", "jpeg", "png", "heic", "webp", "gif") -> Photo
                ext in setOf("mp4", "mov", "mkv") -> Video
                else -> File
            }
        }

        fun ofText(t: String) = if (Regex("https?://\\S+").matches(t.trim())) Link else Text
    }
}

private class Item(
    val uri: String? = null, var path: String? = null, val text: String? = null,
    /** Étiquette stable du fichier : l'ordinateur reprend un envoi coupé grâce à elle. */
    val resume: String = randomToken(18),
    var name: String = "", var mime: String = "", var modified: Long = 0, var size: Long = -1,
    var transferId: String? = null, var state: String = WAIT, var error: String? = null,
) {
    fun toJson(): JSONObject = JSONObject().put("uri", uri).put("path", path).put("text", text).put("resume", resume).put("name", name)
        .put("mime", mime).put("modified", modified).put("size", size).put("tid", transferId).put("state", state).put("error", error)

    companion object {
        const val WAIT = "wait"
        const val DONE = "done"
        const val FAIL = "fail"
        fun of(o: JSONObject) = Item(
            o.str("uri"), o.str("path"), o.str("text"), o.getString("resume"), o.optString("name"), o.optString("mime"), o.optLong("modified"),
            o.optLong("size", -1), o.str("tid"), o.optString("state", WAIT), o.str("error"),
        )
    }
}

private class Batch(val id: String, val computerId: String, val items: List<Item>, var phase: Phase = Phase.Waiting) {
    /** octets partis, par morceau en route */
    val moving = ConcurrentHashMap<String, Long>()
    val acked = ConcurrentHashMap<String, Long>()
    @Volatile var lastProgress = System.currentTimeMillis()
    val reconnect = Mutex()
    val left get() = items.any { it.state == Item.WAIT }
}

private class LimitReached : IOException()
private class Stalled : IOException()

private class Sealed(private val buf: ByteArray, private val len: Int, private val moved: (Long) -> Unit) : RequestBody() {
    override fun contentType() = "application/octet-stream".toMediaType()
    override fun contentLength() = len.toLong()
    override fun writeTo(sink: BufferedSink) {
        var o = 0
        while (o < len) {
            val n = minOf(64 * 1024, len - o)
            sink.write(buf, o, n)
            o += n
            moved(o.toLong())
        }
    }
}

/**
 * Envois vers les ordinateurs. Chaque partage est un lot, gardé sur le disque
 * jusqu'à son arrivée : une coupure, un écran éteint ou une app tuée par le
 * système le reprennent là où il en était.
 */
class Sender(private val app: App) {
    private val file = SecureFile(app, "queue")
    private val batches = LinkedHashMap<String, Batch>()
    private val jobs = ConcurrentHashMap<String, Job>()
    private val state = MutableStateFlow<List<Work>>(emptyList())
    val works: StateFlow<List<Work>> = state.asStateFlow()
    private val running = MutableStateFlow(0)

    /** Lots en route : le service reste en vie tant qu'il y en a. */
    val active: StateFlow<Int> = running.asStateFlow()

    /** Quatre morceaux à la fois, aussi grands que la mémoire du téléphone le permet. */
    private val lanes = 4
    private val chunkSize = listOf(4, 2, 1).map { it * 1024 * 1024 }.let { l -> l.firstOrNull { Aead.footprint(it) * lanes <= bufferBudget } ?: l.last() }
    private val filesAtOnce = Semaphore(3)

    /** Tampons réutilisés (clair, scellé) : même mémoire pour une photo ou pour 50 Go. */
    private val lane = Semaphore(lanes)
    private val buffers = ConcurrentLinkedQueue<Pair<ByteArray, ByteArray>>()

    init {
        runCatching {
            val a = JSONArray(file.read() ?: "[]")
            for (i in 0 until a.length()) {
                val o = a.getJSONObject(i)
                val items = o.getJSONArray("items").let { l -> (0 until l.length()).map { Item.of(l.getJSONObject(it)) } }
                val b = Batch(o.getString("id"), o.getString("computer"), items, if (o.optString("phase") == Phase.Limit.name) Phase.Limit else Phase.Paused)
                if (b.left && app.computers[b.computerId] != null) batches[b.id] = b else forget(b)
            }
        }
        batches.values.forEach { publish(it) }
        File(app.cacheDir, "out").deleteRecursively()
    }

    /** Nouveau lot. L'appelant démarre ensuite SendService avec son identifiant. */
    fun add(computerId: String, uris: List<Uri>, text: String?): String {
        val items = uris.distinct().filter { Source.acceptable(app, it) }.map { Item(uri = it.toString()) }.ifEmpty { listOfNotNull(text?.let { Item(text = it) }) }
        val b = Batch(randomToken(), computerId, items)
        synchronized(batches) { batches[b.id] = b }
        publish(b)
        app.scope.launch(Dispatchers.IO) { save() }
        return b.id
    }

    @Synchronized
    fun run(id: String) {
        val b = synchronized(batches) { batches[id] } ?: return
        if (jobs[id]?.isActive == true || !b.left) return
        b.phase = Phase.Waiting
        b.lastProgress = System.currentTimeMillis()
        running.update { it + 1 }
        jobs[id] = app.scope.launch {
            try {
                work(b)
            } finally {
                jobs.remove(id)
                running.update { it - 1 }
            }
        }
    }

    fun cancel(id: String) {
        val b = synchronized(batches) { batches[id] } ?: return
        b.phase = Phase.Cancelled
        jobs[id]?.cancel()
        publish(b)
        drop(b)
    }

    fun cancelAll() = synchronized(batches) { batches.keys.toList() }.forEach { if (jobs.containsKey(it)) cancel(it) }

    /** Réessayer un lot en pause ou en échec, à la demande. */
    fun retry(id: String) {
        val b = synchronized(batches) { batches[id] } ?: return
        b.items.filter { it.state == Item.FAIL }.forEach { it.state = Item.WAIT; it.error = null; it.transferId = null }
        SendService.start(app, id, emptyList())
    }

    /** Retirer de la liste ce qui n'est plus en route. */
    fun clear() {
        synchronized(batches) { batches.values.filter { it.id !in jobs.keys } }.forEach(::drop)
        state.update { l -> l.filter { it.live } }
    }

    /** L'app revient à l'écran : ce qui attendait repart tout seul. */
    fun onAppOpened() {
        app.scope.launch {
            val ids = synchronized(batches) { batches.values.filter { it.left && (it.phase == Phase.Limit || it.phase == Phase.Paused) }.map { it.id } }
            if (ids.isNotEmpty() && app.visible.value) ids.forEach { SendService.start(app, it, emptyList()) }
        }
    }

    private suspend fun work(b: Batch) = coroutineScope {
        val meter = launch {
            var at = System.currentTimeMillis()
            var before = -1L
            var rate = 0.0
            while (isActive) {
                val now = System.currentTimeMillis()
                val bytes = moved(b)
                if (before >= 0 && now > at) {
                    val v = maxOf(0L, bytes - before) * 1000.0 / (now - at)
                    rate = if (rate == 0.0) v else rate * 0.85 + v * 0.15
                }
                before = bytes
                at = now
                publish(b, rate)
                delay(300)
            }
        }
        var error: Throwable? = null
        try {
            launch(Dispatchers.IO) { b.items.forEach { describe(it) } }
            connect(b)
            coroutineScope {
                for (item in b.items) {
                    if (item.state != Item.WAIT) continue
                    filesAtOnce.acquire()
                    launch(Dispatchers.IO) {
                        try {
                            one(b, item)
                        } finally {
                            filesAtOnce.release()
                        }
                    }
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            error = e
        } finally {
            meter.cancel()
        }
        b.moving.clear()
        b.phase = when {
            error is LimitReached -> Phase.Limit
            error is Stalled -> Phase.Paused
            error != null || b.items.any { it.state == Item.FAIL } -> Phase.Failed
            else -> Phase.Done
        }
        if (error is Refused) {
            app.peers.noteRefusal(b.computerId, error)
            b.items.filter { it.state == Item.WAIT }.forEach { fail(it, messageOf(error)) }
        }
        if (b.phase == Phase.Limit || b.phase == Phase.Paused) keep(b)
        publish(b)
        if (b.phase == Phase.Done) drop(b) else save()
        app.notifs.sent(works.value.first { it.id == b.id })
    }

    private suspend fun one(b: Batch, item: Item) {
        try {
            if (item.text != null) {
                persist(b) { app.peers[b.computerId].call("text", "/api/phone/text", JSONObject().put("text", item.text).put("mode", "clip"), 20) }
            } else {
                describe(item)
                Source.open(app, item.uri, item.path).use { sendFile(b, item, it) }
            }
            item.state = Item.DONE
            item.path?.let { File(it).delete() }
            b.lastProgress = System.currentTimeMillis()
        } catch (e: ReadFailed) {
            fail(item, e.code)
        } catch (e: Refused) {
            // ce fichier-là est refusé ; les autres continuent, sauf si c'est
            // le téléphone lui-même qui n'est plus accepté
            if (e.status == 402) throw LimitReached()
            if (e.code in setOf("deviceUnknown", "authRefused", "pairingExpired", "wrongPc")) throw e
            fail(item, messageOf(e))
        }
        b.acked.keys.removeAll { it.startsWith(item.resume) }
        save()
    }

    /** Nom, type et date du fichier, demandés une fois à l'app qui le partage. */
    private fun describe(item: Item) {
        if (item.uri == null || item.name.isNotEmpty()) return
        val m = Source.meta(app, Uri.parse(item.uri))
        item.mime = m.mime
        item.modified = m.modified
        item.name = m.name
    }

    private fun fail(item: Item, error: String) {
        item.state = Item.FAIL
        item.error = error
    }

    private suspend fun sendFile(b: Batch, item: Item, src: Source) {
        val peer = app.peers[b.computerId]
        item.size = src.size
        if (src.size > peer.computer.maxFileMB * 1024 * 1024) throw Refused("tooBig", 413)
        val chunks = ((src.size + chunkSize - 1) / chunkSize).toInt()
        var soft = 0
        while (true) {
            val before = moved(b)
            try {
                val have = begin(b, item, src, chunks)
                have.forEach { b.acked["${item.resume}|$it"] = lenOf(it, src.size).toLong() }
                chunks(b, item, src, (0 until chunks).filter { it !in have })
                peer.call("finish", "/api/phone/transfer/${item.transferId}/finish", JSONObject().put("transferId", item.transferId), 120)
                return
            } catch (e: Refused) {
                val moved = moved(b) > before
                when {
                    // l'ordinateur a oublié ce transfert (redémarré, trop attendu) :
                    // nouveau début, avec la même étiquette
                    e.status == 404 -> { item.transferId = null; b.acked.keys.removeAll { it.startsWith(item.resume) } }
                    e.status == 429 -> delay(3000)
                    e.fromChunk || e.status >= 500 && e.code == "internal" -> delay(500)
                    else -> throw e
                }
                soft = if (moved) 0 else soft + 1
                if (e.status != 429 && soft > 4) throw e
                if (e.status != 429) peer.lost()
            } catch (e: ReadFailed) {
                throw e
            } catch (e: IOException) {
                peer.lost()
            }
            connect(b)
        }
    }

    /** Ouvre le transfert, ou le reprend ; rend les morceaux déjà arrivés. */
    private suspend fun begin(b: Batch, item: Item, src: Source, chunks: Int): Set<Int> {
        val peer = app.peers[b.computerId]
        val resumable = "resume" in peer.computer.features
        val known = item.transferId
        if (known != null && !resumable) {
            val ep = peer.endpoint()
            val (status, json) = ep.route.client.newCall(peer.request(ep, "/api/phone/transfer/$known/status").build()).await { it.code to it.json() }
            if (status == 200) return json.optJSONArray("have").ints()
            if (status != 404) throw Refused(json.str("code") ?: "internal", status).apply { fromChunk = true }
            b.acked.keys.removeAll { it.startsWith(item.resume) }
        }
        val meta = JSONObject().put("name", item.name).put("size", src.size).put("mime", item.mime).put("chunkSize", chunkSize).put("chunks", chunks)
        if (item.modified > 0) meta.put("lastModified", item.modified)
        if (resumable) meta.put("resume", item.resume)
        // l'ordinateur peut demander son accord à la personne (60 s)
        val r = peer.call("init", "/api/phone/transfer/init", JSONObject().put("meta", meta), 75)
        val id = r.str("transferId") ?: throw Refused("internal", 400)
        if (id != item.transferId) {
            item.transferId = id
            b.acked.keys.removeAll { it.startsWith(item.resume) }
            save()
        }
        return r.optJSONArray("have").ints()
    }

    private suspend fun chunks(b: Batch, item: Item, src: Source, missing: List<Int>) = coroutineScope {
        val todo = Channel<Int>(Channel.UNLIMITED).apply { missing.forEach { trySend(it) }; close() }
        val peer = app.peers[b.computerId]
        val key = B64.dec(peer.computer.key)
        repeat(minOf(lanes, missing.size)) {
            launch(Dispatchers.IO) {
                for (n in todo) lane.withPermit {
                    val tag = "${item.resume}|$n"
                    val buf = buffers.poll() ?: (ByteArray(chunkSize) to ByteArray(chunkSize + Aead.OVERHEAD))
                    try {
                        val len = lenOf(n, src.size)
                        src.read(buf.first, n.toLong() * chunkSize, len)
                        val sealed = Aead.seal(key, buf.first, len, peer.aad("chunk", "${item.transferId}|$n").toByteArray(), buf.second)
                        val ep = peer.endpoint()
                        val body = Sealed(buf.second, sealed) { b.moving[tag] = minOf(it, len.toLong()) }
                        val req = peer.request(ep, "/api/phone/transfer/${item.transferId}/chunk/$n").post(body).build()
                        val (status, json) = ep.route.client.newCall(req).await { it.code to it.json() }
                        if (status != 200) throw Refused(json.str("code") ?: "internal", status).apply { fromChunk = true }
                        b.acked[tag] = len.toLong()
                        b.lastProgress = System.currentTimeMillis()
                    } finally {
                        b.moving.remove(tag)
                        buffers.offer(buf)
                    }
                }
            }
        }
    }

    private fun lenOf(n: Int, size: Long) = minOf(chunkSize.toLong(), size - n.toLong() * chunkSize).toInt()

    /** Petite requête répétée jusqu'à une vraie réponse. */
    private suspend fun persist(b: Batch, call: suspend () -> Unit) {
        while (true) {
            try {
                return call()
            } catch (e: Refused) {
                if (e.status != 429) throw e
                delay(3000)
            } catch (e: IOException) {
                connect(b)
            }
        }
    }

    /**
     * Attend que l'ordinateur réponde. Un changement de réseau réessaie tout de
     * suite ; sinon de plus en plus rarement. Abandonne (en pause, rien n'est
     * perdu) après 30 minutes sans rien qui passe.
     */
    private suspend fun connect(b: Batch) = b.reconnect.withLock {
        val peer = app.peers[b.computerId]
        // un autre fichier du même lot vient de retrouver l'ordinateur
        if (runCatching { peer.endpoint() }.isSuccess && b.phase == Phase.Running) return@withLock
        var wait = 1000L
        while (true) {
            val gen = app.lan.changes.value
            try {
                peer.hello()
                b.phase = Phase.Running
                return@withLock
            } catch (e: Refused) {
                if (e.status != 429 && e.status < 500) throw e
            } catch (e: IOException) {
                // injoignable : on attend
            }
            b.phase = Phase.Waiting
            if (System.currentTimeMillis() - b.lastProgress > GIVE_UP) throw Stalled()
            app.nearby.look()
            withTimeoutOrNull(wait) { app.lan.changes.first { it != gen } }
            wait = minOf(wait * 3 / 2, 10_000)
        }
    }

    /**
     * L'accès à un fichier partagé finit avec le service : ce qui doit attendre
     * (limite du jour, ordinateur éteint) est copié dans l'app, s'il y a la place.
     */
    private fun keep(b: Batch) {
        val dir = File(app.filesDir, "kept/${b.id}").apply { mkdirs() }
        for ((i, item) in b.items.withIndex()) {
            if (item.state != Item.WAIT || item.uri == null || item.path != null) continue
            runCatching {
                describe(item)
                val size = Source.open(app, item.uri, null).use { it.size }
                if (size > dir.usableSpace / 2) return@runCatching
                val to = File(dir, "$i")
                Source.copyTo(app, Uri.parse(item.uri), to)
                item.path = to.path
            }
        }
    }

    private fun drop(b: Batch) {
        synchronized(batches) { batches.remove(b.id) }
        forget(b)
        app.scope.launch(Dispatchers.IO) { save() }
    }

    private fun forget(b: Batch) { File(app.filesDir, "kept/${b.id}").deleteRecursively() }

    private fun save() {
        val a = JSONArray()
        synchronized(batches) {
            for (b in batches.values) a.put(JSONObject().put("id", b.id).put("computer", b.computerId).put("phase", b.phase.name).put("items", JSONArray(b.items.map { it.toJson() })))
        }
        file.write(a.toString())
    }

    private fun moved(b: Batch): Long =
        b.items.sumOf { if (it.state == Item.DONE) maxOf(0, it.size) else 0L } + b.acked.values.sum() + b.moving.values.sum()

    private fun publish(b: Batch, rate: Double = 0.0) {
        val items = b.items
        val kinds = items.filter { it.uri != null }.map { if (it.mime.isEmpty()) Kind.File else Kind.of(it.name, it.mime) }
        val text = items.firstOrNull { it.text != null }?.text
        val known = items.filter { it.size >= 0 }
        // tailles pas encore lues : estimées par la moyenne des autres
        val total = if (known.isEmpty()) 0 else known.sumOf { it.size } + (items.size - known.size) * (known.sumOf { it.size } / known.size)
        val w = Work(
            id = b.id, incoming = false, computerId = b.computerId, computer = app.computers[b.computerId]?.label.orEmpty(),
            title = text?.trim()?.take(80) ?: if (items.size == 1) items[0].name.ifEmpty { app.words.resources.getQuantityString(R.plurals.n_files, 1, 1) } else countOf(app, kinds),
            kind = if (text != null) Kind.ofText(text) else kinds.groupingBy { it }.eachCount().maxByOrNull { it.value }?.key ?: Kind.File,
            count = items.size, done = items.count { it.state == Item.DONE }, failed = items.count { it.state == Item.FAIL },
            bytes = moved(b), total = total, rate = rate, phase = b.phase, error = items.firstNotNullOfOrNull { it.error },
        )
        state.update { l -> if (l.any { it.id == w.id }) l.map { if (it.id == w.id) w.copy(at = it.at) else it } else (listOf(w) + l).take(20) }
    }

    private companion object { const val GIVE_UP = 30 * 60_000L }
}

/** « 12 photos », « 3 fichiers ». */
fun countOf(app: App, kinds: List<Kind>): String {
    val id = when {
        kinds.all { it == Kind.Photo } -> R.plurals.n_photos
        kinds.all { it == Kind.Video } -> R.plurals.n_videos
        else -> R.plurals.n_files
    }
    return app.words.resources.getQuantityString(id, kinds.size, kinds.size)
}

fun JSONArray?.ints(): Set<Int> = if (this == null) emptySet() else (0 until length()).map { optInt(it, -1) }.toSet()

/** Nom de la phrase (strings.xml) qui explique un refus. */
fun messageOf(e: Throwable): String = when (e) {
    is ReadFailed -> e.code
    is SaveFailed -> "e_save"
    is Refused -> when (e.code) {
        "pairCodeWrong", "pairingExpired" -> "e_code"
        "tooManyTries", "rateLimited" -> "e_tries"
        "peerOld" -> "e_old"
        "refused" -> "e_refused"
        "tooBig" -> "e_too_big"
        "diskFull" -> "e_disk"
        "diskDenied", "diskWrite" -> "e_disk_denied"
        "deviceLimit" -> "e_device_limit"
        "deviceUnknown", "authRefused", "wrongPc" -> "removed"
        "itemNotFound", "fileGone", "notAFile" -> "e_gone"
        else -> "e_generic"
    }
    is Unreachable -> "e_unreachable"
    else -> if (full(e)) "e_phone_full" else "e_generic"
}
