package app.flitdrop.android

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URI

/** Une version plus récente que celle du téléphone. */
data class Newer(val version: String, val url: String)

/**
 * L'app s'installe depuis le site : aucun magasin ne la met à jour. Une fois par
 * jour au plus, à l'ouverture, elle lit la dernière version publiée sur GitHub.
 * Rien sur la personne ni le téléphone n'est envoyé. L'accueil montre alors une
 * ligne ; le fichier s'ouvre dans le navigateur, et Android vérifie lui-même
 * qu'il porte la même signature.
 */
class Updates(private val app: App) {
    private val found = MutableStateFlow<Newer?>(null)
    val newer: StateFlow<Newer?> = found.asStateFlow()

    suspend fun check() {
        // installée par un magasin : c'est lui qui met à jour
        if (BuildConfig.FLAVOR != "site") return
        @Suppress("DEPRECATION")
        if (app.packageManager.getInstallerPackageName(app.packageName) == "com.android.vending") return
        val last = app.prefs.updateChecked
        val now = System.currentTimeMillis()
        if (found.value != null || now - last in 0 until DAY) return
        val text = withContext(Dispatchers.IO) { runCatching { read() }.getOrNull() } ?: return
        found.value = newest(text, BuildConfig.VERSION_NAME)
        // une version trouvée est revue à chaque ouverture, tant qu'elle n'est pas installée
        app.prefs.updateChecked = if (found.value == null) now else 0
    }

    private fun read(): String {
        val c = URI(LATEST).toURL().openConnection() as HttpURLConnection
        c.connectTimeout = 8000
        c.readTimeout = 8000
        c.setRequestProperty("Accept", "application/vnd.github+json")
        c.setRequestProperty("User-Agent", "Flitdrop")
        try {
            check(c.responseCode == 200)
            return c.inputStream.use { it.readBytes().decodeToString() }
        } finally {
            c.disconnect()
        }
    }

    companion object {
        private const val DAY = 24 * 3600_000L
        private const val LATEST = "https://api.github.com/repos/MrFrosas/flitdrop/releases/latest"
        private const val HOME = "https://github.com/MrFrosas/flitdrop/releases/download/"
        private val NAME = Regex("""^Flitdrop-(\d+\.\d+\.\d+)\.apk$""")

        /** Le fichier Android de la dernière publication, s'il est plus récent que [current]. */
        fun newest(json: String, current: String): Newer? = runCatching {
            val files = JSONObject(json).getJSONArray("assets")
            (0 until files.length()).firstNotNullOfOrNull { i ->
                val f = files.getJSONObject(i)
                val url = f.getString("browser_download_url")
                NAME.find(f.getString("name"))?.groupValues?.get(1)?.takeIf { url.startsWith(HOME) && after(it, current) }?.let { Newer(it, url) }
            }
        }.getOrNull()

        private fun after(a: String, b: String): Boolean {
            val (x, y) = listOf(a, b).map { v -> v.split('.').map { it.toInt() } }
            return x.zip(y).firstOrNull { it.first != it.second }?.let { it.first > it.second } ?: false
        }
    }
}
