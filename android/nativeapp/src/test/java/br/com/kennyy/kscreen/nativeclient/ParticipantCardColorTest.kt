package br.com.kennyy.kscreen.nativeclient

import androidx.compose.ui.graphics.toArgb
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ParticipantCardColorTest {
    @Test fun `dominant color keeps the avatar hue toned down like the web`() {
        val pixels = intArrayOf(0xffff0000.toInt(), 0xffff0000.toInt(), 0xff0000ff.toInt(), 0xffffffff.toInt())
        assertEquals(0xff913030.toInt(), dominantAvatarColor(pixels)?.toArgb())
    }

    @Test fun `transparent pixels do not tint the card`() {
        assertNull(dominantAvatarColor(intArrayOf(0x7fff0000, 0x0000ff00)))
        assertEquals(0xff616161.toInt(), dominantAvatarColor(intArrayOf(0xffffffff.toInt(), 0x7fff0000))?.toArgb())
    }

    @Test fun `only the numbered default portraits use the bundled colors`() {
        assertEquals(0, bundledAvatarIndex("/avatars/1.jpg"))
        assertEquals(7, bundledAvatarIndex("/avatars/8.jpg"))
        assertNull(bundledAvatarIndex("https://cdn.discordapp.com/avatars/1.jpg"))
        assertNull(bundledAvatarIndex("/avatars/9.jpg"))
    }
}
