package br.com.kennyy.kscreen.nativeclient

import android.net.Uri
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.Crossfade
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.MutableTransitionState
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.slideOutVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.ExperimentalTextApi
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontVariation
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import coil.ImageLoader
import coil.compose.SubcomposeAsyncImage
import coil.decode.ImageDecoderDecoder
import io.livekit.android.renderer.TextureViewRenderer
import io.livekit.android.room.track.CameraPosition
import io.livekit.android.room.track.LocalVideoTrack
import io.livekit.android.util.flow
import livekit.org.webrtc.RendererCommon
import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import android.content.pm.ActivityInfo
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.animate
import androidx.compose.animation.core.animateRectAsState
import androidx.compose.animation.core.spring
import androidx.compose.animation.expandVertically
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.gestures.Orientation
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.gestures.rememberScrollableState
import androidx.compose.foundation.gestures.scrollable
import androidx.compose.runtime.snapshots.SnapshotStateMap
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.input.pointer.positionChanged
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.constrainHeight
import androidx.compose.ui.unit.constrainWidth
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.zIndex
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.math.abs
import kotlin.math.roundToInt

private val Background = Color(0xff0b0c0e)
private val HomeBackground = Color(0xff0d0d0d)
private val Panel = Color(0xff121316)
private val Card = Color(0xff18191d)
private val Input = Color(0xff1b1c21)
private val Line = Color(0xff26272e)
private val Muted = Color(0xff9a9ba5)
private val Soft = Color(0xff5e606b)
private val TextColor = Color(0xfff2f2f5)
private val Pink = Color(0xfff53f5f)
private val Accent = Color(0xffe8365d)
private val Discord = Color(0xff5865f2)
private val Green = Color(0xff23a55a)
// Values below are the computed styles of the web client at phone width (src/style.css, chat.css, settings.css).
private val Danger = Color(0xfff23f43)
private val Hairline = TextColor.copy(alpha = .07f)
private val FieldBackground = Color(0xff070809)
private val SheetBackground = Color(0xff141517)
private val DockIcon = Color(0xffd2d3dc)
private val TopbarIcon = Color(0xffb5bac1)
private val SwitchOff = Color(0xff4e5058)
private val SettingsNav = Color(0xff090a0b)
private val ChatText = Color(0xffdbdee1)
private val ChatMuted = Color(0xff949ba4)
private val ChatFaint = Color(0xff6d6f78)
private val ChatInput = Color(0xff1e1f24)
private val ChatTitle = Color(0xfff2f3f5)
@OptIn(ExperimentalTextApi::class)
private val Inter = FontFamily(
    Font(R.font.inter, weight = FontWeight.Normal, variationSettings = FontVariation.Settings(FontVariation.weight(400))),
    Font(R.font.inter, weight = FontWeight.Medium, variationSettings = FontVariation.Settings(FontVariation.weight(500))),
    Font(R.font.inter, weight = FontWeight.SemiBold, variationSettings = FontVariation.Settings(FontVariation.weight(600))),
    Font(R.font.inter, weight = FontWeight.Bold, variationSettings = FontVariation.Settings(FontVariation.weight(700))),
    Font(R.font.inter, weight = FontWeight.ExtraBold, variationSettings = FontVariation.Settings(FontVariation.weight(800)))
)
private val Brand = FontFamily(Font(R.font.k2d_bold, FontWeight.Bold))
private val DefaultAvatar = R.drawable.avatar_1
private val Avatars = intArrayOf(R.drawable.avatar_1, R.drawable.avatar_2, R.drawable.avatar_3, R.drawable.avatar_4,
    R.drawable.avatar_5, R.drawable.avatar_6, R.drawable.avatar_7, R.drawable.avatar_8)
private val profileColors = listOf("#F53F5F", "#5865F2", "#23A55A", "#F0B232", "#00A8FC", "#D58AFF")
private val LocalFormField = staticCompositionLocalOf { false }
private val LocalGifLoader = staticCompositionLocalOf<ImageLoader> { error("Imagem indisponível.") }

@Composable
private fun tr(pt: String, en: String): String = if (LocalConfiguration.current.locales[0].language == "pt") pt else en

@Composable
internal fun KScreen(
    model: RoomModel,
    open: (Uri) -> Unit,
    askMic: () -> Unit,
    askCamera: () -> Unit,
    shareScreen: () -> Unit,
    invite: (String) -> Unit
) {
    var panel by remember { mutableStateOf<String?>(null) }
    var create by remember { mutableStateOf(false) }
    var guest by remember { mutableStateOf(false) }
    var leave by remember { mutableStateOf(false) }
    var profile by remember { mutableStateOf(false) }
    val user = model.user
    val room = model.room
    val context = LocalContext.current.applicationContext
    val imageLoader = remember(context) { ImageLoader.Builder(context).components { add(ImageDecoderDecoder.Factory()) }.build() }

    MaterialTheme(
        colorScheme = darkColorScheme(background = Background, surface = Panel,
            onBackground = TextColor, onSurface = TextColor, primary = Accent, secondary = Muted),
        typography = Typography(bodyMedium = TextStyle(fontFamily = Inter, fontSize = 14.sp))
    ) {
        CompositionLocalProvider(LocalGifLoader provides imageLoader) {
            val backdrop by animateColorAsState(if (room == null) HomeBackground else Background, tween(300), label = "backdrop")
            // Fullscreen black can extend behind the cutout. The video and controls handle their own safe area.
            Box(Modifier.fillMaxSize().background(backdrop)
                .then(if (cardFullscreen) Modifier else Modifier.safeDrawingPadding().imePadding())) {

                BackHandler(room != null) { leave = true }
                val screen = when {
                    room != null && user != null -> Screen("room", room, user)
                    user != null -> Screen("home", null, user)
                    model.busy && !guest -> Screen("loading")
                    else -> Screen("login")
                }
                // Login → home → call: a crossfade, never a cut. contentKey keeps a profile edit
                // or a roster change from fading the same screen again.
                AnimatedContent(screen, Modifier.fillMaxSize(), contentKey = { it.kind }, label = "screen",
                    transitionSpec = { fadeIn(tween(300, easing = WebEase)) togetherWith fadeOut(tween(200)) }) { current ->
                    Box(Modifier.fillMaxSize()) {
                        when (current.kind) {
                            "room" -> RoomScreen(model, current.room!!, current.user!!, askMic, askCamera, shareScreen,
                                { invite(current.room) }, { panel = it }, { leave = true })
                            "home" -> Home(current.user!!, model.busy, open, { create = true }, { model.join(it) },
                                { panel = "list" }, { profile = true }, model::logout)
                            "loading" -> CircularProgressIndicator(Modifier.size(28.dp).align(Alignment.Center), strokeWidth = 3.dp)
                            else -> Login(open, { model.discord(open) }, { guest = true })
                        }
                    }
                }
                // The settings keep their last page while they fade out.
                var settingsPage by remember { mutableStateOf("list") }
                panel?.let { settingsPage = it }
                AnimatedVisibility(panel != null && user != null, Modifier.fillMaxSize(),
                    enter = fadeIn(tween(250, easing = WebEase)), exit = fadeOut(tween(180))) {
                    Settings(model, settingsPage, { panel = it }, { panel = null }, { profile = true },
                        Modifier.animateEnterExit(enter = scaleIn(tween(300, easing = WebEase), initialScale = .95f),
                            exit = scaleOut(tween(180), targetScale = .95f)))
                }

                if (guest && user == null) GuestDialog({ guest = false }) { name, image, color ->
                    model.guest(name, image, color)
                    guest = false
                }
                if (create) CreateDialog({ create = false }) { code, password, size ->
                    create = false
                    model.create(code, password, size)
                }
                if (profile && user != null) ProfileDialog(user, { profile = false }) { name, color ->
                    profile = false
                    model.editProfile(name, color)
                }
                model.passwordRoom?.let { PasswordDialog(it, model::dismissPassword) { password -> model.join(it, password) } }
                if (room == null && !model.busy && panel == null && !guest && !create && !profile && model.passwordRoom == null) {
                    model.releaseUpdate?.let { release ->
                        Sheet(tr("Atualização disponível", "Update available"), model::dismissReleaseUpdate,
                            tr("Ver no GitHub", "View on GitHub"), {
                                model.dismissReleaseUpdate()
                                open(Uri.parse(release.url))
                            }, maxCardWidth = 440, cancelLabel = tr("Agora não", "Not now")) {
                            Label(tr("A versão ${release.version} está disponível. Manter o aplicativo atualizado pode resolver bugs e melhorar a estabilidade :D",
                                "Version ${release.version} is available. Keeping the app up to date can fix bugs and improve stability :D"),
                                color = Muted, maxLines = Int.MAX_VALUE)
                        }
                    }
                }
                if (leave) Sheet(tr("Sair da chamada?", "Leave the call?"), { leave = false },
                    tr("Sair", "Leave"), { leave = false; model.leave() }, maxCardWidth = 440) {
                    Label(tr("Você será desconectado e voltará para a tela inicial.", "You’ll disconnect and return to the home screen."), color = Muted)
                }
                // Web .toast: above the dock in a call, above the user dock on the home screen. It rises
                // in (toast-in) and keeps its text while it fades away.
                var toast by remember { mutableStateOf("") }
                model.error?.let { toast = it }
                AnimatedVisibility(model.error != null,
                    Modifier.align(Alignment.BottomCenter).padding(bottom = if (room == null) 120.dp else 72.dp, start = 16.dp, end = 16.dp),
                    enter = fadeIn(tween(200, easing = WebEase)) + slideInVertically(tween(200, easing = WebEase)) { it / 3 } +
                        scaleIn(tween(200, easing = WebEase), initialScale = .96f),
                    exit = fadeOut(tween(200)) + slideOutVertically(tween(200)) { it / 3 } + scaleOut(tween(200), targetScale = .96f)) {
                    Box(Modifier.clip(RoundedCornerShape(8.dp)).background(Color(0xf018191d)).border(1.dp, Accent, RoundedCornerShape(8.dp))
                        .clickable(onClick = model::dismissError).padding(horizontal = 18.dp, vertical = 10.dp)) {
                        Text(toast, color = Color.White, fontFamily = Inter, fontWeight = FontWeight.Medium, fontSize = 13.sp,
                            textAlign = TextAlign.Center, maxLines = 3, overflow = TextOverflow.Ellipsis)
                    }
                }
                model.error?.let { LaunchedEffect(it) { kotlinx.coroutines.delay(6500); model.dismissError() } }
            }
        }
    }
}

@Composable
@OptIn(ExperimentalLayoutApi::class)
private fun Login(open: (Uri) -> Unit, discord: () -> Unit, guest: () -> Unit) {
    BoxWithConstraints(Modifier.fillMaxSize().background(Color(0xff0a0a0a))) {
        val wide = maxWidth > 900.dp && maxWidth > maxHeight * (4f / 3f)
        val short = maxHeight <= 520.dp
        val viewportHeight = maxHeight
        val sideBySide = maxWidth > 520.dp
        val panelWidth = (480.dp + (maxWidth - 480.dp) * (1.19f / 2.39f)).coerceAtMost(770.dp)
        Row(Modifier.fillMaxSize()) {
            if (wide) Image(painterResource(R.drawable.login_splash), null,
                Modifier.weight(1f).fillMaxHeight(), alignment = Alignment.CenterStart, contentScale = ContentScale.Crop)
            val panel = if (wide) Modifier.width(panelWidth) else Modifier.weight(1f)
            Column(panel.verticalScroll(rememberScrollState()).heightIn(min = viewportHeight).padding(
                horizontal = if (wide && !short) 90.dp else 24.dp,
                vertical = if (short) 20.dp else if (wide) 70.dp else 40.dp
            ), verticalArrangement = Arrangement.SpaceBetween) {
                Text(buildAnnotatedString { withStyle(SpanStyle(color = Pink)) { append("k") }; append("ennyy") },
                    fontFamily = Brand, fontWeight = FontWeight.Bold, color = TextColor,
                    fontSize = if (short) 30.sp else 42.sp, letterSpacing = (-1.5).sp)
                Column(Modifier.padding(vertical = if (short) 12.dp else 16.dp)) {
                    Text(tr("Faça login para continuar", "Sign in to continue"), fontSize = if (short) 24.sp else 36.sp, lineHeight = if (short) 26.4.sp else 39.6.sp,
                        letterSpacing = if (short) (-0.72).sp else (-1.08).sp, fontFamily = Inter, color = TextColor, fontWeight = FontWeight.Bold, modifier = Modifier.padding(bottom = if (short) 16.dp else 32.dp))
                    if (sideBySide) {
                        Row(Modifier.widthIn(max = 680.dp), horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                            Action(tr("Entrar com Discord", "Sign in with Discord"), discord, Modifier.weight(1f), Discord, height = 54, fontSize = 16, radius = 8, gap = 12) { Icon(painterResource(R.drawable.original_discord), null, Modifier.size(20.dp), tint = Color.White) }
                            Action(tr("Entrar como convidado", "Continue as guest"), guest, Modifier.weight(1f), Color.Transparent, height = 54, fontSize = 16, radius = 8)
                        }
                    } else {
                        Action(tr("Entrar com Discord", "Sign in with Discord"), discord, Modifier.fillMaxWidth(), Discord, height = 54, fontSize = 16, radius = 8, gap = 12) { Icon(painterResource(R.drawable.original_discord), null, Modifier.size(20.dp), tint = Color.White) }
                        Spacer(Modifier.height(16.dp))
                        Action(tr("Entrar como convidado", "Continue as guest"), guest, Modifier.fillMaxWidth(), Color.Transparent, height = 54, fontSize = 16, radius = 8)
                    }
                    FlowRow(Modifier.padding(top = if (short) 12.dp else 24.dp), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                        Label(tr("Ao entrar você concorda com os", "By signing in you agree to the"), color = Muted, size = 14)
                        Label(tr("Termos de Uso", "Terms of Use"), color = Pink, size = 14,
                            modifier = Modifier.clickable { open(Uri.parse("https://kennyy.com.br/kscreen/terms.html")) })
                    }
                }
                Row(Modifier.padding(top = if (short) 12.dp else 32.dp), horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                    listOf(
                        Triple("X (Twitter)", "https://x.com/konnyoung", R.drawable.social_x),
                        Triple("YouTube", "https://youtube.com/@konnyoung", R.drawable.social_youtube),
                        Triple("GitHub", "https://github.com/konnyoung", R.drawable.social_github)
                    ).forEach { (name, url, icon) ->
                        Box(Modifier.size(if (short) 40.dp else 48.dp).clip(CircleShape).border(1.dp, Line, CircleShape)
                            .clickable { open(Uri.parse(url)) }, contentAlignment = Alignment.Center) {
                            Icon(painterResource(icon), name, Modifier.size(22.dp), tint = Muted)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun Home(user: Person, busy: Boolean, open: (Uri) -> Unit, create: () -> Unit,
    join: (String) -> Unit, settings: () -> Unit, profile: () -> Unit, logout: () -> Unit) {
    var code by remember { mutableStateOf("") }
    BoxWithConstraints(Modifier.fillMaxSize().background(HomeBackground).padding(horizontal = 20.dp)) {
        val short = maxHeight <= 520.dp || maxHeight.value / androidx.compose.ui.platform.LocalDensity.current.fontScale < 520f
        @Composable fun Form(modifier: Modifier) {
            Column(modifier.widthIn(max = 327.dp).fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) {
                Text(buildAnnotatedString { withStyle(SpanStyle(color = Pink)) { append("k") }; append("Screen") },
                    fontFamily = Brand, fontWeight = FontWeight.Bold, color = Color.White, fontSize = if (short) 44.sp else 58.sp,
                    style = TextStyle(lineHeight = if (short) 44.sp else 58.sp, lineHeightStyle = androidx.compose.ui.text.style.LineHeightStyle(androidx.compose.ui.text.style.LineHeightStyle.Alignment.Center, androidx.compose.ui.text.style.LineHeightStyle.Trim.None)),
                    letterSpacing = (-1.5).sp, modifier = Modifier.padding(bottom = if (short) 18.dp else 28.dp))
                Action(tr("Criar sala", "Create room"), create, Modifier.fillMaxWidth(), Pink, enabled = !busy)
                Label(tr("Entrar em uma sala", "Join a room"), color = Color(0xff737373), weight = FontWeight.Medium,
                    modifier = Modifier.fillMaxWidth().padding(top = 26.dp, bottom = 10.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    Field(code, { code = it.take(180) }, "xxx-xxx-xxx", Modifier.weight(1f), center = true,
                        description = tr("Código da sala", "Room code"), done = { if (!busy) join(code) }, home = true)
                    Action("OK", { join(code) }, Modifier.width(84.dp), Pink, enabled = !busy)
                }
                Spacer(Modifier.height(24.dp))
                Action(tr("Melhor bot de música", "Best music bot"), { open(Uri.parse("https://kennyy.com.br")) },
                    Modifier.fillMaxWidth(), Pink) {
                    Image(painterResource(R.drawable.kennyy), null, Modifier.size(24.dp))
                }
                Spacer(Modifier.height(8.dp))
                Action(tr("Código-fonte", "Source code"), { open(Uri.parse("https://github.com/konnyoung/kscreen")) },
                    Modifier.fillMaxWidth(), Color(0xff23272f)) { Icon(painterResource(R.drawable.original_github), null, Modifier.size(24.dp), tint = Color.White) }
            }
        }
        @Composable fun UserDock(modifier: Modifier) {
            Row(modifier
                .clip(RoundedCornerShape(30.dp)).background(Color(0x99141414))
                .border(1.dp, Color.White.copy(alpha = .06f), RoundedCornerShape(30.dp)).padding(start = 8.dp, end = 14.dp, top = 6.dp, bottom = 6.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Avatar(user, 45, Modifier.clickable(onClick = profile), background = Color(0xff1c1c1f), outline = Color.White.copy(alpha = .1f))
                Label(user.name, size = 15, weight = FontWeight.SemiBold, color = Color.White,
                    maxLines = 1, modifier = Modifier.weight(1f, fill = false).widthIn(max = 190.dp).clickable(onClick = profile))
                IconAction(R.drawable.original_settings, tr("Configurações", "Settings"), settings, tint = Color(0xff6e6e6e), size = 32, glyph = 20, radius = 6)
                IconAction(R.drawable.web_logout, tr("Sair da conta", "Sign out"), logout, tint = Color(0xff6e6e6e), size = 32, glyph = 20, radius = 6)
            }
        }
        // Keep the text field mounted when the keyboard shrinks the viewport.
        val viewportHeight = maxHeight
        Layout(
            content = { Form(Modifier); UserDock(Modifier) },
            modifier = Modifier.fillMaxWidth().verticalScroll(rememberScrollState())
        ) { measurables, constraints ->
            val available = viewportHeight.roundToPx()
            val children = constraints.copy(minWidth = 0, minHeight = 0)
            val form = measurables[0].measure(children)
            val dock = measurables[1].measure(children)
            val inset = 20.dp.roundToPx()
            val gap = 24.dp.roundToPx()
            val centeredForm = (available - form.height) / 2 - 15.dp.roundToPx()
            val bottomDock = available - dock.height - 36.dp.roundToPx()
            val compact = short || centeredForm < 0 || centeredForm + form.height + gap > bottomDock
            val height = if (compact) maxOf(available, 2 * inset + form.height + gap + dock.height) else available
            layout(constraints.maxWidth, height) {
                form.placeRelative((constraints.maxWidth - form.width) / 2, if (compact) inset else centeredForm)
                dock.placeRelative((constraints.maxWidth - dock.width) / 2, if (compact) inset + form.height + gap else bottomDock)
            }
        }
    }
}

@Composable
private fun GuestDialog(close: () -> Unit, signIn: (String, Int, String?) -> Unit) {
    var name by remember { mutableStateOf("") }
    var avatar by remember { mutableIntStateOf(1) }
    var chosen by remember { mutableStateOf<String?>(null) }
    Sheet(tr("Entrar como convidado", "Continue as guest"), close, tr("Criar", "Create"),
        { signIn(name, avatar, chosen) }, name.trim().length >= 2, maxCardWidth = 670) {
        BoxWithConstraints(Modifier.fillMaxWidth()) {
            @Composable fun Picture() {
                val change = tr("Trocar foto", "Change photo")
                Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    Image(painterResource(Avatars[avatar - 1]), change,
                        Modifier.size(146.dp).clip(CircleShape).clickable { avatar = avatar % Avatars.size + 1 })
                    TextButton(onClick = { avatar = avatar % Avatars.size + 1 }) { Label(change, color = Pink, size = 12) }
                }
            }
            @Composable fun Fields(modifier: Modifier) {
                Column(modifier, verticalArrangement = Arrangement.spacedBy(14.dp)) {
                    FormGroup(tr("Nome de exibição", "Display name")) {
                        Field(name, { name = it.take(32) }, "", Modifier.fillMaxWidth(), description = tr("Nome de exibição", "Display name"))
                    }
                    FormGroup(tr("Cor do perfil", "Profile color")) { ProfileColors(chosen) { chosen = it } }
                }
            }
            if (maxWidth <= 500.dp) Column(horizontalAlignment = Alignment.CenterHorizontally) {
                Picture()
                Fields(Modifier.fillMaxWidth())
            } else Row(horizontalArrangement = Arrangement.spacedBy(22.dp)) {
                Picture()
                Fields(Modifier.weight(1f))
            }
        }
    }
}

@Composable
private fun CreateDialog(close: () -> Unit, create: (String, String, Int) -> Unit) {
    var code by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var roomLimit by remember { mutableIntStateOf(0) }
    Sheet(tr("Nova sala", "New room"), close, tr("Criar sala", "Create room"), { create(code, password, roomLimit) }) {
        FormGroup(tr("Código personalizado (opcional)", "Custom code (optional)"),
            tr("De 4 a 20 letras ou números. Em branco, o código é gerado.", "4 to 20 letters or numbers. Leave blank to generate a code.")) {
            Field(code, { code = it.take(20) }, "noitedejogos", Modifier.fillMaxWidth(), description = tr("Código personalizado", "Custom code"))
        }
        FormGroup(tr("Senha (opcional)", "Password (optional)")) {
            Field(password, { password = it.take(64) }, "", Modifier.fillMaxWidth(), password = true, description = tr("Senha", "Password"))
        }
        FormGroup(tr("Limite", "Limit")) {
            Segments(listOf(2 to tr("2 pessoas", "2 people"), 5 to tr("5 pessoas", "5 people"), 10 to tr("10 pessoas", "10 people"), 0 to tr("ilimitado", "unlimited")), roomLimit) { roomLimit = it }
        }
    }
}

@Composable
private fun PasswordDialog(room: String, close: () -> Unit, enter: (String) -> Unit) {
    var password by remember(room) { mutableStateOf("") }
    Sheet(tr("Sala com senha", "Password-protected room"), close, tr("Entrar", "Join"), { enter(password) }, maxCardWidth = 440) {
        FormGroup(tr("Senha de $room", "Password for $room")) {
            Field(password, { password = it.take(64) }, "", Modifier.fillMaxWidth(), password = true,
                description = tr("Senha", "Password"), done = { enter(password) })
        }
    }
}

@Composable
private fun ProfileDialog(user: Person, close: () -> Unit, save: (String, String?) -> Unit) {
    var name by remember(user) { mutableStateOf(user.name) }
    var chosen by remember(user) { mutableStateOf(user.color.takeIf { it.isNotBlank() }) }
    Sheet(tr("Minha conta", "My account"), close, tr("Salvar", "Save"), { save(name, chosen) }, name.trim().length >= 2) {
        Avatar(user, 64)
        FormGroup(tr("Nome de exibição", "Display name")) {
            Field(name, { name = it.take(32) }, "", Modifier.fillMaxWidth(), description = tr("Nome de exibição", "Display name"))
        }
        FormGroup(tr("Cor do perfil", "Profile color")) { ProfileColors(chosen) { chosen = it } }
    }
}

@Composable
@OptIn(ExperimentalLayoutApi::class)
private fun ProfileColors(selected: String?, select: (String?) -> Unit) {
    FlowRow(horizontalArrangement = Arrangement.spacedBy(9.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        (listOf(null) + profileColors).forEach { hex ->
            Box(Modifier.size(28.dp).clip(CircleShape).background(hex?.let(::hexColor) ?: Card)
                .border(if (hex == selected) 2.dp else 1.dp, if (hex == selected) TextColor else Line, CircleShape)
                .clickable { select(hex) })
        }
    }
}

@Composable
private fun RoomScreen(
    model: RoomModel, room: String, user: Person, askMic: () -> Unit, askCamera: () -> Unit,
    shareScreen: () -> Unit, invite: () -> Unit, settings: (String) -> Unit, leave: () -> Unit
) {
    var showChat by remember(room) { mutableStateOf(false) }
    var inviteMenu by remember(room) { mutableStateOf(false) }
    var shareMenu by remember(room) { mutableStateOf(false) }
    // Web layout: the grid by default; tapping a card puts it in focus (spotlight), tapping the
    // focused card goes back to the grid. [pinned]: the person picked it, so a stream doesn't take over.
    var spotlight by remember(room) { mutableStateOf(false) }
    var focusKey by remember(room) { mutableStateOf<String?>(null) }
    var pinned by remember(room) { mutableStateOf(false) }
    val clipboard = LocalClipboardManager.current
    val self = user.copy(id = "local", screen = model.sharing, camera = model.camera, muted = !model.microphone)
    val people = listOf(self) + model.roster
    val screens = people.filter { it.screen }
    val cardColors = people.associate { person -> key(person.id) { person.id to participantCardColor(person) } }
    val tiles = screens.map { StageTile(it, true, cardColors.getValue(it.id)) } +
        people.map { StageTile(it, false, cardColors.getValue(it.id)) }
    // Only a stream you watch (or your own) takes the focus by itself (renderStage on the web).
    val streamer = tiles.firstOrNull { it.screen && it.person.id != "local" && it.person.id in model.watched }
        ?: tiles.firstOrNull { it.screen && it.person.id == "local" }
    val chosen = tiles.firstOrNull { it.key == focusKey }
    val focus = when {
        // The focused card went away (stopped sharing, left): their own card, or the stream.
        chosen == null -> streamer ?: focusKey?.substringBeforeLast(':')?.let { id -> tiles.firstOrNull { it.person.id == id } } ?: tiles.first()
        !pinned && !chosen.screen && streamer != null -> streamer
        else -> chosen
    }
    SideEffect {
        if (chosen == null) pinned = false
        focusKey = focus.key
    }
    fun select(tile: StageTile) {
        val id = tile.person.id
        // Tapping someone's stream starts watching it, straight into focus.
        if (tile.screen && id != "local" && id !in model.watched) {
            model.watch(id)
            focusKey = tile.key; pinned = true; spotlight = true
            return
        }
        if (spotlight && focus.key == tile.key) { spotlight = false; pinned = false; return }
        focusKey = tile.key; pinned = true; spotlight = true
    }
    // Double tap: one card fills the screen (system fullscreen), turned to the video's orientation.
    var expanded by remember(room) { mutableStateOf<String?>(null) }
    val aspects = remember(room) { mutableStateMapOf<String, Float>() }
    SideEffect { if (expanded != null && tiles.none { it.key == expanded }) expanded = null }
    val immersive = expanded != null
    val activity = LocalContext.current.findActivity()
    val view = LocalView.current
    DisposableEffect(immersive) {
        val window = activity?.window
        val bars = window?.let { WindowCompat.getInsetsController(it, view) }
        if (immersive && bars != null) {
            bars.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            bars.hide(WindowInsetsCompat.Type.systemBars())
        }
        onDispose { if (immersive) bars?.show(WindowInsetsCompat.Type.systemBars()) }
    }
    DisposableEffect(expanded != null) {
        cardFullscreen = expanded != null
        onDispose { cardFullscreen = false }
    }
    val expandedTile = tiles.firstOrNull { it.key == expanded }
    // Like a video player: a wide stream turns the phone to landscape, a tall one to portrait.
    val fullAspect = expandedTile?.takeIf { it.person.id != "local" || !it.screen }
        ?.let { aspects[it.key] ?: if (it.screen) 16f / 9f else null }
    val orientation = when {
        fullAspect == null -> null
        fullAspect > 1.05f -> ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
        fullAspect < .95f -> ActivityInfo.SCREEN_ORIENTATION_SENSOR_PORTRAIT
        else -> null
    }
    DisposableEffect(orientation) {
        val before = activity?.requestedOrientation
        if (orientation != null) activity?.requestedOrientation = orientation
        onDispose { if (orientation != null && before != null) activity.requestedOrientation = before }
    }
    // A watched stream or a fullscreen card keeps the screen on.
    DisposableEffect(immersive, model.watched.isNotEmpty()) {
        view.keepScreenOn = immersive || model.watched.isNotEmpty()
        onDispose { view.keepScreenOn = false }
    }
    val stoppingWatch = focus.person.id.takeIf { spotlight && focus.screen && it != "local" && it in model.watched }
    val chatState = remember { MutableTransitionState(false) }
    chatState.targetState = showChat
    // On a phone the chat covers the call: the call leaves only once the chat finished sliding in.
    val chatCovers = chatState.currentState && chatState.isIdle
    BackHandler(showChat || immersive) {
        if (showChat) showChat = false else expanded = null
    }

    BoxWithConstraints(Modifier.fillMaxSize().background(Background)) {
        val landscape = maxWidth > maxHeight
        val compactChat = maxWidth <= 760.dp
        val chatWidth = if (maxWidth <= 1100.dp) 340.dp else 400.dp
        val shortLandscape = landscape && maxHeight <= 500.dp
        val portraitStrip = !landscape && maxWidth <= 900.dp
        val smallRoom = maxWidth <= 600.dp
        val callWidth = maxWidth - (if (!compactChat && showChat) chatWidth else 0.dp)
        // Leave room for settings to clear the centered dock.
        val bottomCorners = callWidth >= (if (model.sharing) 466.dp else 442.dp)
        val chatPadding by animateDpAsState(if (showChat && !compactChat) chatWidth else 0.dp, tween(300, easing = WebEase), label = "chat")
        if (!compactChat || !chatCovers) Box(Modifier.fillMaxSize().padding(end = chatPadding)) {
            Column(Modifier.fillMaxSize()) {
                AnimatedVisibility(!immersive, enter = expandVertically(tween(280, easing = WebEase)) + fadeIn(tween(200)), exit = shrinkVertically(tween(240, easing = WebEase)) + fadeOut(tween(160))) { Row(Modifier.fillMaxWidth().height(if (shortLandscape) 40.dp else if (smallRoom) 48.dp else 54.dp).padding(horizontal = if (smallRoom) 10.dp else 16.dp),
                    verticalAlignment = Alignment.CenterVertically) {
                    Row(Modifier.weight(1f), verticalAlignment = Alignment.CenterVertically) {
                        Box(Modifier.widthIn(max = callWidth * .46f)) {
                            Row(Modifier.clip(RoundedCornerShape(6.dp)).clickable { inviteMenu = true }.padding(horizontal = 6.dp, vertical = 4.dp),
                                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                if (model.locked) Glyph(Icons.Outlined.Lock, null, Muted, 14)
                                Label(room, Modifier.weight(1f, fill = false), maxLines = 1, size = if (smallRoom) 15 else 17,
                                    weight = FontWeight.SemiBold, color = Color.White)
                                val turn by animateFloatAsState(if (inviteMenu) 180f else 0f, tween(200), label = "invite")
                                Svg(R.drawable.web_chevron_down, tr("Convidar para a sala", "Invite to the room"), Color.White.copy(alpha = .6f), 14,
                                    Modifier.rotate(turn))
                            }
                            val copyCode = tr("Copiar código da sala", "Copy room code")
                            val copyLink = tr("Copiar link da sala", "Copy room link")
                            val shareLink = tr("Compartilhar link", "Share link")
                            DockMenu(inviteMenu, { inviteMenu = false }) {
                                MenuRow(copyCode) { clipboard.setText(AnnotatedString(room)); inviteMenu = false }
                                MenuRow(copyLink) { clipboard.setText(AnnotatedString(BuildConfig.SERVER + "/?room=" + room)); inviteMenu = false }
                                MenuRow(shareLink) { inviteMenu = false; invite() }
                            }
                        }
                        if (callWidth > 380.dp) {
                            Box(Modifier.padding(horizontal = if (smallRoom) 8.dp else 16.dp).size(1.dp, 18.dp)
                                .background(Color.White.copy(alpha = .22f)))
                            val headline = when {
                                spotlight && focus.screen -> tr("Tela de ${focus.person.name}", "${focus.person.name}’s screen")
                                spotlight -> focus.person.name
                                screens.size == 1 -> tr("Tela de ${screens.first().name}", "${screens.first().name}’s screen")
                                screens.isNotEmpty() -> tr("${screens.size} telas ao vivo", "${screens.size} live screens")
                                else -> tr("${people.size} na sala", "${people.size} in the room")
                            }
                            Text(headline, color = Color.White, fontFamily = Inter, fontWeight = FontWeight.SemiBold,
                                fontSize = if (smallRoom) 15.sp else 17.sp, letterSpacing = (-0.2).sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                    }
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(if (smallRoom) 6.dp else 12.dp)) {
                        if (spotlight && focus.screen) Text(tr("AO VIVO", "LIVE"), color = Color.White, fontFamily = Inter,
                            fontWeight = FontWeight.Bold, fontSize = 11.sp, lineHeight = 11.sp, letterSpacing = 0.22.sp,
                            modifier = Modifier.clip(RoundedCornerShape(4.dp)).background(Accent).padding(horizontal = 6.dp, vertical = 4.dp))
                        if (tiles.size > 1) IconAction(if (spotlight) Icons.Outlined.GridView else Icons.Outlined.ViewAgenda,
                            tr("Alternar layout", "Toggle layout"), {
                                spotlight = !spotlight
                                if (!spotlight) pinned = false
                            }, tint = TopbarIcon, size = 36)
                        if (model.camera && model.canSwitchCamera) {
                            IconAction(Icons.Outlined.Cameraswitch, tr("Alternar câmera", "Switch camera"), model::switchCamera,
                                tint = TopbarIcon, size = 36)
                        }
                        if (!bottomCorners) {
                            IconAction(R.drawable.original_settings, tr("Configurações", "Settings"), { settings("list") }, tint = TopbarIcon, size = 36, glyph = 20)
                        }
                        // The panel has its own close button, so the toggle hides while the chat is open (web).
                        if (!showChat) IconAction(R.drawable.web_chat, tr("Chat da sala", "Room chat"), { showChat = true },
                            tint = TopbarIcon, size = 36, glyph = 22)
                    }
                } }
                // Cards move from where they were to where the layout puts them now (web renderStage rules).
                CallStage(model, tiles, if (spotlight) focus else null, expanded, aspects, landscape, shortLandscape,
                    portraitStrip, smallRoom, ::select, { expanded = it }, Modifier.weight(1f).fillMaxWidth())
                AnimatedVisibility(!immersive, enter = expandVertically(tween(280, easing = WebEase)) + fadeIn(tween(200)), exit = shrinkVertically(tween(240, easing = WebEase)) + fadeOut(tween(160))) { Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 6.dp, vertical = 10.dp),
                    horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
                    verticalAlignment = Alignment.CenterVertically) {
                    Dock {
                        DockSplit {
                            DockAction(if (model.microphone) Icons.Outlined.Mic else Icons.Outlined.MicOff,
                                if (model.microphone) tr("Silenciar microfone", "Mute microphone") else tr("Ativar microfone", "Enable microphone"),
                                askMic, muted = !model.microphone)
                            DockOptions(tr("Opções de voz", "Voice options"),
                                tr("Voz e vídeo", "Voice & video"), { settings("voice") })
                        }
                        DockSplit {
                            DockAction(if (model.deafened) Icons.Outlined.HeadsetOff else Icons.Outlined.Headphones,
                                tr("Áudio da sala", "Room audio"), model::deafen, muted = model.deafened)
                            DockOptions(tr("Opções de saída", "Output options"),
                                tr("Áudio da sala", "Room audio"), { settings("voice") })
                        }
                    }
                    Dock {
                        DockSplit {
                            DockAction(if (model.camera) Icons.Outlined.Videocam else Icons.Outlined.VideocamOff,
                                tr("Câmera", "Camera"), askCamera, active = model.camera)
                            DockOptions(tr("Opções de vídeo", "Video options"),
                                tr("Voz e vídeo", "Voice & video"), { settings("voice") })
                        }
                        DockSplit {
                            DockAction(Icons.Outlined.ScreenShare, if (model.sharing) tr("Parar de transmitir", "Stop sharing") else tr("Compartilhar tela", "Share screen"),
                                { if (model.sharing) model.stopScreen() else shareScreen() }, active = model.sharing)
                            if (model.sharing) Box {
                                DockChevron(tr("Opções da transmissão", "Stream options"), shareMenu) { shareMenu = true }
                                DockMenu(shareMenu, { shareMenu = false }) {
                                    MenuRow(tr("Parar transmissão", "Stop stream"), danger = true) { shareMenu = false; model.stopScreen() }
                                    if (model.replayEnabled) MenuRow(tr("Salvar clipe (últimos ${model.replaySeconds} s)", "Save clip (last ${model.replaySeconds} s)"),
                                        enabled = model.replayReady) { shareMenu = false; model.saveClip() }
                                    MenuRow(tr("Qualidade da transmissão", "Stream quality")) { shareMenu = false; settings("share") }
                                }
                            }
                        }
                    }
                    Box(Modifier.size(50.dp).clip(RoundedCornerShape(12.dp)).background(Accent)
                        .clickable {
                            if (stoppingWatch == null) leave()
                            else { model.watch(stoppingWatch); spotlight = false; pinned = false }
                        },
                        contentAlignment = Alignment.Center) {
                        if (stoppingWatch == null) Glyph(Icons.Outlined.CallEnd, tr("Sair da sala", "Leave room"), Color.White, 22)
                        else Icon(painterResource(R.drawable.original_stop_watching), tr("Parar de assistir", "Stop watching"), Modifier.size(22.dp), tint = Color.White)
                    }
                } }
            }
            if (bottomCorners && !immersive) {
                IconAction(R.drawable.original_settings, tr("Configurações", "Settings"), { settings("list") },
                    Modifier.align(Alignment.BottomStart).padding(bottom = 17.dp, start = 20.dp), tint = Muted, size = 36, glyph = 20)
            }
        }
        // Web: the chat panel slides in from the right.
        AnimatedVisibility(chatState, if (compactChat) Modifier.fillMaxSize() else Modifier.align(Alignment.CenterEnd).width(chatWidth).fillMaxHeight(),
            enter = slideInHorizontally(tween(300, easing = WebEase)) { it } + fadeIn(tween(200)),
            exit = slideOutHorizontally(tween(220)) { it } + fadeOut(tween(220))) {
            Chat(model, room, compactChat, { showChat = false }, Modifier.fillMaxSize())
        }
    }
}

/** A call card is in fullscreen: the app drops the system-bar and notch padding. */
private var cardFullscreen by mutableStateOf(false)

/** What the app shows: login, loading, home or a call. */
private data class Screen(val kind: String, val room: String? = null, val user: Person? = null)

/** The web's --anim-easing (cubic-bezier(0.16, 1, 0.3, 1)): fast start, soft landing. */
private val WebEase = CubicBezierEasing(0.16f, 1f, 0.3f, 1f)

/** One card of the call: someone's screen or the person (avatar or camera). */
private data class StageTile(val person: Person, val screen: Boolean, val background: Color) {
    val key get() = person.id + if (screen) ":screen" else ":person"
}

/** Where a card sits: the grid, the focused card (stage) or the row/column beside it (strip). */
private enum class Role { Grid, Stage, Strip }

/**
 * Card positions in px. [vertical], [extent] and [viewport] say how the grid or the strip scrolls;
 * [shield] is the band over the stage that hides strip cards scrolled under it (portrait phone).
 */
private class StagePlan(val rects: Map<String, Rect>, val roles: Map<String, Role>, val vertical: Boolean,
    val extent: Float, val viewport: Float, val shield: Float) {
    fun isVisible(key: String, bounds: Rect, scroll: Float): Boolean {
        val rect = rects[key] ?: return false
        val role = roles[key]
        val offset = when {
            role == Role.Stage -> Offset.Zero
            vertical -> Offset(0f, -scroll)
            else -> Offset(-scroll, 0f)
        }
        val clip = if (role == Role.Strip) bounds.copy(top = shield) else bounds
        return rect.width > 0f && rect.height > 0f && clip.height > 0f && rect.translate(offset).overlaps(clip)
    }
}

/** The largest rect of [aspect] centered in [region]. */
private fun fit(region: Rect, aspect: Float): Rect {
    val width = minOf(region.width, region.height * aspect).coerceAtLeast(0f)
    val height = (width / aspect).coerceAtLeast(0f)
    return Rect(Offset(region.left + (region.width - width) / 2, region.top + (region.height - height) / 2), Size(width, height))
}

/** Same rules as the web's renderStage: grid by default, or a focused card with the others beside it. */
private fun planStage(tiles: List<StageTile>, focus: StageTile?, aspects: Map<String, Float>, width: Float, height: Float,
    dp: Float, landscape: Boolean, shortLandscape: Boolean, portraitStrip: Boolean, smallRoom: Boolean): StagePlan {
    val rects = HashMap<String, Rect>()
    val roles = HashMap<String, Role>()
    val wide = 16f / 9f
    if (focus == null) {
        val pad = (if (smallRoom) 10 else 16) * dp
        val gridWidth = (width - 2 * pad).coerceAtLeast(1f)
        val phone = !landscape && smallRoom
        val count = tiles.size.coerceAtLeast(1)
        val gap = (if (phone) 10 else 16) * dp
        fun widthFor(columns: Int): Float {
            val rows = (count + columns - 1) / columns
            return minOf((gridWidth - gap * (columns - 1)) / columns, (height - gap * (rows - 1)) / rows * wide)
        }
        val minimum = minOf(gridWidth, (if (shortLandscape) 120 else 150) * dp)
        val best = (1..count).maxBy { widthFor(it) }
        val columns = when {
            phone -> if (count <= 4) 1 else 2
            widthFor(best) >= minimum -> best
            else -> ((gridWidth + gap) / (minimum + gap)).toInt().coerceAtLeast(1)
        }
        val tile = when {
            phone -> (gridWidth - gap * (columns - 1)) / columns
            widthFor(best) >= minimum -> widthFor(best)
            else -> minOf((gridWidth - gap * (columns - 1)) / columns, minimum * 1.25f)
        }.coerceAtLeast(1f)
        // On a phone, screens and cameras get a whole row.
        val (full, normal) = tiles.partition { phone && (it.screen || it.person.camera) }
        val rows = full.map { listOf(it) to gridWidth } + normal.chunked(columns).map { it to tile }
        val total = rows.sumOf { (_, cardWidth) -> (cardWidth / wide).toDouble() }.toFloat() + gap * (rows.size - 1).coerceAtLeast(0)
        var y = maxOf(0f, (height - total) / 2)
        for ((row, cardWidth) in rows) {
            val rowWidth = cardWidth * row.size + gap * (row.size - 1)
            var x = pad + (gridWidth - rowWidth) / 2
            for (card in row) {
                rects[card.key] = Rect(x, y, x + cardWidth, y + cardWidth / wide)
                roles[card.key] = Role.Grid
                x += cardWidth + gap
            }
            y += cardWidth / wide + gap
        }
        return StagePlan(rects, roles, true, maxOf(total, height), height, 0f)
    }
    val strip = tiles.filter { it.key != focus.key }
    val aspect = aspects[focus.key]?.takeIf { focus.screen || focus.person.camera } ?: wide
    roles[focus.key] = Role.Stage
    strip.forEach { roles[it.key] = Role.Strip }
    when {
        shortLandscape -> {
            val pad = 12 * dp
            val stripWidth = 168 * dp
            val region = if (strip.isEmpty()) Rect(pad, 0f, width - pad, height)
                else Rect(pad, 0f, (width - pad - stripWidth - 10 * dp).coerceAtLeast(pad), height)
            rects[focus.key] = fit(region, aspect)
            val cardHeight = stripWidth / wide
            val gap = 8 * dp
            val total = strip.size * cardHeight + gap * (strip.size - 1).coerceAtLeast(0)
            var y = maxOf(0f, (height - total) / 2)
            val x = width - pad - stripWidth
            strip.forEach { rects[it.key] = Rect(x, y, x + stripWidth, y + cardHeight); y += cardHeight + gap }
            return StagePlan(rects, roles, true, maxOf(total, height), height, 0f)
        }
        portraitStrip -> {
            val pad = 10 * dp
            val inner = (width - 2 * pad).coerceAtLeast(1f)
            val gap = 8 * dp
            val stageHeight = if (strip.isEmpty()) height else minOf(height * .6f, inner / aspect)
            rects[focus.key] = fit(Rect(pad, 0f, pad + inner, stageHeight), aspect)
            val top = stageHeight + 10 * dp
            val room = (height - top).coerceAtLeast(0f)
            val oneColumn = inner / wide * strip.size + gap * (strip.size - 1)
            val innerDp = inner / dp
            val columns = when {
                oneColumn <= room -> 1
                strip.size <= 6 -> 2
                else -> ((innerDp + 8) / (if (innerDp < 600) 118 else 178)).toInt().coerceIn(2, 4)
            }
            val cardWidth = (inner - gap * (columns - 1)) / columns
            val cardHeight = cardWidth / wide
            strip.forEachIndexed { index, card ->
                val x = pad + (index % columns) * (cardWidth + gap)
                val y = top + (index / columns) * (cardHeight + gap)
                rects[card.key] = Rect(x, y, x + cardWidth, y + cardHeight)
            }
            val rowCount = (strip.size + columns - 1) / columns
            val total = rowCount * cardHeight + gap * (rowCount - 1).coerceAtLeast(0)
            return StagePlan(rects, roles, true, maxOf(total, room), room, if (strip.isEmpty()) 0f else stageHeight + 5 * dp)
        }
        else -> {
            val pad = 16 * dp
            val cardWidth = (if (smallRoom) 104 else 217) * dp
            val cardHeight = (if (smallRoom) 76 else 122) * dp
            val edge = (if (smallRoom) 10 else 14) * dp
            val gap = (if (smallRoom) 8 else 14) * dp
            val region = if (strip.isEmpty()) Rect(pad, 0f, width - pad, height)
                else Rect(pad, 0f, width - pad, (height - cardHeight - 2 * edge).coerceAtLeast(0f))
            rects[focus.key] = fit(region, aspect)
            val total = strip.size * cardWidth + gap * (strip.size - 1).coerceAtLeast(0)
            var x = if (total <= width - 2 * pad) (width - total) / 2 else pad
            val y = height - edge - cardHeight
            strip.forEach { rects[it.key] = Rect(x, y, x + cardWidth, y + cardHeight); x += cardWidth + gap }
            return StagePlan(rects, roles, false, maxOf(total + 2 * pad, width), width, 0f)
        }
    }
}

/**
 * The call's cards on one canvas. Each card animates from where it was to where the layout puts it
 * now, so going to focus, back to the grid or swapping the focused card moves the cards instead of
 * cutting to another screen. Double tap puts a card in fullscreen (see [StageCard]).
 */
@Composable
private fun CallStage(model: RoomModel, tiles: List<StageTile>, focus: StageTile?, expanded: String?,
    aspects: SnapshotStateMap<String, Float>, landscape: Boolean, shortLandscape: Boolean, portraitStrip: Boolean,
    smallRoom: Boolean, select: (StageTile) -> Unit, expand: (String?) -> Unit, modifier: Modifier) {
    val density = LocalDensity.current
    BoxWithConstraints(modifier.clipToBounds()) {
        val width = constraints.maxWidth.toFloat()
        val height = constraints.maxHeight.toFloat()
        val plan = planStage(tiles, focus, aspects, width, height, density.density, landscape, shortLandscape, portraitStrip, smallRoom)
        val maxScroll = (plan.extent - plan.viewport).coerceAtLeast(0f)
        val limit by rememberUpdatedState(maxScroll)
        val scroll = remember(focus == null, plan.vertical) { mutableFloatStateOf(0f) }
        val playbackPlan by rememberUpdatedState(plan)
        val playbackBounds by rememberUpdatedState(Rect(0f, 0f, width, height))
        val remoteScreens by rememberUpdatedState(tiles.filter { it.screen && it.person.id != "local" })
        val focusedCard by rememberUpdatedState(focus?.key)
        val expandedCard by rememberUpdatedState(expanded)
        LaunchedEffect(model, scroll) {
            snapshotFlow {
                val fullscreenCard = expandedCard
                val visibleCards = remoteScreens.filter { tile ->
                    if (fullscreenCard != null) tile.key == fullscreenCard
                    else playbackPlan.isVisible(tile.key, playbackBounds, scroll.floatValue.coerceIn(0f, limit))
                }
                val visible = visibleCards.mapTo(mutableSetOf()) { it.person.id }
                val priority = fullscreenCard ?: focusedCard
                val focused = if (priority != null) visibleCards.firstOrNull { it.key == priority }?.person?.id
                    else visible.filter { it in model.watched }.singleOrNull()
                visible to focused
            }.collect { (visible, focused) -> model.setPlaybackViewport(visible, focused) }
        }
        DisposableEffect(model) {
            onDispose { model.setPlaybackViewport(emptySet(), null) }
        }
        val scrolling = rememberScrollableState { delta ->
            val before = scroll.floatValue.coerceIn(0f, limit)
            val after = (before - delta).coerceIn(0f, limit)
            scroll.floatValue = after
            before - after
        }
        Box(Modifier.fillMaxSize().scrollable(scrolling, if (plan.vertical) Orientation.Vertical else Orientation.Horizontal,
            enabled = expanded == null && maxScroll > 0f)) {
            if (plan.shield > 0f) Box(Modifier.zIndex(1.5f).fillMaxWidth().height(with(density) { plan.shield.toDp() }).background(Background))
            tiles.forEach { tile ->
                key(tile.key) {
                    val role = plan.roles[tile.key] ?: Role.Grid
                    StageCard(model, tile, plan.rects[tile.key] ?: Rect(0f, 0f, 0f, 0f), role,
                        full = expanded == tile.key, hidden = expanded != null && expanded != tile.key,
                        canvas = Size(width, height), vertical = plan.vertical,
                        shift = { if (role == Role.Stage) 0f else scroll.floatValue.coerceIn(0f, limit) },
                        aspects = aspects, select = select, expand = expand)
                }
            }
        }
    }
}

/**
 * One card of [CallStage]. In fullscreen: pinch to zoom (up to 5x) and drag to pan, double tap to
 * reset the zoom or leave, swipe down to leave, tap to show or hide the top bar (it hides by itself).
 */
@Composable
private fun StageCard(model: RoomModel, tile: StageTile, target: Rect, role: Role, full: Boolean, hidden: Boolean,
    canvas: Size, vertical: Boolean, shift: () -> Float, aspects: SnapshotStateMap<String, Float>,
    select: (StageTile) -> Unit, expand: (String?) -> Unit) {
    val goal = if (full) Rect(Offset.Zero, canvas) else target
    val motion = spring(dampingRatio = .86f, stiffness = 380f, visibilityThreshold = Rect(.5f, .5f, .5f, .5f))
    val rect = animateRectAsState(goal, motion, label = "card")
    val fullness = animateFloatAsState(if (full) 1f else 0f, spring(dampingRatio = .86f, stiffness = 380f), label = "full")
    val latestGoal by rememberUpdatedState(goal)
    val moving by remember { derivedStateOf { rect.value != latestGoal } }
    val appear = remember { Animatable(0f) }
    LaunchedEffect(Unit) { appear.animateTo(1f, tween(280, easing = WebEase)) }
    val shown by animateFloatAsState(if (hidden) 0f else 1f, tween(220), label = "hidden")
    val corner by animateDpAsState(if (full) 0.dp else 12.dp, tween(260, easing = WebEase), label = "corner")
    val tap by rememberUpdatedState(select)
    val isHidden by rememberUpdatedState(hidden)
    val scope = rememberCoroutineScope()
    var zoom by remember { mutableFloatStateOf(1f) }
    var pan by remember { mutableStateOf(Offset.Zero) }
    var drop by remember { mutableFloatStateOf(0f) }
    var overlay by remember { mutableStateOf(true) }
    var touched by remember { mutableIntStateOf(0) }
    LaunchedEffect(full) {
        overlay = true
        if (full) {
            zoom = 1f
            pan = Offset.Zero
            drop = 0f
        } else if (zoom != 1f || pan != Offset.Zero || drop != 0f) {
            val fromZoom = zoom
            val fromPan = pan
            val fromDrop = drop
            animate(0f, 1f, animationSpec = tween(240, easing = WebEase)) { value, _ ->
                zoom = fromZoom + (1f - fromZoom) * value
                pan = fromPan * (1f - value)
                drop = fromDrop * (1f - value)
            }
        }
    }
    LaunchedEffect(full, overlay, touched) { if (full && overlay) { delay(3000); overlay = false } }
    val z = when { full -> 3f; moving -> 2.5f; role == Role.Stage -> 2f; else -> 0f }
    Box(Modifier.zIndex(z)
        .offset {
            val r = rect.value
            val s = shift() * (1f - fullness.value)
            if (vertical) IntOffset(r.left.roundToInt(), (r.top - s).roundToInt()) else IntOffset((r.left - s).roundToInt(), r.top.roundToInt())
        }
        .layout { measurable, constraints ->
            val r = rect.value
            val w = r.width.roundToInt().coerceAtLeast(0)
            val h = r.height.roundToInt().coerceAtLeast(0)
            val placeable = measurable.measure(Constraints.fixed(w, h))
            layout(constraints.constrainWidth(w), constraints.constrainHeight(h)) { placeable.place(0, 0) }
        }
        .graphicsLayer {
            alpha = appear.value * shown
            val grow = .94f + .06f * appear.value
            scaleX = grow; scaleY = grow
        }
        .background(Color.Black.copy(alpha = fullness.value * (1f - (drop / canvas.height.coerceAtLeast(1f)).coerceIn(0f, 1f))))
        .clipToBounds()
        .pointerInput(tile.key, full) {
            detectTapGestures(
                onTap = {
                    if (full) { overlay = !overlay; touched++ }
                    else if (!isHidden) tap(tile)
                },
                onDoubleTap = {
                    if (!full) { if (!isHidden) expand(tile.key) }
                    else if (zoom > 1.01f) scope.launch {
                        val from = zoom
                        val start = pan
                        animate(0f, 1f, animationSpec = tween(240, easing = WebEase)) { value, _ ->
                            zoom = from + (1f - from) * value
                            pan = start * (1f - value)
                        }
                    } else expand(null)
                })
        }
        .pointerInput(tile.key, full) {
            if (!full) return@pointerInput
            awaitEachGesture {
                awaitFirstDown(requireUnconsumed = false)
                var moved = false
                var dismissing = false
                var travel = Offset.Zero
                do {
                    val event = awaitPointerEvent()
                    if (event.changes.any { it.isConsumed }) break
                    val fingers = event.changes.count { it.pressed }
                    val zoomChange = event.calculateZoom()
                    val panChange = event.calculatePan()
                    if (!moved) {
                        travel += panChange
                        if (travel.getDistance() > viewConfiguration.touchSlop || (fingers > 1 && zoomChange != 1f)) {
                            moved = true
                            dismissing = fingers == 1 && zoom <= 1.01f && travel.y > 0 && abs(travel.y) > abs(travel.x)
                        }
                    }
                    if (moved) {
                        if (dismissing) drop = (drop + panChange.y).coerceAtLeast(0f)
                        else {
                            val next = (zoom * zoomChange).coerceIn(1f, 5f)
                            val maxX = size.width * (next - 1f) / 2f
                            val maxY = size.height * (next - 1f) / 2f
                            pan = Offset((pan.x + panChange.x).coerceIn(-maxX, maxX), (pan.y + panChange.y).coerceIn(-maxY, maxY))
                            zoom = next
                        }
                        event.changes.forEach { if (it.positionChanged()) it.consume() }
                    }
                } while (event.changes.any { it.pressed })
                if (dismissing) {
                    if (drop > size.height * .16f) expand(null)
                    else scope.launch { animate(drop, 0f, animationSpec = tween(220, easing = WebEase)) { value, _ -> drop = value } }
                }
            }
        }) {
        val person = tile.person
        val watching = person.id in model.watched
        val revision = model.debugRevision
        val feed = remember(revision, person.id, tile.screen, watching, person.camera) {
            if (tile.screen && person.id != "local" && watching) model.video(person.id)
            else if (!tile.screen && person.camera) model.video(person.id, true) else null
        }
        val selfCamera = !tile.screen && person.id == "local" && person.camera
        val cameraTrack = if (selfCamera) feed?.key as? LocalVideoTrack else null
        val mirror = when {
            cameraTrack != null -> {
                val options by remember(cameraTrack) { cameraTrack::options.flow }.collectAsState(cameraTrack.options)
                options.position == CameraPosition.FRONT
            }
            selfCamera -> model.meshCameraIsFront
            else -> false
        }
        Box(Modifier.fillMaxSize().graphicsLayer {
            val pull = 1f - .25f * (drop / size.height.coerceAtLeast(1f)).coerceIn(0f, 1f)
            scaleX = zoom * pull; scaleY = zoom * pull
            translationX = pan.x
            translationY = pan.y + drop
        }) {
            when {
                // Like Discord: no preview of your own screen (it would mirror itself), a notice instead.
                tile.screen && person.id == "local" -> SharingPlaceholder(corner, full, role == Role.Strip, tile.background, model::stopScreen)
                tile.screen -> VideoCard(person, feed, role == Role.Stage || full, Modifier.fillMaxSize(), watching,
                    tile.background, aspectChanged = { aspects[tile.key] = it }, strip = role == Role.Strip, corner = corner, full = full) { tap(tile) }
                else -> Participant(person, Modifier.fillMaxSize(), role == Role.Strip, feed, tile.background, corner = corner, full = full,
                    aspectChanged = { aspects[tile.key] = it }, mirror = mirror)
            }
        }
        if (full) AnimatedVisibility(overlay && drop == 0f, Modifier.align(Alignment.TopStart).fillMaxWidth(),
            enter = fadeIn(tween(180)), exit = fadeOut(tween(220))) {
            val title = when {
                tile.screen && person.id == "local" -> tr("Sua tela", "Your screen")
                tile.screen -> tr("Tela de ${person.name}", "${person.name}’s screen")
                person.id == "local" -> person.name + tr(" (Você)", " (You)")
                else -> person.name
            }
            Row(Modifier.background(Brush.verticalGradient(listOf(Color.Black.copy(alpha = .65f), Color.Transparent)))
                .windowInsetsPadding(WindowInsets.safeDrawing).padding(start = 16.dp, end = 16.dp, top = 12.dp, bottom = 24.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Label(title, Modifier.weight(1f, fill = false), Color.White, 16, FontWeight.SemiBold, maxLines = 1)
                if (selfCamera && model.canSwitchCamera) {
                    IconAction(Icons.Outlined.Cameraswitch, tr("Alternar câmera", "Switch camera"), model::switchCamera,
                        tint = Color.White, size = 44)
                }
                if (tile.screen) Text(tr("AO VIVO", "LIVE"), color = Color.White, fontFamily = Inter,
                    fontWeight = FontWeight.Bold, fontSize = 11.sp, lineHeight = 11.sp, letterSpacing = 0.22.sp,
                    modifier = Modifier.clip(RoundedCornerShape(4.dp)).background(Accent).padding(horizontal = 6.dp, vertical = 4.dp))
            }
        }
    }
}

/**
 * Your own screen card while sharing (Discord shows the same): the preview would repeat the screen
 * inside itself, so the card says it is being shared and offers to stop. Small cards get a compact version.
 */
@Composable
private fun SharingPlaceholder(corner: androidx.compose.ui.unit.Dp, full: Boolean, strip: Boolean, tileColor: Color, stop: () -> Unit) {
    val phone = LocalConfiguration.current.screenWidthDp <= 600
    val shape = RoundedCornerShape(corner)
    BoxWithConstraints(Modifier.fillMaxSize().clip(shape)
        .background(Brush.verticalGradient(listOf(tileColor, lerp(tileColor, Color.Black, .35f))))
        .then(if (full) Modifier else Modifier.border(1.dp, Accent.copy(alpha = .35f), shape))) {
        val compact = maxHeight < 190.dp || maxWidth < 240.dp
        val tall = maxHeight
        val across = maxWidth
        if (compact) {
            Column(Modifier.align(Alignment.Center).padding(bottom = if (tall > 70.dp) 18.dp else 0.dp),
                horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Box(Modifier.size(if (strip) 28.dp else 36.dp).clip(CircleShape).background(Accent), contentAlignment = Alignment.Center) {
                    Glyph(Icons.Outlined.ScreenShare, null, Color.White, if (strip) 15 else 19)
                }
                if (tall > 90.dp) Label(tr("Compartilhando", "Sharing"), color = Color.White, size = if (strip) 11 else 12,
                    weight = FontWeight.Medium, maxLines = 1)
            }
            if (tall > 70.dp) Nametag(tr("Sua tela", "Your screen"), Color.White, false, true, phone,
                Modifier.align(Alignment.BottomStart), live = true)
        } else {
            Column(Modifier.align(Alignment.Center).padding(horizontal = 24.dp),
                horizontalAlignment = Alignment.CenterHorizontally) {
                Image(painterResource(R.drawable.sharing_screen), null,
                    Modifier.width(minOf(160.dp, across * .5f, tall * .32f * (160f / 112f))).aspectRatio(160f / 112f))
                Spacer(Modifier.height(if (tall > 300.dp) 18.dp else 10.dp))
                Text(tr("Você está compartilhando sua tela!", "You’re sharing your screen!"), color = Color.White,
                    fontFamily = Inter, fontWeight = FontWeight.SemiBold, fontSize = 17.sp, textAlign = TextAlign.Center)
                if (tall > 260.dp) {
                    Spacer(Modifier.height(6.dp))
                    Text(tr("A prévia fica escondida para a tela não se repetir dentro dela mesma.",
                        "The preview stays hidden so the screen doesn’t repeat inside itself."), color = Muted,
                        fontFamily = Inter, fontSize = 13.sp, lineHeight = 17.sp, textAlign = TextAlign.Center)
                }
                Spacer(Modifier.height(if (tall > 300.dp) 18.dp else 12.dp))
                Box(Modifier.height(40.dp).clip(RoundedCornerShape(20.dp)).background(Accent).clickable(onClick = stop)
                    .padding(horizontal = 20.dp), contentAlignment = Alignment.Center) {
                    Label(tr("Parar de compartilhar", "Stop sharing"), color = Color.White, size = 14, weight = FontWeight.SemiBold, maxLines = 1)
                }
            }
            // Only where it clears the button (cards up to ~300 dp tall have the button near the bottom).
            if (!full && tall > 300.dp) Nametag(tr("Sua tela", "Your screen"), Color.White, false, false, phone, Modifier.align(Alignment.BottomStart), live = true)
        }
    }
}

private tailrec fun Context.findActivity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.findActivity()
    else -> null
}

/** Card of someone in the call (avatar or camera). [strip] is the smaller card under a focused screen. */
@Composable
private fun Participant(person: Person, modifier: Modifier, strip: Boolean, feed: VideoFeed?, tileColor: Color, action: (() -> Unit)? = null,
    corner: androidx.compose.ui.unit.Dp = 12.dp, full: Boolean = false, aspectChanged: ((Float) -> Unit)? = null, mirror: Boolean = false) {
    val phone = LocalConfiguration.current.screenWidthDp <= 600
    BoxWithConstraints(modifier.clip(RoundedCornerShape(corner)).background(if (full && feed != null) Color.Black else tileColor)
        .then(if (action == null) Modifier else Modifier.clickable(onClick = action))) {
        if (feed != null) NativeVideo(feed, Modifier.fillMaxSize(), mirror = mirror, aspectChanged = aspectChanged, fitFullscreen = full)
        else Avatar(person, if (strip) (if (phone) 36 else 60) else (maxWidth.value * .24f).toInt().coerceIn(40, 96),
            Modifier.align(Alignment.Center), outline = null)
        val name = if (person.id == "local") person.name + tr(" (Você)", " (You)") else person.name
        if (!full) Nametag(name, personColor(person), person.muted, strip, phone, Modifier.align(Alignment.BottomStart))
    }
}

@Composable
private fun Nametag(name: String, color: Color, muted: Boolean, strip: Boolean, phone: Boolean, modifier: Modifier, live: Boolean = false) {
    val inset = if (strip) (if (phone) 4.dp else 8.dp) else (if (phone) 8.dp else 12.dp)
    Row(modifier.padding(inset).clip(RoundedCornerShape(if (strip) 4.dp else 6.dp)).background(Color.Black.copy(alpha = if (strip) .65f else .72f))
        .padding(horizontal = if (strip) (if (phone) 6.dp else 8.dp) else 10.dp, vertical = if (strip) (if (phone) 2.dp else 3.dp) else 4.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        if (live) Box(Modifier.size(6.dp).clip(CircleShape).background(Accent))
        Label(name, Modifier.weight(1f, fill = false), size = if (strip) (if (phone) 11 else 12) else (if (phone) 12 else 13),
            weight = FontWeight.Medium, color = color, maxLines = 1)
        if (muted) Svg(R.drawable.original_mic_off, tr("Microfone desligado", "Microphone off"), Danger, 14)
    }
}

@Composable
private fun VideoCard(person: Person, feed: VideoFeed?, focused: Boolean, modifier: Modifier, watching: Boolean, tileColor: Color,
    aspectChanged: ((Float) -> Unit)? = null, strip: Boolean = false, corner: androidx.compose.ui.unit.Dp = 12.dp,
    full: Boolean = false, watch: () -> Unit) {
    val title = if (person.id == "local") tr("Sua tela", "Your screen") else tr("Tela de ${person.name}", "${person.name}’s screen")
    val phone = LocalConfiguration.current.screenWidthDp <= 600
    val shape = RoundedCornerShape(corner)
    Box(modifier.clip(shape).background(if (full) Color.Black else tileColor).then(when {
        full -> Modifier
        focused -> Modifier.border(1.dp, Line, shape)
        strip -> Modifier
        else -> Modifier.border(1.dp, Accent.copy(alpha = .35f), shape)
    })) {
        if (feed != null) NativeVideo(feed, Modifier.fillMaxSize(), aspectChanged = aspectChanged, fitFullscreen = full)
        else if (person.id != "local" && !watching) {
            val (height, padding, size) = when { focused -> Triple(36, 16, 14); strip -> Triple(30, 12, 12); else -> Triple(34, 14, 13) }
            Box(Modifier.align(Alignment.Center).height(height.dp).clip(RoundedCornerShape(8.dp))
                .background(Color(0xb81e1f24)).border(1.dp, Color.White.copy(alpha = .16f), RoundedCornerShape(8.dp))
                .clickable(onClick = watch).padding(horizontal = padding.dp), contentAlignment = Alignment.Center) {
                Label(tr("Assistir transmissão", "Watch stream"), size = size, weight = FontWeight.SemiBold,
                    color = Color.White, maxLines = 1)
            }
        } else CircularProgressIndicator(Modifier.align(Alignment.Center).size(30.dp), color = TextColor, strokeWidth = 2.dp)
        if (!full) Nametag(title, Color.White, false, strip, phone, Modifier.align(Alignment.BottomStart), live = true)
    }
}

@Composable
private fun NativeVideo(feed: VideoFeed, modifier: Modifier, mirror: Boolean = false,
    aspectChanged: ((Float) -> Unit)? = null, fitFullscreen: Boolean = false) {
    val reportAspect by rememberUpdatedState(aspectChanged)
    key(feed.key) {
        var frameAspect by remember { mutableFloatStateOf(16f / 9f) }
        val viewport = if (fitFullscreen) Modifier.windowInsetsPadding(WindowInsets.safeDrawing)
            .layout { measurable, constraints ->
                val width = constraints.maxWidth
                val height = constraints.maxHeight
                // Give EGL a render surface with the frame's aspect, even under tight AndroidView constraints.
                val bounds = fit(Rect(0f, 0f, width.toFloat(), height.toFloat()), frameAspect)
                val child = measurable.measure(Constraints.fixed(bounds.width.roundToInt(), bounds.height.roundToInt()))
                layout(width, height) { child.place(bounds.left.roundToInt(), bounds.top.roundToInt()) }
            } else Modifier
        AndroidView(factory = { context ->
            object : TextureViewRenderer(context) {
                override fun onFrameResolutionChanged(videoWidth: Int, videoHeight: Int, rotation: Int) {
                    super.onFrameResolutionChanged(videoWidth, videoHeight, rotation)
                    if (videoWidth > 0 && videoHeight > 0) post {
                        frameAspect = if (rotation % 180 == 0) videoWidth.toFloat() / videoHeight else videoHeight.toFloat() / videoWidth
                        reportAspect?.invoke(frameAspect)
                    }
                }
            }.apply {
                feed.initialize(this)
                setScalingType(RendererCommon.ScalingType.SCALE_ASPECT_FIT)
                feed.add(this)
            }
        }, modifier = modifier.then(viewport), onReset = null, update = { it.setMirror(mirror) }, onRelease = { view ->
            runCatching { feed.remove(view) }
            view.release()
        })
    }
}

// Room chat, laid out like the web panel (src/chat.css at phone width): welcome block, day dividers,
// messages grouped by author, actions on long press (the web shows them on hover).
private const val GROUP_MS = 7 * 60 * 1000L
private const val GROUP_MAX = 8
private const val CHAT_LIMIT = 2000

private sealed interface ChatRow {
    val key: String
    data class Day(override val key: String, val label: String) : ChatRow
    data class Message(override val key: String, val item: ChatItem, val head: Boolean) : ChatRow
}

private fun chatRows(messages: List<ChatItem>, locale: java.util.Locale): List<ChatRow> {
    val rows = mutableListOf<ChatRow>()
    val dayFormat = java.text.DateFormat.getDateInstance(java.text.DateFormat.LONG, locale)
    var previous: ChatItem? = null
    var groupStart = 0L
    var groupCount = 0
    var lastDay = ""
    for (item in messages) {
        val day = if (item.createdAt > 0) dayFormat.format(java.util.Date(item.createdAt)) else lastDay
        val newDay = day.isNotEmpty() && day != lastDay
        if (newDay) rows += ChatRow.Day("day-$day", day)
        lastDay = day
        val prev = previous
        val head = newDay || prev == null || prev.author.id != item.author.id || item.createdAt - prev.createdAt > GROUP_MS ||
            item.reply.isNotEmpty() || item.replyAuthor != null || item.createdAt - groupStart > GROUP_MS || groupCount >= GROUP_MAX
        if (head) { groupStart = item.createdAt; groupCount = 0 }
        groupCount++
        rows += ChatRow.Message(item.id, item, head)
        previous = item
    }
    return rows
}

@Composable
@OptIn(ExperimentalLayoutApi::class)
private fun Chat(model: RoomModel, room: String, full: Boolean, close: () -> Unit, modifier: Modifier) {
    var text by remember { mutableStateOf("") }
    var reply by remember { mutableStateOf<ChatItem?>(null) }
    var editing by remember { mutableStateOf<ChatItem?>(null) }
    var deleting by remember { mutableStateOf<ChatItem?>(null) }
    var actions by remember { mutableStateOf<ChatItem?>(null) }
    var showGifs by remember { mutableStateOf(false) }
    var showEmoji by remember { mutableStateOf(false) }
    var selection by remember { mutableStateOf<Uri?>(null) }
    val pick = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri -> if (uri != null) selection = uri }
    val clipboard = LocalClipboardManager.current
    val locale = LocalConfiguration.current.locales[0]
    val phone = LocalConfiguration.current.screenWidthDp <= 600
    val messages = model.chat
    val rows = remember(messages, locale) { chatRows(messages, locale) }
    val listState = androidx.compose.foundation.lazy.rememberLazyListState()
    var scrolled by remember { mutableStateOf(false) }
    LaunchedEffect(rows.size) {
        // The first time straight to the end; then new messages scroll in smoothly.
        if (scrolled) listState.animateScrollToItem(rows.size) else listState.scrollToItem(rows.size)
        scrolled = true
    }
    val canSend = (text.isNotBlank() || selection != null) && text.length <= CHAT_LIMIT
    val messageLabel = tr("Mensagem", "Message")
    val sendLabel = if (editing != null) tr("Salvar", "Save") else tr("Enviar", "Send")
    fun send() {
        if (!canSend) return
        val edit = editing
        if (edit == null) model.chatSend(text, reply, selection) else model.chatEdit(edit, text)
        text = ""
        reply = null
        editing = null
        selection = null
    }
    Row(modifier.background(Panel)) {
        if (!full) Box(Modifier.fillMaxHeight().width(1.dp).background(Line))
        Column(Modifier.weight(1f).fillMaxHeight()) {
            Row(Modifier.fillMaxWidth().height(if (phone) 48.dp else 54.dp).padding(start = 16.dp, end = 20.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Svg(R.drawable.web_chat, null, ChatMuted, 22)
                Text(room, Modifier.weight(1f), color = ChatTitle, fontFamily = FontFamily.Monospace, fontWeight = FontWeight.SemiBold,
                    fontSize = 15.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                IconAction(R.drawable.web_close, tr("Fechar chat", "Close chat"), close, tint = ChatMuted, size = 36, glyph = 20, radius = 6)
            }
            HorizontalDivider(color = Line)
            LazyColumn(state = listState, modifier = Modifier.weight(1f).fillMaxWidth(),
                contentPadding = PaddingValues(bottom = 18.dp), verticalArrangement = Arrangement.Bottom) {
                item(key = "welcome") { ChatWelcome() }
                items(rows, key = { it.key }) { row ->
                    Box(Modifier.animateItem(fadeInSpec = tween(200), placementSpec = tween(200, easing = WebEase), fadeOutSpec = tween(200))) {
                        when (row) {
                            is ChatRow.Day -> ChatDay(row.label)
                            is ChatRow.Message -> ChatMessage(model, row.item, row.head, locale) { actions = row.item }
                        }
                    }
                }
            }
            Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp)) {
                val bar = editing?.let { tr("Editando mensagem", "Editing message") to null }
                    ?: reply?.let { tr("Respondendo a", "Replying to") to it.author.name }
                if (bar != null) {
                    Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(topStart = 8.dp, topEnd = 8.dp)).background(Color(0xff1b1c20))
                        .border(1.dp, Line, RoundedCornerShape(topStart = 8.dp, topEnd = 8.dp))
                        .padding(start = 16.dp, end = 6.dp, top = 4.dp, bottom = 4.dp),
                        verticalAlignment = Alignment.CenterVertically) {
                        Text(buildAnnotatedString {
                            append(bar.first)
                            bar.second?.let { append(" "); withStyle(SpanStyle(color = ChatText, fontWeight = FontWeight.Bold)) { append(it) } }
                        }, Modifier.weight(1f), color = ChatMuted, fontFamily = Inter, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        IconAction(R.drawable.web_close, if (editing != null) tr("Cancelar edição", "Cancel editing") else tr("Cancelar resposta", "Cancel reply"),
                            { if (editing != null) text = ""; editing = null; reply = null }, tint = ChatMuted, size = 26, glyph = 16, radius = 6)
                    }
                }
                val shape = if (bar != null) RoundedCornerShape(bottomStart = 8.dp, bottomEnd = 8.dp) else RoundedCornerShape(8.dp)
                Column(Modifier.fillMaxWidth().clip(shape).background(ChatInput).border(1.dp, Line, shape)) {
                    selection?.let { image ->
                        Row(Modifier.fillMaxWidth().padding(start = 12.dp, end = 12.dp, top = 14.dp, bottom = 10.dp)) {
                            Box(Modifier.width(170.dp).clip(RoundedCornerShape(6.dp)).background(Color(0xff2b2d31)).padding(8.dp)) {
                                AnimatedGif(image, tr("Imagem selecionada", "Selected image"), Modifier.fillMaxWidth().height(120.dp)
                                    .clip(RoundedCornerShape(3.dp)).background(Color(0xff1e1f22)))
                                Box(Modifier.align(Alignment.TopEnd).offset(x = 6.dp, y = (-6).dp).size(28.dp).clip(RoundedCornerShape(6.dp))
                                    .background(Color(0xff2b2d31)).border(1.dp, Color(0xff1e1f22), RoundedCornerShape(6.dp))
                                    .clickable { selection = null }, contentAlignment = Alignment.Center) {
                                    Svg(R.drawable.web_close, tr("Remover", "Remove"), Danger, 16)
                                }
                            }
                        }
                        HorizontalDivider(color = Color(0xff2b2d31))
                    }
                    Row(Modifier.fillMaxWidth().padding(start = 4.dp, end = 2.dp, top = 4.dp, bottom = 4.dp), verticalAlignment = Alignment.Top) {
                        if (editing == null) IconAction(R.drawable.web_attach, tr("Enviar imagem", "Upload image"), { pick.launch(IMAGE_TYPES) },
                            Modifier.size(38.dp, 40.dp), tint = ChatMuted, size = 38, glyph = 20, radius = 6)
                        BasicTextField(text, { text = it.take(CHAT_LIMIT + 200) },
                            Modifier.weight(1f).heightIn(max = 260.dp).padding(horizontal = 4.dp, vertical = 10.dp)
                                .semantics { contentDescription = messageLabel },
                            textStyle = TextStyle(color = ChatText, fontFamily = Inter, fontSize = 15.sp, lineHeight = 20.6.sp),
                            cursorBrush = SolidColor(ChatText),
                            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                            keyboardActions = KeyboardActions(onSend = { send() }),
                            decorationBox = { inner ->
                                Box {
                                    if (text.isEmpty()) Text(tr("Conversar em $room", "Message $room"), color = ChatFaint, fontFamily = Inter,
                                        fontSize = 15.sp, lineHeight = 20.6.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                    inner()
                                }
                            })
                        Row(horizontalArrangement = Arrangement.spacedBy(2.dp)) {
                            if (editing == null) IconAction(R.drawable.web_gif, "GIFs", { showGifs = true }, Modifier.size(38.dp, 40.dp),
                                tint = ChatMuted, size = 38, glyph = 24, radius = 6)
                            Box {
                                IconAction(R.drawable.web_emoji, tr("Emojis", "Emoji"), { showEmoji = true }, Modifier.size(38.dp, 40.dp),
                                    tint = ChatMuted, size = 38, glyph = 22, radius = 6)
                                DropdownMenu(showEmoji, { showEmoji = false }, containerColor = ChatInput, shape = RoundedCornerShape(8.dp),
                                    tonalElevation = 0.dp, shadowElevation = 8.dp) {
                                    FlowRow(Modifier.widthIn(max = 280.dp).padding(horizontal = 8.dp)) {
                                        QUICK_EMOJI.forEach { value ->
                                            Box(Modifier.size(40.dp).clip(RoundedCornerShape(4.dp)).clickable { text += value; showEmoji = false },
                                                contentAlignment = Alignment.Center) { Text(value, fontSize = 26.sp) }
                                        }
                                    }
                                }
                            }
                            Box(Modifier.size(38.dp, 40.dp).clip(RoundedCornerShape(6.dp)).clickable(enabled = canSend, onClick = ::send)
                                .semantics { contentDescription = sendLabel },
                                contentAlignment = Alignment.Center) {
                                Svg(R.drawable.web_send, null, if (canSend) Accent else ChatFaint, 22)
                            }
                        }
                    }
                }
                Row(Modifier.fillMaxWidth().height(24.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.End) {
                    if (text.length > CHAT_LIMIT - 200) Text((CHAT_LIMIT - text.length).toString(), fontFamily = Inter, fontSize = 12.sp,
                        color = if (text.length > CHAT_LIMIT) Danger else ChatMuted,
                        fontWeight = if (text.length > CHAT_LIMIT) FontWeight.SemiBold else FontWeight.Normal)
                }
            }
        }
    }
    actions?.let { item ->
        ChatActions(item, { actions = null }, react = { emoji -> actions = null; model.chatReact(item, emoji) },
            reply = { actions = null; reply = item; if (editing != null) text = ""; editing = null },
            copy = if (item.content.isNotEmpty()) ({ actions = null; clipboard.setText(AnnotatedString(item.content)) }) else null,
            edit = if (item.own && item.content.isNotEmpty() && item.attachments.isEmpty() && !isGiphy(item.content)) ({
                actions = null; editing = item; reply = null; text = item.content
            }) else null,
            delete = if (item.own) ({ actions = null; deleting = item }) else null)
    }
    deleting?.let { item ->
        Sheet(tr("Apagar mensagem", "Delete message"), { deleting = null }, tr("Apagar", "Delete"),
            { deleting = null; model.chatDelete(item) }, maxCardWidth = 440) {
            Label(tr("Tem certeza de que deseja apagar esta mensagem?", "Are you sure you want to delete this message?"), color = Muted)
        }
    }
    if (showGifs) GifPicker(model, { showGifs = false }) {
        model.chatSend(it.original, reply)
        showGifs = false
        reply = null
    }
}

private val QUICK_EMOJI = listOf("😀", "😂", "🥹", "😍", "😎", "🤔", "😭", "😡", "👍", "👎", "👏", "🙏", "❤️", "🔥", "🎉", "👀", "💀", "✅")
private val QUICK_REACTIONS = listOf("👍", "❤️", "😂", "😮", "😢", "🔥")

@Composable
private fun ChatWelcome() {
    Column(Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, top = 32.dp, bottom = 12.dp)) {
        Box(Modifier.size(64.dp).clip(CircleShape).background(Color(0xff2b2d31)), contentAlignment = Alignment.Center) {
            Svg(R.drawable.web_chat, null, ChatTitle, 36)
        }
        Spacer(Modifier.height(10.dp))
        Text(tr("Boas-vindas ao chat da sala!", "Welcome to the room chat!"), color = ChatTitle, fontFamily = Inter,
            fontWeight = FontWeight.Bold, fontSize = 22.sp, lineHeight = 26.sp)
        Spacer(Modifier.height(6.dp))
        Text(tr("As mensagens ficam aqui enquanto a sala existir. Quando todos saírem, o chat é apagado.",
            "Messages stay here while the room exists. When everyone leaves, the chat is erased."),
            color = ChatMuted, fontFamily = Inter, fontSize = 14.sp, lineHeight = 19.6.sp)
    }
}

@Composable
private fun ChatDay(label: String) {
    Box(Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, top = 16.dp, bottom = 6.dp).height(12.dp), contentAlignment = Alignment.Center) {
        Box(Modifier.fillMaxWidth().height(1.dp).background(Color(0xff2e3035)))
        Text(label, Modifier.background(Panel).padding(horizontal = 6.dp), color = ChatMuted, fontFamily = Inter,
            fontWeight = FontWeight.SemiBold, fontSize = 12.sp, lineHeight = 12.sp)
    }
}

@Composable
@OptIn(androidx.compose.foundation.ExperimentalFoundationApi::class)
private fun ChatMessage(model: RoomModel, item: ChatItem, head: Boolean, locale: java.util.Locale, longPress: () -> Unit) {
    val time = remember(item.createdAt, locale) {
        if (item.createdAt > 0) java.text.DateFormat.getTimeInstance(java.text.DateFormat.SHORT, locale).format(java.util.Date(item.createdAt)) else ""
    }
    val replying = item.reply.isNotEmpty() || item.replyAuthor != null
    Box(Modifier.fillMaxWidth().padding(top = if (head) 17.dp else 0.dp)
        .combinedClickable(onClick = {}, onLongClick = longPress, onLongClickLabel = tr("Opções da mensagem", "Message options"))
        .padding(start = 72.dp, end = 16.dp, top = 2.dp, bottom = 2.dp).heightIn(min = 22.dp)) {
        if (head) Avatar(item.author, 40, Modifier.offset(x = (-56).dp, y = if (replying) 22.dp else 0.dp), outline = null)
        Column {
            // Curved line from the avatar up to the replied message (.chat-reply-ref::before).
            if (head && replying) Row(Modifier.padding(bottom = 2.dp).drawBehind {
                val stroke = 2.dp.toPx()
                val radius = 6.dp.toPx()
                val left = -36.dp.toPx() + stroke / 2
                val top = size.height / 2 + stroke / 2
                val path = androidx.compose.ui.graphics.Path().apply {
                    moveTo(left, top + 12.dp.toPx())
                    lineTo(left, top + radius)
                    quadraticTo(left, top, left + radius, top)
                    lineTo(left + 30.dp.toPx(), top)
                }
                drawPath(path, Color(0xff4e5058), style = androidx.compose.ui.graphics.drawscope.Stroke(stroke))
            }, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                item.replyAuthor?.let {
                    Avatar(it, 16, outline = null)
                    Text("@" + it.name, color = if (it.color.isBlank()) ChatMuted else personColor(it), fontFamily = Inter,
                        fontWeight = FontWeight.SemiBold, fontSize = 13.sp, maxLines = 1)
                }
                Text(item.reply.ifEmpty { tr("Clique para ver o anexo", "Click to see attachment") }, color = ChatMuted.copy(alpha = .85f),
                    fontFamily = Inter, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            if (head) Row(verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(item.author.name, Modifier.weight(1f, fill = false), color = if (item.author.color.isBlank()) ChatTitle else personColor(item.author),
                    fontFamily = Inter, fontWeight = FontWeight.SemiBold, fontSize = 15.sp, lineHeight = 20.6.sp,
                    maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (time.isNotEmpty()) Text(time, color = ChatFaint, fontFamily = Inter, fontSize = 12.sp, lineHeight = 16.5.sp,
                    modifier = Modifier.padding(bottom = 1.dp))
            }
            if (isGiphy(item.content)) AnimatedGif(item.content, null, Modifier.padding(top = 4.dp).widthIn(max = 400.dp)
                .heightIn(max = 300.dp).clip(RoundedCornerShape(8.dp)))
            else if (item.content.isNotEmpty()) {
                val jumbo = item.content.length <= 24 && item.content.none { it.isLetterOrDigit() || it.isWhitespace() } &&
                    item.content.codePoints().anyMatch { Character.getType(it) == Character.OTHER_SYMBOL.toInt() }
                Text(buildAnnotatedString {
                    append(item.content)
                    if (item.edited) withStyle(SpanStyle(color = ChatFaint, fontSize = 11.sp)) { append(" " + tr("(editado)", "(edited)")) }
                }, color = ChatText, fontFamily = Inter, fontSize = if (jumbo) 44.sp else 15.sp, lineHeight = if (jumbo) 52.8.sp else 20.6.sp)
            }
            item.attachments.forEach { attachment -> AttachmentImage(model, attachment) }
            if (item.reactions.isNotEmpty()) FlowRow(Modifier.padding(top = 4.dp), horizontalArrangement = Arrangement.spacedBy(4.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp)) {
                item.reactions.forEach { reaction ->
                    Row(Modifier.height(26.dp).clip(RoundedCornerShape(8.dp))
                        .background(if (reaction.mine) Accent.copy(alpha = .15f) else Color(0xff232428))
                        .border(1.dp, if (reaction.mine) Accent else Color.Transparent, RoundedCornerShape(8.dp))
                        .clickable { model.chatReact(item, reaction.emoji) }.padding(horizontal = 8.dp),
                        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(reaction.emoji, fontSize = 16.sp, lineHeight = 16.sp)
                        Text(reaction.count.toString(), color = if (reaction.mine) Color(0xffffd6df) else ChatMuted, fontFamily = Inter,
                            fontWeight = FontWeight.SemiBold, fontSize = 14.sp)
                    }
                }
            }
        }
    }
}

/** Long-press menu for a message: quick reactions plus the web toolbar's actions, as a bottom sheet. */
@Composable
private fun ChatActions(item: ChatItem, close: () -> Unit, react: (String) -> Unit, reply: () -> Unit,
    copy: (() -> Unit)?, edit: (() -> Unit)?, delete: (() -> Unit)?) {
    val addReaction = tr("Adicionar reação", "Add reaction")
    Dialog(onDismissRequest = close, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Box(Modifier.fillMaxSize().safeDrawingPadding().clickable(interactionSource = remember { androidx.compose.foundation.interaction.MutableInteractionSource() },
            indication = null, onClick = close)) {
            Appear(Modifier.align(Alignment.BottomCenter), rise = true) {
            Column(Modifier.padding(10.dp).widthIn(max = 440.dp).fillMaxWidth()
                .clip(RoundedCornerShape(12.dp)).background(Color(0xff1a1b1f)).pointerInput(Unit) { detectTapGestures { } }
                .padding(vertical = 8.dp)) {
                Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp), horizontalArrangement = Arrangement.SpaceBetween) {
                    QUICK_REACTIONS.forEach { emoji ->
                        Box(Modifier.size(44.dp).clip(CircleShape).background(Color(0xff232428)).clickable { react(emoji) }
                            .semantics { contentDescription = "$addReaction $emoji" },
                            contentAlignment = Alignment.Center) { Text(emoji, fontSize = 22.sp) }
                    }
                }
                Box(Modifier.padding(vertical = 8.dp).fillMaxWidth().height(1.dp).background(Line))
                Column(Modifier.padding(horizontal = 8.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    MenuRow(tr("Responder", "Reply"), run = reply)
                    edit?.let { MenuRow(tr("Editar", "Edit"), run = it) }
                    copy?.let { MenuRow(tr("Copiar texto", "Copy text"), run = it) }
                    delete?.let { MenuRow(tr("Apagar mensagem", "Delete message"), danger = true, run = it) }
                }
            }
            }
        }
    }
}

@Composable
private fun GifPicker(model: RoomModel, close: () -> Unit, choose: (GifEntry) -> Unit) {
    var query by remember { mutableStateOf("") }
    var data by remember { mutableStateOf<List<GifEntry>?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    val failed = tr("Não foi possível buscar GIFs agora.", "Couldn’t search GIFs right now.")
    LaunchedEffect(query) {
        kotlinx.coroutines.delay(350)
        try { data = model.gifs(query); error = null }
        catch (e: kotlinx.coroutines.CancellationException) { throw e }
        catch (e: Exception) { error = e.message ?: failed }
    }
    Dialog(onDismissRequest = close) {
        Column(Modifier.fillMaxWidth().heightIn(max = 440.dp).clip(RoundedCornerShape(8.dp)).background(ChatInput)
            .border(1.dp, Color(0xff2b2d31), RoundedCornerShape(8.dp))) {
            BasicTextField(query, { query = it.take(50) }, Modifier.padding(12.dp).fillMaxWidth().height(32.dp)
                .clip(RoundedCornerShape(4.dp)).background(Color(0xff111214))
                .semantics { contentDescription = "GIPHY" },
                singleLine = true, cursorBrush = SolidColor(ChatText),
                textStyle = TextStyle(color = ChatText, fontFamily = Inter, fontSize = 14.sp),
                decorationBox = { inner ->
                    Box(Modifier.fillMaxSize().padding(horizontal = 10.dp), contentAlignment = Alignment.CenterStart) {
                        if (query.isEmpty()) Text(tr("Pesquisar no GIPHY", "Search GIPHY"), color = ChatFaint, fontFamily = Inter, fontSize = 14.sp)
                        inner()
                    }
                })
            HorizontalDivider(color = Color(0xff2b2d31))
            val list = data
            val note = when {
                error != null -> error
                list == null -> tr("Carregando...", "Loading...")
                list.isEmpty() -> tr("Nenhum GIF encontrado.", "No GIFs found.")
                else -> null
            }
            if (note != null) Text(note, Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 40.dp), color = ChatMuted,
                fontFamily = Inter, fontSize = 14.sp, lineHeight = 21.sp, textAlign = TextAlign.Center)
            else LazyColumn(contentPadding = PaddingValues(8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                items(list.orEmpty().chunked(2)) { row ->
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        row.forEach { item ->
                            AnimatedGif(item.preview, item.title, Modifier.weight(1f).height(104.dp)
                                .clip(RoundedCornerShape(6.dp)).background(Color(0xff2b2d31)).clickable { choose(item) })
                        }
                        if (row.size == 1) Spacer(Modifier.weight(1f))
                    }
                }
            }
        }
    }
}

@Composable
private fun AnimatedGif(data: Any, description: String?, modifier: Modifier) {
    SubcomposeAsyncImage(data, description, imageLoader = LocalGifLoader.current, modifier = modifier, contentScale = ContentScale.Fit)
}

@Composable
private fun AttachmentImage(model: RoomModel, file: Attachment) {
    var image by remember(file.hash) { mutableStateOf<ByteArray?>(null) }
    var loading by remember(file.hash) { mutableStateOf(true) }
    var request by remember(file.hash) { mutableIntStateOf(0) }
    LaunchedEffect(file.hash, request) { loading = true; image = model.attachment(file); loading = false }
    val bytes = image
    when {
        bytes != null -> AnimatedGif(bytes, file.name, Modifier.padding(top = 4.dp).widthIn(max = 400.dp).heightIn(max = 300.dp)
            .clip(RoundedCornerShape(8.dp)))
        loading -> Box(Modifier.padding(top = 4.dp).size(160.dp, 90.dp).clip(RoundedCornerShape(8.dp)).background(ChatInput),
            contentAlignment = Alignment.Center) {
            CircularProgressIndicator(Modifier.size(24.dp), color = ChatMuted, strokeWidth = 2.dp)
        }
        else -> Text(tr("Clique para ver o anexo", "Click to see attachment"), Modifier.clickable { request++ }.padding(vertical = 4.dp),
            color = ChatMuted, fontFamily = Inter, fontSize = 13.sp)
    }
}

// Settings, like the web (settings.css): navigation list, then one page at a time on phones.
@Composable
private fun Settings(model: RoomModel, selected: String, select: (String) -> Unit, close: () -> Unit, profile: () -> Unit,
    card: Modifier = Modifier) {
    val account = tr("Minha conta", "My account")
    val voice = tr("Voz e vídeo", "Voice & video")
    val share = tr("Transmissão", "Stream")
    var search by remember { mutableStateOf("") }
    val tabs = listOf("account" to account, "voice" to voice, "share" to share)
    val page = if (selected == "list") "account" else selected
    BoxWithConstraints(Modifier.fillMaxSize().background(Color.Black.copy(alpha = .6f)), contentAlignment = Alignment.Center) {
        val narrow = maxWidth <= 760.dp
        BackHandler { if (narrow && selected != "list") select("list") else close() }
        Box(Modifier.fillMaxSize().clickable(interactionSource = remember { androidx.compose.foundation.interaction.MutableInteractionSource() }, indication = null, onClick = close))
        Row(card.padding(if (narrow) 0.dp else 24.dp).widthIn(max = 1180.dp).heightIn(max = 860.dp)
            .fillMaxSize().clip(RoundedCornerShape(if (narrow) 0.dp else 16.dp)).background(Color(0xff121315))
            .pointerInput(Unit) { detectTapGestures { } }) {
            // Phone: the list and a page slide sideways, like a navigation stack. Wide: no slide.
            AnimatedContent(if (narrow) selected else "wide", Modifier.fillMaxSize(), label = "settings",
                transitionSpec = {
                    val forward = targetState != "list"
                    (slideInHorizontally(tween(280, easing = WebEase)) { if (forward) it / 3 else -it / 3 } + fadeIn(tween(220))) togetherWith
                        (slideOutHorizontally(tween(200)) { if (forward) -it / 3 else it / 3 } + fadeOut(tween(150)))
                }) { shownSel ->
            val shownPage = if (!narrow) page else if (shownSel == "list") "account" else shownSel
            Row(Modifier.fillMaxSize()) {
            if (!narrow || shownSel == "list") Column((if (narrow) Modifier.fillMaxWidth() else Modifier.width(272.dp))
                .fillMaxHeight().background(SettingsNav).padding(16.dp)) {
                Column(Modifier.weight(1f).verticalScroll(rememberScrollState())) {
                    Row(Modifier.fillMaxWidth().padding(start = 8.dp, top = 2.dp, bottom = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                        model.user?.let { Avatar(it, 44, Modifier.clickable(onClick = profile), background = Card, outline = null) }
                        Column(Modifier.weight(1f).padding(horizontal = 12.dp)) {
                            model.user?.let { Label(it.name, size = 15, weight = FontWeight.Bold, color = personColor(it), maxLines = 1) }
                            Label(tr("Ver perfil", "View profile"), Modifier.clickable(onClick = profile), Muted, 13, FontWeight.Medium)
                        }
                        if (narrow) Box(Modifier.size(36.dp).clip(CircleShape).border(2.dp, Muted, CircleShape).clickable(onClick = close),
                            contentAlignment = Alignment.Center) {
                            Svg(R.drawable.web_close, tr("Fechar", "Close"), Muted, 18)
                        }
                    }
                    SearchField(search, { search = it }, tr("Buscar", "Search"))
                    Spacer(Modifier.height(12.dp))
                    @Composable fun Link(id: String, label: String, icon: Int, danger: Boolean = false, run: () -> Unit) {
                        val active = !narrow && page == id
                        Row(Modifier.fillMaxWidth().height(43.dp).clip(RoundedCornerShape(8.dp))
                            .background(if (active) TextColor.copy(alpha = .09f) else Color.Transparent)
                            .clickable(onClick = run).padding(horizontal = 10.dp), verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                            val color = if (active) TextColor else Muted
                            Svg(icon, null, color, 18)
                            Label(label, Modifier.weight(1f), color, 15, FontWeight.Medium, maxLines = 1)
                            if (narrow && !danger) Glyph(Icons.Outlined.ChevronRight, null, Soft, 18)
                        }
                    }
                    val shown = tabs.filter { it.second.contains(search, ignoreCase = true) }.map { it.first }
                    if ("account" in shown) Link("account", account, R.drawable.web_person) { select("account") }
                    if ("voice" in shown || "share" in shown) Label(tr("Configurações do app", "App settings"),
                        Modifier.padding(start = 10.dp, end = 10.dp, top = 14.dp, bottom = 6.dp), Soft, 12, FontWeight.SemiBold)
                    if ("voice" in shown) Link("voice", voice, R.drawable.web_mic) { select("voice") }
                    if ("share" in shown) Link("share", share, R.drawable.web_monitor) { select("share") }
                    if (search.isBlank()) {
                        Box(Modifier.padding(10.dp).fillMaxWidth().height(1.dp).background(Hairline))
                        Link("logout", tr("Sair da conta", "Sign out"), R.drawable.web_logout, danger = true) { model.logout(); close() }
                    }
                }
                Label("kScreen", Modifier.padding(start = 10.dp, end = 10.dp, top = 14.dp, bottom = 2.dp), Soft, 12, FontWeight.Bold)
            }
            if (!narrow || shownSel != "list") Column(Modifier.weight(1f).fillMaxHeight()) {
                Row(Modifier.fillMaxWidth().height(56.dp).padding(horizontal = 12.dp), verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (narrow) IconAction(R.drawable.web_chevron_left, tr("Voltar", "Back"), { select("list") }, size = 40, glyph = 20, radius = 20)
                    Label(tabs.first { it.first == shownPage }.second, Modifier.weight(1f), size = 17, weight = FontWeight.Bold, maxLines = 1)
                    if (!narrow) Box(Modifier.size(36.dp).clip(CircleShape).border(2.dp, Muted, CircleShape).clickable(onClick = close),
                        contentAlignment = Alignment.Center) { Svg(R.drawable.web_close, tr("Fechar", "Close"), Muted, 18) }
                }
                Box(Modifier.fillMaxWidth().height(1.dp).background(Hairline))
                Crossfade(shownPage, animationSpec = tween(200), label = "page") { pageShown ->
                    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState())
                        .padding(horizontal = if (narrow) 16.dp else 32.dp)) {
                        when (pageShown) {
                            "account" -> SettingsBlock(first = true) {
                                model.user?.let { me ->
                                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                                        Avatar(me, 52, outline = null)
                                        Label(me.name, size = 17, weight = FontWeight.Bold, color = personColor(me))
                                    }
                                }
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    SheetButton(tr("Editar perfil", "Edit profile"), profile, accent = true)
                                    SheetButton(tr("Sair da conta", "Sign out"), { model.logout(); close() })
                                }
                            }
                            "voice" -> {
                                SettingsBlock(first = true) {
                                    SettingRow(tr("Áudio da sala", "Room audio"), tr("Silencia as vozes sem alterar o áudio da transmissão.", "Mute voices while keeping stream audio.")) {
                                        KSwitch(model.deafened, tr("Áudio da sala", "Room audio")) { model.deafen() }
                                    }
                                }
                                SettingsBlock(tr("Microfone e câmera", "Microphone and camera")) {
                                    Label(tr("Use os controles da chamada para ligar o microfone ou a câmera.", "Use the call controls to turn the microphone or camera on."),
                                        color = Muted, size = 13, maxLines = 4)
                                }
                            }
                            else -> {
                                SettingsBlock(tr("Qualidade da transmissão", "Stream quality"), first = true) {
                                    FieldLabel(tr("Resolução", "Resolution"))
                                    Segments(listOf(480 to "480p", 720 to "720p", 1080 to "1080p", 1440 to "1440p", 0 to tr("Fonte", "Source")),
                                        model.quality.resolution, settings = true) { model.chooseQuality(model.quality.copy(resolution = it)) }
                                    Label(tr("“Fonte” mantém a resolução da tela compartilhada.", "“Source” keeps the shared screen’s resolution."), color = Muted, size = 13, maxLines = 4)
                                    Spacer(Modifier.height(8.dp))
                                    FieldLabel(tr("Taxa de quadros", "Frame rate"))
                                    Segments(listOf(15 to "15 FPS", 30 to "30 FPS", 60 to "60 FPS"),
                                        model.quality.fps, settings = true) { model.chooseQuality(model.quality.copy(fps = it)) }
                                    Label(tr("60 FPS para jogos e vídeos; 15 FPS economiza internet.", "60 FPS for games and videos; 15 FPS saves bandwidth."), color = Muted, size = 13, maxLines = 4)
                                }
                                SettingsBlock("Instant Replay") {
                                    SettingRow("Instant Replay", tr("Guarda o vídeo dos últimos segundos da sua transmissão.", "Keeps the last seconds of your stream video.")) {
                                        KSwitch(model.replayEnabled, "Instant Replay") { model.replaySettings(enabled = it) }
                                    }
                                    if (model.replayEnabled) {
                                        FieldLabel(tr("Duração do clipe", "Clip length"))
                                        Segments(listOf(15 to "15 s", 30 to "30 s", 60 to "60 s"), model.replaySeconds, settings = true) {
                                            model.replaySettings(seconds = it)
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            }
            }
        }
    }
}

/** One section of a settings page: optional 18 dp title, 22 dp padding, hairline above all but the first. */
@Composable
private fun SettingsBlock(title: String? = null, first: Boolean = false, content: @Composable ColumnScope.() -> Unit) {
    if (!first) Box(Modifier.fillMaxWidth().height(1.dp).background(Hairline))
    Column(Modifier.fillMaxWidth().padding(vertical = 22.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        title?.let { Label(it, Modifier.padding(bottom = 6.dp), size = 18, weight = FontWeight.Bold) }
        content()
    }
}

@Composable
private fun FieldLabel(text: String) = Label(text, size = 15, weight = FontWeight.SemiBold)

@Composable
private fun SettingRow(title: String, hint: String, control: @Composable () -> Unit) {
    Row(Modifier.fillMaxWidth().padding(vertical = 2.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(16.dp)) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Label(title, size = 15, weight = FontWeight.SemiBold)
            Text(hint, color = Muted, fontFamily = Inter, fontSize = 13.sp, lineHeight = 18.2.sp)
        }
        control()
    }
}

/** The web's .k-switch: 36x20 pill, #4e5058 off, accent on, 16 dp white knob. */
@Composable
private fun KSwitch(checked: Boolean, label: String, change: (Boolean) -> Unit) {
    val offset by androidx.compose.animation.core.animateDpAsState(if (checked) 18.dp else 2.dp, label = "switch")
    Box(Modifier.size(36.dp, 20.dp).clip(RoundedCornerShape(999.dp)).background(if (checked) Accent else SwitchOff)
        .toggleable(value = checked, role = androidx.compose.ui.semantics.Role.Switch, onValueChange = change)
        .semantics { contentDescription = label }) {
        Box(Modifier.offset(x = offset, y = 2.dp).size(16.dp).clip(CircleShape).background(Color.White))
    }
}

@Composable
private fun SearchField(value: String, change: (String) -> Unit, hint: String) {
    BasicTextField(value, change, Modifier.fillMaxWidth().height(38.dp).clip(RoundedCornerShape(8.dp)).background(FieldBackground)
        .border(1.dp, Line, RoundedCornerShape(8.dp)).semantics { contentDescription = hint },
        singleLine = true, cursorBrush = SolidColor(Accent),
        textStyle = TextStyle(color = TextColor, fontFamily = Inter, fontSize = 14.sp, fontWeight = FontWeight.Medium),
        decorationBox = { inner ->
            Row(Modifier.fillMaxSize().padding(horizontal = 12.dp), verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Svg(R.drawable.web_search, null, Muted, 16)
                Box(Modifier.weight(1f)) {
                    if (value.isEmpty()) Text(hint, color = Muted, fontFamily = Inter, fontSize = 14.sp, fontWeight = FontWeight.Medium)
                    inner()
                }
            }
        })
}

/** Label (13 dp), the control, then an optional muted hint, 8 dp apart (.plm-field). */
@Composable
private fun FormGroup(label: String, hint: String? = null, content: @Composable () -> Unit) {
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Label(label, size = 13)
        content()
        hint?.let { Label(it, color = Muted, size = 12, maxLines = 3) }
    }
}

// Modal like the web .plm-modal: bottom sheet on phones, centered card on wider screens.
@Composable
private fun Sheet(title: String, close: () -> Unit, confirmLabel: String, confirm: () -> Unit,
    enabled: Boolean = true, maxCardWidth: Int = 560, cancelLabel: String = tr("Cancelar", "Cancel"),
    body: @Composable ColumnScope.() -> Unit) {
    Dialog(onDismissRequest = close, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        BoxWithConstraints(Modifier.fillMaxSize().safeDrawingPadding().imePadding()) {
            val small = maxWidth <= 600.dp
            val smallTitle = maxWidth <= 560.dp
            val inset = if (smallTitle) 20.dp else 30.dp
            Box(Modifier.fillMaxSize().clickable(interactionSource = remember { androidx.compose.foundation.interaction.MutableInteractionSource() },
                indication = null, onClick = close))
            Appear(Modifier.align(if (small) Alignment.BottomCenter else Alignment.Center), rise = small) {
            Column(Modifier
                .padding(horizontal = 16.dp, vertical = if (small) 10.dp else 20.dp)
                .widthIn(max = maxCardWidth.dp).fillMaxWidth().clip(RoundedCornerShape(16.dp)).background(SheetBackground)
                .pointerInput(Unit) { detectTapGestures { } }.verticalScroll(rememberScrollState())) {
                Text(title, Modifier.padding(start = inset, end = inset, top = 20.dp, bottom = 16.dp), color = TextColor, fontFamily = Inter,
                    fontWeight = FontWeight.ExtraBold, fontSize = if (smallTitle) 22.sp else 28.sp,
                    letterSpacing = if (smallTitle) (-0.22).sp else (-0.28).sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                Box(Modifier.fillMaxWidth().height(1.dp).background(Hairline))
                Column(Modifier.fillMaxWidth().padding(start = inset, end = inset, top = 22.dp, bottom = 24.dp),
                    verticalArrangement = Arrangement.spacedBy(14.dp)) {
                    CompositionLocalProvider(LocalFormField provides true) { body() }
                }
                Box(Modifier.fillMaxWidth().height(1.dp).background(Hairline))
                Row(Modifier.fillMaxWidth().padding(start = inset, end = inset, top = 16.dp, bottom = 18.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End)) {
                    SheetButton(cancelLabel, close)
                    SheetButton(confirmLabel, confirm, accent = true, enabled = enabled)
                }
            }
            }
        }
    }
}

/**
 * Entrance of a dialog card, as the web modals: a zoom from 95 % (plmScaleIn) or, for the
 * bottom sheets on a phone, a rise from below. Dialogs leave at once, as on the web.
 */
@Composable
private fun Appear(modifier: Modifier, rise: Boolean, content: @Composable () -> Unit) {
    val state = remember { MutableTransitionState(false) }.apply { targetState = true }
    AnimatedVisibility(state, modifier, label = "appear",
        enter = fadeIn(tween(300, easing = WebEase)) +
            (if (rise) slideInVertically(tween(300, easing = WebEase)) { it / 2 }
            else scaleIn(tween(300, easing = WebEase), initialScale = .95f))) { content() }
}

/** .plm-btn: 36 dp, 6 dp corners; ghost has a faint outline, accent is filled. */
@Composable
private fun SheetButton(title: String, run: () -> Unit, accent: Boolean = false, enabled: Boolean = true) {
    val shape = RoundedCornerShape(6.dp)
    Box(Modifier.height(36.dp).clip(shape).background(if (accent) Accent.copy(alpha = if (enabled) 1f else .42f) else Color.Transparent)
        .border(1.dp, if (accent) Accent.copy(alpha = if (enabled) 1f else 0f) else TextColor.copy(alpha = .12f), shape)
        .clickable(enabled = enabled, onClick = run).padding(horizontal = 18.dp), contentAlignment = Alignment.Center) {
        Label(title, size = 14, weight = if (accent) FontWeight.Bold else FontWeight.Medium,
            color = if (accent) Color.White.copy(alpha = if (enabled) 1f else .7f) else TextColor, maxLines = 1)
    }
}

/**
 * Segmented choice (.plm-segmented in dialogs, .set-seg in settings): field background, 10 dp corners,
 * 36 dp options. Settings wraps to rows of four; a shorter last row spans the width, like the web.
 */
@Composable
private fun Segments(options: List<Pair<Int, String>>, selected: Int, settings: Boolean = false, choose: (Int) -> Unit) {
    val rows = if (settings) options.chunked(4) else listOf(options)
    Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).background(FieldBackground).padding(4.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp)) {
        rows.forEach { row ->
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(4.dp, Alignment.CenterHorizontally)) {
                row.forEach { (value, title) ->
                    val chosen = value == selected
                    val fill by animateColorAsState(if (chosen) Accent.copy(alpha = if (settings) .22f else .30f) else Color.Transparent,
                        tween(200), label = "segment")
                    Box(Modifier.weight(1f).height(36.dp).clip(RoundedCornerShape(7.dp))
                        .background(fill)
                        .selectable(chosen, role = androidx.compose.ui.semantics.Role.RadioButton) { choose(value) }
                        .padding(horizontal = 4.dp), contentAlignment = Alignment.Center) {
                        Label(title, size = if (settings) 14 else 13, weight = if (settings) FontWeight.SemiBold else FontWeight.Bold,
                            color = when { chosen -> Accent; settings -> Muted; else -> TextColor }, maxLines = 1)
                    }
                }
            }
        }
    }
}

@Composable
private fun Label(text: String, modifier: Modifier = Modifier, color: Color = TextColor, size: Int = 14,
    weight: FontWeight = FontWeight.Normal, maxLines: Int = 2) {
    Text(text, modifier, color, lineHeight = (size * 1.22f).sp, fontSize = size.sp, fontFamily = Inter, fontWeight = weight,
        letterSpacing = 0.sp, overflow = TextOverflow.Ellipsis, maxLines = maxLines)
}

@Composable
private fun Action(title: String, run: () -> Unit, modifier: Modifier = Modifier, color: Color = Accent,
    height: Int = 48, enabled: Boolean = true, fontSize: Int = 15, radius: Int = 9, gap: Int = 10,
    icon: (@Composable () -> Unit)? = null) {
    val shape = RoundedCornerShape(radius.dp)
    Row(modifier.height(height.dp).clip(shape).background(color.copy(alpha = if (enabled) color.alpha else .42f))
        .then(if (color == Color.Transparent) Modifier.border(1.dp, Line, shape) else Modifier)
        .clickable(enabled = enabled, onClick = run).padding(horizontal = 12.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(gap.dp, Alignment.CenterHorizontally)) {
        icon?.invoke()
        Label(title, size = fontSize, weight = FontWeight.SemiBold, color = Color.White, maxLines = 2)
    }
}

/** Text field. Home: the room code box (#2a2a2a); dialogs (LocalFormField): .plm-input; elsewhere a plain input. */
@Composable
private fun Field(value: String, change: (String) -> Unit, hint: String, modifier: Modifier = Modifier,
    center: Boolean = false, password: Boolean = false, description: String = hint, home: Boolean = false,
    done: (() -> Unit)? = null) {
    val form = LocalFormField.current
    var focused by remember { mutableStateOf(false) }
    val shape = RoundedCornerShape(if (form) 10.dp else 9.dp)
    val border = when {
        focused && form -> Accent.copy(alpha = .55f)
        focused -> Pink
        home -> Color(0xff363636)
        form -> Color.Transparent
        else -> Line
    }
    val size = if (form) 14.sp else 15.sp
    BasicTextField(value, change, modifier.onFocusChanged { focused = it.isFocused }.height(if (form) 38.dp else 48.dp)
        .clip(shape).background(if (home) Color(0xff2a2a2a) else if (form) FieldBackground else Input)
        .border(1.dp, border, shape)
        .then(Modifier.semantics { contentDescription = description }),
        textStyle = TextStyle(color = if (home) Color.White else TextColor, fontFamily = if (center) FontFamily.Monospace else Inter,
            fontSize = size, textAlign = if (center) TextAlign.Center else TextAlign.Start,
            letterSpacing = if (center) 1.sp else 0.sp),
        singleLine = true, cursorBrush = SolidColor(Accent),
        keyboardOptions = KeyboardOptions(keyboardType = if (password) KeyboardType.Password else KeyboardType.Text,
            imeAction = if (done == null) ImeAction.Default else ImeAction.Done),
        keyboardActions = KeyboardActions(onDone = { done?.invoke() }),
        visualTransformation = if (password) PasswordVisualTransformation() else VisualTransformation.None,
        decorationBox = { inner ->
            Box(Modifier.fillMaxSize().padding(horizontal = if (form) 14.dp else 12.dp),
                contentAlignment = if (center) Alignment.Center else Alignment.CenterStart) {
                if (value.isEmpty()) Text(hint, color = if (home) Color(0xff5d5d5d) else Soft, fontFamily = if (center) FontFamily.Monospace else Inter,
                    textAlign = if (center) TextAlign.Center else TextAlign.Start, fontSize = size,
                    letterSpacing = if (center) 1.sp else 0.sp)
                inner()
            }
        })
}

@Composable
private fun Avatar(person: Person, size: Int, modifier: Modifier = Modifier, background: Color = Input, outline: Color? = Line) {
    val model = avatarImageModel(person.avatar)
    val bundled = bundledAvatarIndex(person.avatar)?.let(Avatars::get)
    val shape = modifier.size(size.dp).clip(CircleShape).background(background)
        .then(if (outline != null) Modifier.border(1.dp, outline, CircleShape) else Modifier)
    if (bundled != null || model == null) {
        Image(painterResource(bundled ?: DefaultAvatar), null, shape, contentScale = ContentScale.Crop)
    } else {
        SubcomposeAsyncImage(model, null, shape, contentScale = ContentScale.Crop,
            error = { Image(painterResource(DefaultAvatar), null, contentScale = ContentScale.Crop) })
    }
}

private fun hexColor(value: String): Color = runCatching { Color(android.graphics.Color.parseColor(value)) }.getOrDefault(TextColor)
private fun personColor(person: Person): Color = if (person.color.isBlank()) TextColor else hexColor(person.color)

@Composable
private fun RowScope.Dock(content: @Composable RowScope.() -> Unit) {
    Row(Modifier.clip(RoundedCornerShape(12.dp)).background(Panel).border(1.dp, Line, RoundedCornerShape(12.dp)).padding(4.dp),
        horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically, content = content)
}

/** A dock button and its arrow read as one control (2 dp apart). */
@Composable
private fun DockSplit(content: @Composable RowScope.() -> Unit) {
    Row(horizontalArrangement = Arrangement.spacedBy(2.dp), verticalAlignment = Alignment.CenterVertically, content = content)
}

@Composable
private fun DockAction(icon: ImageVector, label: String, run: () -> Unit, active: Boolean = false, muted: Boolean = false) {
    val fill by animateColorAsState(if (active) Accent.copy(alpha = .16f) else Color.Transparent, tween(200), label = "dock")
    val tint by animateColorAsState(when { active -> Accent; muted -> Danger; else -> DockIcon }, tween(200), label = "dock")
    Box(Modifier.size(38.dp, 40.dp).clip(RoundedCornerShape(8.dp)).background(fill)
        .clickable(onClick = run).semantics { contentDescription = label }, contentAlignment = Alignment.Center) {
        Glyph(icon, null, tint, 20)
    }
}

/** The arrow next to a dock button. Menus open upward, so it points up while closed. */
@Composable
private fun DockChevron(label: String, open: Boolean, run: () -> Unit) {
    Box(Modifier.size(22.dp, 40.dp).clip(RoundedCornerShape(8.dp)).background(if (open) Color.White.copy(alpha = .08f) else Color.Transparent)
        .clickable(onClick = run).semantics { contentDescription = label }, contentAlignment = Alignment.Center) {
        val turn by animateFloatAsState(if (open) 0f else 180f, tween(200), label = "chevron")
        Svg(R.drawable.web_chevron_down, null, if (open) Color.White else Muted, 14, Modifier.rotate(turn))
    }
}

@Composable
private fun DockOptions(label: String, destination: String, open: () -> Unit) {
    var expanded by remember { mutableStateOf(false) }
    Box {
        DockChevron(label, expanded) { expanded = true }
        DockMenu(expanded, { expanded = false }) {
            MenuRow(destination) { expanded = false; open() }
        }
    }
}

/** Same surface as the web menus (.discord-context-menu): #1a1b1f, 12 dp corners, 8 dp vertical padding. */
@Composable
private fun DockMenu(expanded: Boolean, dismiss: () -> Unit, content: @Composable ColumnScope.() -> Unit) {
    DropdownMenu(expanded, dismiss, containerColor = Color(0xff1a1b1f), shape = RoundedCornerShape(12.dp),
        tonalElevation = 0.dp, shadowElevation = 8.dp, modifier = Modifier.widthIn(min = 230.dp)) {
        Column(Modifier.padding(horizontal = 8.dp), verticalArrangement = Arrangement.spacedBy(2.dp), content = content)
    }
}

@Composable
private fun MenuRow(title: String, danger: Boolean = false, enabled: Boolean = true, run: () -> Unit) {
    Box(Modifier.fillMaxWidth().heightIn(min = 40.dp).clip(RoundedCornerShape(8.dp)).clickable(enabled = enabled, onClick = run)
        .padding(horizontal = 12.dp, vertical = 8.dp), contentAlignment = Alignment.CenterStart) {
        Label(title, size = 15, weight = FontWeight.Medium, color = when {
            !enabled -> TextColor.copy(alpha = .45f); danger -> Accent; else -> TextColor
        })
    }
}

@Composable
private fun IconAction(icon: ImageVector, label: String, run: () -> Unit, modifier: Modifier = Modifier,
    tint: Color = TextColor, size: Int = 40) {
    Box(modifier.size(size.dp).clip(RoundedCornerShape(8.dp)).clickable(onClick = run), contentAlignment = Alignment.Center) {
        Glyph(icon, label, tint, if (size <= 25) 17 else 21)
    }
}

/** Icon button drawn with one of the web client's SVG icons. */
@Composable
private fun IconAction(icon: Int, label: String, run: () -> Unit, modifier: Modifier = Modifier,
    tint: Color = TextColor, size: Int = 40, glyph: Int = 20, radius: Int = 8) {
    Box(modifier.size(size.dp).clip(RoundedCornerShape(radius.dp)).clickable(onClick = run), contentAlignment = Alignment.Center) {
        Svg(icon, label, tint, glyph)
    }
}

@Composable
private fun Svg(icon: Int, label: String?, tint: Color, size: Int, modifier: Modifier = Modifier) {
    Icon(painterResource(icon), label, modifier.size(size.dp), tint = tint)
}

@Composable
private fun Glyph(icon: ImageVector, label: String?, tint: Color = TextColor, size: Int = 21) {
    val original = when (icon) {
        Icons.Outlined.Mic -> R.drawable.original_mic
        Icons.Outlined.MicOff -> R.drawable.original_mic_off
        Icons.Outlined.Headphones -> R.drawable.original_headphones
        Icons.Outlined.HeadsetOff -> R.drawable.original_headphones_off
        Icons.Outlined.Videocam -> R.drawable.original_camera
        Icons.Outlined.VideocamOff -> R.drawable.original_camera_off
        Icons.Outlined.ScreenShare -> R.drawable.original_screen
        Icons.Outlined.CallEnd -> R.drawable.original_leave
        Icons.Outlined.Settings -> R.drawable.original_settings
        else -> null
    }
    if (original != null) Icon(painterResource(original), label, Modifier.size(size.dp), tint = tint)
    else Icon(icon, contentDescription = label, modifier = Modifier.size(size.dp), tint = tint)
}
