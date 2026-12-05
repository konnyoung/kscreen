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
import androidx.compose.foundation.clickable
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
import androidx.compose.material.icons.automirrored.outlined.ExitToApp
import androidx.compose.material.icons.automirrored.outlined.Send
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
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
import livekit.org.webrtc.RendererCommon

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
@OptIn(ExperimentalTextApi::class)
private val Inter = FontFamily(
    Font(R.font.inter, weight = FontWeight.Normal, variationSettings = FontVariation.Settings(FontVariation.weight(400))),
    Font(R.font.inter, weight = FontWeight.Medium, variationSettings = FontVariation.Settings(FontVariation.weight(500))),
    Font(R.font.inter, weight = FontWeight.SemiBold, variationSettings = FontVariation.Settings(FontVariation.weight(600))),
    Font(R.font.inter, weight = FontWeight.Bold, variationSettings = FontVariation.Settings(FontVariation.weight(700)))
)
private val Brand = FontFamily(Font(R.font.k2d_bold, FontWeight.Bold))
private val DefaultAvatar = R.drawable.avatar_1
private val Avatars = intArrayOf(R.drawable.avatar_1, R.drawable.avatar_2, R.drawable.avatar_3, R.drawable.avatar_4,
    R.drawable.avatar_5, R.drawable.avatar_6, R.drawable.avatar_7, R.drawable.avatar_8)
// Dominant colors of the bundled avatars, sampled by the web client.
private val AvatarTileColors = listOf(0xff913032, 0xff91303d, 0xff91304b, 0xff913330, 0xff913045, 0xff91303c, 0xff913049, 0xff913130).map { Color(it) }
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
            Box(Modifier.fillMaxSize().background(if (room == null) HomeBackground else Background)
                .safeDrawingPadding().imePadding()) {

                BackHandler(room != null) { leave = true }
                when {
                    room != null && user != null -> RoomScreen(model, room, user, askMic, askCamera, shareScreen,
                        { invite(room) }, { panel = it }, { leave = true })
                    user != null -> Home(user, model.busy, open, { create = true }, { model.join(it) },
                        { panel = "list" }, { profile = true }, model::logout)
                    model.busy && !guest -> CircularProgressIndicator(Modifier.size(28.dp).align(Alignment.Center), strokeWidth = 3.dp)
                    else -> Login(open, { model.discord(open) }, { guest = true })
                }
                if (panel != null && user != null) Settings(model, panel.orEmpty(), { panel = it }, { panel = null }, { profile = true })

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
                if (leave) Sheet(tr("Sair da chamada?", "Leave the call?"), { leave = false },
                    tr("Sair", "Leave"), { leave = false; model.leave() }, maxCardWidth = 440) {
                    Label(tr("Você será desconectado e voltará para a tela inicial.", "You’ll disconnect and return to the home screen."), color = Muted)
                }
                model.error?.let {
                    Box(Modifier.align(Alignment.BottomCenter).padding(bottom = 72.dp, start = 18.dp, end = 18.dp)
                        .clip(RoundedCornerShape(8.dp)).background(Card).border(1.dp, Line, RoundedCornerShape(8.dp))
                        .clickable(onClick = model::dismissError).padding(horizontal = 12.dp, vertical = 10.dp)) {
                        Label(it, color = TextColor, size = 13)
                    }
                    LaunchedEffect(it) { kotlinx.coroutines.delay(6500); model.dismissError() }
                }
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
                            Action(tr("Entrar com Discord", "Sign in with Discord"), discord, Modifier.weight(1f), Discord, height = 54, fontSize = 16) { Icon(painterResource(R.drawable.original_discord), null, Modifier.size(20.dp), tint = Color.White) }
                            Action(tr("Entrar como convidado", "Continue as guest"), guest, Modifier.weight(1f), Color.Transparent, height = 54, fontSize = 16)
                        }
                    } else {
                        Action(tr("Entrar com Discord", "Sign in with Discord"), discord, Modifier.fillMaxWidth(), Discord, height = 54, fontSize = 16) { Icon(painterResource(R.drawable.original_discord), null, Modifier.size(20.dp), tint = Color.White) }
                        Spacer(Modifier.height(16.dp))
                        Action(tr("Entrar como convidado", "Continue as guest"), guest, Modifier.fillMaxWidth(), Color.Transparent, height = 54, fontSize = 16)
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
                .clip(RoundedCornerShape(30.dp)).background(Color(0xff121212))
                .border(1.dp, Color(0xff222222), RoundedCornerShape(30.dp)).padding(start = 8.dp, end = 12.dp, top = 6.dp, bottom = 6.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Avatar(user, 45, Modifier.clickable(onClick = profile))
                Label(user.name, size = 15, weight = FontWeight.SemiBold, color = personColor(user),
                    maxLines = 1, modifier = Modifier.weight(1f, fill = false).widthIn(max = 190.dp).clickable(onClick = profile))
                IconAction(Icons.Outlined.Settings, tr("Configurações", "Settings"), settings, tint = Color(0xff737373), size = 32)
                IconAction(Icons.AutoMirrored.Outlined.ExitToApp, tr("Sair da conta", "Sign out"), logout, tint = Color(0xff737373), size = 32)
            }
        }
        if (short) {
            Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(vertical = 20.dp),
                horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(24.dp)) {
                Form(Modifier)
                UserDock(Modifier)
            }
        } else {
            Form(Modifier.align(Alignment.Center).offset(y = (-15).dp))
            UserDock(Modifier.align(Alignment.BottomCenter).padding(bottom = 36.dp))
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
                Column(modifier, verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Label(tr("Nome de exibição", "Display name"), size = 13)
                    Field(name, { name = it.take(32) }, "", Modifier.fillMaxWidth(), description = tr("Nome de exibição", "Display name"))
                    Label(tr("Cor do perfil", "Profile color"), size = 13)
                    ProfileColors(chosen) { chosen = it }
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
        Label(tr("Código personalizado (opcional)", "Custom code (optional)"), color = Muted, size = 13)
        Field(code, { code = it.take(20) }, "noitedejogos", Modifier.fillMaxWidth())
        Label(tr("4 a 20 letras ou números. Deixe vazio para gerar um código.", "4 to 20 letters or numbers. Leave blank to generate a code."), color = Soft, size = 12)
        Label(tr("Senha (opcional)", "Password (optional)"), color = Muted, size = 13)
        Field(password, { password = it.take(64) }, "", Modifier.fillMaxWidth(), password = true, description = tr("Senha", "Password"))
        Label(tr("Limite", "Limit"), color = Muted, size = 13)
        Segments(listOf(2 to tr("2 pessoas", "2 people"), 5 to tr("5 pessoas", "5 people"), 10 to tr("10 pessoas", "10 people"), 0 to tr("ilimitado", "unlimited")), roomLimit) { roomLimit = it }
    }
}

@Composable
private fun PasswordDialog(room: String, close: () -> Unit, enter: (String) -> Unit) {
    var password by remember(room) { mutableStateOf("") }
    Sheet(tr("Sala com senha", "Password-protected room"), close, tr("Entrar", "Join"), { enter(password) }, maxCardWidth = 440) {
        Label(tr("Senha de $room", "Password for $room"), color = Muted, size = 13)
        Field(password, { password = it.take(64) }, "", Modifier.fillMaxWidth(), password = true,
            description = tr("Senha", "Password"), done = { enter(password) })
    }
}

@Composable
private fun ProfileDialog(user: Person, close: () -> Unit, save: (String, String?) -> Unit) {
    var name by remember(user) { mutableStateOf(user.name) }
    var chosen by remember(user) { mutableStateOf(user.color.takeIf { it.isNotBlank() }) }
    Sheet(tr("Minha conta", "My account"), close, tr("Salvar", "Save"), { save(name, chosen) }, name.trim().length >= 2) {
        Avatar(user, 64)
        Label(tr("Nome de exibição", "Display name"), color = Muted, size = 13)
        Field(name, { name = it.take(32) }, "", Modifier.fillMaxWidth(), description = tr("Nome de exibição", "Display name"))
        ProfileColors(chosen) { chosen = it }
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
    var grid by remember(room) { mutableStateOf(false) }
    var fullscreen by remember(room) { mutableStateOf(false) }
    var focused by remember(room) { mutableStateOf<String?>(null) }
    val clipboard = LocalClipboardManager.current
    val self = user.copy(id = "local", screen = model.sharing, camera = model.camera, muted = !model.microphone)
    val people = listOf(self) + model.roster
    val screens = people.filter { it.screen }
    val active = screens.firstOrNull { it.id == focused } ?: screens.firstOrNull { it.id == "local" }
        ?: screens.firstOrNull { it.id in model.watched }
    var streamAspect by remember(active?.id) { mutableFloatStateOf(16f / 9f) }
    val stoppingWatch = active?.id?.takeIf { it != "local" && it in model.watched }
    val revision = model.debugRevision
    BackHandler(showChat || fullscreen) { if (showChat) showChat = false else fullscreen = false }

    BoxWithConstraints(Modifier.fillMaxSize().background(Background)) {
        val landscape = maxWidth > maxHeight
        val compactChat = maxWidth <= 760.dp
        val chatWidth = if (maxWidth <= 1100.dp) 340.dp else 400.dp
        val shortLandscape = landscape && maxHeight <= 500.dp
        val portraitStrip = !landscape && maxWidth <= 900.dp
        val smallRoom = maxWidth <= 600.dp
        val callWidth = maxWidth - (if (!compactChat && showChat) chatWidth else 0.dp)
        val bottomCorners = callWidth >= (if (model.sharing) 415.dp else 390.dp)
        if (!compactChat || !showChat) Box(Modifier.fillMaxSize().padding(end = if (showChat) chatWidth else 0.dp)) {
            Column(Modifier.fillMaxSize()) {
                if (!fullscreen) Row(Modifier.fillMaxWidth().height(if (shortLandscape) 40.dp else if (smallRoom) 48.dp else 56.dp).padding(horizontal = if (smallRoom) 10.dp else 16.dp),
                    verticalAlignment = Alignment.CenterVertically) {
                    Row(Modifier.weight(1f), verticalAlignment = Alignment.CenterVertically) {
                        Box(Modifier.widthIn(max = callWidth * .46f)) {
                            Row(Modifier.clip(RoundedCornerShape(6.dp)).clickable { inviteMenu = true }.padding(horizontal = 4.dp, vertical = 6.dp),
                                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp)) {
                                if (model.locked) Glyph(Icons.Outlined.Lock, null, Muted, 13)
                                Label(room, Modifier.weight(1f, fill = false), maxLines = 1, size = if (smallRoom) 15 else 17, weight = FontWeight.SemiBold)
                                Glyph(Icons.Outlined.ExpandMore, tr("Convidar para a sala", "Invite to the room"), Muted, 17)
                            }
                            val copyCode = tr("Copiar código da sala", "Copy room code")
                            val copyLink = tr("Copiar link da sala", "Copy room link")
                            val shareLink = tr("Compartilhar link", "Share link")
                            DropdownMenu(inviteMenu, { inviteMenu = false }, containerColor = Card) {
                                DropdownMenuItem(text = { Label(copyCode) }, onClick = { clipboard.setText(AnnotatedString(room)); inviteMenu = false })
                                DropdownMenuItem(text = { Label(copyLink) }, onClick = {
                                    clipboard.setText(AnnotatedString(BuildConfig.SERVER + "/?room=" + room)); inviteMenu = false
                                })
                                DropdownMenuItem(text = { Label(shareLink) }, onClick = { inviteMenu = false; invite() })
                            }
                        }
                        if (callWidth > 380.dp) {
                            VerticalDivider(Modifier.padding(horizontal = 8.dp).height(16.dp), color = Line)
                            val headline = when {
                                active != null && !grid -> tr("Tela de ${active.name}", "${active.name}’s screen")
                                screens.size == 1 -> tr("Tela de ${screens.first().name}", "${screens.first().name}’s screen")
                                screens.isNotEmpty() -> tr("${screens.size} telas ao vivo", "${screens.size} live screens")
                                else -> tr("${people.size} na sala", "${people.size} in the room")
                            }
                            Label(headline, size = if (smallRoom) 15 else 17, maxLines = 1, weight = FontWeight.SemiBold)
                        }
                    }
                    if (screens.isNotEmpty()) IconAction(if (grid) Icons.Outlined.ViewAgenda else Icons.Outlined.GridView,
                        tr("Alternar layout", "Toggle layout"), { grid = !grid }, size = 37)
                    IconAction(Icons.Outlined.ChatBubbleOutline, tr("Chat", "Chat"), { showChat = !showChat },
                        tint = if (showChat) Pink else TextColor, size = 37)
                    if (!bottomCorners) {
                        IconAction(Icons.Outlined.Settings, tr("Configurações", "Settings"), { settings("list") }, size = 34)
                        IconAction(Icons.Outlined.Fullscreen, tr("Tela cheia", "Fullscreen"), { fullscreen = true }, size = 34)
                    }
                }
                if (active != null && !grid) {
                    val feed = remember(revision, active.id) { model.video(active.id) }
                    @Composable fun Stage(modifier: Modifier) {
                        VideoCard(active, feed, true, modifier, active.id in model.watched, { streamAspect = it }, {
                            if (active.id != "local") model.watch(active.id)
                        })
                    }
                    val strip = screens.filter { it.id != active.id }.map { it to true } + people.map { it to false }
                    @Composable fun Member(entry: Pair<Person, Boolean>, modifier: Modifier) {
                        val (person, screen) = entry
                        val watching = person.id in model.watched
                        val video = remember(revision, person.id, screen, person.camera, watching) {
                            if (screen && (person.id == "local" || watching)) model.video(person.id)
                            else if (!screen && person.camera) model.video(person.id, true) else null
                        }
                        if (screen) {
                            val select = {
                                focused = person.id
                                if (person.id != "local" && !watching) model.watch(person.id)
                            }
                            VideoCard(person, video, false, modifier.clickable(onClick = select), watching, watch = select)
                        } else Participant(person, modifier, false, video)
                    }
                    if (fullscreen) Stage(Modifier.fillMaxSize())
                    else if (shortLandscape) {
                        Row(Modifier.weight(1f).fillMaxWidth().padding(horizontal = 12.dp),
                            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            Stage(Modifier.weight(1f).fillMaxHeight())
                            LazyColumn(Modifier.width(168.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                items(strip, key = { (person, screen) -> "${person.id}-$screen" }) { Member(it, Modifier.fillMaxWidth().aspectRatio(16f / 9f)) }
                            }
                        }
                    } else if (portraitStrip) {
                        BoxWithConstraints(Modifier.weight(1f).fillMaxWidth().padding(horizontal = 10.dp)) {
                            val stripWidth = maxWidth
                            val stageHeight = minOf(maxHeight * .6f, maxWidth / streamAspect)
                            val oneColumn = maxWidth / (16f / 9f) * strip.size + 8.dp * (strip.size - 1)
                            val columns = when {
                                oneColumn <= maxHeight - stageHeight - 10.dp -> 1
                                strip.size <= 6 -> 2
                                else -> ((maxWidth.value + 8) / (if (maxWidth < 600.dp) 118 else 178)).toInt().coerceIn(2, 4)
                            }
                            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                                Stage(Modifier.align(Alignment.CenterHorizontally).size(minOf(stripWidth, stageHeight * streamAspect), stageHeight))
                                LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                    items(strip.chunked(columns)) { row ->
                                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                            row.forEach { Member(it, Modifier.width((stripWidth - 8.dp * (columns - 1)) / columns).aspectRatio(16f / 9f)) }
                                        }
                                    }
                                }
                            }
                        }
                    } else {
                        Stage(Modifier.weight(1f).fillMaxWidth().padding(horizontal = 16.dp))
                        androidx.compose.foundation.lazy.LazyRow(Modifier.fillMaxWidth().padding(8.dp),
                            horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally)) {
                            items(strip, key = { (person, screen) -> "${person.id}-$screen" }) { Member(it, Modifier.height(100.dp).aspectRatio(16f / 9f)) }
                        }
                    }
                } else {
                    BoxWithConstraints(Modifier.weight(1f).fillMaxWidth().padding(horizontal = if (smallRoom) 10.dp else 16.dp)) {
                        val gridWidth = maxWidth
                        val phone = !landscape && smallRoom
                        val cards = screens.map { it to true } + people.map { it to false }
                        val count = cards.size
                        val gap = if (phone) 10.dp else 16.dp
                        fun widthFor(columns: Int): androidx.compose.ui.unit.Dp {
                            val rows = (count + columns - 1) / columns
                            return minOf((maxWidth - gap * (columns - 1)) / columns,
                                (maxHeight - gap * (rows - 1)) / rows * (16f / 9f))
                        }
                        val minimum = minOf(maxWidth, if (shortLandscape) 120.dp else 150.dp)
                        val best = (1..count).maxBy { widthFor(it) }
                        val columns = when {
                            phone -> if (count <= 4) 1 else 2
                            widthFor(best) >= minimum -> best
                            else -> ((maxWidth + gap) / (minimum + gap)).toInt().coerceAtLeast(1)
                        }
                        val tile = when {
                            phone -> (maxWidth - gap * (columns - 1)) / columns
                            widthFor(best) >= minimum -> widthFor(best)
                            else -> minOf((maxWidth - gap * (columns - 1)) / columns, minimum * 1.25f)
                        }
                        val (full, normal) = cards.partition { (p, screen) -> phone && (screen || p.camera) }
                        LazyColumn(Modifier.fillMaxSize(), horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(gap, Alignment.CenterVertically)) {
                            items(full.map { listOf(it) } + normal.chunked(columns)) { row ->
                                Row(horizontalArrangement = Arrangement.spacedBy(gap)) {
                                    row.forEach { (person, screen) ->
                                        val watching = person.id in model.watched
                                        val feed = remember(revision, person.id, screen, watching, person.camera) {
                                            if (screen && (person.id == "local" || watching)) model.video(person.id)
                                            else if (!screen && person.camera) model.video(person.id, true) else null
                                        }
                                        val width = if (phone && (screen || person.camera)) gridWidth else tile
                                        val modifier = Modifier.width(width).aspectRatio(16f / 9f)
                                        if (screen) VideoCard(person, feed, false, modifier, watching) {
                                            if (person.id != "local") { model.watch(person.id); focused = person.id }
                                        } else Participant(person, modifier, count == 1, feed)
                                    }
                                }
                            }
                        }
                    }
                }
                if (!fullscreen) Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 6.dp, vertical = 10.dp),
                    horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
                    verticalAlignment = Alignment.CenterVertically) {
                    Dock {
                        DockAction(if (model.microphone) Icons.Outlined.Mic else Icons.Outlined.MicOff,
                            if (model.microphone) tr("Silenciar microfone", "Mute microphone") else tr("Ativar microfone", "Enable microphone"),
                            askMic, tint = if (model.microphone) TextColor else Color(0xfff23f43))
                        DockOptions(tr("Opções de voz", "Voice options"),
                            tr("Voz e vídeo", "Voice & video"), { settings("voice") })
                        DockAction(if (model.deafened) Icons.Outlined.HeadsetOff else Icons.Outlined.Headphones,
                            tr("Áudio da sala", "Room audio"), model::deafen, tint = if (model.deafened) Accent else TextColor)
                        DockOptions(tr("Opções de saída", "Output options"),
                            tr("Áudio da sala", "Room audio"), { settings("voice") })
                    }
                    Dock {
                        DockAction(if (model.camera) Icons.Outlined.Videocam else Icons.Outlined.VideocamOff,
                            tr("Câmera", "Camera"), askCamera, active = model.camera)
                        DockOptions(tr("Opções de vídeo", "Video options"),
                            tr("Voz e vídeo", "Voice & video"), { settings("voice") })
                        DockAction(Icons.Outlined.ScreenShare, if (model.sharing) tr("Parar de transmitir", "Stop sharing") else tr("Compartilhar tela", "Share screen"),
                            { if (model.sharing) model.stopScreen() else shareScreen() }, active = model.sharing)
                        if (model.sharing) Box {
                            IconAction(Icons.Outlined.ExpandMore, tr("Opções da transmissão", "Stream options"), { shareMenu = true }, size = 24)
                            DropdownMenu(shareMenu, { shareMenu = false }, containerColor = Card) {
                                DropdownMenuItem(text = { Label(tr("Parar transmissão", "Stop stream")) }, onClick = { shareMenu = false; model.stopScreen() })
                                if (model.replayEnabled) DropdownMenuItem(text = {
                                    Label(tr("Salvar clipe (últimos ${model.replaySeconds} s)", "Save clip (last ${model.replaySeconds} s)"))
                                }, enabled = model.replayReady, onClick = { shareMenu = false; model.saveClip() })
                                DropdownMenuItem(text = { Label(tr("Qualidade da transmissão", "Stream quality")) }, onClick = { shareMenu = false; settings("share") })
                            }
                        }
                    }
                    Box(Modifier.size(50.dp).clip(RoundedCornerShape(12.dp)).background(Accent)
                        .clickable { if (stoppingWatch == null) leave() else { model.watch(stoppingWatch); focused = null } },
                        contentAlignment = Alignment.Center) {
                        if (stoppingWatch == null) Glyph(Icons.Outlined.CallEnd, tr("Sair da sala", "Leave room"), Color.White, 22)
                        else Icon(painterResource(R.drawable.original_stop_watching), tr("Parar de assistir", "Stop watching"), Modifier.size(22.dp), tint = Color.White)
                    }
                }
            }
            if (bottomCorners && !fullscreen) {
                IconAction(Icons.Outlined.Settings, tr("Configurações", "Settings"), { settings("list") },
                    Modifier.align(Alignment.BottomStart).padding(bottom = 16.dp, start = 4.dp), tint = Muted, size = 36)
            }
            if (bottomCorners || fullscreen) {
                IconAction(if (fullscreen) Icons.Outlined.FullscreenExit else Icons.Outlined.Fullscreen,
                    tr("Tela cheia", "Fullscreen"), { fullscreen = !fullscreen },
                    Modifier.align(Alignment.BottomEnd).padding(bottom = 16.dp, end = 4.dp), tint = Muted, size = 36)
            }
        }
        if (showChat) Chat(model, { showChat = false }, if (compactChat) Modifier.fillMaxSize() else Modifier.align(Alignment.CenterEnd).width(chatWidth).fillMaxHeight())
    }
}

@Composable
private fun Participant(person: Person, modifier: Modifier, large: Boolean, feed: VideoFeed?, action: (() -> Unit)? = null) {
    val avatarNumber = person.avatar.substringAfterLast('/').substringBefore('.').toIntOrNull()
    val tileColor = AvatarTileColors.getOrNull((avatarNumber ?: 0) - 1) ?: Card
    BoxWithConstraints(modifier.clip(RoundedCornerShape(12.dp)).background(tileColor).border(1.dp, Line, RoundedCornerShape(12.dp))
        .then(if (action == null) Modifier else Modifier.clickable(onClick = action))) {
        if (feed != null) NativeVideo(feed, Modifier.fillMaxSize(), mirror = person.id == "local")
        else Avatar(person, if (large) (maxWidth.value * .24f).toInt().coerceIn(40, 96) else (maxWidth.value * .24f).toInt().coerceIn(36, 72), Modifier.align(Alignment.Center))
        Row(Modifier.align(Alignment.BottomStart).padding(7.dp).clip(RoundedCornerShape(4.dp))
            .background(Color.Black.copy(alpha = .60f)).padding(horizontal = 6.dp, vertical = 3.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            val name = if (person.id == "local") person.name + tr(" (Você)", " (You)") else person.name
            Label(name, Modifier.weight(1f, fill = false), size = 12, weight = FontWeight.Medium, color = personColor(person), maxLines = 1)
            if (person.muted) Glyph(Icons.Outlined.MicOff, tr("Microfone mutado", "Muted microphone"), Accent, 12)
        }
    }
}

@Composable
private fun VideoCard(person: Person, feed: VideoFeed?, focused: Boolean, modifier: Modifier, watching: Boolean, aspectChanged: ((Float) -> Unit)? = null, watch: () -> Unit) {
    val title = if (person.id == "local") tr("Sua tela", "Your screen") else tr("Tela de ${person.name}", "${person.name}’s screen")
    Box(modifier.clip(RoundedCornerShape(if (focused) 8.dp else 10.dp)).background(Color(0xff08090a))) {
        if (feed != null) NativeVideo(feed, Modifier.fillMaxSize(), aspectChanged = aspectChanged)
        else if (person.id != "local" && !watching) {
            Action(tr("Assistir transmissão", "Watch stream"), watch, Modifier.align(Alignment.Center), Panel, height = 39)
        } else CircularProgressIndicator(Modifier.align(Alignment.Center).size(24.dp), strokeWidth = 2.dp)
        Label(title, weight = FontWeight.SemiBold, size = 12,
            modifier = Modifier.align(Alignment.BottomStart).padding(8.dp).background(Color.Black.copy(alpha = .65f), RoundedCornerShape(4.dp)).padding(5.dp))
        Label(tr("AO VIVO", "LIVE"), weight = FontWeight.Bold, size = 10,
            modifier = Modifier.align(Alignment.TopEnd).padding(8.dp).background(Accent, RoundedCornerShape(4.dp)).padding(horizontal = 5.dp, vertical = 3.dp))
    }
}

@Composable
private fun NativeVideo(feed: VideoFeed, modifier: Modifier, mirror: Boolean = false, aspectChanged: ((Float) -> Unit)? = null) {
    val reportAspect by rememberUpdatedState(aspectChanged)
    key(feed.key) {
        AndroidView(factory = { context ->
            object : TextureViewRenderer(context) {
                override fun onFrameResolutionChanged(videoWidth: Int, videoHeight: Int, rotation: Int) {
                    super.onFrameResolutionChanged(videoWidth, videoHeight, rotation)
                    if (videoWidth > 0 && videoHeight > 0) post {
                        reportAspect?.invoke(if (rotation % 180 == 0) videoWidth.toFloat() / videoHeight else videoHeight.toFloat() / videoWidth)
                    }
                }
            }.apply {
                feed.initialize(this)
                setScalingType(RendererCommon.ScalingType.SCALE_ASPECT_FIT)
                setMirror(mirror)
                feed.add(this)
            }
        }, modifier = modifier, onReset = null, onRelease = { view ->
            runCatching { feed.remove(view) }
            view.release()
        })
    }
}

@Composable
private fun Chat(model: RoomModel, close: () -> Unit, modifier: Modifier) {
    var text by remember { mutableStateOf("") }
    var reply by remember { mutableStateOf<ChatItem?>(null) }
    var editing by remember { mutableStateOf<ChatItem?>(null) }
    var deleting by remember { mutableStateOf<ChatItem?>(null) }
    var showGifs by remember { mutableStateOf(false) }
    var selection by remember { mutableStateOf<Uri?>(null) }
    val pick = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri -> selection = uri }
    val messages = model.chat
    val listState = androidx.compose.foundation.lazy.rememberLazyListState()
    LaunchedEffect(messages.size) { if (messages.isNotEmpty()) listState.scrollToItem(messages.lastIndex) }
    fun send() {
        if (text.isNotBlank() || selection != null) {
            val edit = editing
            if (edit == null) model.chatSend(text, reply, selection) else model.chatEdit(edit, text)
            text = ""
            reply = null
            editing = null
            selection = null
        }
    }
    Column(modifier.background(Panel).border(1.dp, Line)) {
        Row(Modifier.fillMaxWidth().padding(start = 14.dp, end = 5.dp), verticalAlignment = Alignment.CenterVertically) {
            Label(tr("Chat da sala", "Room chat"), size = 15, weight = FontWeight.Bold, modifier = Modifier.weight(1f))
            IconAction(Icons.Outlined.Close, tr("Fechar chat", "Close chat"), close, size = 36)
        }
        if (messages.isEmpty()) {
            Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                Label(tr("Nenhuma mensagem ainda.", "No messages yet."), color = Muted)
            }
        } else LazyColumn(state = listState, modifier = Modifier.weight(1f), contentPadding = PaddingValues(12.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)) {
            items(messages, key = ChatItem::id) { item ->
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.Top) {
                    Avatar(item.author, 31)
                    Column(Modifier.weight(1f)) {
                        if (item.reply.isNotBlank()) Label(item.reply, color = Muted, size = 11, maxLines = 1)
                        Label(item.author.name, weight = FontWeight.SemiBold, color = personColor(item.author))
                        if (isGiphy(item.content)) AnimatedGif(item.content, null, Modifier.widthIn(max = 245.dp).height(150.dp))
                        else if (item.content.isNotEmpty()) Text(item.content, color = TextColor, fontFamily = Inter, fontSize = 14.sp)
                        item.attachments.forEach { attachment -> AttachmentImage(model, attachment) }
                        if (item.reactions.isNotEmpty()) Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                            item.reactions.take(5).forEach { reaction ->
                                Label("${reaction.emoji} ${reaction.count}", size = 12,
                                    modifier = Modifier.clip(RoundedCornerShape(5.dp)).background(if (reaction.mine) Accent.copy(alpha = .22f) else Card)
                                        .clickable { model.chatReact(item, reaction.emoji) }.padding(4.dp))
                            }
                        }
                    }
                    var menu by remember { mutableStateOf(false) }
                    Box {
                        IconAction(Icons.Outlined.MoreHoriz, tr("Opções da mensagem", "Message options"), { menu = true }, size = 32)
                        DropdownMenu(menu, { menu = false }, containerColor = Card) {
                            DropdownMenuItem(text = { Label(tr("Responder", "Reply")) }, onClick = { reply = item; editing = null; menu = false })
                            Row(Modifier.padding(horizontal = 10.dp), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                listOf("👍", "❤️", "😂", "🔥", "🎉").forEach { emoji ->
                                    Label(emoji, size = 20, modifier = Modifier.clickable { model.chatReact(item, emoji); menu = false }.padding(3.dp))
                                }
                            }
                            if (item.own) {
                                DropdownMenuItem(text = { Label(tr("Editar", "Edit")) }, onClick = {
                                    editing = item; reply = null; text = item.content; menu = false
                                })
                                DropdownMenuItem(text = { Label(tr("Apagar", "Delete"), color = Pink) }, onClick = { deleting = item; menu = false })
                            }
                        }
                    }
                }
            }
        }
        editing?.let {
            Row(Modifier.padding(horizontal = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                Label(tr("Editando mensagem", "Editing message"), color = Muted, modifier = Modifier.weight(1f))
                IconAction(Icons.Outlined.Close, tr("Cancelar edição", "Cancel editing"), { editing = null; text = "" }, size = 30)
            }
        }
        reply?.let {
            Row(Modifier.padding(horizontal = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                Label(tr("Respondendo a ${it.author.name}", "Replying to ${it.author.name}"), color = Muted, modifier = Modifier.weight(1f))
                IconAction(Icons.Outlined.Close, tr("Cancelar resposta", "Cancel reply"), { reply = null }, size = 30)
            }
        }
        selection?.let { image ->
            Row(Modifier.padding(horizontal = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                AnimatedGif(image, tr("Imagem selecionada", "Selected image"), Modifier.size(52.dp).clip(RoundedCornerShape(5.dp)))
                Label(tr("Imagem selecionada", "Selected image"), color = Muted,
                    modifier = Modifier.weight(1f).padding(start = 8.dp))
                IconAction(Icons.Outlined.Close, tr("Remover imagem", "Remove image"), { selection = null }, size = 30)
            }
        }
        Row(Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            val options = listOf("😀", "😂", "❤️", "👍", "🔥", "👀", "🎉")
            var emoji by remember { mutableStateOf(false) }
            if (editing == null) IconAction(Icons.Outlined.AttachFile, tr("Anexar imagem", "Attach image"), { pick.launch(IMAGE_TYPES) }, size = 34)
            Box {
                IconAction(Icons.Outlined.EmojiEmotions, tr("Emojis", "Emoji"), { emoji = true }, size = 34)
                DropdownMenu(emoji, { emoji = false }, containerColor = Card) {
                    Row(Modifier.padding(horizontal = 8.dp), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        options.forEach { value -> Label(value, size = 21, modifier = Modifier.clickable { text += value; emoji = false }.padding(4.dp)) }
                    }
                }
            }
            Label("GIF", size = 12, weight = FontWeight.Bold, color = Muted,
                modifier = Modifier.clip(RoundedCornerShape(5.dp)).clickable { showGifs = true }.padding(6.dp))
            Field(text, { text = it.take(2000) }, tr("Mensagem", "Message"), Modifier.weight(1f), done = ::send)
            IconAction(Icons.AutoMirrored.Outlined.Send, tr("Enviar", "Send"), ::send, tint = Pink)
        }
    }
    deleting?.let { item ->
        Sheet(tr("Apagar mensagem", "Delete message"), { deleting = null }, tr("Apagar", "Delete"),
            { deleting = null; model.chatDelete(item) }) {
            Label(tr("Apagar esta mensagem da sala?", "Delete this message from the room?"), color = Muted)
        }
    }
    if (showGifs) GifPicker(model, { showGifs = false }) {
        model.chatSend(it.original, reply)
        showGifs = false
        reply = null
    }
}

@Composable
private fun GifPicker(model: RoomModel, close: () -> Unit, choose: (GifEntry) -> Unit) {
    var query by remember { mutableStateOf("") }
    var data by remember { mutableStateOf(emptyList<GifEntry>()) }
    var error by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(query) {
        kotlinx.coroutines.delay(350)
        try { data = model.gifs(query); error = null }
        catch (e: kotlinx.coroutines.CancellationException) { throw e }
        catch (e: Exception) { error = e.message }
    }
    Dialog(onDismissRequest = close) {
        Column(Modifier.fillMaxWidth().heightIn(max = 430.dp).clip(RoundedCornerShape(12.dp)).background(Card).padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Field(query, { query = it.take(50) }, tr("Pesquisar no GIPHY", "Search GIPHY"), Modifier.fillMaxWidth())
            if (error != null) Label(error.orEmpty(), color = Muted)
            else LazyColumn(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                items(data.chunked(2)) { row ->
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        row.forEach { item ->
                            AnimatedGif(item.preview, item.title, Modifier.weight(1f).height(104.dp)
                                .clip(RoundedCornerShape(5.dp)).clickable { choose(item) })
                        }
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
    var request by remember(file.hash) { mutableIntStateOf(0) }
    LaunchedEffect(file.hash, request) { image = model.attachment(file) }
    val bytes = image
    if (bytes != null) AnimatedGif(bytes, file.name, Modifier.widthIn(max = 245.dp).height(150.dp))
    else Label(file.name, color = Muted, size = 12, modifier = Modifier.clickable { request++ }.padding(vertical = 5.dp))
}

@Composable
private fun Settings(model: RoomModel, selected: String, select: (String) -> Unit, close: () -> Unit, profile: () -> Unit) {
    val account = tr("Minha conta", "My account")
    val voice = tr("Voz e vídeo", "Voice & video")
    val share = tr("Transmissão", "Stream")
    var search by remember { mutableStateOf("") }
    val tabs = listOf("account" to account, "voice" to voice, "share" to share)
    val page = if (selected == "list") "account" else selected
    val current = tabs.first { it.first == page }.second
    BoxWithConstraints(Modifier.fillMaxSize().background(Color.Black.copy(alpha = .6f)), contentAlignment = Alignment.Center) {
        val narrow = maxWidth <= 760.dp
        BackHandler { if (narrow && selected != "list") select("list") else close() }
        Box(Modifier.fillMaxSize().clickable(interactionSource = remember { androidx.compose.foundation.interaction.MutableInteractionSource() }, indication = null, onClick = close))
        val listVisible = !narrow || selected == "list"
        Row(Modifier.padding(if (narrow) 0.dp else 24.dp).widthIn(max = 1180.dp).heightIn(max = 860.dp)
            .fillMaxSize().clip(RoundedCornerShape(if (narrow) 0.dp else 16.dp)).background(Panel)
            .pointerInput(Unit) { detectTapGestures { } }) {
            if (listVisible) Column((if (narrow) Modifier.fillMaxWidth() else Modifier.width(272.dp))
                .fillMaxHeight().background(Background).verticalScroll(rememberScrollState()).padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    model.user?.let { Avatar(it, 44, Modifier.clickable(onClick = profile)) }
                    Column(Modifier.weight(1f).padding(horizontal = 12.dp)) {
                        Label(model.user?.name.orEmpty(), weight = FontWeight.Bold)
                        Label(tr("Editar perfil", "Edit profile"), Modifier.clickable(onClick = profile), Muted, 12)
                    }
                    if (narrow) IconAction(Icons.Outlined.Close, tr("Fechar", "Close"), close)
                }
                Spacer(Modifier.height(12.dp))
                Field(search, { search = it }, tr("Buscar", "Search"), Modifier.fillMaxWidth())
                tabs.filter { it.second.contains(search, ignoreCase = true) }.forEach { (id, label) ->
                    Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp))
                        .background(if (!narrow && page == id) Card else Color.Transparent)
                        .clickable { select(id) }.padding(12.dp), verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        Glyph(when (id) { "account" -> Icons.Outlined.Person; "voice" -> Icons.Outlined.Mic; else -> Icons.Outlined.ScreenShare }, null)
                        Label(label, Modifier.weight(1f), weight = FontWeight.Medium)
                        if (narrow) Glyph(Icons.Outlined.ChevronRight, null, Muted, 18)
                    }
                }
            }
            if (!narrow || !listVisible) Column(Modifier.weight(1f).fillMaxHeight()) {
                Row(Modifier.fillMaxWidth().height(56.dp).padding(horizontal = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                    if (narrow) IconAction(Icons.Outlined.ArrowBack, tr("Voltar", "Back"), { select("list") })
                    Label(current, Modifier.weight(1f), size = 17, weight = FontWeight.Bold)
                    if (!narrow) IconAction(Icons.Outlined.Close, tr("Fechar", "Close"), close)
                }
                HorizontalDivider(color = Line)
                key(page) {
                    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState())
                        .padding(horizontal = if (narrow) 16.dp else 32.dp, vertical = 20.dp),
                        verticalArrangement = Arrangement.spacedBy(18.dp)) {
                        when (page) {
                            "account" -> {
                                model.user?.let { Profile ->
                                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                                        Avatar(Profile, 52)
                                        Label(Profile.name, size = 17, weight = FontWeight.Bold)
                                    }
                                }
                                Action(tr("Editar perfil", "Edit profile"), profile, color = Card)
                                Action(tr("Sair da conta", "Sign out"), { model.logout(); close() }, color = Card)
                            }
                            "voice" -> {
                                SettingRow(tr("Áudio da sala", "Room audio"), tr("Silencia as vozes sem alterar o áudio da transmissão.", "Mute voices while keeping stream audio.")) {
                                    Switch(model.deafened, { model.deafen() })
                                }
                                Label(tr("Microfone e câmera", "Microphone and camera"), size = 15, weight = FontWeight.Bold)
                                Label(tr("Use os controles da chamada para ligar o microfone ou a câmera.", "Use the call controls to turn the microphone or camera on."), color = Muted)
                            }
                            else -> {
                                Label(tr("Qualidade da transmissão", "Stream quality"), size = 17, weight = FontWeight.Bold)
                                Label(tr("Resolução", "Resolution"), color = Muted)
                                Segments(listOf(480 to "480p", 720 to "720p", 1080 to "1080p", 1440 to "1440p", 0 to tr("Fonte", "Source")),
                                    model.quality.resolution) { model.chooseQuality(model.quality.copy(resolution = it)) }
                                Label(tr("Quadros por segundo", "Frame rate"), color = Muted)
                                Segments(listOf(15 to "15 FPS", 30 to "30 FPS", 60 to "60 FPS"),
                                    model.quality.fps) { model.chooseQuality(model.quality.copy(fps = it)) }
                                HorizontalDivider(color = Line)
                                SettingRow("Instant Replay", tr("Guarda o vídeo dos últimos segundos da sua transmissão.", "Keeps the last seconds of your stream video.")) {
                                    Switch(model.replayEnabled, { model.replaySettings(enabled = it) })
                                }
                                if (model.replayEnabled) {
                                    Label(tr("Duração do clipe", "Clip length"), color = Muted)
                                    Segments(listOf(15 to "15 s", 30 to "30 s", 60 to "60 s"), model.replaySeconds) {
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

@Composable
private fun SettingRow(title: String, hint: String, control: @Composable () -> Unit) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Label(title, weight = FontWeight.SemiBold)
            Label(hint, color = Muted, size = 12)
        }
        control()
    }
}

@Composable
private fun Sheet(title: String, close: () -> Unit, confirmLabel: String, confirm: () -> Unit,
    enabled: Boolean = true, maxCardWidth: Int = 560, body: @Composable ColumnScope.() -> Unit) {
    Dialog(onDismissRequest = close, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        BoxWithConstraints(Modifier.fillMaxSize().safeDrawingPadding().imePadding()) {
            val small = maxWidth <= 600.dp
            val smallTitle = maxWidth <= 560.dp
            val inset = if (smallTitle) 20.dp else 30.dp
            Box(Modifier.fillMaxSize().clickable(interactionSource = remember { androidx.compose.foundation.interaction.MutableInteractionSource() },
                indication = null, onClick = close))
            Column(Modifier.align(if (small) Alignment.BottomCenter else Alignment.Center)
                .padding(horizontal = 16.dp, vertical = if (small) 10.dp else 20.dp)
                .widthIn(max = maxCardWidth.dp).fillMaxWidth().clip(RoundedCornerShape(16.dp)).background(Card)
                .pointerInput(Unit) { detectTapGestures { } }.verticalScroll(rememberScrollState())) {
                Label(title, Modifier.padding(start = inset, end = inset, top = 20.dp, bottom = 16.dp),
                    size = if (smallTitle) 22 else 28, weight = FontWeight.Bold)
                HorizontalDivider(color = Line)
                Column(Modifier.fillMaxWidth().padding(horizontal = inset, vertical = 22.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    CompositionLocalProvider(LocalFormField provides true) { body() }
                }
                HorizontalDivider(color = Line)
                Row(Modifier.fillMaxWidth().padding(horizontal = inset, vertical = 16.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End)) {
                    Action(tr("Cancelar", "Cancel"), close, Modifier.widthIn(min = 88.dp), color = Color.Transparent, height = 36, fontSize = 14)
                    Action(confirmLabel, confirm, Modifier.widthIn(min = 88.dp), color = Accent, height = 36, enabled = enabled, fontSize = 14)
                }
            }
        }
    }
}

@Composable
private fun Segments(options: List<Pair<Int, String>>, selected: Int, choose: (Int) -> Unit) {
    Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).background(Input).padding(3.dp),
        horizontalArrangement = Arrangement.spacedBy(3.dp)) {
        options.forEach { (value, title) ->
            Box(Modifier.weight(1f).height(34.dp).clip(RoundedCornerShape(5.dp))
                .background(if (value == selected) Accent.copy(alpha = .30f) else Color.Transparent).clickable { choose(value) },
                contentAlignment = Alignment.Center) {
                Label(title, size = 13, weight = FontWeight.Bold, color = if (value == selected) Pink else TextColor)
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
    height: Int = 48, enabled: Boolean = true, fontSize: Int = 15, icon: (@Composable () -> Unit)? = null) {
    val shape = RoundedCornerShape(9.dp)
    Row(modifier.height(height.dp).clip(shape).background(color.copy(alpha = if (enabled) color.alpha else .42f))
        .then(if (color == Color.Transparent) Modifier.border(1.dp, Line, shape) else Modifier)
        .clickable(enabled = enabled, onClick = run).padding(horizontal = 12.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp, Alignment.CenterHorizontally)) {
        icon?.invoke()
        Label(title, size = fontSize, weight = FontWeight.SemiBold, color = Color.White, maxLines = 2)
    }
}

@Composable
private fun Field(value: String, change: (String) -> Unit, hint: String, modifier: Modifier = Modifier,
    center: Boolean = false, password: Boolean = false, description: String = hint, home: Boolean = false,
    done: (() -> Unit)? = null) {
    val form = LocalFormField.current
    var focused by remember { mutableStateOf(false) }
    val shape = RoundedCornerShape(9.dp)
    BasicTextField(value, change, modifier.onFocusChanged { focused = it.isFocused }.height(if (form) 38.dp else 48.dp)
        .clip(shape).background(if (home) Color(0xff2a2a2a) else if (form) Color(0xff080809) else Input)
        .border(1.dp, if (focused) Pink else if (home) Color(0xff363636) else if (form) Color.Transparent else Line, shape)
        .then(Modifier.semantics { contentDescription = description }),
        textStyle = TextStyle(color = TextColor, fontFamily = if (center) FontFamily.Monospace else Inter,
            fontSize = 15.sp, textAlign = if (center) TextAlign.Center else TextAlign.Start,
            letterSpacing = if (center) 1.sp else 0.sp),
        singleLine = true, cursorBrush = SolidColor(Accent),
        keyboardOptions = KeyboardOptions(keyboardType = if (password) KeyboardType.Password else KeyboardType.Text,
            imeAction = if (done == null) ImeAction.Default else ImeAction.Done),
        keyboardActions = KeyboardActions(onDone = { done?.invoke() }),
        visualTransformation = if (password) PasswordVisualTransformation() else VisualTransformation.None,
        decorationBox = { inner ->
            Box(Modifier.fillMaxSize().padding(horizontal = 12.dp),
                contentAlignment = if (center) Alignment.Center else Alignment.CenterStart) {
                if (value.isEmpty()) Text(hint, color = Soft, fontFamily = if (center) FontFamily.Monospace else Inter,
                    textAlign = if (center) TextAlign.Center else TextAlign.Start, fontSize = 15.sp,
                    letterSpacing = if (center) 1.sp else 0.sp)
                inner()
            }
        })
}

@Composable
private fun Avatar(person: Person, size: Int, modifier: Modifier = Modifier) {
    val model = when {
        person.avatar.startsWith("/") -> BuildConfig.SERVER + person.avatar
        person.avatar.startsWith("https://") -> person.avatar
        else -> null
    }
    val bundled = person.avatar.removePrefix("/avatars/").removeSuffix(".jpg").toIntOrNull()
        ?.let { Avatars.getOrNull(it - 1) }
    val shape = modifier.size(size.dp).clip(CircleShape).background(Input).border(1.dp, Line, CircleShape)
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
        horizontalArrangement = Arrangement.spacedBy(3.dp), verticalAlignment = Alignment.CenterVertically, content = content)
}

@Composable
private fun DockAction(icon: ImageVector, label: String, run: () -> Unit, active: Boolean = false, tint: Color = TextColor) {
    IconAction(icon, label, run, Modifier.clip(RoundedCornerShape(8.dp)).background(if (active) Accent.copy(alpha = .20f) else Color.Transparent),
        tint = if (active) Pink else tint, size = 38)
}

@Composable
private fun DockOptions(label: String, destination: String, open: () -> Unit) {
    var expanded by remember { mutableStateOf(false) }
    Box {
        IconAction(Icons.Outlined.ExpandLess, label, { expanded = true }, size = 22)
        DropdownMenu(expanded, { expanded = false }, containerColor = Card) {
            DropdownMenuItem(text = { Label(destination) }, onClick = { expanded = false; open() })
        }
    }
}

@Composable
private fun IconAction(icon: ImageVector, label: String, run: () -> Unit, modifier: Modifier = Modifier,
    tint: Color = TextColor, size: Int = 40) {
    Box(modifier.size(size.dp).clip(RoundedCornerShape(8.dp)).clickable(onClick = run), contentAlignment = Alignment.Center) {
        Glyph(icon, label, tint, if (size <= 25) 17 else 21)
    }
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
