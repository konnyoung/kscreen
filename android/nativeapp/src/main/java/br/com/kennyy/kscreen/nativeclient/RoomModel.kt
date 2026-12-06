package br.com.kennyy.kscreen.nativeclient

import android.app.Application
import android.content.Intent
import android.net.Uri
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import io.livekit.android.ConnectOptions
import io.livekit.android.AudioOptions
import io.livekit.android.AudioType
import io.livekit.android.LiveKit
import io.livekit.android.LiveKitOverrides
import io.livekit.android.events.RoomEvent
import io.livekit.android.events.collect
import io.livekit.android.renderer.TextureViewRenderer
import io.livekit.android.room.Room
import io.livekit.android.room.participant.ConnectionQuality
import io.livekit.android.room.participant.Participant
import io.livekit.android.room.participant.VideoTrackPublishOptions
import io.livekit.android.room.track.CameraPosition
import io.livekit.android.room.track.LocalVideoTrack
import io.livekit.android.room.track.LocalVideoTrackOptions
import io.livekit.android.room.track.RemoteTrackPublication
import io.livekit.android.room.track.Track
import io.livekit.android.room.track.VideoCaptureParameter
import io.livekit.android.room.track.VideoEncoding
import io.livekit.android.room.track.VideoQuality
import io.livekit.android.room.track.VideoTrack
import livekit.org.webrtc.Camera2Enumerator
import livekit.org.webrtc.EglBase
import livekit.org.webrtc.KScreenCodecs
import livekit.org.webrtc.RTCStats
import livekit.org.webrtc.RtpParameters
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject

internal data class Person(
    val id: String,
    val name: String,
    val avatar: String,
    val color: String,
    val screen: Boolean = false,
    val camera: Boolean = false,
    val muted: Boolean = true
)

internal data class Reaction(val emoji: String, val count: Int, val mine: Boolean)
internal data class ChatItem(val id: String, val author: Person, val content: String, val reply: String, val own: Boolean,
    val reactions: List<Reaction>, val attachments: List<Attachment>, val createdAt: Long = 0L, val edited: Boolean = false,
    val replyAuthor: Person? = null)
internal data class GifEntry(val title: String, val original: String, val preview: String)

internal data class VideoFeed(
    val key: Any,
    val initialize: (TextureViewRenderer) -> Unit,
    val add: (TextureViewRenderer) -> Unit,
    val remove: (TextureViewRenderer) -> Unit
)

internal class RoomModel(private val app: Application) : AndroidViewModel(app) {
    private data class SfuScreenPublication(val track: LocalVideoTrack, val frameRate: SfuSendFrameRate,
        val diagnostics: SfuSendDiagnostics?)

    private val api = RoomApi(app)
    private val files = FileStore(viewModelScope)
    private val sfuFilePeers = mutableSetOf<String>()
    private val preferences = app.getSharedPreferences("settings", 0)
    private val id = "p_" + randomId(12)
    private var account: JSONObject? = null
    private var session: Session? = null
    private var chatJob: Job? = null
    private var pollJob: Job? = null
    private var signalsJob: Job? = null
    private var mediaJob: Job? = null
    private var mesh: RtcMesh? = null
    private var screenCapture: NativeScreenCapture? = null
    private val mediaLock = Mutex()
    /** The sound of our screen share, to each viewer on its own link (P2P and SFU rooms). */
    private var screenAudio: ScreenAudio? = null
    /** The last poll's people, with their state. */
    private var lastPeople = emptyList<JSONObject>()
    private var liveKit: Room? = null
    private var sfuScreen: SfuScreenPublication? = null
    private var playbackForeground = false
    private var playbackVisible = emptySet<String>()
    private var playbackFocus: String? = null
    private var qualityTrack: VideoTrack? = null
    private var playbackContended = false
    private val playbackQuality = SfuPlaybackQuality()
    /** The audio module of each SFU room: LiveKit doesn't release one it was given. */
    private val sfuAudio = HashMap<Room, livekit.org.webrtc.audio.JavaAudioDeviceModule>()
    /** The screen texture and both transports' codecs share the same GL resources. */
    private val sharedEglLazy = lazy { EglBase.create() }
    private val sharedEgl by sharedEglLazy
    private var recorder: NativeReplay? = null
    private var mediaKey: String? = null
    private var invitedRoom: String? = null
    private var capturePending = false

    var user by mutableStateOf<Person?>(null)
        private set
    var room by mutableStateOf<String?>(null)
        private set
    var roster by mutableStateOf(emptyList<Person>())
        private set
    var chat by mutableStateOf(emptyList<ChatItem>())
        private set
    var watched by mutableStateOf(emptySet<String>())
        private set
    var microphone by mutableStateOf(false)
        private set
    var deafened by mutableStateOf(false)
        private set
    var camera by mutableStateOf(false)
        private set
    var sharing by mutableStateOf(false)
        private set
    var quality by mutableStateOf(Quality(preferences.getInt("resolution", 1080), preferences.getInt("fps", 60), preferences.getInt("audio", 510)))
        private set
    var replayEnabled by mutableStateOf(preferences.getBoolean("replay", false))
        private set
    var replaySeconds by mutableIntStateOf(preferences.getInt("replaySeconds", 30))
        private set
    var replayReady by mutableStateOf(false)
        private set
    var debugRevision by mutableIntStateOf(0)
        private set
    var busy by mutableStateOf(true)
        private set
    var error by mutableStateOf<String?>(null)
        private set
    var releaseUpdate by mutableStateOf<ReleaseUpdate?>(null)
        private set
    var passwordRoom by mutableStateOf<String?>(null)
        private set
    var locked by mutableStateOf(false)
        private set

    init {
        CallService.stopShare = ::stopScreen
        CallService.leave = { leave() }
        viewModelScope.launch { releaseUpdate = ReleaseUpdates.check(BuildConfig.VERSION_NAME) }
        viewModelScope.launch {
            try {
                val result = api.request("auth/me")
                signedIn(result.getJSONObject("user"))
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // A guest can sign in after an expired or absent session.
            } finally {
                busy = false
                openPendingInvite()
            }
        }
    }

    fun dismissError() { error = null }
    fun dismissReleaseUpdate() { releaseUpdate = null }
    fun dismissPassword() { passwordRoom = null }

    private fun guarded(block: suspend () -> Unit) {
        viewModelScope.launch {
            try {
                block()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                error = e.localizedMessage ?: "Não foi possível concluir a ação."
            }
        }
    }

    fun invite(value: String) {
        val code = Protocol.roomCode(value)
        if (code.length < 4 || code == room) return
        if (user == null) invitedRoom = code
        else if (room == null) join(code)
        else error = "Saia da sala atual antes de abrir outro convite."
    }

    fun guest(name: String, avatar: Int, color: String?) = signIn {
        api.request("auth/guest", json("name" to name.trim(), "defaultAvatar" to avatar, "nameColor" to color)).getJSONObject("user")
    }

    fun discord(open: (Uri) -> Unit) = signIn { api.discord(open) }

    private fun signIn(request: suspend () -> JSONObject) {
        if (busy) return
        busy = true
        guarded {
            try { signedIn(request()) } finally { busy = false; openPendingInvite() }
        }
    }

    private fun signedIn(account: JSONObject) {
        this.account = account
        user = account.person()
    }

    private fun openPendingInvite() {
        if (user == null) return
        invitedRoom?.let { code ->
            invitedRoom = null
            join(code)
        }
    }

    fun editProfile(name: String, color: String?) = guarded {
        signedIn(api.request("auth/profile", json("displayName" to name.trim(), "nameColor" to color)).getJSONObject("user"))
    }

    fun logout() = guarded {
        if (room != null) leave()
        try { api.request("auth/logout", json()) } finally {
            api.clear()
            account = null
            user = null
        }
    }

    fun create(code: String, password: String, size: Int) = guarded {
        if (busy || room != null) return@guarded
        busy = true
        try {
            val data = api.request("room/create", json("code" to code.trim(), "password" to password, "maxPeers" to size))
            enter(data.getString("roomId"), password, size)
        } finally {
            busy = false
        }
    }

    fun join(code: String, password: String = "") = guarded { enterWithPrompt(code, password) }

    private suspend fun enterWithPrompt(value: String, password: String) {
        if (busy || room != null) return
        val code = Protocol.roomCode(value)
        if (code.length < 4) {
            error = "Código inválido."
            return
        }
        busy = true
        try {
            enter(code, password)
            dismissPassword()
        } catch (e: ApiError) {
            if (e.code in listOf("PASSWORD_REQUIRED", "PASSWORD_WRONG")) {
                passwordRoom = code
                if (e.code == "PASSWORD_WRONG") error = e.message
            } else error = e.message
        } finally {
            busy = false
        }
    }

    private suspend fun enter(code: String, password: String, size: Int = 0) {
        val joined = register(code, password, size, true)
        val joinedCode = joined.text("roomId", code)
        val current = Session(joinedCode, password, joined.optInt("maxPeers"))
        session = current
        room = joinedCode
        syncCall()
        locked = joined.optBoolean("locked")
        val turn = runCatching { api.request("turn") }.getOrDefault(JSONObject())
        if (session !== current) return
        current.turn = turn
        roster = joined.optJSONArray("existingPeers").objects().map { it.person() }
        try { media(current, joined) } finally { if (session === current) watchJobs(current) }
    }

    private suspend fun register(room: String, password: String, size: Int, fresh: Boolean): JSONObject =
        api.request("room/join", Protocol.objectCommand("join", json(
            "roomId" to room, "peerId" to id, "password" to password, "maxPeers" to size, "fresh" to fresh)))

    private fun watchJobs(current: Session) {
        signalsJob = viewModelScope.launch {
            for (signal in current.outbound) {
                val path = Protocol.objectCommand("signal", json("roomId" to current.code, "peerId" to id,
                    "toPeerId" to signal.to, "type" to signal.type, "payload" to signal.payload))
                runCatching { api.request("room/signal", path) }
            }
        }
        pollJob = viewModelScope.launch {
            while (isActive && session === current) {
                try {
                    val state = Protocol.objectCommand("state", json("m" to !microphone, "d" to deafened,
                        "s" to sharing, "a" to false, "c" to camera, "w" to JSONArray(watched.toList())))
                    val params = mutableMapOf("roomId" to current.code, "peerId" to id, "st" to state.toString())
                    mesh?.failures?.takeIf { it.isNotEmpty() }?.let { params["fail"] = it.joinToString(",") }
                    val data = api.request("room/poll", query = params)
                    if (session !== current) return@launch
                    val people = data.optJSONArray("peers").objects().filter { it.text("id") != id }
                    roster = people.map { it.person() }
                    lastPeople = people
                    media(current, data)
                    val rtc = mesh
                    Protocol.signals(id, data.optJSONArray("signals")).forEach { signal ->
                        // Secondary connections (lane) first, never the main one (docs/webrtc-regras.md).
                        val lane = signal.optJSONObject("payload")?.optString("lane").orEmpty()
                        try {
                            if (lane == ScreenAudio.LANE) screenAudio?.signal(signal)
                            else if (lane.isEmpty()) rtc?.signal(signal)
                        } catch (e: CancellationException) { throw e } catch (_: Exception) { }
                    }
                    rtc?.roster(people)
                    screenAudio?.viewers(screenAudioViewers(people))
                    delay(750)
                } catch (e: CancellationException) {
                    throw e
                } catch (e: ApiError) {
                    if (e.status == 409 && e.code == "REPLACED") {
                        leave(false)
                        error = e.message
                        return@launch
                    }
                    if (e.status == 401) {
                        leave(false)
                        api.clear()
                        user = null
                        return@launch
                    }
                    if (e.status == 404) {
                        runCatching { register(current.code, current.password, current.size, false) }
                    }
                    delay(1800)
                } catch (_: Exception) {
                    delay(1800)
                }
            }
        }
        chatJob = viewModelScope.launch {
            var version = 0
            var epoch = ""
            val messages = linkedMapOf<String, ChatItem>()
            while (isActive && session === current) {
                try {
                    val data = api.request("room/chat/events", query = mapOf(
                        "roomId" to current.code, "peerId" to id, "since" to version.toString()))
                    if (session !== current) return@launch
                    val newEpoch = data.text("epoch")
                    if (epoch != newEpoch) messages.clear()
                    epoch = newEpoch
                    data.optJSONArray("messages").objects().forEach { msg ->
                        val key = msg.text("id")
                        if (msg.optBoolean("deleted")) messages.remove(key)
                        else {
                            val author = msg.optJSONObject("author")?.person() ?: return@forEach
                            val reactions = msg.optJSONArray("reactions").objects().map { reaction ->
                                val users = reaction.optJSONArray("users").objects()
                                Reaction(reaction.text("emoji"), users.size, users.any { it.text("id") == user?.id })
                            }
                            val attachments = msg.optJSONArray("attachments").objects().mapNotNull { a ->
                                runCatching { Attachment(a.text("hash"), a.text("name", "imagem"), a.text("type"),
                                    a.optInt("size"), a.text("fromPeer")) }.getOrNull()
                            }
                            val replyTo = msg.optJSONObject("replyTo")
                            messages[key] = ChatItem(key, author, msg.text("content"),
                                replyTo?.text("content").orEmpty(), author.id == user?.id, reactions, attachments,
                                msg.optLong("createdAt"), msg.optLong("editedAt") > 0,
                                replyTo?.optJSONObject("author")?.person())
                        }
                    }
                    while (messages.size > 150) messages.remove(messages.keys.first())
                    chat = messages.values.toList()
                    version = data.optInt("version", version)
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    delay(1800)
                }
            }
        }
    }

    fun chatSend(content: String, reply: ChatItem?, image: Uri? = null) {
        val current = session ?: return
        if (content.isBlank() && image == null) return
        guarded {
            val file = image?.let { uri -> withContext(Dispatchers.IO) { readGalleryImage(app, uri) } }
            if (session !== current) return@guarded
            if (file != null) files.put(file.hash, file.bytes)
            api.request("room/chat/send", json("roomId" to current.code, "peerId" to id,
                "content" to content.trim(), "replyTo" to reply?.id, "nonce" to randomId(24),
                "attachments" to JSONArray(listOfNotNull(file?.metadata))))
        }
    }

    suspend fun attachment(file: Attachment): ByteArray? {
        files.get(file.hash)?.let { return it }
        val current = session
        repeat(4) { attempt ->
            if (session !== current) return null
            files.fetch(file)?.let { return it }
            delay(500L + attempt * 900L)
        }
        return null
    }

    fun chatReact(item: ChatItem, emoji: String) = chatAction("react", item, "emoji" to emoji)
    fun chatEdit(item: ChatItem, text: String) = chatAction("edit", item, "content" to text.trim())
    fun chatDelete(item: ChatItem) = chatAction("delete", item)

    private fun chatAction(route: String, item: ChatItem, vararg fields: Pair<String, Any?>) {
        val current = session ?: return
        guarded {
            api.request("room/chat/$route", json("roomId" to current.code, "peerId" to id, "id" to item.id, *fields))
        }
    }

    suspend fun gifs(query: String): List<GifEntry> = api.request("room/chat/gifs", query = mapOf("q" to query))
        .optJSONArray("gifs").objects().mapNotNull {
            val url = it.text("url")
            if (!isGiphy(url)) null else GifEntry(it.text("title"), url, it.text("preview").takeIf(::isGiphy) ?: url)
        }

    private suspend fun media(session: Session, data: JSONObject) = mediaLock.withLock {
        if (this.session !== session) return@withLock
        val key = if (data.text("mode") == "sfu") "sfu-${data.text("sfu")}" else "mesh"
        if (mediaKey != key || liveKit?.state == Room.State.DISCONNECTED) switchMedia(session, key)
        if (this.session === session) publishScreen()
    }

    private suspend fun switchMedia(session: Session, key: String) {
        // The custom codec factories call JNI before LiveKit.create can initialize WebRTC.
        LiveKit.init(app)
        if (key == "mesh") {
            dropMedia()
            val rtc = RtcMesh(app, viewModelScope, id, files, { user?.name.orEmpty() },
                { peer, kind, payload -> session.outbound.trySend(Outbound(peer, kind, payload)) },
                ::mediaChanged, sharedEgl.eglBaseContext)
            mesh = rtc
            rtc.configureTurn(session.turn)
            rtc.quality(quality)
            rtc.watch(watched)
            rtc.microphone(microphone)
            rtc.deafen(deafened)
            rtc.camera(camera)
        } else {
            val grant = api.request("sfu/token", json("roomId" to session.code, "peerId" to id))
            if (this.session !== session) return
            // Media audio here too, with the microphone closed while muted (see mediaAudioModule).
            val audio = mediaAudioModule(app).also { it.setAudioRecordEnabled(microphone) }
            val rtc = LiveKit.create(app, overrides = LiveKitOverrides(audioOptions = AudioOptions(
                audioOutputType = AudioType.MediaAudioType(),
                audioDeviceModule = audio,
                disableCommunicationModeWorkaround = true,
                // LiveKit opens the microphone on connect to have it warm for the first unmute:
                // muted people saw the phone's "microphone in use" mark the whole call.
                disableAudioPrewarming = true),
                // The P2P hardware codecs in low latency (KScreenCodecs). LiveKit's default sent the
                // phone screen as software VP8: 1 to 2 frames per second at 1080x2400.
                videoEncoderFactory = KScreenCodecs.encoders(sharedEgl.eglBaseContext, BuildConfig.DEBUG),
                videoDecoderFactory = KScreenCodecs.decoders(sharedEgl.eglBaseContext),
                eglBase = sharedEgl))
            var adopted = false
            try {
                rtc.connect(grant.getString("url"), grant.getString("token"), ConnectOptions(autoSubscribe = false))
                if (this.session !== session) {
                    rtc.release()
                    audio.release()
                    return
                }
                // Keep the previous connection while the new SFU connection is being established.
                dropMedia()
                liveKit = rtc
                sfuAudio[rtc] = audio
                adopted = true
                mediaJob = viewModelScope.launch {
                    launch { adaptSfuPlayback(rtc) }
                    launch { adaptSfuSend(rtc) }
                    rtc.events.collect { event ->
                        if (liveKit === rtc) {
                            linkSfuFiles(rtc)
                            if (event is RoomEvent.DataReceived && event.topic == "kf" && event.data.isNotEmpty()) {
                                val sender = event.participant?.identity?.value ?: event.participantIdentity
                                val flags = event.data[0].toInt()
                                if (flags and 1 != 0 || flags and 2 == 0) {
                                    files.packet(sender, event.data.copyOfRange(1, event.data.size), flags and 1 != 0)
                                }
                            }
                            subscriptions(rtc)
                            mediaChanged()
                        }
                    }
                }
                rtc.localParticipant.setMicrophoneEnabled(microphone)
                rtc.localParticipant.setCameraEnabled(camera)
                screenCapture?.resize(quality)
                linkSfuFiles(rtc)
                subscriptions(rtc)
            } catch (e: Exception) {
                if (liveKit === rtc) dropMedia()
                else if (!adopted) {
                    rtc.release()
                    audio.release()
                }
                throw e
            }
        }
        if (this.session === session) {
            mediaKey = key
            mediaChanged()
        }
    }

    private fun linkSfuFiles(rtc: Room) {
        val ids = rtc.remoteParticipants.keys.map { it.value }.toSet()
        (sfuFilePeers - ids).forEach { id -> files.detach(id); sfuFilePeers.remove(id) }
        (ids - sfuFilePeers).forEach { id ->
            files.attach(id) { data, binary ->
                val packet = ByteArray(data.size + 1)
                packet[0] = if (binary) 1 else 0
                data.copyInto(packet, 1)
                rtc.localParticipant.publishData(packet, topic = "kf", identities = listOf(Participant.Identity(id))).getOrThrow()
            }
            sfuFilePeers.add(id)
        }
    }

    private fun subscriptions(rtc: Room) {
        val visible = if (playbackForeground) playbackVisible.intersect(watched) else emptySet()
        val focused = playbackFocus?.takeIf { it in visible }
        val focusedTrack = focused?.let { id ->
            rtc.remoteParticipants.values.firstOrNull { it.identity?.value == id }
                ?.getTrackPublication(Track.Source.SCREEN_SHARE)?.track as? VideoTrack
        }
        val contended = sharing || visible.size > 1
        if (focusedTrack !== qualityTrack || (contended && !playbackContended)) {
            playbackQuality.reset(conserve = contended)
        }
        qualityTrack = focusedTrack
        playbackContended = contended

        val focusQuality = when (playbackQuality.layer) {
            SfuPlaybackQuality.Layer.LOW -> VideoQuality.LOW
            SfuPlaybackQuality.Layer.MEDIUM -> VideoQuality.MEDIUM
            SfuPlaybackQuality.Layer.HIGH -> VideoQuality.HIGH
        }
        rtc.remoteParticipants.values.forEach { peer ->
            val peerId = peer.identity?.value
            peer.trackPublications.values.filterIsInstance<RemoteTrackPublication>().forEach { pub ->
                val want = when (pub.source) {
                    Track.Source.SCREEN_SHARE -> peerId in visible
                    Track.Source.SCREEN_SHARE_AUDIO -> peerId in watched
                    Track.Source.MICROPHONE -> !deafened
                    else -> true
                }
                if (pub.isDesired != want) pub.setSubscribed(want)
                if (want && pub.source == Track.Source.SCREEN_SHARE && pub.subscribed) {
                    pub.setVideoQuality(if (peerId == focused) focusQuality else VideoQuality.LOW)
                }
            }
        }
    }

    fun setPlaybackViewport(visible: Set<String>, focused: String?) {
        if (playbackVisible == visible && playbackFocus == focused) return
        playbackVisible = visible
        playbackFocus = focused
        liveKit?.let(::subscriptions)
    }

    fun setPlaybackForeground(visible: Boolean) {
        if (visible == playbackForeground) return
        playbackForeground = visible
        liveKit?.let(::subscriptions)
    }

    private suspend fun adaptSfuPlayback(rtc: Room) {
        while (liveKit === rtc) {
            delay(2000)
            val track = qualityTrack ?: continue
            if (rtc.state != Room.State.CONNECTED) {
                playbackQuality.observe(null, poorConnection = false)
                continue
            }
            val sample = screenPlaybackSample(track)
            if (liveKit !== rtc || qualityTrack !== track || rtc.state != Room.State.CONNECTED) continue
            val quality = rtc.localParticipant.connectionQuality
            if (playbackQuality.observe(sample, quality == ConnectionQuality.POOR || quality == ConnectionQuality.LOST)) {
                subscriptions(rtc)
            }
        }
    }

    private suspend fun adaptSfuSend(rtc: Room) {
        while (liveKit === rtc) {
            delay(2000)
            val screen = sfuScreen ?: continue
            if (rtc.state != Room.State.CONNECTED) {
                screen.frameRate.observe(null)
                screen.diagnostics?.observe(null, null, screen.frameRate.fps)
                continue
            }
            val report = videoStatsReport(screen.track)
            if (liveKit !== rtc || sfuScreen !== screen || rtc.state != Room.State.CONNECTED) continue
            val stats = videoRtpStats(report, outbound = true)
            val cap = screen.frameRate.fps
            screen.diagnostics?.let { diagnostics ->
                val remoteId = stats?.members?.get("remoteId") as? String
                diagnostics.observe(stats, remoteId?.let { report?.get(it) }, cap)
            }
            val sample = stats?.let {
                SfuSendFrameRate.Sample(it.id, (it.members.getValue("framesEncoded") as Number).toLong(),
                    it.members["qualityLimitationReason"] as? String)
            }
            if (screen.frameRate.observe(sample)) {
                android.util.Log.i("SfuSendFrameRate", "Teto adaptativo da tela: ${screen.frameRate.fps} FPS")
            }
        }
    }

    private suspend fun videoStatsReport(track: VideoTrack): Map<String, RTCStats>? = try {
        withTimeoutOrNull(1000) {
            track.getRTCStats()?.statsMap
        }
    } catch (e: CancellationException) {
        throw e
    } catch (_: IllegalStateException) {
        // The track may have been released while its WebRTC stats were being collected.
        null
    }

    private fun videoRtpStats(report: Map<String, RTCStats>?, outbound: Boolean): RTCStats? {
        val type = if (outbound) "outbound-rtp" else "inbound-rtp"
        val frameCounter = if (outbound) "framesEncoded" else "framesDecoded"
        val byteCounter = if (outbound) "bytesSent" else "bytesReceived"
        return report?.values?.filter {
            it.type == type && it.members[frameCounter] is Number
        }?.maxByOrNull { (it.members[byteCounter] as? Number)?.toLong() ?: 0L }
    }

    private suspend fun screenPlaybackSample(track: VideoTrack): SfuPlaybackQuality.Sample? {
        val stats = videoRtpStats(videoStatsReport(track), outbound = false) ?: return null
        val values = stats.members
        fun count(name: String) = (values[name] as? Number)?.toLong() ?: 0L
        fun seconds(name: String) = (values[name] as? Number)?.toDouble() ?: 0.0
        return SfuPlaybackQuality.Sample(stats.id, stats.timestampUs / 1000.0,
            count("packetsReceived"), count("packetsLost"), count("framesDecoded"), count("framesDropped"),
            count("freezeCount"), seconds("jitter"), seconds("totalDecodeTime"))
    }

    fun watch(person: String) {
        watched = if (person in watched) watched - person else watched + person
        mesh?.watch(watched)
        liveKit?.let(::subscriptions)
        mediaChanged()
    }

    fun mic() = guarded {
        val on = !microphone
        liveKit?.let { rtc -> sfuAudio[rtc]?.setAudioRecordEnabled(on) }
        liveKit?.localParticipant?.setMicrophoneEnabled(on)
        mesh?.microphone(on)
        microphone = on
        syncCall()
    }

    fun deafen() {
        deafened = !deafened
        mesh?.deafen(deafened)
        liveKit?.let(::subscriptions)
    }

    fun cam() = guarded {
        val on = !camera
        liveKit?.localParticipant?.setCameraEnabled(on)
        mesh?.camera(on)
        camera = on
        mediaChanged()
        syncCall()
    }

    val canSwitchCamera: Boolean by lazy {
        val cameras = Camera2Enumerator(app)
        val devices = cameras.deviceNames
        devices.any(cameras::isFrontFacing) && devices.any(cameras::isBackFacing)
    }

    val meshCameraIsFront: Boolean
        get() = mesh?.cameraIsFront == true

    fun switchCamera() = guarded {
        if (!camera || !canSwitchCamera) return@guarded
        val rtc = liveKit
        if (rtc != null) {
            val track = rtc.localParticipant.getTrackPublication(Track.Source.CAMERA)?.track as? LocalVideoTrack
                ?: return@guarded
            val target = if (track.options.position == CameraPosition.BACK) CameraPosition.FRONT else CameraPosition.BACK
            track.switchCamera(position = target)
        } else {
            mesh?.switchCamera { error = "Não foi possível alternar a câmera." }
        }
    }

    fun chooseQuality(next: Quality) {
        quality = next
        preferences.edit().putInt("resolution", next.resolution).putInt("fps", next.fps).putInt("audio", next.audio).apply()
        guarded {
            val rtc = mesh
            if (rtc != null) rtc.quality(next) else screenCapture?.resize(next)
        }
    }

    fun startScreen(data: Intent) = guarded {
        val current = session ?: return@guarded
        if (capturePending || sharing) return@guarded
        capturePending = true
        try {
            projecting = true
            CallService.sync(app, callWant())
            if (session !== current) return@guarded

            val capture = NativeScreenCapture(app, data, sharedEgl.eglBaseContext) { ended ->
                viewModelScope.launch { if (screenCapture === ended) stopScreen() }
            }
            try {
                capture.start(quality)
            } catch (error: Exception) {
                capture.close()
                throw error
            }
            screenCapture = capture
            sharing = true
            liveKit?.let(::subscriptions)
            startScreenAudio(capture.projection)
            mediaChanged()
            mediaLock.withLock {
                if (session === current && screenCapture === capture) publishScreen()
            }
        } finally {
            capturePending = false
            if (session === current && screenCapture == null) {
                projecting = false
                syncCall()
            }
        }
    }

    private suspend fun publishScreen() {
        val capture = screenCapture ?: return
        mesh?.let { it.publishScreen(capture); return }
        val rtc = liveKit ?: return
        if (rtc.state != Room.State.CONNECTED || sfuScreen != null) return
        val participant = rtc.localParticipant

        val (width, height) = capture.format
        val fps = quality.fps.coerceAtLeast(1)
        val frameRate = SfuSendFrameRate(fps)
        val diagnostics = if (BuildConfig.DEBUG) SfuSendDiagnostics() else null
        val capturer = capture.videoCapturer { timestamp ->
            val accepted = frameRate.accepts(timestamp)
            diagnostics?.captureFrame(accepted)
            accepted
        }
        // Android publishes one H.264 layer. The SFU forwards that full bitrate to each viewer.
        // Bound motion spikes while letting lower resolutions and frame rates use less bandwidth.
        val bitrate = (width.toLong() * height * fps * 0.065).toLong().coerceIn(750_000, 4_500_000).toInt()
        val track = participant.createVideoTrack("screen", capturer, LocalVideoTrackOptions(
            isScreencast = true,
            captureParams = VideoCaptureParameter(width, height, fps, adaptOutputToDimensions = false),
        ))
        val options = VideoTrackPublishOptions(
            source = Track.Source.SCREEN_SHARE,
            videoEncoding = VideoEncoding(bitrate, fps),
            simulcast = false,
            videoCodec = "h264",
            degradationPreference = RtpParameters.DegradationPreference.MAINTAIN_RESOLUTION,
        )
        var keep = false
        try {
            track.startCapture()
            val published = participant.publishVideoTrack(track, options)
            if (liveKit !== rtc || screenCapture !== capture) return
            check(published) { "Não foi possível publicar a tela. Tentando novamente." }
            sfuScreen = SfuScreenPublication(track, frameRate, diagnostics)
            keep = true
            mediaChanged()
        } finally {
            if (!keep) {
                if (liveKit === rtc && participant.getTrackPublication(Track.Source.SCREEN_SHARE)?.track === track) {
                    participant.unpublishTrack(track)
                }
                // A room disconnected during publication may already have disposed its track.
                runCatching { track.dispose() }
            }
        }
    }

    fun stopScreen() = guarded {
        if (!sharing) return@guarded
        closeReplay()
        stopCapture()
        liveKit?.let(::subscriptions)
        mesh?.stopScreen()
        syncCall()
        sfuScreen?.let { screen ->
            sfuScreen = null
            liveKit?.localParticipant?.unpublishTrack(screen.track)
            screen.track.dispose()
        }
        mediaChanged()
    }

    private fun stopCapture() {
        sharing = false
        projecting = false
        screenAudio?.stop()
        val capture = screenCapture
        screenCapture = null
        capture?.close()
    }

    fun leave(notifyServer: Boolean = true) {
        val current = session ?: return
        session = null
        current.outbound.close()
        pollJob?.cancel()
        chatJob?.cancel()
        signalsJob?.cancel()
        room = null
        roster = emptyList()
        chat = emptyList()
        watched = emptySet()
        playbackVisible = emptySet()
        playbackFocus = null
        microphone = false
        deafened = false
        camera = false
        stopCapture()
        locked = false
        dropMedia()
        screenAudio?.close()
        screenAudio = null
        lastPeople = emptyList()
        files.clear()
        syncCall()
        if (notifyServer) guarded {
            api.request("room/leave", json("roomId" to current.code, "peerId" to id, "final" to true))
        }
    }

    // The screen capture's own projection: Android's consent can't be used twice.
    private fun startScreenAudio(projection: android.media.projection.MediaProjection?) {
        val current = session ?: return
        if (projection == null) return
        val audio = screenAudio ?: ScreenAudio(app, viewModelScope) { peer, kind, payload ->
            current.outbound.trySend(Outbound(peer, kind, payload))
        }.also { screenAudio = it }
        audio.start(projection)
        audio.viewers(screenAudioViewers(lastPeople))
    }

    // Who watches our screen and said it takes its sound on its own link: in the poll state
    // (`sa`, any room) or on the control channel (caps `screenAudio`, P2P). Never older pages.
    private fun screenAudioViewers(people: List<JSONObject>): Set<String> {
        if (!sharing) return emptySet()
        val polled = people.filter { person ->
            val state = person.optJSONObject("state") ?: return@filter false
            val watching = state.optJSONArray("w")?.let { w -> (0 until w.length()).any { w.optString(it) == id } } == true
            watching && state.optBoolean("sa")
        }.map { it.text("id") }
        return polled.toSet() + (mesh?.screenAudioViewers() ?: emptySet())
    }

    private fun dropMedia() {
        closeReplay()
        files.detachAll()
        sfuFilePeers.clear()
        mediaJob?.cancel()
        qualityTrack = null
        playbackContended = false
        playbackQuality.reset(conserve = true)
        mesh?.let { old ->
            mesh = null
            old.close()
        }
        sfuScreen = null
        liveKit?.let { old -> liveKit = null; old.release(); sfuAudio.remove(old)?.release() }
        mediaKey = null
    }

    private var projecting = false

    private fun callWant() = CallService.Want(room = room,
        microphone = androidx.core.content.ContextCompat.checkSelfPermission(app, android.Manifest.permission.RECORD_AUDIO) ==
            android.content.pm.PackageManager.PERMISSION_GRANTED,
        camera = camera, projection = projecting)

    /** Keeps the call running with the app minimized or the screen locked (CallService). */
    private fun syncCall() {
        val want = callWant()
        viewModelScope.launch {
            try { CallService.sync(app, want) }
            catch (e: CancellationException) { throw e }
            catch (e: Exception) { android.util.Log.w("RoomModel", "Serviço da chamada: $e") }
        }
    }

    private fun mediaChanged() {
        debugRevision++
        syncReplay()
    }

    fun replaySettings(enabled: Boolean = replayEnabled, seconds: Int = replaySeconds) {
        replayEnabled = enabled
        replaySeconds = seconds
        preferences.edit().putBoolean("replay", enabled).putInt("replaySeconds", seconds).apply()
        syncReplay()
    }

    fun saveClip() { if (replayReady) recorder?.save() }

    private fun syncReplay() {
        val track = if (replayEnabled && sharing) mesh?.localScreen()
            ?: (liveKit?.localParticipant?.getTrackPublication(Track.Source.SCREEN_SHARE)?.track as? VideoTrack)?.rtcTrack
        else null
        if (recorder?.track === track) {
            recorder?.seconds = replaySeconds
            return
        }
        closeReplay()
        if (track != null) {
            try {
                recorder = NativeReplay(app, track, replaySeconds, { replayReady = it }, { error = it })
            } catch (_: Exception) {
                error = "Não foi possível abrir o Instant Replay."
            }
        }
    }

    private fun closeReplay() {
        recorder?.close()
        recorder = null
        replayReady = false
    }

    fun video(person: String, cameraFeed: Boolean = false): VideoFeed? {
        val source = if (cameraFeed) Track.Source.CAMERA else Track.Source.SCREEN_SHARE
        val rtc = liveKit
        if (rtc != null) {
            val participant = if (person == "local") rtc.localParticipant
                else rtc.remoteParticipants.values.firstOrNull { it.identity?.value == person }
            val track = participant?.getTrackPublication(source)?.track as? VideoTrack ?: return null
            return VideoFeed(track, rtc::initVideoRenderer, track::addRenderer, track::removeRenderer)
        }
        val mesh = mesh ?: return null
        val track = if (person == "local") {
            if (cameraFeed) mesh.localCamera() else mesh.localScreen()
        } else mesh.remoteVideo(person, cameraFeed)
        return track?.let { VideoFeed(it, { view -> view.init(mesh.egl.eglBaseContext, null) }, it::addSink, it::removeSink) }
    }

    override fun onCleared() {
        CallService.stopShare = null
        CallService.leave = null
        leave(false)
        // viewModelScope is already cancelled here: stop the call service directly.
        app.stopService(android.content.Intent(app, CallService::class.java))
        if (sharedEglLazy.isInitialized()) sharedEgl.release()
        super.onCleared()
    }

    private class Session(val code: String, val password: String, val size: Int) {
        var turn = JSONObject()
        val outbound = Channel<Outbound>(128)
    }

    private data class Outbound(val to: String, val type: String, val payload: JSONObject)
}

internal fun isGiphy(url: String): Boolean = url.startsWith("https://") &&
    Uri.parse(url).host?.matches(Regex("media[0-9]*\\.giphy\\.com")) == true

private fun JSONObject.person(): Person {
    val state = optJSONObject("state")
    return Person(text("id"), text("displayName", text("name", "Convidado")), text("avatarUrl"), text("nameColor"),
        state?.optBoolean("s") == true, state?.optBoolean("c") == true, state?.optBoolean("m", true) != false)
}
