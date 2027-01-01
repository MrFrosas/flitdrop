package app.flitdrop.android

import org.json.JSONArray
import org.json.JSONObject

/** Un ordinateur relié : de quoi le joindre et chiffrer. La clé ne quitte jamais le téléphone. */
data class Computer(
    val id: String,
    val key: String,
    val instanceId: String,
    val hosts: List<String>,
    val name: String = "",
    val platform: String = "computer",
    val features: Set<String> = emptySet(),
    val maxFileMB: Long = 8192,
    /** L'ordinateur a répondu qu'il ne connaît plus ce téléphone. */
    val removed: Boolean = false,
) {
    val label get() = name.ifBlank { "Flitdrop" }

    fun toJson(): JSONObject = JSONObject()
        .put("id", id).put("key", key).put("instanceId", instanceId).put("hosts", JSONArray(hosts))
        .put("name", name).put("platform", platform).put("features", JSONArray(features.toList()))
        .put("maxFileMB", maxFileMB).put("removed", removed)

    companion object {
        private val ID = Regex("[A-Za-z0-9_-]{6,40}")
        private val KEY = Regex("[A-Za-z0-9_-]{43}")

        fun valid(id: String, key: String, instanceId: String) = ID.matches(id) && KEY.matches(key) && ID.matches(instanceId)
        fun validKey(key: String) = KEY.matches(key)

        fun of(o: JSONObject) = Computer(
            id = o.getString("id"), key = o.getString("key"), instanceId = o.getString("instanceId"),
            hosts = o.optJSONArray("hosts").strings(), name = o.optString("name"), platform = o.optString("platform", "computer"),
            features = o.optJSONArray("features").strings().toSet(), maxFileMB = o.optLong("maxFileMB", 8192), removed = o.optBoolean("removed"),
        )

        /** QR code affiché par l'ordinateur : http://adresse:port/s/#id.clé.instanceId */
        fun fromQr(raw: String): Computer? {
            val m = Regex("http://([^/]+)/s/#([^.]+)\\.([^.]+)\\.([^.]+)").matchEntire(raw.trim()) ?: return null
            val (host, id, key, inst) = m.destructured
            return if (isLanHost(host) && valid(id, key, inst)) Computer(id, key, inst, listOf(host)) else null
        }
    }
}

fun JSONArray?.strings(): List<String> = if (this == null) emptyList() else (0 until length()).mapNotNull { opt(it) as? String }

private val HOST = Regex("(?:\\d{1,3}(?:\\.\\d{1,3}){3}|[A-Za-z0-9-]{1,63}(?:\\.local)?):\\d{2,5}")

/** Réseau local seulement (même règle que peer.ts) : jamais un site d'Internet. */
fun isLanHost(h: String): Boolean {
    if (!HOST.matches(h)) return false
    if (h.substringAfterLast(':').toInt() !in 1..65535) return false
    val ip = h.substringBeforeLast(':')
    if (!Regex("\\d+\\..*").matches(ip)) return true
    val p = ip.split('.').map { it.toInt() }
    if (p.any { it > 255 }) return false
    val (a, b) = p
    return a == 10 || a == 127 || (a == 192 && b == 168) || (a == 172 && b in 16..31) || (a == 169 && b == 254) || (a == 100 && b in 64..127)
}

fun cleanHosts(raw: List<String>): List<String> = raw.filter(::isLanHost).distinct().take(8)

/** Adresse tapée à la main : « 192.168.1.20 », avec ou sans http:// ni port. */
fun typedHost(raw: String): String? {
    val h = raw.trim().removePrefix("http://").substringBefore('/')
    return (if (':' in h) h else "$h:47777").takeIf(::isLanHost)
}

/** Empreinte annoncée sur le réseau par l'ordinateur (discovery.ts, instanceTag). */
fun instanceTag(instanceId: String): String =
    sha256("flitdrop-nearby|$instanceId".toByteArray()).joinToString("") { "%02x".format(it) }.take(16)
