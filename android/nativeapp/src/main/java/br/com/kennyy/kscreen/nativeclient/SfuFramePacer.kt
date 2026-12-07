package br.com.kennyy.kscreen.nativeclient

/**
 * Hands WebRTC the SFU screen at the chosen frame rate with even timestamps.
 *
 * A 90 or 120 Hz phone screen with variable refresh delivers even 60 FPS content on an uneven
 * grid (8 ms, 25 ms, ...). WebRTC's frame rate limit (the encoding's maxFramerate, applied in
 * video_adapter) drops every frame that comes before its slot, with no margin: 43 % of a 60 FPS
 * capture was dropped there ("VAdapt Drop Frame"), and the screen stuttered on the SFU only.
 *
 * Here a token bucket keeps the average at [fps] without dropping frames that are merely early,
 * and each frame is stamped at least one interval after the previous one, so WebRTC sees a
 * regular stream. The burst (one interval plus up to 34 ms) absorbs clusters of frames; a
 * timestamp moves forward by 34 ms at most, about one audio packet's worth of lip sync.
 */
internal class SfuFramePacer(fps: Int) {
    private val interval = 1_000_000_000L / fps.coerceAtLeast(1)
    private val burst = interval + minOf(2 * interval, 34_000_000L)

    // Only called on the projection's frame thread.
    private var credit = burst
    private var lastInput: Long? = null
    private var lastOutput: Long? = null

    /** The timestamp to send the frame with, or null to drop it. */
    fun pace(timestampNs: Long): Long? {
        val previous = lastInput
        lastInput = timestampNs
        if (previous == null || timestampNs < previous) {
            // First frame or a new capture clock.
            credit = burst
            lastOutput = null
        } else {
            credit = minOf(burst, credit + (timestampNs - previous))
        }
        if (credit < interval) return null
        credit -= interval
        val output = lastOutput?.let { maxOf(timestampNs, it + interval) } ?: timestampNs
        lastOutput = output
        return output
    }
}
