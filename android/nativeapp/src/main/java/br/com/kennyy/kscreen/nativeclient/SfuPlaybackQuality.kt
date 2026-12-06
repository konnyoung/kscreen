package br.com.kennyy.kscreen.nativeclient

/** Quality ceiling for the focused screen. LiveKit can still choose a lower available layer. */
internal class SfuPlaybackQuality {
    enum class Layer { LOW, MEDIUM, HIGH }

    data class Sample(
        val streamId: String,
        val timestampMs: Double,
        val received: Long,
        val lost: Long,
        val decoded: Long,
        val dropped: Long,
        val freezes: Long,
        val jitterSeconds: Double,
        val decodeSeconds: Double,
    )

    var layer = Layer.LOW
        private set
    private var previous: Sample? = null
    private var stableSamples = 0

    fun reset(conserve: Boolean) {
        layer = if (conserve) Layer.LOW else Layer.MEDIUM
        previous = null
        stableSamples = 0
    }

    fun observe(sample: Sample?, poorConnection: Boolean): Boolean {
        val before = layer
        val old = previous
        previous = sample
        if (poorConnection) {
            lower()
            return before != layer
        }
        if (sample == null || old == null || sample.streamId != old.streamId ||
            sample.received < old.received || sample.decoded < old.decoded || sample.timestampMs <= old.timestampMs) {
            stableSamples = 0
            return false
        }

        val received = sample.received - old.received
        val lost = (sample.lost - old.lost).coerceAtLeast(0)
        val decoded = sample.decoded - old.decoded
        val dropped = (sample.dropped - old.dropped).coerceAtLeast(0)
        val loss = lost.toDouble() / (received + lost).coerceAtLeast(1)
        val frameDrops = dropped.toDouble() / (decoded + dropped).coerceAtLeast(1)
        val decodeLoad = (sample.decodeSeconds - old.decodeSeconds) * 1000 / (sample.timestampMs - old.timestampMs)
        val froze = sample.freezes > old.freezes

        when {
            (lost >= 3 && loss >= .03) || (dropped >= 3 && frameDrops >= .08) ||
                froze || decodeLoad >= .8 || (received >= 20 && sample.jitterSeconds >= .08) -> lower()
            received >= 20 && decoded >= 4 && loss < .01 && frameDrops < .03 &&
                decodeLoad < .65 && sample.jitterSeconds < .05 -> {
                if (++stableSamples >= 5) {
                    layer = Layer.entries[(layer.ordinal + 1).coerceAtMost(Layer.HIGH.ordinal)]
                    stableSamples = 0
                }
            }
            else -> stableSamples = 0
        }
        return before != layer
    }

    private fun lower() {
        layer = Layer.entries[(layer.ordinal - 1).coerceAtLeast(Layer.LOW.ordinal)]
        stableSamples = 0
    }
}
