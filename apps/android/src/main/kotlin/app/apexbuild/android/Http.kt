package app.apexbuild.android

import java.io.IOException
import java.net.ConnectException
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL
import java.net.UnknownHostException
import javax.net.ssl.SSLException
import org.json.JSONException
import org.json.JSONObject

/** [date] is the server's clock, 0 when it didn't say. */
internal class Answer(val status: Int, val location: String?, val body: String, val date: Long)

/** A GET that follows no redirect: a cookie is only for the server it is from. Not on the main thread. */
internal fun get(url: String, cookie: String? = null): Answer {
    val connection = URL(url).openConnection() as HttpURLConnection
    try {
        connection.connectTimeout = TIMEOUT_MS
        connection.readTimeout = TIMEOUT_MS
        connection.instanceFollowRedirects = false
        connection.useCaches = false
        connection.setRequestProperty("Accept", "application/json")
        if (cookie != null) connection.setRequestProperty("Cookie", cookie)
        val status = connection.responseCode
        val body = if (status == 200) connection.inputStream.use { it.readNBytesCompat(MAX_BODY) }.decodeToString() else ""
        return Answer(status, connection.getHeaderField("Location"), body, connection.date)
    } finally {
        connection.disconnect()
    }
}

private const val TIMEOUT_MS = 10_000
private const val MAX_BODY = 8 * 1024 * 1024

/** `InputStream.readNBytes` is there from Android 13 on. */
private fun java.io.InputStream.readNBytesCompat(limit: Int): ByteArray {
    val out = java.io.ByteArrayOutputStream()
    val buffer = ByteArray(16 * 1024)
    while (true) {
        val count = read(buffer)
        if (count < 0) return out.toByteArray()
        out.write(buffer, 0, count)
        if (out.size() > limit) throw IOException("The answer is too long.")
    }
}

internal sealed interface Probe {
    /** [origin] is the server's final address, when it redirects (http to https, www). */
    data class Found(val origin: String) : Probe

    data class Failed(val error: String) : Probe
}

private const val OPTIONS_PATH = "/api/auth/options"
private const val MAX_REDIRECTS = 5

/**
 * Asks `GET /api/auth/options`: an ApexBuild server answers JSON with `mode`. A computer's
 * desktop app says with `pairing` that it takes other devices (docs/architecture.md §5.9).
 */
internal fun probeServer(origin: String, fetch: (String) -> Answer = ::get): Probe {
    var url = WebUrl.parse("$origin$OPTIONS_PATH") ?: return Probe.Failed("That is not a valid URL.")
    val answer = try {
        var answer = fetch("${url.origin}$OPTIONS_PATH")
        var redirects = 0
        while (answer.status in 300..399) {
            val next = answer.location?.let { if (it.startsWith("/")) "${url.origin}$it" else it }?.let(WebUrl::parse)
            // Never from https to http, wherever that is.
            val usable = next != null && next.path == OPTIONS_PATH && next.isSecure && (next.scheme == "https" || url.scheme == "http")
            if (!usable || ++redirects > MAX_REDIRECTS) return Probe.Failed("$origin redirects to an address that can’t be used.")
            url = next
            answer = fetch("${url.origin}$OPTIONS_PATH")
        }
        answer
    } catch (error: IOException) {
        return Probe.Failed("Could not reach $origin: ${reason(error)}")
    }
    if (answer.status != 200) return Probe.Failed("$origin answered ${answer.status}. Is it an ApexBuild server?")
    val options = try {
        JSONObject(answer.body)
    } catch (_: JSONException) {
        null
    }
    val mode = options?.opt("mode") as? String ?: return Probe.Failed("$origin is not an ApexBuild server.")
    if (mode == "local" && options.opt("pairing") != true) {
        return Probe.Failed("$origin is a desktop app that doesn’t let other devices connect. Allow it there under Settings → This computer.")
    }
    return Probe.Found(url.origin)
}

private fun reason(error: IOException): String = when (error) {
    is UnknownHostException -> "there is no server with that name, or the phone is offline."
    is SocketTimeoutException -> "it doesn’t answer."
    is ConnectException -> "nothing answers at that address and port."
    is SSLException -> "no secure connection. Its certificate isn’t trusted, or it only speaks http."
    else -> error.message ?: error.javaClass.simpleName
}
