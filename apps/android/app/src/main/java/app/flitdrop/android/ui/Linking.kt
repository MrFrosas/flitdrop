package app.flitdrop.android.ui

import android.annotation.SuppressLint
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import app.flitdrop.android.Computer
import app.flitdrop.android.Found
import app.flitdrop.android.R
import app.flitdrop.android.app
import app.flitdrop.android.artOf
import app.flitdrop.android.typedHost
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.MultiFormatReader
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.common.HybridBinarizer
import kotlinx.coroutines.delay
import java.util.concurrent.Executors

/** Viser le code affiché par l'ordinateur. */
@Composable
fun Scan(busy: Boolean, error: String?, onCode: (String) -> Unit, onType: () -> Unit, onBack: () -> Unit) = Look(Night) { Screen {
    IconButton(R.drawable.ic_back, stringResource(R.string.back), Modifier.padding(4.dp), onClick = onBack)
    Column(Modifier.align(Alignment.Center).widthIn(max = 560.dp).fillMaxSize().padding(start = 24.dp, end = 24.dp, top = 52.dp, bottom = 12.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()), Arrangement.Center, Alignment.CenterHorizontally) {
            Heading(stringResource(R.string.scan_title), Type.hero.copy(fontSize = 28.sp, lineHeight = 33.sp))
            Spacer(Modifier.height(20.dp))
            val shape = RoundedCornerShape(28.dp)
            Box(Modifier.widthIn(max = 340.dp).fillMaxWidth().aspectRatio(1f).clip(shape).background(Color(0xFF04103A)).border(3.dp, Color.White.copy(alpha = .9f), shape)) {
                Camera(onCode)
                if (busy) Box(Modifier.fillMaxSize().background(Color(0xCC06103E)), Alignment.Center) { T(R.string.linking, Type.title) }
            }
            Spacer(Modifier.height(20.dp))
            Note(error ?: stringResource(R.string.scan_hint), error != null)
        }
        Quiet(stringResource(R.string.scan_type), Modifier.padding(top = 8.dp), onClick = onType)
    }
} }

@Composable
private fun Note(text: String, warn: Boolean) =
    T(text, Type.body, Modifier.semantics { if (warn) liveRegion = LiveRegionMode.Polite }, if (warn) Ink.danger else Ink.muted, TextAlign.Center)

@Composable
private fun Camera(onCode: (String) -> Unit) {
    val context = LocalContext.current
    val owner = LocalLifecycleOwner.current
    val found by rememberUpdatedState(onCode)
    val view = remember { PreviewView(context).apply { implementationMode = PreviewView.ImplementationMode.COMPATIBLE; importantForAccessibility = android.view.View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS } }
    AndroidView({ view }, Modifier.fillMaxSize())
    DisposableEffect(owner) {
        val thread = Executors.newSingleThreadExecutor()
        val main = ContextCompat.getMainExecutor(context)
        val future = ProcessCameraProvider.getInstance(context)
        var provider: ProcessCameraProvider? = null
        var closed = false
        future.addListener({
            val p = runCatching { future.get() }.getOrNull() ?: return@addListener
            if (closed) return@addListener
            provider = p
            val size = ResolutionSelector.Builder().setResolutionStrategy(ResolutionStrategy(android.util.Size(1280, 720), ResolutionStrategy.FALLBACK_RULE_CLOSEST_HIGHER_THEN_LOWER)).build()
            val analysis = ImageAnalysis.Builder().setResolutionSelector(size).setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST).build()
            val reader = QrReader()
            analysis.setAnalyzer(thread) { img -> img.use { reader.read(it) }?.let { t -> main.execute { found(t) } } }
            val preview = Preview.Builder().build().apply { surfaceProvider = view.surfaceProvider }
            runCatching {
                p.unbindAll()
                val cam = if (p.hasCamera(CameraSelector.DEFAULT_BACK_CAMERA)) CameraSelector.DEFAULT_BACK_CAMERA else CameraSelector.DEFAULT_FRONT_CAMERA
                p.bindToLifecycle(owner, cam, preview, analysis)
            }
        }, main)
        onDispose {
            closed = true
            provider?.unbindAll()
            thread.shutdown()
        }
    }
}

/** QR code lu sur le téléphone même (ZXing) : aucune image ne part nulle part. */
class QrReader {
    private val reader = MultiFormatReader().apply { setHints(mapOf(DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE), DecodeHintType.ALSO_INVERTED to true)) }

    fun read(img: ImageProxy): String? {
        val y = img.planes[0]
        val bytes = ByteArray(y.buffer.remaining()).also { y.buffer.get(it) }
        return read(bytes, y.rowStride, img.width, img.height)
    }

    fun read(y: ByteArray, stride: Int, width: Int, height: Int): String? = try {
        // la dernière ligne peut être plus courte que les autres
        val rows = minOf(height, y.size / stride)
        reader.decodeWithState(BinaryBitmap(HybridBinarizer(PlanarYUVLuminanceSource(y, stride, rows, 0, 0, width, rows, false)))).text
    } catch (e: Exception) {
        null
    } finally {
        reader.reset()
    }
}

/** Sans appareil photo : les 6 chiffres affichés à côté du code carré. */
@Composable
fun TypeCode(busy: Boolean, error: String?, onLink: (hosts: List<String>, code: String) -> Unit, onBack: () -> Unit) {
    val context = LocalContext.current
    val found by context.app.nearby.all.collectAsStateWithLifecycle()
    val list = found.values.sortedBy { it.name }
    var code by rememberSaveable { mutableStateOf("") }
    var address by rememberSaveable { mutableStateOf("") }
    var tag by rememberSaveable { mutableStateOf<String?>(null) }
    var slow by rememberSaveable { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        while (true) {
            context.app.nearby.look(10_000)
            delay(4000)
            slow = true
            delay(8000)
        }
    }
    val target: Found? = list.singleOrNull() ?: list.firstOrNull { it.tag == tag }
    val hosts = target?.hosts ?: typedHost(address)?.let { listOf(it) }
    val go = { if (code.length == 6 && hosts != null && !busy) onLink(hosts, code) }
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) { runCatching { focus.requestFocus() } }
    // aucun ordinateur trouvé : après les chiffres, on amène à l'adresse (sous le clavier d'un petit écran)
    val needsAddress = code.length == 6 && list.isEmpty() && slow && address.isEmpty()
    val scroll = rememberScrollState()
    val addressFocus = remember { FocusRequester() }
    LaunchedEffect(needsAddress) { if (needsAddress) { delay(150); runCatching { addressFocus.requestFocus() }; delay(400); scroll.animateScrollTo(scroll.maxValue) } }
    Screen {
        IconButton(R.drawable.ic_back, stringResource(R.string.back), Modifier.padding(4.dp), onClick = onBack)
        Column(Modifier.align(Alignment.Center).widthIn(max = 560.dp).fillMaxSize().imePadding().padding(start = 24.dp, end = 24.dp, top = 52.dp, bottom = 16.dp), horizontalAlignment = Alignment.CenterHorizontally) {
            Column(Modifier.weight(1f).fadeBottom().verticalScroll(scroll).padding(bottom = 20.dp), Arrangement.spacedBy(16.dp, Alignment.CenterVertically), Alignment.CenterHorizontally) {
                Heading(stringResource(R.string.code_title), Type.hero.copy(fontSize = 28.sp, lineHeight = 33.sp))
                Note(error ?: stringResource(R.string.code_hint), error != null)
                Digits(code, focus, { code = it }, go)
                when {
                    list.size > 1 -> {
                        T(R.string.code_which, Type.strong)
                        list.forEach { f ->
                            val on = f.tag == tag
                            Row(Modifier.fillMaxWidth().glass().background(if (on) Ink.accent.copy(alpha = .16f) else Color.Transparent).selectable(on, role = Role.RadioButton) { tag = f.tag }.padding(12.dp), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
                                Art(artOf(f.platform), 40.dp)
                                T(f.name, Type.strong)
                            }
                        }
                    }
                    target != null -> T(stringResource(R.string.code_found, target.name), color = Ink.good)
                    !slow -> T(R.string.code_searching)
                    else -> Address(address, addressFocus, { address = it }, go)
                }
            }
            Primary(stringResource(if (busy) R.string.linking else R.string.code_link), Modifier.padding(top = 12.dp), code.length == 6 && hosts != null && !busy) { go() }
        }
    }
}

@Composable
private fun Digits(code: String, focus: FocusRequester, onChange: (String) -> Unit, onDone: () -> Unit) {
    val label = stringResource(R.string.code_field)
    BasicTextField(
        code, { v -> onChange(v.filter(Char::isDigit).take(6)) },
        Modifier.widthIn(max = 380.dp).fillMaxWidth().focusRequester(focus).semantics { contentDescription = label },
        textStyle = Type.hero, singleLine = true, cursorBrush = SolidColor(Color.Transparent),
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.NumberPassword, imeAction = ImeAction.Done), keyboardActions = KeyboardActions { onDone() },
        decorationBox = {
            Row(Modifier.fillMaxWidth(), Arrangement.spacedBy(8.dp)) {
                repeat(6) { i ->
                    val shape = RoundedCornerShape(14.dp)
                    Box(
                        Modifier.weight(1f).padding(start = if (i == 3) 8.dp else 0.dp).heightIn(min = 62.dp).clip(shape).background(Ink.panel).border(if (i == code.length) 2.dp else 1.dp, if (i == code.length) Ink.accent else Ink.hair, shape),
                        Alignment.Center,
                    ) { T(code.getOrNull(i)?.toString().orEmpty(), Type.hero.copy(fontSize = 28.sp)) }
                }
            }
        },
    )
}

@Composable
private fun Address(value: String, focus: FocusRequester, onChange: (String) -> Unit, onDone: () -> Unit) {
    val label = stringResource(R.string.code_address)
    Column(Modifier.widthIn(max = 380.dp).fillMaxWidth(), Arrangement.spacedBy(8.dp), Alignment.CenterHorizontally) {
        T(label, Type.small, align = TextAlign.Center)
        BasicTextField(
            value, { onChange(it.take(60)) }, Modifier.fillMaxWidth().focusRequester(focus).glass(RoundedCornerShape(14.dp)).padding(16.dp).semantics { contentDescription = label },
            textStyle = Type.strong.copy(color = Ink.text, textAlign = TextAlign.Center), singleLine = true, cursorBrush = SolidColor(Ink.accent),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Done, autoCorrectEnabled = false), keyboardActions = KeyboardActions { onDone() },
        )
    }
}

/** Relié : on voit l'ordinateur, son nom, et quoi faire maintenant. */
@Composable
fun Linked(c: Computer, onOk: () -> Unit) = Screen {
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val art = minOf(maxWidth * .7f, maxHeight * .42f, 340.dp)
        Column(Modifier.align(Alignment.Center).widthIn(max = 560.dp).fillMaxSize().padding(horizontal = 24.dp, vertical = 16.dp), horizontalAlignment = Alignment.CenterHorizontally) {
            Column(Modifier.weight(1f).verticalScroll(rememberScrollState()), Arrangement.Center, Alignment.CenterHorizontally) {
                Art(artOf(c.platform), art)
                Spacer(Modifier.height(16.dp))
                Heading(stringResource(R.string.linked_title, c.label))
                Spacer(Modifier.height(10.dp))
                T(R.string.linked_sub, align = TextAlign.Center)
            }
            Primary(stringResource(R.string.linked_ok), Modifier.padding(top = 12.dp), onClick = onOk)
        }
    }
}
