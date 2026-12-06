package br.com.kennyy.kscreen.nativeclient

import br.com.kennyy.kscreen.nativeclient.MeshScreenResolution.Signal.HEALTHY
import br.com.kennyy.kscreen.nativeclient.MeshScreenResolution.Signal.PRESSURE
import br.com.kennyy.kscreen.nativeclient.MeshScreenResolution.Signal.UNKNOWN
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class MeshScreenResolutionTest {
    @Test fun `two congested samples lower resolution and six healthy samples restore it`() {
        val resolution = MeshScreenResolution(1080, 1080)
        assertNull(resolution.observe(listOf(PRESSURE, HEALTHY)) { true })
        assertEquals(720, resolution.observe(listOf(PRESSURE, HEALTHY)) { true })
        repeat(5) { assertNull(resolution.observe(listOf(HEALTHY, HEALTHY)) { true }) }
        assertEquals(1080, resolution.observe(listOf(HEALTHY, HEALTHY)) { true })
    }

    @Test fun `unknown samples interrupt pressure and recovery`() {
        val resolution = MeshScreenResolution(1080, 1080)
        resolution.observe(listOf(PRESSURE)) { true }
        resolution.observe(emptyList()) { true }
        assertNull(resolution.observe(listOf(PRESSURE)) { true })
        assertEquals(720, resolution.observe(listOf(PRESSURE)) { true })
        repeat(6) { assertNull(resolution.observe(listOf(HEALTHY, UNKNOWN)) { true }) }
        assertEquals(720, resolution.resolution)
    }

    @Test fun `source quality skips rungs larger than the capture and a failed resize is retried`() {
        val resolution = MeshScreenResolution(0, 1080)
        resolution.observe(listOf(PRESSURE)) { true }
        assertNull(resolution.observe(listOf(PRESSURE)) { false })
        assertEquals(0, resolution.resolution)
        resolution.observe(listOf(PRESSURE)) { true }
        assertEquals(720, resolution.observe(listOf(PRESSURE)) { true })
        resolution.observe(listOf(PRESSURE)) { true }
        assertEquals(480, resolution.observe(listOf(PRESSURE)) { true })
        repeat(4) { assertNull(resolution.observe(listOf(PRESSURE)) { true }) }
    }

    @Test fun `network or CPU feedback reduces resolution even without counted packet loss`() {
        assertEquals(PRESSURE, MeshScreenResolution.signal("none", .947))
        assertEquals(PRESSURE, MeshScreenResolution.signal("cpu", .025))
        assertEquals(PRESSURE, MeshScreenResolution.signal("bandwidth", null))
        assertEquals(HEALTHY, MeshScreenResolution.signal("none", .025))
        assertEquals(UNKNOWN, MeshScreenResolution.signal("none", .20))
    }
}
