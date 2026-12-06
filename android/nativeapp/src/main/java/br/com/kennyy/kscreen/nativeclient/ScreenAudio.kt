package br.com.kennyy.kscreen.nativeclient

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioPlaybackCaptureConfiguration
import android.media.AudioRecord
import android.media.projection.MediaProjection
import android.os.Process
import android.util.Log
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import livekit.org.webrtc.AudioSource
import livekit.org.webrtc.AudioTrack
import livekit.org.webrtc.IceCandidate
import livekit.org.webrtc.MediaConstraints
import livekit.org.webrtc.PeerConnection
import livekit.org.webrtc.PeerConnectionFactory
import livekit.org.webrtc.RtpTransceiver
import livekit.org.webrtc.SessionDescription
import livekit.org.webrtc.audio.JavaAudioDeviceModule
import org.json.JSONObject
import java.nio.ByteBuffer

/**
 * The sound of the phone's screen share, for the people watching it (lane "sa" on the site).
 *
 * WebRTC records from one audio input per factory, and the call's factory records the
 * microphone: every audio track it makes carries the same sound. So the screen sound comes from
 * a second factory whose audio module never opens the microphone and is fed, through its buffer
 * callback, by Android's playback capture (the sound other apps play, taken with the same screen
 * capture consent). It goes to each viewer on its own connection, which the site plays as the
 * stream's sound (stream volume, only while watching), like a PC's shared audio.
 *
 * Only to people who said they take it (caps `screenAudio` on the control channel, `sa` in the
 * poll state): older pages never get an offer they don't know. A direct connection (STUN only,
 * no TURN): in SFU rooms too, where it is a link just for the sound.
 */
internal class ScreenAudio(
    context: Context,
    private val scope: CoroutineScope,
    /** (to, type, payload) through the room's signaling. */
    private val send: (String, String, JSONObject) -> Unit
) {
    private val capture = PlaybackCapture()
    private val module = JavaAudioDeviceModule.builder(context)
        .setUseStereoInput(true)
        .setUseHardwareAcousticEchoCanceler(false)
        .setUseHardwareNoiseSuppressor(false)
        .setAudioBufferCallback(capture)
        .createAudioDeviceModule()
        // Never the microphone: the buffer callback fills every buffer from the playback capture.
        .also { it.setAudioRecordEnabled(false) }
    private val factory: PeerConnectionFactory = PeerConnectionFactory.builder()
        .setAudioDeviceModule(module)
        .createPeerConnectionFactory()
    // Music and game sound, not a voice: no echo canceller, noise filter or gain control.
    private val source: AudioSource = factory.createAudioSource(MediaConstraints().apply {
        listOf("googEchoCancellation", "googAutoGainControl", "googNoiseSuppression", "googHighpassFilter")
            .forEach { mandatory.add(MediaConstraints.KeyValuePair(it, "false")) }
    })
    private val track: AudioTrack = factory.createAudioTrack("screen-audio", source)
    private val links = mutableMapOf<String, Link>()
    private val retryAt = mutableMapOf<String, Long>()
    private var viewers = emptySet<String>()
    private var sharing = false
    private var closed = false

    private val config = PeerConnection.RTCConfiguration(listOf(
        PeerConnection.IceServer.builder(listOf("stun:stun.l.google.com:19302", "stun:stun.cloudflare.com:3478")).createIceServer()
    )).apply {
        sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
        bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE
        continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY
    }

    /** Starts sending the sound of [projection] (the screen capture's own: a consent is single-use). */
    fun start(projection: MediaProjection) {
        if (closed) return
        capture.start(projection)
        sharing = true
        sync()
    }

    fun stop() {
        sharing = false
        capture.stop()
        sync()
    }

    /** Who watches the screen now and takes the sound. */
    fun viewers(ids: Set<String>) {
        if (ids == viewers) return
        viewers = ids
        sync()
    }

    private fun sync() {
        val wanted = if (sharing && !closed) viewers else emptySet()
        (links.keys - wanted).forEach { close(it, bye = true) }
        val now = System.currentTimeMillis()
        for (id in wanted - links.keys) {
            if ((retryAt[id] ?: 0) > now) continue
            scope.launch { runCatching { open(id) }.onFailure { Log.w(TAG, "Som da tela para $id: $it"); close(id, bye = true) } }
        }
    }

    private suspend fun open(id: String) {
        if (id in links) return
        val conn = "sa_" + randomId(8)
        val observer = object : ConnectionObserver() {
            override fun onIceCandidate(candidate: IceCandidate) {
                scope.launch { links[id]?.takeIf { it.conn == conn }?.let { candidate(it, candidate) } }
            }
            override fun onConnectionChange(state: PeerConnection.PeerConnectionState) {
                if (state != PeerConnection.PeerConnectionState.FAILED) return
                scope.launch {
                    if (links[id]?.conn != conn) return@launch
                    // No direct route to them (it would need the SFU or TURN): try again later.
                    Log.w(TAG, "Sem conexão direta para o som da tela de $id")
                    close(id, bye = true)
                    retryAt[id] = System.currentTimeMillis() + RETRY_MS
                    delay(RETRY_MS + 100)
                    sync()
                }
            }
        }
        val pc = checkNotNull(factory.createPeerConnection(config, observer))
        val link = Link(id, conn, pc)
        links[id] = link
        pc.addTransceiver(track, RtpTransceiver.RtpTransceiverInit(RtpTransceiver.RtpTransceiverDirection.SEND_ONLY, listOf("screen-audio")))
        val offer = pc.description(true)
        pc.setDescription(offer, true)
        if (links[id] !== link) return
        send(id, "offer", json("connId" to conn, "lane" to LANE,
            "description" to json("type" to "offer", "sdp" to offer.description)))
        link.offered = true
        link.outgoing.forEach { candidate(link, it) }
        link.outgoing.clear()
    }

    private fun candidate(link: Link, candidate: IceCandidate) {
        if (!link.offered) {
            link.outgoing.add(candidate)
            return
        }
        send(link.id, "candidate", json("connId" to link.conn, "lane" to LANE,
            "candidate" to json("candidate" to candidate.sdp, "sdpMid" to candidate.sdpMid, "sdpMLineIndex" to candidate.sdpMLineIndex)))
    }

    /** A signal with lane "sa" (the site answers; it never offers). */
    suspend fun signal(message: JSONObject) {
        val from = message.text("fromPeerId")
        val payload = message.optJSONObject("payload") ?: return
        val link = links[from]?.takeIf { it.conn == payload.text("connId") }
        if (link == null) {
            Log.d(TAG, "Sinal ${message.text("type")} de $from para outra conexão (${payload.text("connId")})")
            return
        }
        when (message.text("type")) {
            "answer" -> {
                if (link.pc.signalingState() != PeerConnection.SignalingState.HAVE_LOCAL_OFFER) return
                val sdp = payload.optJSONObject("description")?.optString("sdp").orEmpty()
                if (sdp.isBlank()) return
                try {
                    link.pc.setDescription(SessionDescription(SessionDescription.Type.ANSWER, stereo(sdp)), false)
                } catch (error: Exception) {
                    Log.w(TAG, "Resposta de $from recusada: $error")
                    throw error
                }
                link.incoming.forEach(link.pc::addIceCandidate)
                link.incoming.clear()
            }
            "candidate" -> {
                val candidate = payload.optJSONObject("candidate") ?: return
                val ice = IceCandidate(candidate.text("sdpMid"), candidate.optInt("sdpMLineIndex"), candidate.text("candidate"))
                if (link.pc.remoteDescription != null) link.pc.addIceCandidate(ice)
                else if (link.incoming.size < 50) link.incoming.add(ice)
            }
            "bye" -> close(from, bye = false)
        }
    }

    // The browser answers Opus as mono; it plays stereo when its answer says so, and the sender
    // reads the bitrate ceiling from there too (music, not a voice: 128 kbps).
    private fun stereo(sdp: String): String {
        val opus = Regex("a=rtpmap:(\\d+) opus/48000", RegexOption.IGNORE_CASE).find(sdp)?.groupValues?.get(1) ?: return sdp
        return sdp.split("\r\n").joinToString("\r\n") { line ->
            if (!line.startsWith("a=fmtp:$opus ")) line else {
                val params = line.substringAfter(' ').split(';').map(String::trim)
                    .filter { it.isNotEmpty() && !it.startsWith("stereo=") && !it.startsWith("sprop-stereo=") && !it.startsWith("maxaveragebitrate=") }
                "a=fmtp:$opus " + (params + listOf("stereo=1", "sprop-stereo=1", "maxaveragebitrate=128000")).joinToString(";")
            }
        }
    }

    private fun close(id: String, bye: Boolean) {
        val link = links.remove(id) ?: return
        if (bye && link.offered) send(id, "bye", json("connId" to link.conn, "lane" to LANE))
        link.pc.dispose()
    }

    fun close() {
        if (closed) return
        closed = true
        sharing = false
        capture.stop()
        links.keys.toList().forEach { close(it, bye = true) }
        track.dispose()
        source.dispose()
        factory.dispose()
        module.release()
    }

    private class Link(val id: String, val conn: String, val pc: PeerConnection) {
        var offered = false
        val outgoing = mutableListOf<IceCandidate>()
        val incoming = mutableListOf<IceCandidate>()
    }

    /**
     * Fills WebRTC's recording buffers from Android's playback capture. WebRTC calls this on its
     * audio thread for every 10 ms buffer and, with the microphone off, doesn't wait between
     * calls: the blocking read paces it in real time. Without a capture it waits 10 ms and
     * leaves the buffer silent.
     */
    private class PlaybackCapture : JavaAudioDeviceModule.AudioBufferCallback {
        @Volatile private var projection: MediaProjection? = null
        // The audio thread reads under it; stop() takes it to close the capture (at most one 10 ms
        // read later), also when WebRTC's thread is already gone and won't come back to close it.
        private val lock = Any()
        private var record: AudioRecord? = null
        private var recordFor: Any? = null
        private var refusedFor: Any? = null

        fun start(value: MediaProjection) { projection = value }

        fun stop() {
            projection = null
            synchronized(lock) {
                release()
                recordFor = null
            }
        }

        override fun onBuffer(buffer: ByteBuffer, audioFormat: Int, channelCount: Int, sampleRate: Int,
            bytesRead: Int, captureTimeNs: Long): Long {
            val silent = synchronized(lock) { fill(buffer, audioFormat, channelCount, sampleRate) }
            if (silent) Thread.sleep(10)
            return captureTimeNs
        }

        /** False when the buffer came from the capture (the read waited for it). */
        private fun fill(buffer: ByteBuffer, audioFormat: Int, channelCount: Int, sampleRate: Int): Boolean {
            val wanted = projection
            val key = Triple(wanted, sampleRate, channelCount)
            if (recordFor != key) {
                release()
                if (wanted != null && refusedFor != key) {
                    record = open(wanted, audioFormat, channelCount, sampleRate, buffer.capacity())
                    if (record == null) refusedFor = key
                }
                recordFor = key
            }
            val current = record ?: return true
            val size = buffer.capacity()
            val read = current.read(buffer, size, AudioRecord.READ_BLOCKING)
            if (read < 0) {
                Log.w(TAG, "Captura do som parou ($read)")
                release()
                refusedFor = key
                return true
            }
            for (i in read until size) buffer.put(i, 0.toByte())
            return false
        }

        private fun open(projection: MediaProjection, encoding: Int, channels: Int, rate: Int, chunk: Int): AudioRecord? = try {
            val capture = AudioPlaybackCaptureConfiguration.Builder(projection)
                .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
                .addMatchingUsage(AudioAttributes.USAGE_GAME)
                .addMatchingUsage(AudioAttributes.USAGE_UNKNOWN)
                // Not our own sound: the call's voices play as media too, and would go back to them.
                .excludeUid(Process.myUid())
                .build()
            val mask = if (channels == 2) AudioFormat.CHANNEL_IN_STEREO else AudioFormat.CHANNEL_IN_MONO
            val format = AudioFormat.Builder().setEncoding(encoding).setSampleRate(rate).setChannelMask(mask).build()
            val minimum = AudioRecord.getMinBufferSize(rate, mask, encoding).coerceAtLeast(chunk)
            AudioRecord.Builder().setAudioFormat(format).setBufferSizeInBytes(minimum * 2)
                .setAudioPlaybackCaptureConfig(capture).build()
                .also { check(it.state == AudioRecord.STATE_INITIALIZED) { it.release(); "AudioRecord não iniciou" } }
                .also { it.startRecording() }
                .also { Log.i(TAG, "Capturando o som da tela: $rate Hz, $channels canais") }
        } catch (error: Exception) {
            // No microphone permission (Android asks it for this capture too), or capture refused.
            Log.w(TAG, "Sem captura do som da tela: $error")
            null
        }

        private fun release() {
            record?.let { runCatching { it.stop() }; it.release() }
            record = null
        }
    }

    companion object {
        private const val TAG = "ScreenAudio"
        const val LANE = "sa"
        private const val RETRY_MS = 15_000L
    }
}
