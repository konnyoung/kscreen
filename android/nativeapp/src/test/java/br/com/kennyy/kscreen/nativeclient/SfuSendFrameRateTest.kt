package br.com.kennyy.kscreen.nativeclient

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SfuSendFrameRateTest {
    @Test fun `unconstrained samples preserve maximum FPS`() {
        val rate = SfuSendFrameRate(60)
        (0..10).forEach { window ->
            assertFalse(rate.observe(SfuSendFrameRate.Sample("video", window * 120L, "none")))
        }
        assertEquals(60, rate.fps)
    }

    @Test fun `CPU pressure must persist before the first drop and recovery is gradual`() {
        val rate = SfuSendFrameRate(60)
        rate.observe(SfuSendFrameRate.Sample("video", 0, "none"))
        assertFalse(rate.observe(SfuSendFrameRate.Sample("video", 60, "cpu")))
        assertEquals(60, rate.fps)
        assertTrue(rate.observe(SfuSendFrameRate.Sample("video", 120, "cpu")))
        assertEquals(45, rate.fps)
        for (window in 1..5) {
            val changed = rate.observe(SfuSendFrameRate.Sample("video", 120L + 60L * window, "none"))
            assertEquals(window == 5, changed)
        }
        assertEquals(60, rate.fps)
    }

    @Test fun `sustained bandwidth limitation lowers FPS down to the configured floor`() {
        val rate = SfuSendFrameRate(30)
        rate.observe(SfuSendFrameRate.Sample("video", 0, "none"))
        (1..10).forEach { rate.observe(SfuSendFrameRate.Sample("video", it * 50L, "bandwidth")) }
        assertEquals(15, rate.fps)

        (11..22).forEach { rate.observe(SfuSendFrameRate.Sample("video", it * 50L, "none")) }
        assertEquals(30, rate.fps)
    }

    @Test fun `replacement tracks and idle samples do not carry over pressure`() {
        val rate = SfuSendFrameRate(60)
        rate.observe(SfuSendFrameRate.Sample("old", 0, "none"))
        rate.observe(SfuSendFrameRate.Sample("old", 30, "bandwidth"))
        rate.observe(SfuSendFrameRate.Sample("new", 0, "bandwidth"))
        rate.observe(SfuSendFrameRate.Sample("new", 30, "bandwidth"))
        rate.observe(SfuSendFrameRate.Sample("new", 30, "bandwidth"))
        rate.observe(SfuSendFrameRate.Sample("new", 60, "bandwidth"))
        assertEquals(60, rate.fps)
    }

    @Test fun `frame pacing preserves the configured ceiling and irregular capture clocks`() {
        val rate = SfuSendFrameRate(60)
        assertTrue(rate.accepts(0))
        assertTrue(rate.accepts(16_666_666L))
        (0..6).forEach { rate.observe(SfuSendFrameRate.Sample("video", it * 30L, "bandwidth")) }
        assertEquals(24, rate.fps)
        val sent = (0 until 120).count { rate.accepts(it * 1_000_000_000L / 60) }
        assertEquals(48, sent)
        assertTrue(rate.accepts(0L)) // A new capture clock starts with a frame immediately.
    }

    @Test fun `120 Hz captures are paced before WebRTC even at the configured ceiling`() {
        val rate = SfuSendFrameRate(60)
        val accepted = (0 until 240).filter { rate.accepts(it * 1_000_000_000L / 120) }
        assertEquals((0 until 240 step 2).toList(), accepted)
    }

    @Test fun `pacing passes a source already below the ceiling`() {
        val rate = SfuSendFrameRate(60)
        val start = 1_000_000_000L
        assertTrue((0 until 60).all { rate.accepts(start + it * 1_000_000_000L / 30) })
    }
}
