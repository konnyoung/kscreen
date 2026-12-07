package br.com.kennyy.kscreen.nativeclient

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class SfuFramePacerTest {
    private val second = 1_000_000_000L

    /** WebRTC's FramerateController: drops any frame before its slot (no margin). */
    private fun webrtcKeeps(timestamps: List<Long>, fps: Int): Int {
        val interval = second / fps
        var next: Long? = null
        var kept = 0
        for (t in timestamps) {
            val n = next
            if (n != null && kotlin.math.abs(n - t) < 2 * interval) {
                if (n - t > 0) continue
                next = n + interval
            } else {
                next = t + interval / 2
            }
            kept++
        }
        return kept
    }

    private fun paced(fps: Int, input: List<Long>): List<Long> {
        val pacer = SfuFramePacer(fps)
        return input.mapNotNull(pacer::pace)
    }

    @Test fun `60 FPS content on an uneven 120 Hz grid keeps every frame through WebRTC`() {
        // Bursts of three frames 8.3 ms apart every 50 ms = 60 frames per second on average.
        val slot = second / 120
        val input = (0 until 600).map { i -> (i / 3) * 6 * slot + (i % 3) * slot }
        val output = paced(60, input)
        assertEquals(600, output.size)
        assertEquals(600, webrtcKeeps(output, 60))
    }

    @Test fun `120 Hz content is halved to 60 FPS`() {
        val input = (0 until 1200).map { it * second / 120 }
        val output = paced(60, input)
        assertTrue(output.size in 600..602)
        assertEquals(output.size, webrtcKeeps(output, 60))
    }

    @Test fun `a lower ceiling holds from a 60 Hz source`() {
        val output = paced(24, (0 until 600).map { it * second / 60 })
        assertTrue(output.size in 240..242)
    }

    @Test fun `timestamps move forward by 34 ms at most and never go back`() {
        val slot = second / 120
        val input = (0 until 600).map { i -> (i / 3) * 6 * slot + (i % 3) * slot }
        val pacer = SfuFramePacer(60)
        var last = Long.MIN_VALUE
        input.forEach { t ->
            val out = pacer.pace(t) ?: return@forEach
            assertTrue(out >= t && out - t <= 34_000_000L)
            assertTrue(out > last)
            last = out
        }
    }

    @Test fun `a source below the ceiling passes untouched`() {
        val input = (0 until 60).map { second + it * second / 30 }
        assertEquals(input, paced(60, input))
    }

    @Test fun `a new capture clock starts over`() {
        val pacer = SfuFramePacer(60)
        pacer.pace(5 * second)
        assertEquals(0L, pacer.pace(0L))
    }
}
