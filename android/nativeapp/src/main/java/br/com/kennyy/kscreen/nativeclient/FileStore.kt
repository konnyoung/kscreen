package br.com.kennyy.kscreen.nativeclient

import android.content.Context
import android.graphics.BitmapFactory
import android.net.Uri
import android.provider.OpenableColumns
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.security.MessageDigest

private const val MAX_FILE = 25 * 1024 * 1024
private const val FILE_CHUNK = 12 * 1024
private val HASH = Regex("[a-f0-9]{64}")
internal val IMAGE_TYPES = arrayOf("image/png", "image/jpeg", "image/gif", "image/webp")

internal data class Attachment(val hash: String, val name: String, val type: String, val size: Int, val sender: String) {
    init {
        require(HASH.matches(hash) && size in 1..MAX_FILE && type in IMAGE_TYPES)
    }
}

internal data class GalleryImage(val metadata: JSONObject, val hash: String, val bytes: ByteArray)

internal fun readGalleryImage(context: Context, uri: Uri): GalleryImage {
    val resolver = context.contentResolver
    val type = resolver.getType(uri)
    require(type in IMAGE_TYPES) { "Escolha uma imagem PNG, JPEG, GIF ou WebP." }
    val name = resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use {
        if (it.moveToFirst()) it.getString(0)?.take(120) else null
    } ?: "imagem"
    val bytes = resolver.openInputStream(uri)?.use { input ->
        val sink = ByteArrayOutputStream()
        val buffer = ByteArray(32768)
        while (true) {
            val size = input.read(buffer)
            if (size < 0) break
            require(sink.size() + size <= MAX_FILE) { "O limite é de 25 MB por imagem." }
            sink.write(buffer, 0, size)
        }
        sink.toByteArray()
    } ?: error("Não foi possível abrir a imagem.")
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
    require(bounds.outWidth in 1..20000 && bounds.outHeight in 1..20000) { "Imagem inválida." }
    val hash = fileHash(bytes)
    return GalleryImage(json("hash" to hash, "name" to name, "type" to type, "size" to bytes.size,
        "width" to bounds.outWidth, "height" to bounds.outHeight), hash, bytes)
}

private fun fileHash(data: ByteArray): String =
    MessageDigest.getInstance("SHA-256").digest(data).joinToString("") { "%02x".format(it) }

internal class FileStore(private val scope: CoroutineScope) {
    private val files = linkedMapOf<String, ByteArray>()
    private val peers = mutableMapOf<String, Lane>()
    private var bytes = 0

    fun get(hash: String) = files[hash]

    fun put(hash: String, data: ByteArray) {
        if (hash in files) return
        files[hash] = data
        bytes += data.size
        while (bytes > 80 * 1024 * 1024 && files.size > 1) {
            bytes -= files.remove(files.keys.first())?.size ?: 0
        }
    }

    fun attach(id: String, transmit: suspend (ByteArray, Boolean) -> Unit) {
        detach(id)
        peers[id] = Lane(transmit)
    }

    fun detach(id: String) { peers.remove(id)?.close() }

    fun detachAll() { peers.keys.toList().forEach(::detach) }

    fun clear() {
        detachAll()
        files.clear()
        bytes = 0
    }

    fun packet(id: String, data: ByteArray, binary: Boolean) {
        peers[id]?.packet(data, binary)
    }

    suspend fun fetch(file: Attachment): ByteArray? {
        files[file.hash]?.let { return it }
        val candidates = peers.toList().sortedBy { if (it.first == file.sender) 0 else 1 }
        for ((_, lane) in candidates) {
            val data = lane.fetch(file)
            if (data != null) {
                if (kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.Default) { fileHash(data) } != file.hash) continue
                put(file.hash, data)
                return data
            }
        }
        return null
    }

    private inner class Lane(private val send: suspend (ByteArray, Boolean) -> Unit) {
        private val lock = Mutex()
        private val requests = Channel<JSONObject>(48)
        private var expected: Attachment? = null
        private var answer: CompletableDeferred<ByteArray?>? = null
        private var incoming: ByteArrayOutputStream? = null
        private val uploading: Job = scope.launch {
            for (request in requests) {
                try { upload(request) }
                catch (e: kotlinx.coroutines.CancellationException) { throw e }
                catch (_: Exception) { }
            }
        }

        private suspend fun control(vararg pairs: Pair<String, Any?>) {
            send(json(*pairs).toString().toByteArray(Charsets.UTF_8), false)
        }

        private suspend fun upload(request: JSONObject) {
            val hash = request.text("hash")
            if (request.text("t") == "has") {
                control("t" to "have", "hash" to hash, "yes" to (hash in files))
                return
            }
            val file = files[hash]
            val start = request.optInt("off", 0)
            if (file == null || start !in file.indices) {
                control("t" to "miss", "hash" to hash, "off" to start)
                return
            }
            val length = request.optInt("len", file.size - start).coerceIn(1, file.size - start)
            val end = start + length
            control("t" to "start", "hash" to hash, "off" to start, "size" to length)
            for (offset in start until end step FILE_CHUNK) {
                send(file.copyOfRange(offset, minOf(offset + FILE_CHUNK, end)), true)
            }
        }

        suspend fun fetch(file: Attachment): ByteArray? = lock.withLock {
            val reply = CompletableDeferred<ByteArray?>()
            expected = file
            answer = reply
            try {
                control("t" to "get", "hash" to file.hash)
                withTimeoutOrNull(6000) { reply.await() }
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (_: Exception) {
                null
            } finally {
                incoming = null
                expected = null
                answer = null
            }
        }

        fun packet(data: ByteArray, binary: Boolean) {
            if (binary) {
                val buffer = incoming ?: return
                val file = expected ?: return
                if (data.size > 16 * 1024 || buffer.size() + data.size > file.size) {
                    incoming = null
                    answer?.complete(null)
                    return
                }
                buffer.write(data)
                if (buffer.size() == file.size) {
                    incoming = null
                    answer?.complete(buffer.toByteArray())
                }
                return
            }
            if (data.size > 512) return
            val event = runCatching { JSONObject(data.toString(Charsets.UTF_8)) }.getOrNull() ?: return
            val hash = event.text("hash")
            if (!HASH.matches(hash)) return
            when (event.text("t")) {
                "has", "get" -> requests.trySend(event)
                "miss" -> if (expected?.hash == hash) answer?.complete(null)
                "start" -> {
                    val file = expected
                    if (file?.hash == hash && event.optInt("off") == 0 && event.optInt("size") == file.size)
                        incoming = ByteArrayOutputStream(file.size)
                }
            }
        }

        fun close() {
            incoming = null
            answer?.complete(null)
            requests.close()
            uploading.cancel()
        }
    }
}
