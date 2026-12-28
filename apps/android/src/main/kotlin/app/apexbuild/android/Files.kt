package app.apexbuild.android

import java.net.URLDecoder

private val FORBIDDEN = Regex("""[\\/:*?"<>|\x00-\x1f\x7f]""")

/** A name a file can have in Downloads. */
internal fun safeFileName(name: String): String {
    val clean = name.replace(FORBIDDEN, "_").trim().trimStart('.')
    if (clean.length <= 120) return clean.ifEmpty { "download" }
    val extension = clean.substringAfterLast('.', "").takeIf { it.length in 1..12 }?.let { ".$it" }.orEmpty()
    return clean.take(120 - extension.length) + extension
}

/** The file's real name in a `Content-Disposition` (RFC 6266 `filename*`), which Android's `URLUtil` ignores. */
internal fun dispositionName(header: String?): String? =
    header?.let { Regex("""filename\*\s*=\s*UTF-8''([^;\s]+)""", RegexOption.IGNORE_CASE).find(it) }?.let {
        // `+` is a plus here, not a space as in a form.
        runCatching { URLDecoder.decode(it.groupValues[1].replace("+", "%2B"), "UTF-8") }.getOrNull()
    }
