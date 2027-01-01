package app.flitdrop.android.ui

import android.annotation.SuppressLint
import android.app.StatusBarManager
import android.content.ComponentName
import android.graphics.drawable.Icon
import android.os.Build
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import app.flitdrop.android.BuildConfig
import app.flitdrop.android.ClipTile
import app.flitdrop.android.Computer
import app.flitdrop.android.R
import app.flitdrop.android.app
import app.flitdrop.android.artOf

/** Réglages : les ordinateurs, une option, et où vont les fichiers. Rien d'autre. */
@Composable
fun Settings(computers: List<Computer>, removing: Computer?, onRemoving: (Computer?) -> Unit, onStay: (Boolean) -> Unit, onAdd: () -> Unit, onRemove: (Computer) -> Unit, onBack: () -> Unit) {
    val context = LocalContext.current
    val stay by context.app.prefs.stayReady.collectAsStateWithLifecycle()
    Box(Modifier.fillMaxSize()) {
        Screen {
            Column(Modifier.align(Alignment.TopCenter).widthIn(max = 600.dp).fillMaxSize()) {
                Row(Modifier.fillMaxWidth().padding(4.dp), verticalAlignment = Alignment.CenterVertically) {
                    IconButton(R.drawable.ic_back, stringResource(R.string.back), onClick = onBack)
                    Heading(stringResource(R.string.settings), Type.title, Modifier.padding(start = 4.dp))
                }
                Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp, vertical = 8.dp), Arrangement.spacedBy(10.dp)) {
                    T(R.string.my_computers, Type.small, Modifier.padding(start = 4.dp))
                    computers.forEach { c -> Line(artOf(c.platform), c.label, if (c.removed) stringResource(R.string.removed) else null, warn = c.removed) { Pill(stringResource(R.string.remove)) { onRemoving(c) } } }
                    Line(R.drawable.ic_plus, stringResource(R.string.add_computer), null, Modifier.press(onClick = onAdd))
                    Row(
                        Modifier.padding(top = 14.dp).fillMaxWidth().glass().toggleable(stay, role = Role.Switch, onValueChange = onStay).padding(16.dp),
                        Arrangement.spacedBy(16.dp), Alignment.CenterVertically,
                    ) {
                        Column(Modifier.weight(1f), Arrangement.spacedBy(4.dp)) {
                            T(R.string.stay_title, Type.strong)
                            T(R.string.stay_sub, Type.small)
                        }
                        Toggle(stay)
                    }
                    if (Build.VERSION.SDK_INT >= 33) Info(R.string.tile_title, R.string.tile_sub, Modifier.press { addTile(context) })
                    Info(R.string.folders_title, R.string.folders_sub)
                    T(stringResource(R.string.privacy) + "\n" + stringResource(R.string.version, BuildConfig.VERSION_NAME), Type.small, Modifier.fillMaxWidth().padding(18.dp), align = TextAlign.Center)
                }
            }
        }
        removing?.let { c ->
            androidx.activity.compose.BackHandler { onRemoving(null) }
            Sheet(stringResource(R.string.remove_ask, c.label), { onRemoving(null) }) {
                T(R.string.remove_sub, align = TextAlign.Center)
                Primary(stringResource(R.string.remove)) { onRemoving(null); onRemove(c) }
                Quiet(stringResource(R.string.cancel)) { onRemoving(null) }
            }
        }
    }
}

@Composable
private fun Info(title: Int, sub: Int, modifier: Modifier = Modifier) = Column(modifier.fillMaxWidth().glass().padding(16.dp), Arrangement.spacedBy(4.dp)) {
    T(title, Type.strong)
    T(sub, Type.small)
}

@Composable
private fun Toggle(on: Boolean) {
    val x by animateFloatAsState(if (on) 1f else 0f, label = "toggle")
    val (off, full) = Ink.muted.copy(alpha = .35f) to Ink.accent
    Box(Modifier.size(54.dp, 32.dp).drawBehind {
        val r = size.height / 2
        drawRoundRect(androidx.compose.ui.graphics.lerp(off, full, x), cornerRadius = CornerRadius(r))
        drawCircle(Color.White, r - 4.dp.toPx(), Offset(r + (size.width - 2 * r) * x, r))
    })
}

@SuppressLint("NewApi")
private fun addTile(context: android.content.Context) {
    context.getSystemService(StatusBarManager::class.java).requestAddTileService(
        ComponentName(context, ClipTile::class.java), context.getString(R.string.tile_label), Icon.createWithResource(context, R.drawable.ic_stat), context.mainExecutor,
    ) { }
}
