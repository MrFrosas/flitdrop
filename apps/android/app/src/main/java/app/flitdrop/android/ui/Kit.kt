package app.flitdrop.android.ui

import androidx.annotation.DrawableRes
import androidx.annotation.StringRes
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.takeOrElse
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.flitdrop.android.Kind
import app.flitdrop.android.R

// Mêmes jetons que l'app iPhone (apps/ios/Shared/Look.swift) : une pièce
// claire, bleu nuit quand le téléphone est en sombre.
@Immutable
class Palette(
    val night: Boolean, val skyTop: Color, val skyEnd: Color, val halo: Color,
    val text: Color, val muted: Color, val accent: Color, val link: Color, val panel: Color, val hair: Color, val good: Color, val danger: Color,
)

val Day = Palette(
    false, Color(0xFFDCE9FF), Color(0xFFF6F9FF), Color(0xFFB9D6FF),
    Color(0xFF0D1B3E), Color(0xFF46557F), Color(0xFF1458F5), Color(0xFF1049CF), Color(0xD6FFFFFF), Color(0x1A0D1B3E), Color(0xFF18B877), Color(0xFFB3261E),
)
val Night = Palette(
    true, Color(0xFF10204F), Color(0xFF0A1022), Color(0xBF1E449F),
    Color(0xFFEEF3FF), Color(0xFFB7C4E8), Color(0xFF3A6FF8), Color(0xFF8FB2FF), Color(0x14FFFFFF), Color(0x24FFFFFF), Color(0xFF3DDC97), Color(0xFFFFB4A6),
)

private val LocalInk = staticCompositionLocalOf { Day }
val Ink: Palette @Composable @ReadOnlyComposable get() = LocalInk.current

/** Suit le thème clair ou nuit du téléphone ; `palette` pour l'écran qui reste sombre (viser le code). */
@Composable
fun Look(palette: Palette = if (isSystemInDarkTheme()) Night else Day, content: @Composable () -> Unit) = CompositionLocalProvider(LocalInk provides palette, content = content)

private val Display = FontFamily(Font(R.font.bricolage_semibold, FontWeight.SemiBold), Font(R.font.bricolage_bold, FontWeight.Bold))
private val Body = FontFamily(Font(R.font.onest_regular, FontWeight.Normal), Font(R.font.onest_medium, FontWeight.Medium), Font(R.font.onest_semibold, FontWeight.SemiBold))

object Type {
    val hero = TextStyle(fontFamily = Display, fontWeight = FontWeight.Bold, fontSize = 34.sp, lineHeight = 39.sp)
    val title = TextStyle(fontFamily = Display, fontWeight = FontWeight.SemiBold, fontSize = 22.sp, lineHeight = 27.sp)
    val body = TextStyle(fontFamily = Body, fontSize = 16.sp, lineHeight = 23.sp)
    val strong = TextStyle(fontFamily = Body, fontWeight = FontWeight.SemiBold, fontSize = 16.sp, lineHeight = 22.sp)
    val small = TextStyle(fontFamily = Body, fontSize = 14.sp, lineHeight = 20.sp)
}

@Composable
fun T(text: String, style: TextStyle = Type.body, modifier: Modifier = Modifier, color: Color = Color.Unspecified, align: TextAlign = TextAlign.Start, lines: Int = Int.MAX_VALUE) =
    BasicText(text, modifier, style.copy(color = color.takeOrElse { if (style.fontWeight == null) Ink.muted else Ink.text }, textAlign = align), overflow = TextOverflow.Ellipsis, maxLines = lines)

@Composable
fun T(@StringRes text: Int, style: TextStyle = Type.body, modifier: Modifier = Modifier, color: Color = Color.Unspecified, align: TextAlign = TextAlign.Start) =
    T(stringResource(text), style, modifier, color, align)

@Composable
fun Heading(text: String, style: TextStyle = Type.hero, modifier: Modifier = Modifier, align: TextAlign = TextAlign.Center) =
    T(text, style, modifier.semantics { heading() }, align = align)

/** Le ciel de Flitdrop : un dégradé et une lumière derrière l'objet, immobiles. */
@Composable
fun Modifier.world(): Modifier {
    val ink = Ink
    return drawWithCache {
        val sky = Brush.verticalGradient(listOf(ink.skyTop, ink.skyEnd))
        val halo = Brush.radialGradient(listOf(ink.halo, ink.halo.copy(alpha = 0f)), Offset(size.width / 2, size.height * .22f), 420.dp.toPx())
        onDrawBehind {
            drawRect(sky)
            drawRect(halo)
        }
    }
}

/** Écran entier : décor, marges sûres, contenu centré et jamais trop large. */
@Composable
fun Screen(modifier: Modifier = Modifier, content: @Composable BoxScope.() -> Unit) =
    Box(modifier.fillMaxSize().world().windowInsetsPadding(WindowInsets.safeDrawing), content = content)

/** Toucher : le bouton s'enfonce un peu, rien de plus. */
@Composable
fun Modifier.press(label: String? = null, role: Role = Role.Button, enabled: Boolean = true, onClick: () -> Unit): Modifier {
    val source = remember { MutableInteractionSource() }
    val down by source.collectIsPressedAsState()
    val scale by animateFloatAsState(if (down) .97f else 1f, tween(120), label = "press")
    return graphicsLayer { scaleX = scale; scaleY = scale }.clickable(source, null, enabled, label, role, onClick)
}

@Composable
fun Primary(text: String, modifier: Modifier = Modifier, enabled: Boolean = true, onClick: () -> Unit) =
    Box(
        modifier.widthIn(max = 420.dp).fillMaxWidth().alpha(if (enabled) 1f else .5f).press(enabled = enabled, onClick = onClick)
            .clip(CircleShape).background(Ink.accent).heightIn(min = 60.dp).padding(horizontal = 24.dp, vertical = 14.dp),
        Alignment.Center,
    ) { T(text, Type.strong.copy(fontSize = 18.sp, lineHeight = 24.sp), color = Color.White, align = TextAlign.Center) }

@Composable
fun Quiet(text: String, modifier: Modifier = Modifier, color: Color = Ink.link, onClick: () -> Unit) =
    Box(modifier.press(onClick = onClick).heightIn(min = 48.dp).padding(horizontal = 20.dp, vertical = 10.dp), Alignment.Center) { T(text, Type.strong, color = color, align = TextAlign.Center) }

/** Petit bouton dans une ligne (« Ouvrir », « Copier »). */
@Composable
fun Pill(text: String, modifier: Modifier = Modifier, onClick: () -> Unit) =
    Box(modifier.press(onClick = onClick).heightIn(min = 48.dp), Alignment.Center) {
        Box(Modifier.clip(CircleShape).background(Ink.link.copy(alpha = .12f)).padding(horizontal = 16.dp, vertical = 9.dp)) { T(text, Type.strong.copy(fontSize = 14.sp, lineHeight = 18.sp), color = Ink.link, lines = 1) }
    }

@Composable
fun IconButton(@DrawableRes icon: Int, label: String, modifier: Modifier = Modifier, size: Dp = 24.dp, onClick: () -> Unit) =
    Box(modifier.size(48.dp).press(onClick = onClick).semantics { contentDescription = label }, Alignment.Center) { Art(icon, size) }

/** Objet en 3D de Flitdrop ; décoratif, donc muet pour TalkBack. */
@Composable
fun Art(@DrawableRes art: Int, size: Dp, modifier: Modifier = Modifier) =
    Image(painterResource(art), null, modifier.size(size), colorFilter = if (art in Glyphs) ColorFilter.tint(Ink.text) else null)

private val Tiles = Kind.entries.map { it.icon }.toSet() + R.drawable.art_clipboard

/** Objet d'une ligne ; en clair, posé sur un carré bleuté : une feuille blanche se perdrait sur le panneau blanc. */
@Composable
fun Tile(@DrawableRes art: Int, size: Dp) {
    if (Ink.night || art !in Tiles) return Art(art, size)
    Box(Modifier.size(size).clip(RoundedCornerShape(size * .26f)).background(Color(0xFFC4DAFF)), Alignment.Center) { Art(art, size * .84f) }
}

/** Dessins au trait : de la couleur du texte. */
private val Glyphs = setOf(R.drawable.ic_back, R.drawable.ic_close, R.drawable.ic_plus)

@Composable
fun Modifier.glass(shape: Shape = RoundedCornerShape(24.dp)): Modifier = clip(shape).background(Ink.panel).border(1.dp, Ink.hair, shape)

/** La liste s'efface doucement au lieu d'être coupée net par le bouton. */
fun Modifier.fadeBottom(): Modifier = graphicsLayer { compositingStrategy = CompositingStrategy.Offscreen }.drawWithContent {
    drawContent()
    val h = 24.dp.toPx()
    drawRect(Brush.verticalGradient(listOf(Color.Black, Color.Transparent), size.height - h, size.height), Offset(0f, size.height - h), size.copy(height = h), blendMode = BlendMode.DstIn)
}

/** Feuille posée en bas de l'écran (menu Partager, choix de ce qu'on envoie). */
@Composable
fun Sheet(title: String, onClose: () -> Unit, instant: Boolean = false, content: @Composable ColumnScope.() -> Unit) {
    val shown = remember { Animatable(if (instant) 1f else 0f) }
    LaunchedEffect(Unit) { shown.animateTo(1f, tween(320, easing = CubicBezierEasing(.2f, .8f, .2f, 1f))) }
    val close = stringResource(R.string.close)
    Box(Modifier.fillMaxSize()) {
        Box(
            Modifier.fillMaxSize().graphicsLayer { alpha = shown.value }.background(Color(0x80050C20))
                .pointerInput(onClose) { detectTapGestures { onClose() } }
                .semantics { contentDescription = close; onClick { onClose(); true } },
        )
        val shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp)
        Column(
            Modifier.align(Alignment.BottomCenter).widthIn(max = 560.dp).fillMaxWidth()
                .graphicsLayer { translationY = (1 - shown.value) * size.height }
                .clip(shape).world().border(1.dp, Ink.hair, shape)
                .pointerInput(Unit) { detectTapGestures { } }
                .semantics { paneTitle = title }
                .verticalScroll(rememberScrollState())
                .windowInsetsPadding(WindowInsets.navigationBars)
                .padding(start = 20.dp, end = 20.dp, top = 26.dp, bottom = 20.dp),
            Arrangement.spacedBy(12.dp), Alignment.CenterHorizontally,
        ) {
            Heading(title, Type.title, Modifier.padding(bottom = 6.dp))
            content()
        }
    }
}
