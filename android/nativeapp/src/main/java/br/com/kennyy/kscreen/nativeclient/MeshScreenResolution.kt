package br.com.kennyy.kscreen.nativeclient

/** Selects a shared capture size for the Android sender's active P2P viewers. */
internal class MeshScreenResolution(preferred: Int, capturedShortEdge: Int) {
    enum class Signal { PRESSURE, HEALTHY, UNKNOWN }

    private val levels = listOf(480, 720, 1080, 1440).filter { it < capturedShortEdge } + preferred
    private var level = levels.lastIndex
    private var pressured = 0
    private var healthy = 0
    val resolution: Int get() = levels[level]

    fun observe(signals: List<Signal>, apply: (Int) -> Boolean): Int? {
        val before = level
        when {
            Signal.PRESSURE in signals -> {
                healthy = 0
                if (++pressured >= 2) {
                    level = (level - 1).coerceAtLeast(0)
                    pressured = 0
                }
            }
            signals.isNotEmpty() && signals.all { it == Signal.HEALTHY } -> {
                pressured = 0
                if (++healthy >= 6) {
                    level = (level + 1).coerceAtMost(levels.lastIndex)
                    healthy = 0
                }
            }
            else -> {
                pressured = 0
                healthy = 0
            }
        }
        if (level == before) return null
        if (apply(resolution)) return resolution
        level = before
        return null
    }

    companion object {
        fun signal(limitation: String?, rttSeconds: Double?): Signal = when {
            limitation == "cpu" || limitation == "bandwidth" || (rttSeconds != null && rttSeconds >= .25) -> Signal.PRESSURE
            limitation == "none" && (rttSeconds == null || rttSeconds < .16) -> Signal.HEALTHY
            else -> Signal.UNKNOWN
        }
    }
}
