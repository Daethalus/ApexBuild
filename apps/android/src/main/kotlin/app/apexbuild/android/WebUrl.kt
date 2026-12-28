package app.apexbuild.android

import java.net.IDN
import java.net.URLDecoder

/**
 * An http(s) address as Chromium writes it: what a page's address or a link is by the time the
 * app sees it. `java.net.URI` refuses some of those, such as a query with a `|` in it.
 */
internal data class WebUrl(
    val scheme: String,
    /** Lower case; an IPv6 address in its brackets. */
    val host: String,
    /** Null for the scheme's own. */
    val port: Int?,
    /** Starts with a slash. */
    val path: String,
    val query: String,
) {
    /** As the page's `location.origin`. */
    val origin: String get() = "$scheme://$host${port?.let { ":$it" }.orEmpty()}"

    /** https anywhere, plain http only within a private network. */
    val isSecure: Boolean get() = scheme == "https" || isPrivateHost(host)

    fun parameter(name: String): String? =
        query.split('&').firstOrNull { it.substringBefore('=') == name }?.let {
            runCatching { URLDecoder.decode(it.substringAfter('=', ""), "UTF-8") }.getOrNull()
        }

    companion object {
        private val ADDRESS = Regex("""^(https?)://([^/?#\\]*)([^?#]*)(?:\?([^#]*))?(?:#.*)?$""", RegexOption.IGNORE_CASE)
        private val AUTHORITY = Regex("""^(\[[0-9a-f:.]+]|[^:\[\]]+)(?::(\d*))?$""", RegexOption.IGNORE_CASE)
        private val HOST = Regex("""^[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?)*$""")

        /** Null for anything else than an http(s) address, and for one with a name and password in it. */
        fun parse(text: String): WebUrl? {
            val (schemeText, authority, path, query) = ADDRESS.matchEntire(text)?.destructured ?: return null
            val (hostText, portText) = AUTHORITY.matchEntire(authority)?.destructured ?: return null
            if ('@' in authority) return null
            val scheme = schemeText.lowercase()
            val host = if (hostText.startsWith("[")) hostText.lowercase() else hostName(hostText) ?: return null
            val port = if (portText.isEmpty()) null else portText.toIntOrNull()?.takeIf { it in 1..65535 } ?: return null
            return WebUrl(scheme, host, port.takeIf { it != if (scheme == "https") 443 else 80 }, path.ifEmpty { "/" }, query)
        }

        private fun hostName(text: String): String? {
            val name = runCatching { IDN.toASCII(text) }.getOrNull()?.lowercase()?.takeIf { HOST.matches(it) } ?: return null
            // Chromium reads anything that ends in a number as an IPv4 address, `10.1` too.
            return if (name.substringAfterLast('.').all(Char::isDigit) && ipv4(name) == null) null else name
        }
    }
}

private fun ipv4(host: String): List<Int>? =
    host.split('.').takeIf { it.size == 4 }?.map { part ->
        part.toIntOrNull()?.takeIf { it in 0..255 && it.toString() == part } ?: return null
    }

/** An address of the range Tailscale gives out. What goes there is encrypted by it, also plain http. */
internal fun isTailnetHost(host: String): Boolean = ipv4(host)?.let { (a, b) -> a == 100 && b in 64..127 } ?: false

/** An address or a name that only means something on this phone or in the network it is in. */
internal fun isPrivateHost(host: String): Boolean {
    if (host.startsWith("[")) {
        // ::1, fc00::/7 and fe80::/10.
        return host == "[::1]" || Regex("""^\[(f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):.*""").matches(host)
    }
    if (isTailnetHost(host)) return true
    ipv4(host)?.let { (a, b) ->
        return a == 127 || a == 10 || (a == 172 && b in 16..31) || (a == 192 && b == 168) || (a == 169 && b == 254)
    }
    return '.' !in host || PRIVATE_NAMES.any(host::endsWith)
}

private val PRIVATE_NAMES = listOf(".localhost", ".local", ".lan", ".internal", ".home.arpa")

internal sealed interface Typed {
    data class Address(val url: WebUrl) : Typed

    data class Wrong(val error: String) : Typed
}

/** What the user typed, as a server's address. Without a scheme it is https, or http for an IP address in the local network. */
internal fun readServerUrl(input: String): Typed {
    var text = input.trim()
    if (text.isEmpty()) return Typed.Wrong("Enter the server’s URL.")
    if (!Regex("""^[a-z][a-z0-9+.-]*://.*""", RegexOption.IGNORE_CASE).matches(text)) {
        val host = WebUrl.parse("http://$text")?.host
        val local = host != null && (host == "localhost" || host.startsWith("[") || ipv4(host) != null) && isPrivateHost(host)
        text = "${if (local) "http" else "https"}://$text"
    }
    if (!text.startsWith("https://", ignoreCase = true) && !text.startsWith("http://", ignoreCase = true)) {
        return Typed.Wrong("Use an https:// URL.")
    }
    if ('@' in text.substringAfter("://").substringBefore('/')) return Typed.Wrong("Leave the user name and password out of the URL.")
    val url = WebUrl.parse(text) ?: return Typed.Wrong("That is not a valid URL.")
    if (!url.isSecure) return Typed.Wrong("Use https. Plain http only works for a server in your own network.")
    return Typed.Address(url)
}
