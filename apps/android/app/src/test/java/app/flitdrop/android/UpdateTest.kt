package app.flitdrop.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class UpdateTest {
    private val home = "https://github.com/MrFrosas/flitdrop/releases/download"
    private fun release(name: String, url: String = "$home/v1/$name") =
        """{"assets":[{"name":"Flitdrop-Setup-9.9.9.exe","browser_download_url":"$home/v1/x.exe"},{"name":"$name","browser_download_url":"$url"}]}"""

    @Test
    fun plusRecente() = assertEquals(Newer("0.10.0", "$home/v1/Flitdrop-0.10.0.apk"), Updates.newest(release("Flitdrop-0.10.0.apk"), "0.9.1"))

    @Test
    fun memeVersionOuPlusAncienne() {
        assertNull(Updates.newest(release("Flitdrop-0.8.1.apk"), "0.8.1"))
        assertNull(Updates.newest(release("Flitdrop-0.8.0.apk"), "0.8.1"))
    }

    @Test
    fun rienDAutreQueNosFichiers() {
        assertNull(Updates.newest(release("Flitdrop-9.0.0.apk", "https://exemple.test/Flitdrop-9.0.0.apk"), "0.8.1"))
        assertNull(Updates.newest(release("Autre-9.0.0.apk"), "0.8.1"))
        assertNull(Updates.newest("""{"message":"rate limit"}""", "0.8.1"))
        assertNull(Updates.newest("pas du json", "0.8.1"))
    }
}
