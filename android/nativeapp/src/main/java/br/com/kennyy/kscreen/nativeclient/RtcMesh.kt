package br.com.kennyy.kscreen.nativeclient

import android.content.Context
import android.util.Log
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import livekit.org.webrtc.AudioSource
import livekit.org.webrtc.AudioTrack
import livekit.org.webrtc.Camera2Enumerator
import livekit.org.webrtc.CameraVideoCapturer
import livekit.org.webrtc.DataChannel
import livekit.org.webrtc.EglBase
import livekit.org.webrtc.IceCandidate
import livekit.org.webrtc.KScreenCodecs
import livekit.org.webrtc.MediaConstraints
import livekit.org.webrtc.MediaStream
import livekit.org.webrtc.MediaStreamTrack
import livekit.org.webrtc.PeerConnection
import livekit.org.webrtc.PeerConnectionFactory
import livekit.org.webrtc.RTCStats
import livekit.org.webrtc.RtpCapabilities
import livekit.org.webrtc.RtpParameters
import livekit.org.webrtc.RtpReceiver
import livekit.org.webrtc.RtpSender
import livekit.org.webrtc.RtpTransceiver
import livekit.org.webrtc.SdpObserver
import livekit.org.webrtc.SessionDescription
import livekit.org.webrtc.SurfaceTextureHelper
import livekit.org.webrtc.VideoCapturer
import livekit.org.webrtc.VideoSource
import livekit.org.webrtc.VideoTrack
import livekit.org.webrtc.audio.JavaAudioDeviceModule
import org.json.JSONArray
import org.json.JSONObject
import java.nio.ByteBuffer
import java.util.UUID
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

internal data class Quality(val resolution: Int = 1080, val fps: Int = 60, val audio: Int = 510)

internal class RtcMesh(
    private val context: Context,
    private val scope: CoroutineScope,
    private val myId: String,
    private val files: FileStore,
    private val name: () -> String,
    private val send: (String, String, JSONObject) -> Unit,
    private val changed: () -> Unit,
    sharedEgl: EglBase.Context,
) {
    val egl = EglBase.create(sharedEgl)
    private val factory: PeerConnectionFactory
    private val peers = mutableMapOf<String, Link>()
    private val pendingIce = mutableMapOf<Pair<String, String>, MutableList<IceCandidate>>()
    private var micSource: AudioSource? = null
    private var micTrack: AudioTrack? = null
    private var screen: ScreenShare? = null
    private var screenQualityJob: Job? = null
    private var camera: Capture? = null
    private var cameraSwitching = false
    var cameraIsFront = false
        private set
    private var watched = emptySet<String>()
    private var quality = Quality()
    private var closed = false
    private var deafened = false
    val failures: List<String>
        get() = peers.values.filter { it.pc.connectionState() == PeerConnection.PeerConnectionState.FAILED }.map { it.id }

    private val config = PeerConnection.RTCConfiguration(listOf(
        PeerConnection.IceServer.builder(listOf("stun:stun.l.google.com:19302", "stun:stun.cloudflare.com:3478")).createIceServer()
    )).apply {
        sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
        bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE
        continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY
    }

    // Media audio, not a phone call: WebRTC's default plays voices as USAGE_VOICE_COMMUNICATION and
    // records from VOICE_COMMUNICATION, which puts the phone in call mode (call volume, mono,
    // worse Bluetooth). The site's audio is music and game sound too. Echo is removed in software
    // (WebRTC's own canceller), which is what runs when the hardware one is off.
    private val audio = mediaAudioModule(context)

    init {
        factory = PeerConnectionFactory.builder()
            .setAudioDeviceModule(audio)
            .setVideoEncoderFactory(KScreenCodecs.encoders(egl.eglBaseContext))
            .setVideoDecoderFactory(KScreenCodecs.decoders(egl.eglBaseContext))
            .createPeerConnectionFactory()
    }

    fun configureTurn(data: JSONObject) {
        val servers = data.optJSONArray("iceServers").objects().mapNotNull { server ->
            val urls = server.optJSONArray("urls") ?: return@mapNotNull null
            val list = (0 until urls.length()).map { urls.optString(it) }.filter(String::isNotBlank)
            if (list.isEmpty()) null else PeerConnection.IceServer.builder(list)
                .setUsername(server.text("username")).setPassword(server.text("credential")).createIceServer()
        }
        config.iceServers = config.iceServers.take(1) + servers
    }

    fun localScreen(): VideoTrack? = screen?.capture?.track
    /** Who watches our screen and takes its sound on its own link (caps screenAudio). */
    fun screenAudioViewers(): Set<String> = peers.values.filter { it.watching && it.screenAudio }.map { it.id }.toSet()
    fun localCamera(): VideoTrack? = camera?.track
    fun remoteVideo(id: String, camera: Boolean = false): VideoTrack? =
        peers[id]?.transceivers?.filter { it.mediaType == MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO }
            ?.getOrNull(if (camera) 1 else 0)?.receiver?.track() as? VideoTrack

    suspend fun roster(roster: List<JSONObject>) {
        if (closed) return
        val ids = roster.map { it.text("id") }.toSet()
        (peers.keys - ids).forEach { remove(it) }
        for (person in roster) {
            val id = person.text("id")
            if (id.isBlank()) continue
            val watchingMe = person.optJSONObject("state")?.optJSONArray("w")?.let { w ->
                (0 until w.length()).any { w.optString(it) == myId }
            }
            val peer = peers[id]
            if (peer != null) {
                if (watchingMe != null && peer.watching != watchingMe) {
                    peer.watching = watchingMe
                    attach(peer)
                }
            } else if (myId < id) {
                runCatching { offer(id, watchingMe == true) }
            }
        }
    }

    private suspend fun offer(id: String, watching: Boolean) {
        val peer = create(id, "c_" + randomId(8))
        peer.watching = watching
        val init = RtpTransceiver.RtpTransceiverInit(RtpTransceiver.RtpTransceiverDirection.SEND_RECV)
        peer.transceivers = listOf(MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO, MediaStreamTrack.MediaType.MEDIA_TYPE_AUDIO,
            MediaStreamTrack.MediaType.MEDIA_TYPE_AUDIO, MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO).mapNotNull { type ->
            peer.pc.addTransceiver(type, init)
        }
        preferH264(peer)
        attach(peer)
        val description = peer.pc.description(true)
        peer.pc.setDescription(description, true)
        sendDescription(peer, description)
    }

    suspend fun signal(message: JSONObject) {
        val from = message.text("fromPeerId")
        val payload = message.optJSONObject("payload") ?: return
        // Secondary connections (lane) never touch the main one (docs/webrtc-regras.md).
        if (payload.has("lane")) return
        val conn = payload.text("connId")
        when (message.text("type")) {
            "offer" -> {
                val peer = peers[from]?.takeIf { it.connectionId == conn } ?: create(from, conn)
                if (peer.pc.signalingState() != PeerConnection.SignalingState.STABLE) return
                peer.pc.setDescription(payload.description("offer"), false)
                peer.transceivers = peer.pc.transceivers
                peer.transceivers.forEach { it.setDirection(RtpTransceiver.RtpTransceiverDirection.SEND_RECV) }
                preferH264(peer)
                attach(peer)
                flush(peer)
                val answer = peer.pc.description(false)
                peer.pc.setDescription(answer, true)
                sendDescription(peer, answer)
                changed()
            }
            "answer" -> {
                val peer = peers[from]?.takeIf { it.connectionId == conn } ?: return
                if (peer.pc.signalingState() == PeerConnection.SignalingState.HAVE_LOCAL_OFFER) {
                    peer.pc.setDescription(payload.description("answer"), false)
                    flush(peer)
                    changed()
                }
            }
            "candidate" -> {
                val candidate = payload.optJSONObject("candidate") ?: return
                val ice = IceCandidate(candidate.text("sdpMid"), candidate.optInt("sdpMLineIndex"), candidate.text("candidate"))
                val peer = peers[from]?.takeIf { it.connectionId == conn }
                if (peer?.pc?.remoteDescription != null) {
                    peer.pc.addIceCandidate(ice)
                } else if (pendingIce.size < 128) {
                    pendingIce.getOrPut(from to conn) { mutableListOf() }.let { if (it.size < 50) it.add(ice) }
                }
            }
            "redial" -> if (myId < from) offer(from, peers[from]?.watching == true)
            "bye" -> if (peers[from]?.connectionId == conn) remove(from)
        }
    }

    // H.264 first, as the site does (preferHardwareCodecs): it is the codec phones and GPUs encode
    // and decode in hardware, and a PC streaming with the native capture sends nothing else. The
    // PC reads the first negotiated codec; with VP8 first it took this phone as "no H.264" and the
    // stream stayed black. Profiles go from High down, like h264Rank on the site.
    private fun preferH264(peer: Link) {
        val codecs = runCatching { factory.getRtpReceiverCapabilities(MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO).codecs }
            .getOrNull().orEmpty()
        val (h264, rest) = codecs.partition { it.name.equals("H264", ignoreCase = true) }
        if (h264.isEmpty()) return
        val ordered = h264.sortedBy(::h264Rank) + rest
        peer.transceivers.filter { it.mediaType == MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO }
            .forEach { runCatching { it.setCodecPreferences(ordered) } }
    }

    private fun h264Rank(codec: RtpCapabilities.CodecCapability): Int {
        val fmtp = codec.parameters.orEmpty()
        val profile = fmtp["profile-level-id"].orEmpty().take(4).lowercase()
        val rank = listOf("6400", "4d00", "42e0", "4200").indexOf(profile).let { if (it < 0) 5 else it }
        return (if (fmtp["packetization-mode"] == "1") 0 else 10) + rank
    }

    private fun flush(peer: Link) {
        pendingIce.remove(peer.id to peer.connectionId)?.forEach { peer.pc.addIceCandidate(it) }
    }

    private fun JSONObject.description(expected: String): SessionDescription {
        val sdp = getJSONObject("description")
        require(sdp.text("type") == expected)
        return SessionDescription(SessionDescription.Type.fromCanonicalForm(expected), sdp.getString("sdp"))
    }

    private fun sendDescription(peer: Link, description: SessionDescription) {
        val type = description.type.canonicalForm()
        send(peer.id, type, json("connId" to peer.connectionId, "name" to name(),
            "description" to json("type" to type, "sdp" to description.description)))
    }

    private fun create(id: String, conn: String): Link {
        remove(id)
        val observer = object : ConnectionObserver() {
            override fun onIceCandidate(candidate: IceCandidate) {
                scope.launch {
                    if (peers[id]?.connectionId == conn) send(id, "candidate", json("connId" to conn,
                        "candidate" to json("candidate" to candidate.sdp, "sdpMid" to candidate.sdpMid, "sdpMLineIndex" to candidate.sdpMLineIndex)))
                }
            }
            override fun onTrack(transceiver: RtpTransceiver) {
                scope.launch { peers[id]?.let(::attach); changed() }
            }
            override fun onConnectionChange(state: PeerConnection.PeerConnectionState) {
                scope.launch {
                    if (peers[id]?.connectionId != conn) return@launch
                    if (state == PeerConnection.PeerConnectionState.FAILED && myId > id) send(id, "redial", json("connId" to conn))
                    changed()
                }
            }
        }
        val pc = checkNotNull(factory.createPeerConnection(config, observer))
        val control = pc.createDataChannel("control", DataChannel.Init().apply { negotiated = true; this.id = 0 })
        val file = pc.createDataChannel("files", DataChannel.Init().apply { negotiated = true; this.id = 1 })
        val link = Link(id, conn, pc, control, file)
        peers[id] = link
        file.registerObserver(object : DataChannel.Observer {
            override fun onBufferedAmountChange(previousAmount: Long) = Unit
            override fun onStateChange() {
                scope.launch {
                    if (peers[id] !== link) return@launch
                    if (file.state() == DataChannel.State.OPEN) {
                        files.attach(id) { data, binary ->
                            while (peers[id] === link && file.bufferedAmount() > 512 * 1024) delay(20)
                            check(peers[id] === link && file.send(DataChannel.Buffer(ByteBuffer.wrap(data), binary)))
                        }
                    } else if (file.state() == DataChannel.State.CLOSED) files.detach(id)
                }
            }
            override fun onMessage(buffer: DataChannel.Buffer) {
                if (buffer.data.remaining() > 16 * 1024) return
                val data = ByteArray(buffer.data.remaining()).also { buffer.data.get(it) }
                val binary = buffer.binary
                scope.launch { if (peers[id] === link) files.packet(id, data, binary) }
            }
        })
        control.registerObserver(object : DataChannel.Observer {
            override fun onBufferedAmountChange(previousAmount: Long) = Unit
            override fun onStateChange() { scope.launch { if (peers[id] === link) announce(link) } }
            override fun onMessage(buffer: DataChannel.Buffer) {
                if (buffer.binary || buffer.data.remaining() > 400_000) return
                val bytes = ByteArray(buffer.data.remaining()).also { buffer.data.get(it) }
                val msg = runCatching { JSONObject(bytes.toString(Charsets.UTF_8)) }.getOrNull() ?: return
                scope.launch {
                    if (peers[id] !== link) return@launch
                    when (msg.text("type")) {
                        "ping" -> msg.optDouble("timestamp").takeIf(Double::isFinite)?.let {
                            message(link, json("type" to "pong", "timestamp" to it))
                        }
                        "caps" -> link.screenAudio = msg.optInt("screenAudio") >= 1
                        "watching" -> {
                            val ids = msg.optJSONArray("ids") ?: return@launch
                            link.watching = (0 until ids.length()).any { ids.optString(it) == myId }
                            attach(link)
                        }
                        "bye" -> remove(id)
                    }
                }
            }
        })
        return link
    }

    private fun message(peer: Link, data: JSONObject) {
        if (peer.control.state() == DataChannel.State.OPEN)
            peer.control.send(DataChannel.Buffer(ByteBuffer.wrap(data.toString().toByteArray(Charsets.UTF_8)), false))
    }

    private fun announce(peer: Link) {
        message(peer, json("type" to "screen_status", "streaming" to (screen != null), "hasAudio" to false))
        message(peer, json("type" to "voice_state", "micMuted" to (micTrack?.enabled() != true),
            "deafened" to deafened, "camera" to (camera != null)))
        message(peer, json("type" to "watching", "ids" to JSONArray(watched.toList())))
    }

    private fun attach(peer: Link) {
        val streams = peer.transceivers
        val videos = streams.filter { it.mediaType == MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO }
        val audios = streams.filter { it.mediaType == MediaStreamTrack.MediaType.MEDIA_TYPE_AUDIO }
        videos.getOrNull(0)?.sender?.let { sender ->
            val track = screen?.capture?.track?.takeIf { peer.watching }
            sender.setTrack(track, false)
            if (track != null) encoding(sender)
        }
        videos.getOrNull(1)?.sender?.setTrack(camera?.track, false)
        audios.getOrNull(1)?.sender?.setTrack(micTrack?.takeIf { it.enabled() }, false)
        (audios.getOrNull(0)?.receiver?.track() as? AudioTrack)?.setEnabled(peer.id in watched)
        (audios.getOrNull(1)?.receiver?.track() as? AudioTrack)?.setEnabled(!deafened)
    }

    // Bitrate from screenBitrate (below). Frame rate first (the site's 'motion'): a
    // screencast source would rather drop frames to keep the resolution, which read as stutter.
    private fun encoding(sender: RtpSender) {
        val (width, height) = screen?.projection?.format ?: return
        val fps = quality.fps
        val bitrate = screenBitrate(width, height, fps)
        runCatching {
            val params = sender.parameters
            val first = params.encodings.firstOrNull() ?: return
            if (first.maxBitrateBps == bitrate && first.maxFramerate == fps &&
                params.degradationPreference == RtpParameters.DegradationPreference.MAINTAIN_FRAMERATE) return
            first.maxBitrateBps = bitrate
            first.maxFramerate = fps
            params.degradationPreference = RtpParameters.DegradationPreference.MAINTAIN_FRAMERATE
            sender.setParameters(params)
        }
    }

    fun watch(ids: Set<String>) {
        watched = ids
        peers.values.forEach { attach(it); announce(it) }
    }

    fun deafen(on: Boolean) {
        deafened = on
        peers.values.forEach { attach(it); announce(it) }
    }

    fun microphone(on: Boolean) {
        if (on && micTrack == null) {
            micSource = factory.createAudioSource(MediaConstraints())
            micTrack = factory.createAudioTrack("mic-$myId", micSource)
        }
        micTrack?.setEnabled(on)
        // Muted, the phone's microphone is closed (WebRTC sends silence), not just left unsent.
        audio.setAudioRecordEnabled(on)
        peers.values.forEach { attach(it); announce(it) }
    }

    fun publishScreen(sharedCapture: NativeScreenCapture) {
        if (screen != null) return
        sharedCapture.resize(quality)
        val (width, height) = sharedCapture.format
        val share = ScreenShare(capture(sharedCapture.videoCapturer(), width, height, quality.fps),
            sharedCapture, MeshScreenResolution(quality.resolution, minOf(width, height)))
        screen = share
        screenQualityJob = scope.launch { adaptScreenResolution(share) }
        peers.values.forEach { attach(it); announce(it) }
        changed()
    }

    private suspend fun adaptScreenResolution(share: ScreenShare) {
        while (screen === share) {
            delay(2_000)
            val controller = share.resolution
            val viewers = peers.values.filter { it.watching && it.pc.connectionState() == PeerConnection.PeerConnectionState.CONNECTED }
            val reports = coroutineScope { viewers.map { peer -> async { peer to screenPressure(peer) } }.awaitAll() }
            if (screen !== share || share.resolution !== controller) continue
            val signals = reports.filter { (peer, _) -> peers[peer.id] === peer && peer.watching }.map { it.second }
            val next = controller.observe(signals) { resolution ->
                runCatching { share.projection.resize(quality.copy(resolution = resolution)) }
                    .onFailure { Log.w("MeshScreenResolution", "Falha ao ajustar a resolução", it) }
                    .isSuccess
            }
            if (next != null) {
                peers.values.forEach(::attach)
                Log.i("MeshScreenResolution", "Resolução adaptativa: ${share.projection.format}")
            }
        }
    }

    private suspend fun screenPressure(peer: Link): MeshScreenResolution.Signal {
        val sender = peer.transceivers.firstOrNull { it.mediaType == MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO }?.sender
            ?: return MeshScreenResolution.Signal.UNKNOWN
        val report = withTimeoutOrNull(1_000) {
            suspendCancellableCoroutine<Map<String, RTCStats>> { continuation ->
                try {
                    peer.pc.getStats(sender) { continuation.resume(it.statsMap) }
                } catch (_: IllegalStateException) {
                    continuation.resume(emptyMap())
                }
            }
        } ?: return MeshScreenResolution.Signal.UNKNOWN
        val outbound = report.values.filter { it.type == "outbound-rtp" }.maxByOrNull { (it.members["bytesSent"] as? Number)?.toLong() ?: 0 }
            ?: return MeshScreenResolution.Signal.UNKNOWN
        val frames = (outbound.members["framesEncoded"] as? Number)?.toLong() ?: return MeshScreenResolution.Signal.UNKNOWN
        val previous = peer.screenFrames
        peer.screenFrames = outbound.id to frames
        if (previous == null || previous.first != outbound.id || frames <= previous.second) return MeshScreenResolution.Signal.UNKNOWN
        val remote = report[outbound.members["remoteId"] as? String]
        val transport = report[outbound.members["transportId"] as? String]
        val pair = report[transport?.members?.get("selectedCandidatePairId") as? String]
        val rtt = (remote?.members?.get("roundTripTime") as? Number) ?: (pair?.members?.get("currentRoundTripTime") as? Number)
        return MeshScreenResolution.signal(outbound.members["qualityLimitationReason"] as? String, rtt?.toDouble())
    }

    fun stopScreen() {
        val old = screen ?: return
        screen = null
        screenQualityJob?.cancel()
        screenQualityJob = null
        peers.values.forEach { attach(it); announce(it) }
        old.capture.close()
    }

    fun quality(value: Quality) {
        val previous = quality
        quality = value
        val share = screen ?: return
        if (value.resolution != previous.resolution) {
            share.projection.resize(value)
            val (width, height) = share.projection.format
            share.resolution = MeshScreenResolution(value.resolution, minOf(width, height))
        }
        peers.values.forEach(::attach)
    }

    fun camera(on: Boolean) {
        if (on == (camera != null)) return
        if (on) {
            val cameras = Camera2Enumerator(context)
            val device = cameras.deviceNames.firstOrNull(cameras::isFrontFacing) ?: cameras.deviceNames.firstOrNull()
            val capturer = device?.let { cameras.createCapturer(it, null) } ?: error("Câmera indisponível.")
            camera = capture(capturer, 640, 480, 30)
            cameraIsFront = cameras.isFrontFacing(device)
        } else {
            val old = camera
            camera = null
            cameraSwitching = false
            peers.values.forEach(::attach)
            old?.close()
        }
        peers.values.forEach { attach(it); announce(it) }
    }

    fun switchCamera(onError: () -> Unit) {
        val capture = camera ?: return
        val capturer = capture.capturer as? CameraVideoCapturer ?: return
        if (cameraSwitching) return
        val cameras = Camera2Enumerator(context)
        val target = cameras.deviceNames.firstOrNull {
            if (cameraIsFront) cameras.isBackFacing(it) else cameras.isFrontFacing(it)
        } ?: return
        cameraSwitching = true
        capturer.switchCamera(object : CameraVideoCapturer.CameraSwitchHandler {
            override fun onCameraSwitchDone(isFrontCamera: Boolean) {
                scope.launch {
                    if (camera !== capture) return@launch
                    cameraSwitching = false
                    cameraIsFront = isFrontCamera
                    changed()
                }
            }

            override fun onCameraSwitchError(errorDescription: String?) {
                scope.launch {
                    if (camera !== capture) return@launch
                    cameraSwitching = false
                    onError()
                }
            }
        }, target)
    }

    private fun capture(capturer: VideoCapturer, width: Int, height: Int, fps: Int): Capture {
        // Not a "screencast" source: that mode trades frames for sharpness, and a phone screen
        // (games, video) reads better smooth. The sender keeps the frame rate (encoding).
        val source = factory.createVideoSource(false)
        val helper = checkNotNull(SurfaceTextureHelper.create("kScreen capture", egl.eglBaseContext))
        var track: VideoTrack? = null
        try {
            capturer.initialize(helper, context, source.capturerObserver)
            track = factory.createVideoTrack(UUID.randomUUID().toString(), source)
            capturer.startCapture(width, height, fps)
            return Capture(capturer, source, helper, track)
        } catch (error: Exception) {
            capturer.dispose()
            track?.dispose()
            source.dispose()
            helper.dispose()
            throw error
        }
    }

    private fun remove(id: String) {
        val link = peers.remove(id) ?: return
        link.control.unregisterObserver()
        link.control.dispose()
        files.detach(id)
        link.file.unregisterObserver()
        link.file.dispose()
        link.pc.dispose()
        changed()
    }

    fun close() {
        if (closed) return
        closed = true
        peers.keys.toList().forEach(::remove)
        pendingIce.clear()
        stopScreen()
        camera(false)
        micTrack?.dispose()
        micSource?.dispose()
        factory.dispose()
        audio.release()
        egl.release()
    }

    private data class Link(val id: String, val connectionId: String, val pc: PeerConnection,
        val control: DataChannel, val file: DataChannel, var watching: Boolean = false,
        var transceivers: List<RtpTransceiver> = emptyList(), var screenAudio: Boolean = false,
        var screenFrames: Pair<String, Long>? = null)

    private data class ScreenShare(val capture: Capture, val projection: NativeScreenCapture,
        var resolution: MeshScreenResolution)

    private data class Capture(val capturer: VideoCapturer, val source: VideoSource,
        val helper: SurfaceTextureHelper, val track: VideoTrack) {
        fun close() {
            runCatching { capturer.stopCapture() }
            capturer.dispose()
            track.dispose()
            source.dispose()
            helper.dispose()
        }
    }
}

/**
 * The site's streamBitrate: ~0.12 bit per pixel per frame, 3 to 30 Mbps (P2P and SFU). Without a
 * ceiling WebRTC kept a phone screen near 2.5 Mbps.
 */
internal fun screenBitrate(width: Int, height: Int, fps: Int): Int =
    (width.toLong() * height * maxOf(fps, 40) * 0.12).toLong().coerceIn(3_000_000, 30_000_000).toInt()

internal fun randomId(length: Int) = UUID.randomUUID().toString().replace("-", "").take(length)

internal abstract class ConnectionObserver : PeerConnection.Observer {
    override fun onSignalingChange(state: PeerConnection.SignalingState) = Unit
    override fun onIceConnectionChange(state: PeerConnection.IceConnectionState) = Unit
    override fun onIceConnectionReceivingChange(receiving: Boolean) = Unit
    override fun onIceGatheringChange(state: PeerConnection.IceGatheringState) = Unit
    override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>) = Unit
    override fun onAddStream(stream: MediaStream) = Unit
    override fun onRemoveStream(stream: MediaStream) = Unit
    override fun onDataChannel(channel: DataChannel) = Unit
    override fun onRenegotiationNeeded() = Unit
    override fun onAddTrack(receiver: RtpReceiver, streams: Array<out MediaStream>) = Unit
}

internal suspend fun PeerConnection.description(offer: Boolean): SessionDescription = suspendCancellableCoroutine { continuation ->
    val observer = object : SdpObserver {
        override fun onCreateSuccess(sdp: SessionDescription) { continuation.resume(sdp) }
        override fun onCreateFailure(error: String) { continuation.resumeWithException(IllegalStateException(error)) }
        override fun onSetSuccess() = Unit
        override fun onSetFailure(error: String) = Unit
    }
    if (offer) createOffer(observer, MediaConstraints()) else createAnswer(observer, MediaConstraints())
}

internal suspend fun PeerConnection.setDescription(sdp: SessionDescription, local: Boolean): Unit =
    suspendCancellableCoroutine { continuation ->
        val observer = object : SdpObserver {
            override fun onCreateSuccess(sdp: SessionDescription) = Unit
            override fun onCreateFailure(error: String) = Unit
            override fun onSetSuccess() { continuation.resume(Unit) }
            override fun onSetFailure(error: String) { continuation.resumeWithException(IllegalStateException(error)) }
        }
        if (local) setLocalDescription(observer, sdp) else setRemoteDescription(observer, sdp)
    }

/**
 * Media audio, not a phone call: WebRTC's default plays voices as USAGE_VOICE_COMMUNICATION and
 * records from VOICE_COMMUNICATION, which puts the phone in call mode (call volume, mono, worse
 * Bluetooth). The site's audio is music and game sound too. Echo is removed in software (WebRTC's
 * own canceller), which is what runs when the hardware one is off.
 *
 * The microphone starts closed: WebRTC opens it as soon as a call can send audio, even with no
 * microphone track, so a muted person had the phone's "microphone in use" mark the whole call.
 * [JavaAudioDeviceModule.setAudioRecordEnabled] opens and closes it with the mute button.
 */
internal fun mediaAudioModule(context: android.content.Context): JavaAudioDeviceModule =
    JavaAudioDeviceModule.builder(context)
        .setAudioSource(android.media.MediaRecorder.AudioSource.MIC)
        .setAudioAttributes(android.media.AudioAttributes.Builder()
            .setUsage(android.media.AudioAttributes.USAGE_MEDIA)
            .setContentType(android.media.AudioAttributes.CONTENT_TYPE_MUSIC).build())
        .setUseHardwareAcousticEchoCanceler(false)
        .setUseHardwareNoiseSuppressor(false)
        .setUseStereoOutput(true)
        .createAudioDeviceModule()
        .also { it.setAudioRecordEnabled(false) }
