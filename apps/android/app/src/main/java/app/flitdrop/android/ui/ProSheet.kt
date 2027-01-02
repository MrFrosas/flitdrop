package app.flitdrop.android.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import app.flitdrop.android.Computer
import app.flitdrop.android.R
import app.flitdrop.android.Step
import app.flitdrop.android.app

// L'ambre est la couleur de Pro, et de rien d'autre (comme sur l'ordinateur).
private val Amber = Brush.linearGradient(listOf(Color(0xFFFFB224), Color(0xFFFF8F4D)))
private val OnAmber = Color(0xFF2A1500)

/** Petite entrée vers Pro : présente, jamais insistante. */
@Composable
fun ProPill(text: String, modifier: Modifier = Modifier, onClick: () -> Unit) =
    Box(modifier.press(onClick = onClick).heightIn(min = 48.dp), Alignment.Center) {
        Box(Modifier.clip(CircleShape).background(Amber).padding(horizontal = 16.dp, vertical = 8.dp)) { T(text, Type.strong.copy(fontSize = 14.sp, lineHeight = 18.sp), color = OnAmber, lines = 1) }
    }

@Composable
private fun ProButton(text: String, enabled: Boolean, onClick: () -> Unit) =
    Box(
        Modifier.widthIn(max = 420.dp).fillMaxWidth().alpha(if (enabled) 1f else .6f).press(enabled = enabled, onClick = onClick)
            .clip(CircleShape).background(Amber).heightIn(min = 60.dp).padding(horizontal = 24.dp, vertical = 14.dp),
        Alignment.Center,
    ) { T(text, Type.strong.copy(fontSize = 18.sp, lineHeight = 24.sp), color = OnAmber, align = TextAlign.Center) }

/** Ce que Pro donne, le prix, un bouton. */
@Composable
fun ProSheet(c: Computer, onBuy: () -> Unit, onClose: () -> Unit) {
    val pro = LocalContext.current.app.pro
    val step by pro.step.collectAsStateWithLifecycle()
    val price by pro.price.collectAsStateWithLifecycle()
    val bought by pro.bought.collectAsStateWithLifecycle()
    BackHandler(onBack = onClose)
    Sheet(stringResource(if (step == Step.Done) R.string.pro_done else R.string.pro_open), onClose) {
        if (step != Step.Done) T(R.string.pro_sub, align = TextAlign.Center)
        Column(Modifier.padding(vertical = 4.dp).fillMaxWidth().glass().padding(20.dp), Arrangement.spacedBy(16.dp)) {
            listOf(R.string.pro_files, R.string.pro_devices, R.string.pro_clip, R.string.pro_months).forEach { Gain(stringResource(it)) }
        }
        val trouble = when (step) {
            Step.Pending -> R.string.pro_pending
            Step.Away -> R.string.pro_away
            Step.Offline -> R.string.pro_offline
            Step.Later -> R.string.pro_later
            Step.Refused -> R.string.pro_refused
            Step.Devices -> R.string.pro_toomany
            else -> null
        }
        if (trouble != null) T(trouble, Type.small, Modifier.padding(horizontal = 8.dp).semantics { liveRegion = LiveRegionMode.Polite }, if (step == Step.Refused || step == Step.Devices) Ink.danger else Ink.text, TextAlign.Center)
        when {
            step == Step.Done -> Primary(stringResource(R.string.pro_ok), onClick = onClose)
            step == Step.Working -> ProButton(stringResource(R.string.pro_working), false) {}
            bought?.pending == false -> ProButton(stringResource(R.string.pro_unlock, c.label), true, onBuy)
            step != Step.Pending -> ProButton(stringResource(R.string.pro_buy, price.orEmpty()), price != null, onBuy)
        }
        if (step == Step.Offer && bought == null) T(R.string.pro_note, Type.small, align = TextAlign.Center)
    }
}

@Composable
private fun Gain(text: String) = Row(Modifier.fillMaxWidth(), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
    Box(Modifier.size(24.dp).clip(CircleShape).background(Amber).drawBehind {
        val p = Path().apply { moveTo(size.width * .3f, size.height * .52f); lineTo(size.width * .45f, size.height * .66f); lineTo(size.width * .71f, size.height * .37f) }
        drawPath(p, OnAmber, style = Stroke(2.2.dp.toPx(), cap = StrokeCap.Round, join = StrokeJoin.Round))
    })
    T(text, Type.strong, Modifier.weight(1f))
}
