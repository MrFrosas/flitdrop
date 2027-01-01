package app.flitdrop.android

import com.google.crypto.tink.subtle.X25519
import com.google.crypto.tink.subtle.XChaCha20Poly1305
import org.json.JSONObject
import java.security.GeneralSecurityException
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.spec.IvParameterSpec
import javax.crypto.spec.SecretKeySpec

/** Base64 pour adresses, sans remplissage : le format de tous les échanges. */
object B64 {
    private val enc = Base64.getUrlEncoder().withoutPadding()
    private val dec = Base64.getUrlDecoder()
    fun enc(b: ByteArray): String = enc.encodeToString(b)
    fun dec(s: String): ByteArray = dec.decode(s)
}

val random = SecureRandom()

fun randomBytes(n: Int) = ByteArray(n).also { random.nextBytes(it) }

fun randomToken(bytes: Int = 12): String = B64.enc(randomBytes(bytes))

fun sha256(vararg parts: ByteArray): ByteArray =
    MessageDigest.getInstance("SHA-256").run { parts.forEach(::update); digest() }

/**
 * XChaCha20-Poly1305, comme packages/core/src/crypto.ts : nonce(24) || chiffré || tag(16).
 *
 * HChaCha20 tire une sous-clé du début du nonce, puis le ChaCha20-Poly1305 du
 * système (BoringSSL, plusieurs centaines de Mo/s) fait le travail. Android 8
 * ne l'a pas : Tink, en Java, prend le relais, même format d'octets.
 */
object Aead {
    const val NONCE = 24
    const val TAG = 16
    const val OVERHEAD = NONCE + TAG

    /** Nom du chiffrement chez le fournisseur : Android, puis le JDK des tests. */
    private val system: String? = listOf("ChaCha20/Poly1305/NoPadding", "ChaCha20-Poly1305").firstOrNull {
        runCatching { Cipher.getInstance(it) }.isSuccess
    }

    /** Mémoire prise par un morceau de `n` octets : clair et scellé, plus les copies de Tink sur Android 8. */
    fun footprint(n: Int): Long = n.toLong() * if (system == null) 4 else 2

    /** Chiffre `len` octets de `plain` dans `out` ; rend la longueur scellée. */
    fun seal(
        key: ByteArray, plain: ByteArray, len: Int, aad: ByteArray, out: ByteArray,
        nonce: ByteArray = randomBytes(NONCE), engine: String? = system,
    ): Int {
        if (engine == null) {
            val sealed = XChaCha20Poly1305(key).encrypt(if (len == plain.size) plain else plain.copyOf(len), aad)
            sealed.copyInto(out)
            return sealed.size
        }
        nonce.copyInto(out)
        return NONCE + cipher(engine, Cipher.ENCRYPT_MODE, key, nonce, aad).doFinal(plain, 0, len, out, NONCE)
    }

    /** Déchiffre les `len` premiers octets de `sealed` dans `out` ; lève si le tag est faux. */
    fun open(key: ByteArray, sealed: ByteArray, len: Int, aad: ByteArray, out: ByteArray, engine: String? = system): Int {
        if (len < OVERHEAD) throw GeneralSecurityException("tronqué")
        if (engine == null) {
            val plain = XChaCha20Poly1305(key).decrypt(if (len == sealed.size) sealed else sealed.copyOf(len), aad)
            plain.copyInto(out)
            return plain.size
        }
        return cipher(engine, Cipher.DECRYPT_MODE, key, sealed, aad).doFinal(sealed, NONCE, len - NONCE, out, 0)
    }

    fun seal(key: ByteArray, plain: ByteArray, aad: String): ByteArray =
        ByteArray(plain.size + OVERHEAD).also { seal(key, plain, plain.size, aad.toByteArray(), it) }

    fun open(key: ByteArray, sealed: ByteArray, aad: String): ByteArray {
        val out = ByteArray(maxOf(0, sealed.size - OVERHEAD))
        open(key, sealed, sealed.size, aad.toByteArray(), out)
        return out
    }

    fun sealJson(key: ByteArray, obj: JSONObject, aad: String): String = B64.enc(seal(key, obj.toString().toByteArray(), aad))

    fun openJson(key: ByteArray, p: String, aad: String): JSONObject = JSONObject(String(open(key, B64.dec(p), aad)))

    private fun cipher(name: String, mode: Int, key: ByteArray, nonce: ByteArray, aad: ByteArray): Cipher {
        val iv = ByteArray(12)
        nonce.copyInto(iv, 4, 16, 24)
        return Cipher.getInstance(name).apply {
            init(mode, SecretKeySpec(hchacha20(key, nonce), "ChaCha20"), IvParameterSpec(iv))
            updateAAD(aad)
        }
    }

    private fun le(b: ByteArray, i: Int) =
        (b[i].toInt() and 255) or ((b[i + 1].toInt() and 255) shl 8) or ((b[i + 2].toInt() and 255) shl 16) or (b[i + 3].toInt() shl 24)

    /** HChaCha20 (draft-irtf-cfrg-xchacha) : sous-clé de 32 octets. */
    fun hchacha20(key: ByteArray, nonce: ByteArray): ByteArray {
        require(key.size == 32 && nonce.size >= 16)
        val s = IntArray(16)
        s[0] = 0x61707865; s[1] = 0x3320646e; s[2] = 0x79622d32; s[3] = 0x6b206574
        for (i in 0 until 8) s[4 + i] = le(key, 4 * i)
        for (i in 0 until 4) s[12 + i] = le(nonce, 4 * i)
        fun q(a: Int, b: Int, c: Int, d: Int) {
            s[a] += s[b]; s[d] = (s[d] xor s[a]).rotateLeft(16)
            s[c] += s[d]; s[b] = (s[b] xor s[c]).rotateLeft(12)
            s[a] += s[b]; s[d] = (s[d] xor s[a]).rotateLeft(8)
            s[c] += s[d]; s[b] = (s[b] xor s[c]).rotateLeft(7)
        }
        repeat(10) {
            q(0, 4, 8, 12); q(1, 5, 9, 13); q(2, 6, 10, 14); q(3, 7, 11, 15)
            q(0, 5, 10, 15); q(1, 6, 11, 12); q(2, 7, 8, 13); q(3, 4, 9, 14)
        }
        val out = ByteArray(32)
        for (i in 0 until 8) {
            val v = s[if (i < 4) i else i + 8]
            for (j in 0 until 4) out[4 * i + j] = (v ushr (8 * j)).toByte()
        }
        return out
    }
}

/** Liaison par code à 6 chiffres : échange X25519, voir codepair.ts. */
object CodePair {
    const val AAD = "wd1|codepair"

    class Keys(val private: ByteArray = X25519.generatePrivateKey()) {
        val public: String = B64.enc(X25519.publicFromPrivate(private))
    }

    /** « 482 913 », « 482-913 » : six chiffres, ou null. */
    fun normalize(raw: String): String? = raw.replace(Regex("[\\s.-]"), "").takeIf { Regex("\\d{6}").matches(it) }

    fun key(mine: Keys, pcPub: String, code: String): ByteArray {
        val shared = X25519.computeSharedSecret(mine.private, B64.dec(pcPub))
        if (shared.all { it.toInt() == 0 }) throw GeneralSecurityException("clé faible")
        return sha256("flitdrop-codepair-v1|$code|${mine.public}|$pcPub|".toByteArray(), shared)
    }
}
