package br.com.kennyy.kscreen.nativeclient

import android.content.Context
import android.content.Intent
import android.hardware.display.DisplayManager
import android.media.projection.MediaProjection
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.DisplayMetrics
import android.util.Log
import android.view.Display
import android.view.WindowManager
import livekit.org.webrtc.CapturerObserver
import livekit.org.webrtc.EglBase
import livekit.org.webrtc.ScreenCapturerAndroid
import livekit.org.webrtc.SurfaceTextureHelper
import livekit.org.webrtc.VideoCapturer
import livekit.org.webrtc.VideoFrame
import kotlin.math.roundToInt

/** Owns the Android projection independently of the WebRTC tracks that send its frames. */
internal class NativeScreenCapture(
    private val context: Context,
    consent: Intent,
    egl: EglBase.Context,
    onEnded: (NativeScreenCapture) -> Unit,
) {
    private val observers = mutableSetOf<CapturerObserver>()
    private val mainHandler = Handler(Looper.getMainLooper())
    private val displays = context.getSystemService(DisplayManager::class.java)
    private val helper = checkNotNull(SurfaceTextureHelper.create("kScreen projection", egl))
    private val capture = ScreenCapturerAndroid(consent, object : MediaProjection.Callback() {
        override fun onStop() { onEnded(this@NativeScreenCapture) }

        override fun onCapturedContentResize(width: Int, height: Int) {
            // WebRTC delivers this on its capture thread. Serialize resizing and closing on main.
            mainHandler.post { contentResized(width, height) }
        }
    })
    private val displayListener = object : DisplayManager.DisplayListener {
        override fun onDisplayAdded(displayId: Int) = Unit
        override fun onDisplayRemoved(displayId: Int) = Unit
        override fun onDisplayChanged(displayId: Int) {
            if (displayId != Display.DEFAULT_DISPLAY) return
            val display = displays.getDisplay(displayId) ?: return
            val metrics = DisplayMetrics()
            @Suppress("DEPRECATION")
            display.getRealMetrics(metrics)
            contentResized(metrics.widthPixels, metrics.heightPixels)
        }
    }
    private var quality: Quality? = null
    private var contentSize = 0 to 0
    var format: Pair<Int, Int> = 0 to 0
        private set

    val projection: MediaProjection? get() = capture.mediaProjection

    init {
        capture.initialize(helper, context, object : CapturerObserver {
            override fun onCapturerStarted(success: Boolean) = Unit
            override fun onCapturerStopped() = Unit
            override fun onFrameCaptured(frame: VideoFrame) {
                synchronized(observers) { observers.forEach { it.onFrameCaptured(frame) } }
            }
        })
    }

    fun start(quality: Quality) {
        contentSize = displaySize(context)
        val (width, height) = scaledSize(contentSize.first, contentSize.second, quality.resolution)
        capture.startCapture(width, height, quality.fps)
        format = width to height
        this.quality = quality
        if (Build.VERSION.SDK_INT < 34) displays.registerDisplayListener(displayListener, mainHandler)
    }

    fun resize(quality: Quality) {
        if (this.quality == null) return
        val size = scaledSize(contentSize.first, contentSize.second, quality.resolution)
        if (format != size) {
            capture.changeCaptureFormat(size.first, size.second, quality.fps)
            format = size
        }
        this.quality = quality
    }

    private fun contentResized(width: Int, height: Int) {
        val quality = quality ?: return
        if (width <= 0 || height <= 0) return
        contentSize = width to height
        runCatching { resize(quality) }.onFailure { Log.w("NativeScreenCapture", "Could not resize screen capture", it) }
    }

    /**
     * Each transport owns its own video source. Stopping that source only detaches it.
     * [pace] gives each frame's timestamp, or null to drop it (see SfuFramePacer).
     */
    fun videoCapturer(pace: ((Long) -> Long?)? = null): VideoCapturer = object : VideoCapturer {
        private lateinit var observer: CapturerObserver

        override fun initialize(helper: SurfaceTextureHelper, context: Context, observer: CapturerObserver) {
            this.observer = if (pace == null) observer else object : CapturerObserver by observer {
                override fun onFrameCaptured(frame: VideoFrame) {
                    val timestamp = pace(frame.timestampNs) ?: return
                    // Same buffer, new time: WebRTC retains the buffer itself while it uses it,
                    // and the projection releases the original frame after this call.
                    observer.onFrameCaptured(
                        if (timestamp == frame.timestampNs) frame
                        else VideoFrame(frame.buffer, frame.rotation, timestamp))
                }
            }
        }

        override fun startCapture(width: Int, height: Int, framerate: Int) {
            synchronized(observers) {
                if (observers.add(observer)) observer.onCapturerStarted(true)
            }
        }

        override fun stopCapture() {
            synchronized(observers) {
                if (observers.remove(observer)) observer.onCapturerStopped()
            }
        }

        override fun changeCaptureFormat(width: Int, height: Int, framerate: Int) = Unit
        override fun dispose() = stopCapture()
        override fun isScreencast() = true
    }

    fun close() {
        quality = null
        if (Build.VERSION.SDK_INT < 34) displays.unregisterDisplayListener(displayListener)
        mainHandler.removeCallbacksAndMessages(null)
        runCatching { capture.stopCapture() }
        capture.dispose()
        helper.dispose()
    }

    companion object {
        private fun displaySize(context: Context): Pair<Int, Int> {
            val manager = context.getSystemService(WindowManager::class.java)
            return if (Build.VERSION.SDK_INT >= 30) {
                val bounds = manager.maximumWindowMetrics.bounds
                bounds.width() to bounds.height()
            } else {
                val metrics = DisplayMetrics()
                @Suppress("DEPRECATION")
                manager.defaultDisplay.getRealMetrics(metrics)
                metrics.widthPixels to metrics.heightPixels
            }
        }

        internal fun scaledSize(width: Int, height: Int, resolution: Int): Pair<Int, Int> {
            val short = minOf(width, height).coerceAtLeast(2)
            val scale = if (resolution == 0) 1f else (resolution.toFloat() / short).coerceAtMost(1f)
            fun even(value: Int) = ((value * scale).roundToInt() and -2).coerceAtLeast(2)
            return even(width) to even(height)
        }
    }
}
