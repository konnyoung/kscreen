package br.com.kennyy.kscreen.nativeclient

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ReleaseUpdateTest {
    @Test
    fun comparesVersionComponentsAndLinksToTheMatchingTag() {
        val release = ReleaseUpdates.newer("v1.11.0", "1.10.9")
        assertEquals("1.11.0", release?.version)
        assertEquals("https://github.com/konnyoung/kscreen/releases/tag/v1.11.0", release?.url)
        assertEquals("1.10.0", ReleaseUpdates.newer("v1.10.0", "1.9.9")?.version)
    }

    @Test
    fun skipsEqualOlderAndPrereleaseTags() {
        assertNull(ReleaseUpdates.newer("v1.10.0", "1.10.0"))
        assertNull(ReleaseUpdates.newer("v1.9.9", "1.10.0"))
        assertNull(ReleaseUpdates.newer("v1.11.0-beta.1", "1.10.0"))
        assertNull(ReleaseUpdates.newer("latest", "1.10.0"))
    }
}
