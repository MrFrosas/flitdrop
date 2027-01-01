package app.flitdrop.android

import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.security.GeneralSecurityException

/** Mêmes octets que l'ordinateur : vecteurs produits par packages/core (outils/vecteurs.mts). */
class CryptoTest {
    private val v = JSONObject(javaClass.getResource("/vecteurs.json")!!.readText())
    private val vectors = v.getJSONArray("aead").let { a -> (0 until a.length()).map { a.getJSONObject(it) } }
    private fun hex(s: String) = s.chunked(2).map { it.toInt(16).toByte() }.toByteArray()

    @Test
    fun hchacha20() {
        // draft-irtf-cfrg-xchacha, 2.2.1
        val key = hex("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f")
        assertArrayEquals(hex("82413b4227b27bfed30e42508a877d73a0f9e4d58a74a853c12ec41326d3ecdc"), Aead.hchacha20(key, hex("000000090000004a0000000031415927")))
    }

    @Test
    fun ouvreCeQueLOrdinateurScelle() = vectors.forEach {
        assertArrayEquals(B64.dec(it.getString("plain")), Aead.open(B64.dec(it.getString("key")), B64.dec(it.getString("sealed")), it.getString("aad")))
    }

    @Test
    fun scelleLesMemesOctets() = vectors.forEach {
        val plain = B64.dec(it.getString("plain"))
        val sealed = B64.dec(it.getString("sealed"))
        val out = ByteArray(plain.size + Aead.OVERHEAD)
        assertEquals(out.size, Aead.seal(B64.dec(it.getString("key")), plain, plain.size, it.getString("aad").toByteArray(), out, sealed.copyOf(24)))
        assertArrayEquals(sealed, out)
    }

    @Test
    fun secoursAndroid8() = vectors.forEach {
        // sans ChaCha20 du système : Tink, mêmes octets dans les deux sens
        val key = B64.dec(it.getString("key")); val plain = B64.dec(it.getString("plain")); val aad = it.getString("aad")
        val sealed = B64.dec(it.getString("sealed"))
        val out = ByteArray(plain.size)
        assertEquals(plain.size, Aead.open(key, sealed, sealed.size, aad.toByteArray(), out, engine = null))
        assertArrayEquals(plain, out)
        val mine = ByteArray(plain.size + Aead.OVERHEAD)
        Aead.seal(key, plain, plain.size, aad.toByteArray(), mine, engine = null)
        assertArrayEquals(plain, Aead.open(key, mine, aad))
    }

    @Test
    fun refuseToutChangement() {
        val it = vectors[8]
        val key = B64.dec(it.getString("key")); val sealed = B64.dec(it.getString("sealed")); val aad = it.getString("aad")
        for (i in listOf(0, 23, 24, sealed.size - 1)) {
            val bad = sealed.copyOf().also { b -> b[i] = (b[i].toInt() xor 1).toByte() }
            assertThrows(GeneralSecurityException::class.java) { Aead.open(key, bad, aad) }
        }
        assertThrows(GeneralSecurityException::class.java) { Aead.open(key, sealed, "$aad!") }
        assertThrows(GeneralSecurityException::class.java) { Aead.open(randomBytes(32), sealed, aad) }
        assertThrows(GeneralSecurityException::class.java) { Aead.open(key, sealed.copyOf(30), aad) }
    }

    @Test
    fun json() {
        val j = v.getJSONObject("json")
        val o = Aead.openJson(B64.dec(j.getString("key")), j.getString("p"), j.getString("aad"))
        assertEquals("PC de Zoé « 1 »", o.getString("desktopName"))
        assertEquals(42, o.getInt("n"))
    }

    @Test
    fun liaisonParCode() {
        val p = v.getJSONObject("pair")
        val mine = CodePair.Keys(B64.dec(p.getString("phonePriv")))
        assertEquals(p.getString("phonePub"), mine.public)
        val key = CodePair.key(mine, p.getString("pcPub"), p.getString("code"))
        assertEquals(p.getString("key"), B64.enc(key))
        assertEquals(p.getJSONObject("link").getString("keyB64"), Aead.openJson(key, p.getString("p"), CodePair.AAD).getString("keyB64"))
        assertThrows(GeneralSecurityException::class.java) { CodePair.key(mine, B64.enc(ByteArray(32)), "482913") }
        assertEquals("482913", CodePair.normalize(" 482 913 "))
        assertNull(CodePair.normalize("48291"))
    }

    @Test
    fun adresses() {
        for (h in listOf("192.168.1.20:47777", "10.0.2.2:47791", "172.20.10.2:47777", "100.64.0.3:1234", "mac-mini.local:47777")) assertTrue(h, isLanHost(h))
        for (h in listOf("8.8.8.8:80", "flitdrop.com:80", "192.168.1.300:80", "192.168.1.2", "192.168.1.2:99999", "172.32.0.1:80", "a@b:80")) assertFalse(h, isLanHost(h))
        assertEquals("192.168.1.20:47777", typedHost(" http://192.168.1.20/ "))
        assertEquals("192.168.1.20:5000", typedHost("192.168.1.20:5000"))
        assertEquals(v.getJSONObject("tag").getString("tag"), instanceTag(v.getJSONObject("tag").getString("instanceId")))
    }

    @Test
    fun qr() {
        val key = "A".repeat(43)
        val c = Computer.fromQr("http://192.168.1.20:47777/s/#appareil12.$key.instance-1")
        assertNotNull(c)
        assertEquals(listOf("192.168.1.20:47777"), c!!.hosts)
        assertEquals(c, Computer.of(c.toJson()))
        assertNull(Computer.fromQr("https://example.com/s/#appareil12.$key.instance-1"))
        assertNull(Computer.fromQr("http://8.8.8.8:80/s/#appareil12.$key.instance-1"))
        assertNull(Computer.fromQr("http://192.168.1.20:47777/s/#appareil12.court.instance-1"))
    }
}
