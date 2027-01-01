package app.flitdrop.android

import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit

/** Relier un ordinateur : par son QR code, ou par son code à 6 chiffres. */
class Linker(private val app: App) {

    /** Code à 6 chiffres : l'ordinateur remet la liaison, chiffrée par l'échange X25519. */
    suspend fun byCode(hosts: List<String>, code: String): Computer {
        val keys = CodePair.Keys()
        val body = JSONObject().put("code", code).put("pub", keys.public).toString()
        var last: IOException = Unreachable()
        for (host in cleanHosts(hosts)) for (route in app.lan.routes()) {
            val client = route.client.newBuilder().callTimeout(8, TimeUnit.SECONDS).build()
            val req = Request.Builder().url("http://$host/api/pair/code").post(body.toRequestBody("application/json".toMediaType())).build()
            val (status, json) = try {
                client.newCall(req).await { it.code to it.json() }
            } catch (e: IOException) {
                continue
            }
            when {
                status == 404 && json.str("code") == "pairCodeWrong" -> throw Refused("pairCodeWrong", 404)
                status == 404 -> throw Refused("peerOld", 404)
                status == 429 -> throw Refused("tooManyTries", 429)
                status != 200 -> { last = Refused(json.str("code") ?: "internal", status); continue }
            }
            val got = runCatching {
                Aead.openJson(CodePair.key(keys, json.getString("pub"), code), json.getString("p"), CodePair.AAD)
            }.getOrNull() ?: continue
            val (id, key, inst) = listOf("id", "keyB64", "instanceId").map { got.optString(it) }
            if (Computer.valid(id, key, inst)) return finish(Computer(id, key, inst, listOf(host)))
        }
        throw last
    }

    /** Premier contact chiffré, puis une seconde requête qui confirme la nouvelle clé. */
    suspend fun finish(c: Computer): Computer {
        val peer = Peer(app, c.id, c)
        // déjà relié : la preuve, chiffrée par l'ancienne clé, que c'est le même
        // téléphone. L'ordinateur remplace l'ancienne liaison au lieu d'en montrer deux.
        val prev = app.computers.all.value.firstOrNull { it.instanceId == c.instanceId && it.id != c.id }?.let { old ->
            val o = JSONObject().put("id", c.id).put("ts", System.currentTimeMillis()).put("jti", randomToken())
            JSONObject().put("id", old.id).put("proof", Aead.sealJson(B64.dec(old.key), o, "wd1|${old.id}|replace"))
        }
        var saved: Computer? = null
        for (attempt in 0..2) {
            try {
                saved = peer.hello(prev)
                break
            } catch (e: Refused) {
                throw e
            } catch (e: SaveFailed) {
                throw e
            } catch (e: IOException) {
                if (attempt == 2) throw e
            }
        }
        app.peers.adopt(peer)
        app.prefs.lastComputer = c.id
        runCatching { peer.call("outbox", "/api/phone/outbox") }
        return saved!!
    }
}
