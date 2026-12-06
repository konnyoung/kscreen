package br.com.kennyy.kscreen.nativeclient

import android.content.ContentValues
import android.content.Context
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaFormat
import android.media.MediaMuxer
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import livekit.org.webrtc.VideoFrame
import livekit.org.webrtc.VideoSink
import livekit.org.webrtc.VideoTrack
import java.nio.ByteBuffer
import java.text.SimpleDateFormat
import java.util.ArrayDeque
import java.util.Date
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.roundToInt

internal class NativeReplay(
    private val context: Context,
    val track: VideoTrack,
    @Volatile var seconds: Int,
    private val ready: (Boolean) -> Unit,
    private val notify: (String) -> Unit
) : VideoSink {
    private val worker = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())
    private val pending = AtomicBoolean()
    private val samples = ArrayDeque<Sample>()
    private var encoder: MediaCodec? = null
    private var format: MediaFormat? = null
    private var width = 0
    private var height = 0
    private var bytes = 0
    private var lastFrame = Long.MIN_VALUE / 2
    private var available = false
    @Volatile private var closed = false
    @Volatile private var failed = false

    init { track.addSink(this) }

    override fun onFrame(frame: VideoFrame) {
        if (closed || failed || !pending.compareAndSet(false, true)) return
        frame.retain()
        try {
            worker.execute {
                try {
                    if (!closed) encode(frame)
                } catch (e: Exception) {
                    failed = true
                    closeEncoder()
                    post { notify("O Instant Replay não conseguiu iniciar o gravador.") }
                } finally {
                    frame.release()
                    pending.set(false)
                }
            }
        } catch (_: java.util.concurrent.RejectedExecutionException) {
            frame.release()
            pending.set(false)
        }
    }

    private fun encode(frame: VideoFrame) {
        val now = frame.timestampNs / 1000
        if (now - lastFrame in 0..60_000) return
        lastFrame = now
        val scale = (720f / maxOf(frame.rotatedWidth, frame.rotatedHeight)).coerceAtMost(1f)
        val w = ((frame.buffer.width * scale).roundToInt() and -2).coerceAtLeast(2)
        val h = ((frame.buffer.height * scale).roundToInt() and -2).coerceAtLeast(2)
        if (width != w || height != h || encoder == null) startEncoder(w, h)
        val codec = checkNotNull(encoder)
        drain(codec)
        val index = codec.dequeueInputBuffer(0)
        if (index < 0) return
        val scaled = frame.buffer.cropAndScale(0, 0, frame.buffer.width, frame.buffer.height, w, h)
        val planar = scaled.toI420()
        try {
            requireNotNull(planar)
            val image = checkNotNull(codec.getInputImage(index))
            try {
                copyPlane(planar.dataY, planar.strideY, image.planes[0], w, h)
                copyPlane(planar.dataU, planar.strideU, image.planes[1], w / 2, h / 2)
                copyPlane(planar.dataV, planar.strideV, image.planes[2], w / 2, h / 2)
            } finally {
                image.close()
            }
            rotation = frame.rotation
            codec.queueInputBuffer(index, 0, w * h * 3 / 2, now, 0)
        } finally {
            planar?.release()
            scaled.release()
        }
        drain(codec)
    }

    private var rotation = 0

    private fun copyPlane(source: ByteBuffer, stride: Int, target: android.media.Image.Plane, width: Int, height: Int) {
        val dst = target.buffer.duplicate()
        val src = source.duplicate()
        if (target.pixelStride == 1) {
            val row = ByteArray(width)
            for (line in 0 until height) {
                src.position(line * stride)
                src.get(row)
                dst.position(line * target.rowStride)
                dst.put(row)
            }
        } else {
            for (line in 0 until height) {
                for (column in 0 until width) {
                    dst.put(line * target.rowStride + column * target.pixelStride, src.get(line * stride + column))
                }
            }
        }
    }

    private fun startEncoder(w: Int, h: Int) {
        closeEncoder()
        width = w
        height = h
        val video = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, w, h)
        video.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatYUV420Flexible)
        video.setInteger(MediaFormat.KEY_BIT_RATE, 2_500_000)
        video.setInteger(MediaFormat.KEY_FRAME_RATE, 15)
        video.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1)
        video.setInteger(MediaFormat.KEY_MAX_B_FRAMES, 0)
        val codec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC)
        encoder = codec
        codec.configure(video, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
        codec.start()
    }

    private fun drain(codec: MediaCodec) {
        val info = MediaCodec.BufferInfo()
        while (true) {
            when (val index = codec.dequeueOutputBuffer(info, 0)) {
                MediaCodec.INFO_TRY_AGAIN_LATER -> return
                MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> format = codec.outputFormat
                else -> {
                    if (index < 0) return
                    try {
                        val key = info.flags and MediaCodec.BUFFER_FLAG_KEY_FRAME != 0
                        val data = codec.getOutputBuffer(index)
                        if (info.size > 0 && data != null && info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG == 0 &&
                            (key || samples.isNotEmpty())) {
                            val encoded = ByteArray(info.size)
                            data.get(encoded)
                            samples.addLast(Sample(info.presentationTimeUs, info.flags, encoded))
                            bytes += encoded.size
                            trim(info.presentationTimeUs - seconds * 1_000_000L)
                            availability(samples.size >= 2 && format != null)
                        }
                    } finally {
                        codec.releaseOutputBuffer(index, false)
                    }
                }
            }
        }
    }

    private fun trim(from: Long) {
        while (samples.size > 1) {
            val nextKey = samples.asSequence().drop(1).firstOrNull { it.key } ?: break
            if (nextKey.time > from && bytes <= 44 * 1024 * 1024) break
            while (samples.first !== nextKey) bytes -= samples.removeFirst().data.size
        }
    }

    fun save() {
        if (closed) return
        worker.execute {
            try {
                val good = format
                require(good != null && samples.size >= 2)
                saveMp4(good, samples.toList(), rotation)
            } catch (_: Exception) {
                post { notify("Não foi possível salvar o clipe.") }
            }
        }
    }

    private fun saveMp4(format: MediaFormat, clip: List<Sample>, rotation: Int) {
        val resolver = context.contentResolver
        val timestamp = SimpleDateFormat("yyyy-MM-dd_HH-mm-ss-SSS", Locale.ROOT).format(Date())
        val name = "kScreen_$timestamp.mp4"
        val meta = ContentValues().apply {
            put(MediaStore.Video.Media.DISPLAY_NAME, name)
            put(MediaStore.Video.Media.MIME_TYPE, "video/mp4")
            put(MediaStore.Video.Media.RELATIVE_PATH, Environment.DIRECTORY_MOVIES + "/kScreen/")
            put(MediaStore.Video.Media.IS_PENDING, 1)
        }
        val uri = checkNotNull(resolver.insert(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, meta))
        try {
            checkNotNull(resolver.openFileDescriptor(uri, "rw")).use { file ->
                val muxer = MediaMuxer(file.fileDescriptor, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
                try {
                    muxer.setOrientationHint(rotation)
                    val index = muxer.addTrack(format)
                    muxer.start()
                    val offset = clip.first().time
                    for (sample in clip) {
                        val info = MediaCodec.BufferInfo().apply { set(0, sample.data.size, sample.time - offset, sample.flags) }
                        muxer.writeSampleData(index, ByteBuffer.wrap(sample.data), info)
                    }
                    muxer.stop()
                } finally {
                    muxer.release()
                }
            }
            check(resolver.update(uri, ContentValues().apply { put(MediaStore.Video.Media.IS_PENDING, 0) }, null, null) == 1)
            post { notify("Clipe salvo em Filmes/kScreen.") }
        } catch (e: Exception) {
            resolver.delete(uri, null, null)
            throw e
        }
    }

    private fun availability(value: Boolean) {
        if (available == value) return
        available = value
        post { ready(value) }
    }

    private fun post(run: () -> Unit) { main.post { if (!closed) run() } }

    private fun closeEncoder() {
        encoder?.let { runCatching { it.stop() }; it.release() }
        encoder = null
        format = null
        samples.clear()
        bytes = 0
        availability(false)
    }

    fun close() {
        if (closed) return
        closed = true
        runCatching { track.removeSink(this) }
        worker.execute { closeEncoder() }
        worker.shutdown()
    }

    private data class Sample(val time: Long, val flags: Int, val data: ByteArray) {
        val key get() = flags and MediaCodec.BUFFER_FLAG_KEY_FRAME != 0
    }
}
