package app.flitdrop.android

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Petit fichier privé, chiffré par une clé du coffre matériel du téléphone
 * (Android Keystore) et jamais sauvegardé ailleurs. Écriture atomique : une
 * coupure laisse l'ancien contenu intact.
 */
class SecureFile(context: Context, name: String) {
    private val file = AtomicFile(File(context.noBackupFilesDir, name))

    @Synchronized
    fun read(): String? = runCatching {
        val b = file.readFully()
        val c = Cipher.getInstance(ALGO)
        c.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, b, 1, b[0].toInt()))
        val start = 1 + b[0]
        String(c.doFinal(b, start, b.size - start))
    }.getOrNull()

    /** Rend true seulement quand le contenu est vraiment sur le disque. */
    @Synchronized
    fun write(text: String): Boolean = runCatching {
        val c = Cipher.getInstance(ALGO)
        c.init(Cipher.ENCRYPT_MODE, key())
        val sealed = c.doFinal(text.toByteArray())
        val out = file.startWrite()
        try {
            out.write(c.iv.size)
            out.write(c.iv)
            out.write(sealed)
            file.finishWrite(out)
        } catch (e: Exception) {
            file.failWrite(out)
            throw e
        }
    }.isSuccess

    private companion object {
        const val ALGO = "AES/GCM/NoPadding"
        const val ALIAS = "flitdrop"

        @Synchronized
        fun key(): SecretKey {
            val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
            (ks.getKey(ALIAS, null) as? SecretKey)?.let { return it }
            return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
                init(
                    KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                        .build()
                )
                generateKey()
            }
        }
    }
}

/** Ordinateurs reliés. Toute modification est sur le disque avant d'être visible. */
class Computers(context: Context) {
    private val file = SecureFile(context, "computers")
    private val state = MutableStateFlow(load())
    val all: StateFlow<List<Computer>> = state.asStateFlow()

    private fun load(): List<Computer> = runCatching {
        val a = JSONArray(file.read() ?: return emptyList())
        (0 until a.length()).map { Computer.of(a.getJSONObject(it)) }
    }.getOrDefault(emptyList())

    operator fun get(id: String): Computer? = state.value.firstOrNull { it.id == id }

    @Synchronized
    private fun save(next: List<Computer>): Boolean {
        if (next == state.value) return true
        if (!file.write(JSONArray(next.map { it.toJson() }).toString())) return false
        state.value = next
        return true
    }

    /** Ajoute, ou remplace l'ancienne liaison avec le même ordinateur. */
    fun put(c: Computer): Boolean = save(state.value.filter { it.instanceId != c.instanceId && it.id != c.id } + c)

    fun update(id: String, change: (Computer) -> Computer): Boolean = save(state.value.map { if (it.id == id) change(it) else it })

    fun remove(id: String) = save(state.value.filter { it.id != id })
}

/** Réglages : il n'y en a presque pas, exprès. */
class Prefs(context: Context) {
    private val p = context.getSharedPreferences("prefs", Context.MODE_PRIVATE)
    private val stay = MutableStateFlow(p.getBoolean("stayReady", false))
    val stayReady: StateFlow<Boolean> = stay.asStateFlow()
    fun setStayReady(on: Boolean) {
        p.edit().putBoolean("stayReady", on).apply()
        stay.value = on
    }

    var lastComputer: String
        get() = p.getString("last", "") ?: ""
        set(v) = p.edit().putString("last", v).apply()

    /** Ordinateurs déjà débloqués par l'achat de ce téléphone. */
    var proGiven: Set<String>
        get() = p.getStringSet("proGiven", null).orEmpty().toSet()
        set(v) = p.edit().putStringSet("proGiven", v).apply()

    /** Envois entièrement réussis, pour demander un avis au bon moment. */
    var sentWell: Int
        get() = p.getInt("sentWell", 0)
        set(v) = p.edit().putInt("sentWell", v).apply()

    /** Dernière fois que l'app a cherché une nouvelle version. */
    var updateChecked: Long
        get() = p.getLong("updateChecked", 0)
        set(v) = p.edit().putLong("updateChecked", v).apply()
}

fun JSONObject.str(key: String): String? = (opt(key) as? String)?.takeIf { it.isNotEmpty() }
