package br.com.kennyy.kscreen.nativeclient

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONException
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit

internal data class ReleaseUpdate(val version: String, val url: String)

internal object ReleaseUpdates {
    private const val REPOSITORY = "konnyoung/kscreen"
    private val stableVersion = Regex("""v?(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:\+[\w.-]+)?""", RegexOption.IGNORE_CASE)
    private val client by lazy {
        OkHttpClient.Builder().callTimeout(5, TimeUnit.SECONDS).build()
    }

    fun newer(tag: String, currentVersion: String): ReleaseUpdate? {
        val candidate = versionParts(tag) ?: return null
        val current = versionParts(currentVersion) ?: return null
        val difference = candidate.indices.firstOrNull { candidate[it] != current[it] } ?: return null
        if (candidate[difference] < current[difference]) return null
        val url = "https://github.com/$REPOSITORY/releases/tag".toHttpUrl().newBuilder().addPathSegment(tag).build()
        return ReleaseUpdate(candidate.joinToString("."), url.toString())
    }

    private fun versionParts(value: String): List<Int>? =
        stableVersion.matchEntire(value)?.groupValues?.drop(1)?.map(String::toInt)

    suspend fun check(currentVersion: String): ReleaseUpdate? = withContext(Dispatchers.IO) {
        val request = Request.Builder().url("https://api.github.com/repos/$REPOSITORY/releases/latest")
            .header("Accept", "application/vnd.github+json").build()
        try {
            client.newCall(request).execute().use { response ->
                if (!response.isSuccessful) return@use null
                val release = JSONObject(response.body?.string().orEmpty())
                if (release.optBoolean("draft") || release.optBoolean("prerelease")) null
                else newer(release.optString("tag_name"), currentVersion)
            }
        } catch (_: IOException) {
            null
        } catch (_: JSONException) {
            null
        }
    }
}
