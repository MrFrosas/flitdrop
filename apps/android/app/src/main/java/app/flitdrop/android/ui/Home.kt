package app.flitdrop.android.ui

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import app.flitdrop.android.Computer
import app.flitdrop.android.Kind
import app.flitdrop.android.Link
import app.flitdrop.android.Phase
import app.flitdrop.android.R
import app.flitdrop.android.Work
import app.flitdrop.android.app
import app.flitdrop.android.artOf
import app.flitdrop.android.copy
import app.flitdrop.android.left
import app.flitdrop.android.phrase
import app.flitdrop.android.viewIntent
import kotlinx.coroutines.delay

/** Premier lancement : une image, une phrase, un bouton. */
@Composable
fun Welcome(onLink: () -> Unit) = Screen {
    Column(Modifier.align(Alignment.Center).widthIn(max = 560.dp).fillMaxSize().padding(horizontal = 24.dp, vertical = 20.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()), Arrangement.Center, Alignment.CenterHorizontally) {
            Duo(210.dp)
            Spacer(Modifier.height(28.dp))
            Heading(stringResource(R.string.welcome_title))
            Spacer(Modifier.height(12.dp))
            T(R.string.welcome_sub, align = TextAlign.Center)
        }
        Primary(stringResource(R.string.link_computer), Modifier.padding(top = 16.dp), onClick = onLink)
    }
}

/** L'ordinateur et le téléphone côte à côte : ce que fait Flitdrop, sans un mot. */
@Composable
private fun Duo(size: Dp) = Box(Modifier.size(size * 1.45f, size)) {
    Art(R.drawable.art_windows, size * 1.08f, Modifier.align(Alignment.CenterStart))
    Art(R.drawable.art_android, size * .74f, Modifier.align(Alignment.BottomEnd))
}

@Composable
fun Home(computers: List<Computer>, selected: Computer, allowed: Boolean, onSelect: (Computer) -> Unit, onSend: () -> Unit, onSettings: () -> Unit, onLink: () -> Unit, onAllow: () -> Unit, onPro: () -> Unit) {
    val context = LocalContext.current
    val sent by context.app.sender.works.collectAsStateWithLifecycle()
    val got by context.app.receiver.works.collectAsStateWithLifecycle()
    val clip by context.app.receiver.pcClip.collectAsStateWithLifecycle()
    val newer by context.app.updates.newer.collectAsStateWithLifecycle()
    val works = (sent + got).sortedWith(compareByDescending<Work> { it.live }.thenByDescending { it.at }).take(6)
    val well = sent.count { it.phase == Phase.Done && !it.incoming }
    var seen by remember { mutableIntStateOf(well) }
    LaunchedEffect(well) {
        // la coche d'abord, la demande d'avis ensuite
        if (well > seen) { delay(1500); (context as? Activity)?.let(context.app.pro::sentWell) }
        seen = well
    }
    val link by context.app.peers[selected.id].link.collectAsStateWithLifecycle()

    val sale by context.app.pro.open.collectAsStateWithLifecycle()
    val price by context.app.pro.price.collectAsStateWithLifecycle()
    val bought by context.app.pro.bought.collectAsStateWithLifecycle()
    val buyable = selected.id in sale && (price != null || bought != null)
    val held = works.any { it.phase == Phase.Limit }
    // demandé à l'ordinateur quand on le retrouve, et quand sa limite arrête un envoi
    LaunchedEffect(selected.id, link, held, bought) { if (allowed && !selected.removed) context.app.pro.look(selected.id) }

    val state: @Composable () -> Unit = {
        when {
            selected.removed -> Status(stringResource(R.string.removed), Ink.danger)
            !allowed -> Status(stringResource(R.string.need_network), Ink.danger)
            link == Link.Ready -> Status(stringResource(R.string.ready), Ink.good, dot = true)
            link == Link.Away -> Status(stringResource(R.string.away), Ink.muted)
            else -> Status(stringResource(R.string.searching), Ink.muted)
        }
    }
    val button: @Composable () -> Unit = {
        when {
            selected.removed -> Primary(stringResource(R.string.link_again), onClick = onLink)
            !allowed -> Primary(stringResource(R.string.allow), onClick = onAllow)
            else -> Primary(stringResource(R.string.send), onClick = onSend)
        }
    }
    val lists: @Composable () -> Unit = {
        Column(Modifier.widthIn(max = 520.dp).fillMaxWidth(), Arrangement.spacedBy(10.dp)) {
            clip?.takeIf { it.computerId == selected.id }?.let { c ->
                Line(Kind.ofText(c.text).icon, stringResource(R.string.pc_copied, c.computer), c.text.trim().take(160)) { Pill(stringResource(R.string.copy)) { copy(context, c.text) } }
            }
            works.forEach { WorkLine(it, onPro.takeIf { buyable }) }
            newer?.let { n ->
                Line(R.drawable.f_app, stringResource(R.string.newer), stringResource(R.string.version, n.version)) {
                    Pill(stringResource(R.string.update)) { runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(n.url))) } }
                }
            }
            if (works.isNotEmpty() && works.none { it.live }) Quiet(stringResource(R.string.a_clear), Modifier.align(Alignment.CenterHorizontally), Ink.muted) {
                context.app.sender.clear()
                context.app.receiver.clear()
            }
        }
    }
    Screen {
        BoxWithConstraints(Modifier.fillMaxSize()) {
            val wide = maxWidth >= 840.dp || (maxWidth > maxHeight && maxHeight < 560.dp)
            val busy = works.isNotEmpty() || clip?.computerId == selected.id || newer != null
            val art = minOf(if (wide) maxWidth * .28f else maxWidth * .68f, maxHeight * if (wide && maxHeight < 560.dp) .22f else if (!busy || wide) .42f else if (maxHeight < 640.dp) .2f else .3f, 340.dp)
            val hero: @Composable (Modifier) -> Unit = { m ->
                Column(m, Arrangement.Center, Alignment.CenterHorizontally) {
                    Art(artOf(selected.platform), art)
                    Spacer(Modifier.height(10.dp))
                    Heading(selected.label)
                    Spacer(Modifier.height(8.dp))
                    state()
                    if (computers.size > 1) Chips(computers, selected, onSelect)
                }
            }
            if (wide) Row(Modifier.fillMaxSize().padding(horizontal = 24.dp, vertical = 16.dp), Arrangement.spacedBy(24.dp)) {
                Column(Modifier.weight(1f).fillMaxHeight(), horizontalAlignment = Alignment.CenterHorizontally) {
                    hero(Modifier.weight(1f).fadeBottom().verticalScroll(rememberScrollState()).padding(bottom = 16.dp))
                    button()
                }
                if (busy) Column(Modifier.weight(1f).fillMaxHeight().verticalScroll(rememberScrollState()).padding(top = 48.dp)) { lists() }
            } else Column(Modifier.align(Alignment.TopCenter).widthIn(max = 600.dp).fillMaxSize().padding(horizontal = 20.dp)) {
                Column(Modifier.weight(1f).fillMaxWidth().fadeBottom().verticalScroll(rememberScrollState()).padding(top = 44.dp, bottom = 24.dp), if (busy) Arrangement.Top else Arrangement.Center, Alignment.CenterHorizontally) {
                    hero(Modifier)
                    Spacer(Modifier.height(if (busy) 24.dp else 0.dp))
                    lists()
                }
                Box(Modifier.fillMaxWidth().padding(bottom = 16.dp, top = 4.dp), Alignment.Center) { button() }
            }
            if (buyable && !held) ProPill(stringResource(R.string.pro_short), Modifier.align(Alignment.TopStart).padding(start = 16.dp, top = 4.dp), onPro)
            IconButton(R.drawable.art_gear, stringResource(R.string.settings), Modifier.align(Alignment.TopEnd).padding(end = 8.dp, top = 4.dp), 32.dp, onSettings)
        }
    }
}

@Composable
private fun Status(text: String, color: Color, dot: Boolean = false) =
    Row(Modifier.widthIn(max = 360.dp).semantics { liveRegion = LiveRegionMode.Polite }, Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
        if (dot) Box(Modifier.size(9.dp).clip(CircleShape).background(color))
        T(text, color = if (dot) Ink.muted else color, align = TextAlign.Center)
    }

/** Plusieurs ordinateurs : on touche celui qu'on veut. */
@Composable
private fun Chips(computers: List<Computer>, selected: Computer, onSelect: (Computer) -> Unit) =
    Row(Modifier.padding(top = 18.dp).horizontalScroll(rememberScrollState()), Arrangement.spacedBy(8.dp)) {
        computers.forEach { c ->
            val on = c.id == selected.id
            val shape = RoundedCornerShape(16.dp)
            Row(
                Modifier.clip(shape).background(if (on) Ink.accent.copy(alpha = if (Ink.night) .3f else .14f) else Ink.panel).border(1.dp, if (on) Ink.accent else Ink.hair, shape)
                    .selectable(on, role = Role.RadioButton) { onSelect(c) }.heightIn(min = 48.dp).padding(start = 10.dp, end = 16.dp),
                Arrangement.spacedBy(8.dp), Alignment.CenterVertically,
            ) {
                Art(artOf(c.platform), 30.dp)
                T(c.label, Type.strong.copy(fontSize = Type.small.fontSize), Modifier.widthIn(max = 180.dp), lines = 1)
            }
        }
    }

@Composable
fun Line(icon: Int, title: String, sub: String?, modifier: Modifier = Modifier, progress: Float? = null, warn: Boolean = false, lines: Int = 2, end: @Composable () -> Unit = {}) =
    Row(modifier.fillMaxWidth().glass().padding(start = 12.dp, end = 10.dp, top = 10.dp, bottom = 10.dp), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
        Tile(icon, 42.dp)
        Column(Modifier.weight(1f).padding(vertical = 2.dp), Arrangement.spacedBy(2.dp)) {
            T(title, Type.strong, lines = 2)
            if (sub != null) T(sub, Type.small, color = if (warn) Ink.danger else Ink.muted, lines = lines)
            if (progress != null) Bar(progress)
        }
        end()
    }

@Composable
fun Bar(fraction: Float, modifier: Modifier = Modifier) {
    val (track, fill) = Ink.hair to Ink.accent
    Box(
        modifier.padding(top = 6.dp).fillMaxWidth().height(6.dp).clearAndSetSemantics { }.drawBehind {
            val r = CornerRadius(size.height / 2)
            drawRoundRect(track, cornerRadius = r)
            if (fraction > 0) drawRoundRect(fill, size = size.copy(width = maxOf(size.height, size.width * fraction)), cornerRadius = r)
        },
    )
}

/** Un envoi ou une réception : où il en est, et la seule chose utile à faire. */
@Composable
fun WorkLine(w: Work, onPro: (() -> Unit)? = null) {
    val context = LocalContext.current
    val sub = when (w.phase) {
        Phase.Running -> listOfNotNull(
            if (w.count > 1) stringResource(R.string.of_count, minOf(w.count, w.done + 1), w.count) else if (w.total > 0) "${(w.fraction * 100).toInt()} %" else null, left(context, w),
        ).joinToString(" · ").ifEmpty { w.computer }
        Phase.Waiting -> stringResource(R.string.st_wait, w.computer)
        Phase.Paused -> stringResource(R.string.st_paused)
        Phase.Limit -> stringResource(R.string.st_limit)
        Phase.Done -> if (w.text != null) w.computer else "${stringResource(if (w.incoming) R.string.st_received else R.string.st_arrived)} · ${w.computer}"
        Phase.Cancelled -> stringResource(R.string.st_cancelled)
        Phase.Failed -> (if (w.count > 1 && w.failed > 0) pluralStringResource(R.plurals.failed_count, w.failed, w.failed) + ". " else "") + phrase(context, w.error)
    }
    val again = w.phase in setOf(Phase.Paused, Phase.Limit, Phase.Failed)
    val retry = { if (w.incoming) context.app.receiver.retry(w.id) else context.app.sender.retry(w.id) }
    val m = if (again) Modifier.press(onClick = retry) else Modifier
    Line(w.kind.icon, w.title, sub, m.semantics { if (!w.live) liveRegion = LiveRegionMode.Polite }, if (w.live && w.text == null) w.fraction else null, w.phase == Phase.Failed, 4) {
        when {
            w.live -> IconButton(R.drawable.ic_close, stringResource(R.string.cancel)) { if (w.incoming) context.app.receiver.cancel(w.id) else context.app.sender.cancel(w.id) }
            w.phase == Phase.Limit && onPro != null -> ProPill(stringResource(R.string.pro_short), onClick = onPro)
            w.phase == Phase.Done && w.incoming && viewIntent(w) != null -> Pill(stringResource(R.string.open)) {
                try {
                    context.startActivity(viewIntent(w))
                } catch (e: ActivityNotFoundException) {
                    Toast.makeText(context, R.string.folders_sub, Toast.LENGTH_LONG).show()
                }
            }
            w.phase == Phase.Done && w.incoming && w.text != null -> Pill(stringResource(R.string.copy)) { copy(context, w.text) }
        }
    }
}

/** Gros choix dans une feuille : une image, un mot. */
@Composable
fun Choice(art: Int, title: String, sub: String? = null, onClick: () -> Unit) =
    Row(Modifier.press(onClick = onClick).fillMaxWidth().glass().heightIn(min = 76.dp).padding(horizontal = 16.dp, vertical = 12.dp), Arrangement.spacedBy(16.dp), Alignment.CenterVertically) {
        Tile(art, 52.dp)
        Column(Modifier.weight(1f)) {
            T(title, Type.strong.copy(fontSize = Type.title.fontSize * .82f, lineHeight = Type.title.lineHeight * .9f))
            if (sub != null) T(sub, Type.small)
        }
    }

@Composable
fun SendSheet(c: Computer, onPhotos: () -> Unit, onFiles: () -> Unit, onClip: () -> Unit, onClose: () -> Unit) {
    BackHandler(onBack = onClose)
    Sheet(stringResource(R.string.send_to, c.label), onClose) {
        Choice(R.drawable.f_photo, stringResource(R.string.pick_photos), onClick = onPhotos)
        Choice(R.drawable.f_file, stringResource(R.string.pick_files), onClick = onFiles)
        Choice(R.drawable.art_clipboard, stringResource(R.string.pick_clip), onClick = onClip)
    }
}
