package app.flitdrop.android

import android.Manifest
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings as SystemSettings
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts.OpenMultipleDocuments
import androidx.activity.result.contract.ActivityResultContracts.PickMultipleVisualMedia
import androidx.activity.result.contract.ActivityResultContracts.PickVisualMedia
import androidx.activity.result.contract.ActivityResultContracts.RequestMultiplePermissions
import androidx.compose.animation.Crossfade
import androidx.compose.animation.core.tween
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.lifecycleScope
import app.flitdrop.android.ui.Home
import app.flitdrop.android.ui.Linked
import app.flitdrop.android.ui.Look
import app.flitdrop.android.ui.ProSheet
import app.flitdrop.android.ui.Scan
import app.flitdrop.android.ui.SendSheet
import app.flitdrop.android.ui.Settings
import app.flitdrop.android.ui.TypeCode
import app.flitdrop.android.ui.Welcome
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {
    private enum class Page { Home, Scan, Code, Linked, Settings }

    private var page by mutableStateOf(Page.Home)
    private var selected by mutableStateOf("")
    private var choosing by mutableStateOf(false)
    private var selling by mutableStateOf(false)
    private var removing by mutableStateOf<Computer?>(null)
    private var linking by mutableStateOf(false)
    private var linkError by mutableStateOf<String?>(null)
    /** relu à chaque retour à l'écran : l'accord peut changer dans les réglages */
    private var resumed by mutableIntStateOf(0)
    private var lastScan = ""

    private val photos = registerForActivityResult(PickMultipleVisualMedia(100)) { send(it) }
    private val files = registerForActivityResult(OpenMultipleDocuments()) { send(it) }
    private val toScan = registerForActivityResult(RequestMultiplePermissions()) { showLink() }
    private val network = registerForActivityResult(RequestMultiplePermissions()) {
        resumed++
        // refusé pour de bon : Android ne redemande plus, seuls ses réglages le peuvent
        if (!app.lan.allowed() && Build.VERSION.SDK_INT >= 37 && !shouldShowRequestPermissionRationale(Manifest.permission.ACCESS_LOCAL_NETWORK))
            startActivity(Intent(SystemSettings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", packageName, null)))
    }
    private var chooseAfter = false
    private val later = registerForActivityResult(RequestMultiplePermissions()) { if (chooseAfter) choosing = true; chooseAfter = false }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge(SystemBarStyle.auto(0, 0), SystemBarStyle.auto(0, 0))
        super.onCreate(savedInstanceState)
        selected = savedInstanceState?.getString("selected") ?: app.prefs.lastComputer
        page = savedInstanceState?.getString("page")?.let { Page.valueOf(it) }?.takeIf { it != Page.Linked } ?: Page.Home
        if (savedInstanceState == null) read(intent)
        setContent { Look { Content() } }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putString("selected", selected)
        outState.putString("page", page.name)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        read(intent)
    }

    override fun onResume() {
        super.onResume()
        resumed++
    }

    /** Raccourci de l'écran d'accueil, ou bouton « Relier » de la feuille de partage. */
    private fun read(i: Intent?) {
        i?.getStringExtra("computer")?.let { id -> if (app.computers[id] != null) { selected = id; page = Page.Home; choosing = true } }
        if (i?.getBooleanExtra("link", false) == true) startLink()
    }

    @Composable
    private fun Content() {
        val computers by app.computers.all.collectAsStateWithLifecycle()
        val current = computers.firstOrNull { it.id == selected } ?: computers.firstOrNull()
        val dark = isSystemInDarkTheme() || page == Page.Scan
        val dimmed = choosing || selling || removing != null
        LaunchedEffect(dark, dimmed) { bars(dark || dimmed, dark) }
        Box(Modifier.fillMaxSize()) {
            Crossfade(if (current == null && page in setOf(Page.Home, Page.Settings)) null else page, animationSpec = tween(220), label = "page") { p ->
                when (p) {
                    null -> Welcome(::startLink)
                    Page.Home -> if (current != null) Home(computers, current, resumed.let { app.lan.allowed() }, ::choose, { choosing = true }, { page = Page.Settings }, ::startLink, ::askNetwork) { app.pro.begin(); selling = true }
                    Page.Scan -> Scan(linking, linkError, ::scanned, { linkError = null; page = Page.Code }, { page = Page.Home })
                    Page.Code -> TypeCode(linking, linkError, { h, c -> link { Linker(app).byCode(h, c) } }, { linkError = null; page = if (hasCamera()) Page.Scan else Page.Home })
                    Page.Linked -> if (current != null) Linked(current) { page = Page.Home; chooseAfter = true; if (!askLater()) { chooseAfter = false; choosing = true } }
                    Page.Settings -> Settings(computers, removing, { removing = it }, ::stay, ::startLink, ::forget) { page = Page.Home }
                }
            }
            BackHandler(page != Page.Home && !choosing && !selling) { linkError = null; page = if (page == Page.Code && hasCamera()) Page.Scan else Page.Home }
            if (selling && page == Page.Home && current != null) {
                val bought by app.pro.bought.collectAsStateWithLifecycle()
                // l'achat vient d'aboutir, feuille ouverte : on débloque aussitôt
                var before by remember { mutableStateOf(bought) }
                LaunchedEffect(bought) { bought?.let { if (it != before) { before = it; app.pro.paid(current.id, it) } } }
                ProSheet(current, { app.pro.buy(this@MainActivity, current.id) }) { selling = false }
            }
            if (choosing && page == Page.Home && current != null) SendSheet(
                current,
                onPhotos = { choosing = false; photos.launch(PickVisualMediaRequest(PickVisualMedia.ImageAndVideo)) },
                onFiles = { choosing = false; files.launch(arrayOf("*/*")) },
                onClip = { choosing = false; clip() },
                onClose = { choosing = false },
            )
        }
    }

    private fun choose(c: Computer) {
        selected = c.id
        app.prefs.lastComputer = c.id
    }

    private fun target(): Computer? = app.computers[selected] ?: app.computers.all.value.firstOrNull()

    private fun send(uris: List<Uri>) {
        val c = target() ?: return
        if (uris.isEmpty()) return
        SendService.start(this, app.sender.add(c.id, uris, null), uris)
        Shortcuts.used(this, c.id)
    }

    private fun clip() {
        val c = target() ?: return
        when (val got = Clip.read(this)) {
            is Clip.Text -> SendService.start(this, app.sender.add(c.id, emptyList(), got.text), emptyList())
            is Clip.Files -> send(got.uris)
            Clip.Empty -> Toast.makeText(this, R.string.clip_empty, Toast.LENGTH_LONG).show()
            Clip.Secret -> Toast.makeText(this, R.string.clip_secret, Toast.LENGTH_LONG).show()
        }
    }

    // ---------- relier ----------

    private fun granted(p: String) = checkSelfPermission(p) == android.content.pm.PackageManager.PERMISSION_GRANTED
    private fun hasCamera() = packageManager.hasSystemFeature(android.content.pm.PackageManager.FEATURE_CAMERA_ANY) && granted(Manifest.permission.CAMERA)

    private fun startLink() {
        linkError = null
        lastScan = ""
        val ask = buildList {
            if (!app.lan.allowed()) add(Manifest.permission.ACCESS_LOCAL_NETWORK)
            if (!granted(Manifest.permission.CAMERA)) add(Manifest.permission.CAMERA)
        }
        if (ask.isEmpty()) showLink() else toScan.launch(ask.toTypedArray())
    }

    private fun showLink() {
        resumed++
        page = if (hasCamera()) Page.Scan else Page.Code
    }

    private fun askNetwork() = network.launch(arrayOf(Manifest.permission.ACCESS_LOCAL_NETWORK))

    /** Une fois relié, quand la personne voit à quoi ça sert. */
    private fun askLater(): Boolean {
        val ask = buildList {
            if (Build.VERSION.SDK_INT >= 33 && !granted(Manifest.permission.POST_NOTIFICATIONS)) add(Manifest.permission.POST_NOTIFICATIONS)
            if (Build.VERSION.SDK_INT <= 28 && !granted(Manifest.permission.WRITE_EXTERNAL_STORAGE)) add(Manifest.permission.WRITE_EXTERNAL_STORAGE)
        }
        if (ask.isNotEmpty()) later.launch(ask.toTypedArray())
        return ask.isNotEmpty()
    }

    private fun scanned(raw: String) {
        if (linking || raw == lastScan || page != Page.Scan) return
        lastScan = raw
        val c = Computer.fromQr(raw)
        if (c == null) linkError = getString(R.string.scan_wrong) else link { Linker(app).finish(c) }
    }

    private fun link(how: suspend () -> Computer) {
        if (linking) return
        linking = true
        linkError = null
        lifecycleScope.launch {
            try {
                val c = how()
                selected = c.id
                page = Page.Linked
                buzz(window.decorView)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                linkError = phrase(this@MainActivity, messageOf(e).let { if (it == "removed") "e_code" else it })
            } finally {
                linking = false
            }
        }
    }

    private fun stay(on: Boolean) {
        ReceiveService.setStayReady(this, on)
        if (on) askLater()
    }

    private fun forget(c: Computer) {
        // l'ordinateur est prévenu s'il répond ; sinon il l'oubliera de lui-même
        app.scope.launch { runCatching { Peer(app, c.id, c).call("bye", "/api/phone/bye", timeoutS = 3) } }
        app.computers.remove(c.id)
    }
}
