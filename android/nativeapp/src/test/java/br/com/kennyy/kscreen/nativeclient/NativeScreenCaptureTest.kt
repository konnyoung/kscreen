package br.com.kennyy.kscreen.nativeclient

import org.junit.Assert.assertEquals
import org.junit.Test

class NativeScreenCaptureTest {
    @Test
    fun swapsDimensionsInLandscapeWhileKeepingShortEdgeQuality() {
        assertEquals(720 to 1600, NativeScreenCapture.scaledSize(1080, 2400, 720))
        assertEquals(1600 to 720, NativeScreenCapture.scaledSize(2400, 1080, 720))
    }

    @Test
    fun keepsEvenDimensionsWithoutUpscalingSharedWindow() {
        assertEquals(1000 to 562, NativeScreenCapture.scaledSize(1001, 563, 0))
        assertEquals(1000 to 562, NativeScreenCapture.scaledSize(1001, 563, 1080))
    }
}
