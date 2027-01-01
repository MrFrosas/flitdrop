package app.flitdrop.android

import android.Manifest
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.HapticFeedbackConstants
import android.view.View
import android.view.accessibility.AccessibilityManager
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts.RequestPermission
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.core.content.IntentCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import app.flitdrop.android.ui.Art
import app.flitdrop.android.ui.Bar
import app.flitdrop.android.ui.Choice
import app.flitdrop.android.ui.Look
import app.flitdrop.android.ui.Primary
import app.flitdrop.android.ui.Quiet
import app.flitdrop.android.ui.Sheet
import app.flitdrop.android.ui.T
import app.flitdrop.android.ui.Tile
import kotlinx.coroutines.delay

/** Ce que la personne a copié : lu seulement quand elle le demande, app à l'écran. */
object Clip {
    sealed interface Got
    data class Text(val text: String) : Got
    data class Files(val uris: List<Uri>) : Got
    data object Empty : Got
    data object Secret : Got

    fun read(context: Context): Got {
        val clip = runCatching { context.getSystemService(ClipboardManager::class.java).primaryClip }.getOrNull() ?: return Empty
        // mot de passe signalé par son gestionnaire : jamais envoyé (comme sur l'ordinateur)
        if (Build.VERSION.SDK_INT >= 33 && clip.description.extras?.getBoolean(ClipDescription.EXTRA_IS_SENSITIVE) == true) return Secret
        val items = (0 until clip.itemCount).map { clip.getItemAt(it) }
        val uris = items.mapNotNull { it.uri }.filter { Source.acceptable(context, it) }
        if (uris.isNotEmpty()) return Files(uris)
        val text = items.firstNotNullOfOrNull { it.coerceToText(context)?.toString()?.takeIf(String::isNotBlank) }
        return if (text == null) Empty else Text(text)
    }
}

/** Icônes des barres du système : claires sur un fond sombre, foncées sinon. */
fun ComponentActivity.bars(topDark: Boolean, bottomDark: Boolean) {
    fun style(dark: Boolean) = if (dark) SystemBarStyle.dark(0) else SystemBarStyle.light(0, 0)
    enableEdgeToEdge(style(topDark), style(bottomDark))
    if (Build.VERSION.SDK_INT >= 29) window.isNavigationBarContrastEnforced = false
}

fun buzz(v: View) = v.performHapticFeedback(if (Build.VERSION.SDK_INT >= 30) HapticFeedbackConstants.CONFIRM else HapticFeedbackConstants.VIRTUAL_KEY)

/**
 * Feuille du menu Partager : les ordinateurs reliés, un toucher, c'est parti.
 * Par un raccourci de partage direct, même ce toucher est inutile.
 */
open class ShareActivity : ComponentActivity() {
    protected var uris: List<Uri> = emptyList()
    protected var text: String? = null
    protected var ready by mutableStateOf(true)
    protected var problem by mutableStateOf<Int?>(null)
    private var sent by mutableStateOf<String?>(null)
    private var picked = false
    private var after: (() -> Unit)? = null
    private val network = registerForActivityResult(RequestPermission()) { ok -> if (ok) after?.invoke() else problem = R.string.need_network }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge(SystemBarStyle.dark(0), SystemBarStyle.auto(0, 0))
        super.onCreate(savedInstanceState)
        sent = savedInstanceState?.getString("sent")
        if (sent == null) load()
        setContent { Look { Content() } }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putString("sent", sent)
    }

    protected open fun load() {
        val i = intent
        val streams = IntentCompat.getParcelableArrayListExtra(i, Intent.EXTRA_STREAM, Uri::class.java) ?: listOfNotNull(IntentCompat.getParcelableExtra(i, Intent.EXTRA_STREAM, Uri::class.java))
        uris = streams.ifEmpty { i.clipData?.let { c -> (0 until c.itemCount).mapNotNull { c.getItemAt(it).uri } }.orEmpty() }.filter { Source.acceptable(this, it) }.distinct()
        text = i.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()?.takeIf { it.isNotBlank() }
        if (uris.isEmpty() && text == null) problem = R.string.sheet_nothing
        // partage direct : l'ordinateur est déjà choisi
        val direct = i.getStringExtra(ShortcutManagerCompat.EXTRA_SHORTCUT_ID)
        if (problem == null && direct != null) app.computers[direct]?.let(::send)
    }

    protected fun send(c: Computer) {
        if (sent != null) return
        if (!app.lan.allowed()) {
            after = { send(c) }
            return network.launch(Manifest.permission.ACCESS_LOCAL_NETWORK)
        }
        buzz(window.decorView)
        val id = app.sender.add(c.id, uris, text)
        SendService.start(this, id, uris)
        app.prefs.lastComputer = c.id
        Shortcuts.used(this, c.id)
        sent = id
    }

    private fun close() {
        finish()
        if (Build.VERSION.SDK_INT >= 34) overrideActivityTransition(OVERRIDE_TRANSITION_CLOSE, 0, android.R.anim.fade_out)
    }

    @Composable
    private fun Content() {
        val computers by app.computers.all.collectAsStateWithLifecycle()
        val dark = isSystemInDarkTheme()
        // en haut, l'autre app assombrie ; en bas, la feuille
        LaunchedEffect(dark) { bars(true, dark) }
        BackHandler(onBack = ::close)
        val id = sent
        val p = problem
        when {
            !ready -> {}
            id != null -> Progress(id)
            p != null -> Sheet(stringResource(R.string.app_name), ::close) {
                T(p, align = TextAlign.Center)
                Primary(stringResource(R.string.close), onClick = ::close)
            }
            computers.none { !it.removed } -> Sheet(stringResource(R.string.link_computer), ::close) {
                Art(R.drawable.art_windows, 150.dp)
                T(R.string.sheet_none, align = TextAlign.Center)
                Primary(stringResource(R.string.link_computer)) {
                    startActivity(Intent(this@ShareActivity, MainActivity::class.java).putExtra("link", true).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                    close()
                }
            }
            else -> Sheet(stringResource(R.string.sheet_what, what()), ::close) {
                // le dernier utilisé d'abord
                computers.filter { !it.removed }.sortedByDescending { it.id == app.prefs.lastComputer }.forEach { c -> Choice(artOf(c.platform), c.label) { picked = true; send(c) } }
            }
        }
    }

    @Composable
    private fun Progress(id: String) {
        val works by app.sender.works.collectAsStateWithLifecycle()
        val w = works.firstOrNull { it.id == id } ?: return LaunchedEffect(Unit) { close() }
        val title = when (w.phase) {
            Phase.Done -> stringResource(R.string.sheet_done, w.computer)
            Phase.Waiting -> stringResource(R.string.st_wait, w.computer)
            Phase.Failed, Phase.Limit, Phase.Paused, Phase.Cancelled -> stringResource(R.string.n_stopped)
            Phase.Running -> stringResource(R.string.sheet_started, w.computer)
        }
        Sheet(title, ::close, instant = picked) {
            Tile(w.kind.icon, 84.dp)
            T(w.title, align = TextAlign.Center, lines = 2)
            if (w.live) Bar(w.fraction, Modifier.padding(horizontal = 12.dp))
            when (w.phase) {
                Phase.Running -> T(R.string.sheet_bg, align = TextAlign.Center)
                Phase.Waiting -> T(R.string.away, align = TextAlign.Center)
                Phase.Limit -> T(R.string.st_limit, align = TextAlign.Center)
                Phase.Failed -> T(phrase(this@ShareActivity, w.error), align = TextAlign.Center)
                else -> {}
            }
            if (w.phase != Phase.Done && w.phase != Phase.Running) Quiet(stringResource(R.string.close), onClick = ::close)
        }
        // la feuille se retire d'elle-même : l'envoi continue dans la notification
        LaunchedEffect(w.phase) {
            if (w.phase == Phase.Done) buzz(window.decorView)
            val ms = when (w.phase) { Phase.Done -> 1100; Phase.Running -> 2600; else -> return@LaunchedEffect }
            val am = getSystemService(AccessibilityManager::class.java)
            if (am.isTouchExplorationEnabled) delay(8000) else delay(if (Build.VERSION.SDK_INT >= 29) am.getRecommendedTimeoutMillis(ms, AccessibilityManager.FLAG_CONTENT_TEXT).toLong() else ms.toLong())
            close()
        }
    }

    @Composable
    private fun what(): String {
        val t = text
        if (uris.isEmpty()) return t?.trim()?.let { if (it.length > 48) it.take(48) + "…" else it }.orEmpty()
        val type = intent.type.orEmpty()
        val n = if (type.startsWith("image/")) R.plurals.n_photos else if (type.startsWith("video/")) R.plurals.n_videos else R.plurals.n_files
        return resources.getQuantityString(n, uris.size, uris.size)
    }
}

/** La même feuille, pour « Envoyer ce que j'ai copié ». */
class ClipActivity : ShareActivity() {
    init { ready = false }

    override fun load() {}

    // Android ne donne le presse-papiers qu'à la fenêtre qui a le focus
    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (!hasFocus || ready) return
        when (val got = Clip.read(this)) {
            is Clip.Text -> text = got.text
            is Clip.Files -> uris = got.uris
            Clip.Empty -> problem = R.string.clip_empty
            Clip.Secret -> problem = R.string.clip_secret
        }
        ready = true
        // un seul ordinateur : rien à choisir
        if (problem == null) app.computers.all.value.filter { !it.removed }.singleOrNull()?.let(::send)
    }
}
