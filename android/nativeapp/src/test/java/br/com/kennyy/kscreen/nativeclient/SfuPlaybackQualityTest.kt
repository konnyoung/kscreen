package br.com.kennyy.kscreen.nativeclient

import br.com.kennyy.kscreen.nativeclient.SfuPlaybackQuality.Layer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SfuPlaybackQualityTest {
    private fun sample(tick: Int, lost: Long = 0, freezes: Long = 0, stream: String = "screen") =
        SfuPlaybackQuality.Sample(stream, 2000.0 * tick, 300L * tick, lost, 60L * tick,
            dropped = 0, freezes = freezes, jitterSeconds = .015, decodeSeconds = .2 * tick)

    @Test fun `focus recovers one layer after each healthy interval`() {
        val quality = SfuPlaybackQuality()
        quality.reset(conserve = true)
        (0..4).forEach { assertFalse(quality.observe(sample(it), poorConnection = false)) }
        assertEquals(Layer.LOW, quality.layer)
        assertTrue(quality.observe(sample(5), poorConnection = false))
        assertEquals(Layer.MEDIUM, quality.layer)
        (6..9).forEach { assertFalse(quality.observe(sample(it), poorConnection = false)) }
        assertTrue(quality.observe(sample(10), poorConnection = false))
        assertEquals(Layer.HIGH, quality.layer)
    }

    @Test fun `loss or freezes lower quality without waiting for the recovery interval`() {
        val quality = SfuPlaybackQuality()
        quality.reset(conserve = false)
        (0..5).forEach { quality.observe(sample(it), poorConnection = false) }
        assertTrue(quality.observe(sample(6, lost = 15), poorConnection = false))
        assertEquals(Layer.MEDIUM, quality.layer)
        assertTrue(quality.observe(sample(7, lost = 15, freezes = 1), poorConnection = false))
        assertEquals(Layer.LOW, quality.layer)
    }

    @Test fun `missing measurements and new tracks do not inherit a streak`() {
        val quality = SfuPlaybackQuality()
        quality.reset(conserve = false)
        (0..4).forEach { quality.observe(sample(it), poorConnection = false) }
        assertFalse(quality.observe(null, poorConnection = false))
        (5..9).forEach { assertFalse(quality.observe(sample(it), poorConnection = false)) }
        assertFalse(quality.observe(sample(0, stream = "next"), poorConnection = false))
        assertEquals(Layer.MEDIUM, quality.layer)
        assertTrue(quality.observe(null, poorConnection = true))
        assertEquals(Layer.LOW, quality.layer)
    }
}
