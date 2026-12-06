package br.com.kennyy.kscreen.nativeclient

import android.util.Log
import livekit.org.webrtc.RTCStats
import java.util.Locale
import java.util.concurrent.atomic.AtomicLong

/** Logs interval stats from the sender and the SFU's RTCP receiver reports in debug builds. */
internal class SfuSendDiagnostics {
    private var previous: RTCStats? = null
    private val capturedFrames = AtomicLong()
    private val encoderInputFrames = AtomicLong()
    private var previousCaptured = 0L
    private var previousEncoderInput = 0L

    fun captureFrame(forwarded: Boolean) {
        capturedFrames.incrementAndGet()
        if (forwarded) encoderInputFrames.incrementAndGet()
    }

    fun observe(outbound: RTCStats?, remoteInbound: RTCStats?, cap: Int) {
        val old = previous
        previous = outbound
        val captured = capturedFrames.get()
        val encoderInput = encoderInputFrames.get()
        val capturedDelta = captured - previousCaptured
        val encoderInputDelta = encoderInput - previousEncoderInput
        previousCaptured = captured
        previousEncoderInput = encoderInput
        if (old == null || outbound == null || old.id != outbound.id) return
        val seconds = (outbound.timestampUs - old.timestampUs) / 1_000_000
        if (seconds <= 0) return

        val encoded = outbound.delta(old, "framesEncoded")
        val sent = outbound.delta(old, "framesSent")
        val bitrateMbps = outbound.delta(old, "bytesSent")?.let { it * 8 / seconds / 1_000_000 }
        val qp = outbound.delta(old, "qpSum")?.let { total -> encoded?.takeIf { it > 0 }?.let { total / it } }
        val encodeMs = outbound.delta(old, "totalEncodeTime")?.let { total ->
            encoded?.takeIf { it > 0 }?.let { total * 1000 / it }
        }
        val lossPercent = (remoteInbound?.members?.get("fractionLost") as? Number)?.toDouble()?.times(100)
        val rttMs = (remoteInbound?.members?.get("roundTripTime") as? Number)?.toDouble()?.times(1000)
        val width = outbound.members["frameWidth"] ?: "?"
        val height = outbound.members["frameHeight"] ?: "?"
        val reason = outbound.members["qualityLimitationReason"] ?: "?"
        Log.i("SfuSendStats", "${width}x$height cap=$cap captureFps=${format(capturedDelta / seconds)} " +
            "encoderInputFps=${format(encoderInputDelta / seconds)} encodedFps=${format(encoded?.div(seconds))} " +
            "sentFps=${format(sent?.div(seconds))} mbps=${format(bitrateMbps)} qp=${format(qp)} " +
            "encodeMs=${format(encodeMs)} limit=$reason sfuLossPct=${format(lossPercent)} sfuRttMs=${format(rttMs)} " +
            "nack=${outbound.delta(old, "nackCount")?.toLong() ?: "?"} pli=${outbound.delta(old, "pliCount")?.toLong() ?: "?"}")
    }

    private fun RTCStats.delta(previous: RTCStats, key: String): Double? {
        val before = (previous.members[key] as? Number)?.toDouble() ?: return null
        val after = (members[key] as? Number)?.toDouble() ?: return null
        return (after - before).takeIf { it >= 0 }
    }

    private fun format(value: Double?): String =
        value?.let { String.format(Locale.ROOT, "%.1f", it) } ?: "?"
}
