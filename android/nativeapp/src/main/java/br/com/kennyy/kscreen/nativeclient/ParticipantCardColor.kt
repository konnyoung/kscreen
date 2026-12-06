package br.com.kennyy.kscreen.nativeclient

import android.graphics.Bitmap
import android.util.LruCache
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.produceState
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.core.graphics.drawable.toBitmap
import coil.imageLoader
import coil.request.ImageRequest
import coil.request.SuccessResult
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlin.math.abs

// The first palette is precomputed from the bundled avatars by the web client.
private val avatarColors = listOf(0xff913032, 0xff91303d, 0xff91304b, 0xff913330,
    0xff913045, 0xff91303c, 0xff913049, 0xff913130).map { Color(it) }
private val fallbackColors = listOf(0xffea435c, 0xff7bc043, 0xff4d7cfe, 0xff8e3a4b, 0xff6d3b3b,
    0xff7a42b0, 0xff00897b, 0xffd81b60, 0xfff39c12, 0xff2c3e50).map { Color(it) }
private val avatarColorCache = LruCache<String, Color>(128)
private val bundledAvatar = Regex("/avatars/([1-8])\\.jpg")

internal fun bundledAvatarIndex(avatar: String): Int? = bundledAvatar.matchEntire(avatar)?.groupValues?.get(1)?.toInt()?.minus(1)

internal fun avatarImageModel(avatar: String): String? = when {
    avatar.startsWith("/") -> BuildConfig.SERVER + avatar
    avatar.startsWith("https://") -> avatar
    else -> null
}

private fun fallbackCardColor(key: String): Color = fallbackColors[(key.hashCode().toUInt() % fallbackColors.size.toUInt()).toInt()]

@Composable
internal fun participantCardColor(person: Person): Color {
    bundledAvatarIndex(person.avatar)?.let { return avatarColors[it] }
    val fallback = fallbackCardColor(person.id)
    val image = avatarImageModel(person.avatar) ?: return fallback
    val context = LocalContext.current.applicationContext
    val color by key(person.id, image) {
        produceState(avatarColorCache.get(image) ?: fallback, context, image) {
            avatarColorCache.get(image)?.let { value = it; return@produceState }
            val request = ImageRequest.Builder(context).data(image).size(32, 32).allowHardware(false).build()
            val drawable = (context.imageLoader.execute(request) as? SuccessResult)?.drawable
            val dominant = drawable?.let {
                withContext(Dispatchers.Default) {
                    val bitmap = it.toBitmap(32, 32, Bitmap.Config.ARGB_8888)
                    val pixels = IntArray(32 * 32)
                    bitmap.getPixels(pixels, 0, 32, 0, 0, 32, 32)
                    dominantAvatarColor(pixels)
                }
            }
            value = dominant ?: fallbackCardColor(person.avatar)
            avatarColorCache.put(image, value)
        }
    }
    return color
}

private class ColorBucket {
    var weight = 0.0
    var red = 0
    var green = 0
    var blue = 0
    var count = 0
}

/** Matches the web's quantized avatar palette and its saturation/lightness limits. */
internal fun dominantAvatarColor(pixels: IntArray): Color? {
    val buckets = linkedMapOf<Int, ColorBucket>()
    for (pixel in pixels) {
        if (pixel ushr 24 < 128) continue
        val red = (pixel ushr 16) and 255
        val green = (pixel ushr 8) and 255
        val blue = pixel and 255
        val high = maxOf(red, green, blue)
        val low = minOf(red, green, blue)
        val lightness = (high + low) / 510.0
        val saturation = if (high == low) 0.0 else (high - low).toDouble() / (255 - abs(high + low - 255))
        val bucketKey = ((red ushr 4) shl 8) or ((green ushr 4) shl 4) or (blue ushr 4)
        val bucket = buckets.getOrPut(bucketKey) { ColorBucket() }
        bucket.weight += 1 + 3 * saturation - (if (lightness < .08 || lightness > .92) .9 else 0.0)
        bucket.red += red
        bucket.green += green
        bucket.blue += blue
        bucket.count++
    }
    val best = buckets.values.maxByOrNull { it.weight } ?: return null
    val scale = best.count * 255f
    val red = best.red / scale
    val green = best.green / scale
    val blue = best.blue / scale
    val high = maxOf(red, green, blue)
    val low = minOf(red, green, blue)
    val lightness = (high + low) / 2
    val range = high - low
    if (range == 0f) return Color.hsl(0f, 0f, lightness.coerceIn(.22f, .38f))
    val saturation = range / (1 - abs(2 * lightness - 1))
    val hue = when (high) {
        red -> ((green - blue) / range + 6) % 6
        green -> (blue - red) / range + 2
        else -> (red - green) / range + 4
    }
    return Color.hsl(hue * 60, saturation.coerceAtMost(.5f), lightness.coerceIn(.22f, .38f))
}
