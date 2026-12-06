package br.com.kennyy.kscreen.nativeclient

/** Adjusts the SFU capture rate without changing its dimensions or restarting the encoder. */
internal class SfuSendFrameRate(private val maximumFps: Int) {
    data class Sample(
        val streamId: String,
        val frames: Long,
        val limitation: String?,
    )

    private val rates = listOf(15, 24, 30, 45).filter { it < maximumFps } + maximumFps

    @Volatile
    var fps = maximumFps
        private set

    private var previous: Sample? = null
    private var pressured = 0
    private var healthy = 0

    fun observe(sample: Sample?): Boolean {
        val old = previous
        previous = sample
        if (sample == null || old == null || sample.streamId != old.streamId || sample.frames - old.frames < 4) {
            pressured = 0
            healthy = 0
            return false
        }

        val before = fps
        // QP can rise on motion while the encoder continues to deliver the requested frame rate.
        when (sample.limitation) {
            "bandwidth", "cpu" -> {
                healthy = 0
                if (++pressured >= 2) {
                    fps = rates[(rates.indexOf(fps) - 1).coerceAtLeast(0)]
                    pressured = 0
                }
            }
            "none" -> {
                pressured = 0
                if (++healthy >= 5) {
                    fps = rates[(rates.indexOf(fps) + 1).coerceAtMost(rates.lastIndex)]
                    healthy = 0
                }
            }
            else -> {
                pressured = 0
                healthy = 0
            }
        }
        return fps != before
    }

    // Only called on the projection's frame thread. The stats loop publishes the rate above.
    private var lastFps = maximumFps
    private var lastTimestamp: Long? = null
    private var nextFrame = 0L

    fun accepts(timestampNs: Long): Boolean {
        val rate = fps
        val previousTimestamp = lastTimestamp
        if (previousTimestamp == null || rate != lastFps || timestampNs < previousTimestamp) nextFrame = timestampNs
        lastFps = rate
        lastTimestamp = timestampNs

        // A 120 Hz projection can deliver twice as many frames as the SFU track requests.
        // Pace at the ceiling too, before WebRTC's source adaptation and encoder queue.
        val period = 1_000_000_000L / rate
        if (timestampNs + 500_000L < nextFrame) return false
        // Carry the deadline forward so 24 FPS can be paced from a 60 FPS source.
        nextFrame = if (timestampNs >= nextFrame + period) timestampNs + period else nextFrame + period
        return true
    }
}
