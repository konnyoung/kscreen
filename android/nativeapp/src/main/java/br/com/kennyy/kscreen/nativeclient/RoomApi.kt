package br.com.kennyy.kscreen.nativeclient

import android.content.Context
import android.net.Uri
import android.util.Base64
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.FormBody
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener
import java.net.InetAddress
import java.net.ServerSocket
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.concurrent.TimeUnit

internal fun json(vararg fields: Pair<String, Any?>): JSONObject = JSONObject().apply {
    fields.forEach { (name, value) -> put(name, value ?: JSONObject.NULL) }
}

internal fun JSONArray?.objects(): List<JSONObject> =
    if (this == null) emptyList() else (0 until length()).mapNotNull(::optJSONObject)

internal fun JSONObject.text(key: String, fallback: String = "") =
    if (isNull(key)) fallback else optString(key, fallback)

internal object Protocol {
    init { System.loadLibrary("kscreen_protocol") }
    @JvmStatic private external fun nativeCommand(operation: String, payload: String): String

    fun roomCode(value: String): String =
        JSONTokener(nativeCommand("roomCode", json("roomId" to value).toString())).nextValue() as String

    fun objectCommand(operation: String, fields: JSONObject): JSONObject =
        JSONObject(nativeCommand(operation, fields.toString()))

    fun signals(id: String, data: JSONArray?) =
        JSONArray(nativeCommand("order", json("peerId" to id, "signals" to data).toString())).objects()
}

internal class ApiError(val status: Int, val code: String, message: String) : Exception(message)

internal class RoomApi(context: Context) {
    private val origin = BuildConfig.SERVER.toHttpUrl()
    private val prefs = context.getSharedPreferences("session", Context.MODE_PRIVATE)
    private val client = OkHttpClient.Builder()
        .apply {
            if (origin.isHttps && origin.host == OfficialServerDns.HOST) dns(OfficialServerDns())
        }
        // Only to the server's own origin and scheme: HTTPS, or a dev server over adb reverse
        // (http://localhost, debug builds; build.gradle accepts no other plain-HTTP origin).
        .cookieJar(object : CookieJar {
            override fun loadForRequest(url: HttpUrl): List<Cookie> {
                if (url.host != origin.host || url.scheme != origin.scheme) return emptyList()
                val saved = prefs.getString("cookie", null)?.let { Cookie.parse(origin, it) }
                return listOfNotNull(saved?.takeIf { it.matches(url) && it.expiresAt > System.currentTimeMillis() })
            }
            override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) {
                if (url.host != origin.host || url.scheme != origin.scheme) return
                cookies.firstOrNull { it.name == "kennyy_session" }?.let { cookie ->
                    prefs.edit().putString("cookie", cookie.toString()).apply()
                }
            }
        })
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(35, TimeUnit.SECONDS)
        .followRedirects(false)
        .build()

    fun clear() = prefs.edit().remove("cookie").apply()

    suspend fun request(path: String, body: JSONObject? = null, query: Map<String, String> = emptyMap()): JSONObject =
        withContext(Dispatchers.IO) {
            val url = requireNotNull(origin.resolve("/api/$path")).newBuilder()
            query.forEach { (key, value) -> url.addQueryParameter(key, value) }
            val request = Request.Builder().url(url.build()).apply {
                if (body != null) post(body.toString().toRequestBody("application/json".toMediaType()))
            }.build()
            client.newCall(request).execute().use { response ->
                val data = runCatching { JSONObject(response.body?.string().orEmpty()) }.getOrElse { JSONObject() }
                if (!response.isSuccessful) throw ApiError(response.code, data.text("code"), data.text("error", "Erro de conexão (${response.code})."))
                data
            }
        }

    suspend fun discord(open: (Uri) -> Unit): JSONObject = withContext(Dispatchers.IO) {
        val flags = Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING
        val verifier = Base64.encodeToString(ByteArray(32).also(SecureRandom()::nextBytes), flags)
        val challenge = Base64.encodeToString(MessageDigest.getInstance("SHA-256").digest(verifier.toByteArray()), flags)
        ServerSocket(0, 2, InetAddress.getByName("127.0.0.1")).use { listener ->
            listener.soTimeout = 120_000
            val url = Uri.parse(BuildConfig.SERVER).buildUpon()
                .appendEncodedPath("api/auth/discord/login")
                .appendQueryParameter("desktop", listener.localPort.toString())
                .appendQueryParameter("challenge", challenge)
                .appendQueryParameter("returnTo", "/")
                .build()
            withContext(Dispatchers.Main) { open(url) }
            val code = listener.accept().use { connection ->
                connection.soTimeout = 3000
                val line = connection.getInputStream().bufferedReader().readLine().orEmpty()
                val request = Uri.parse(line.split(' ').getOrNull(1).orEmpty())
                val value = request.getQueryParameter("code")
                val authorized = request.path == "/kscreen-auth" && value?.matches(Regex("[A-Za-z0-9_-]{16,128}")) == true
                val message = if (authorized) "Volte ao kScreen para continuar." else "O login com Discord foi cancelado."
                val bytes = message.toByteArray(Charsets.UTF_8)
                connection.getOutputStream().apply {
                    write("HTTP/1.1 200 OK\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\n\r\n".toByteArray())
                    write(bytes)
                    flush()
                }
                if (!authorized) throw ApiError(401, "", message)
                requireNotNull(value)
            }
            val body = FormBody.Builder().add("code", code).add("verifier", verifier).build()
            val request = Request.Builder().url(requireNotNull(origin.resolve("/api/auth/desktop/redeem"))).post(body).build()
            client.newCall(request).execute().use {
                if (it.code != 302 || it.header("Location")?.contains("error=") == true)
                    throw ApiError(it.code, "", "O kScreen não confirmou o login com Discord.")
            }
        }
        request("auth/me").getJSONObject("user")
    }
}
