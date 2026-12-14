package io.github.ricsam.omnichat

import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

class Origin private constructor(val url: HttpUrl) {
    val value = url.toString().removeSuffix("/")

    companion object {
        // Validate *before* URL normalization can discard /.., user info or backslashes.
        private val syntax = Regex("""(?i)https://(?:[a-z0-9.-]+|\[[a-f0-9:]+])(?::[0-9]{1,5})?/?""")
        private val label = Regex("[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")

        fun parse(input: String): Origin? {
            val text = input.trim(' ')
            if (text.length > 270 || !syntax.matches(text)) return null
            val url = text.toHttpUrlOrNull() ?: return null
            if (!url.isHttps || url.host.length > 253) return null
            if (':' !in url.host) {
                val parts = url.host.split('.')
                if (!parts.all { label.matches(it) }) return null
                // Don't let a platform resolver reinterpret decimal, octal or hex spellings.
                if (parts.last().all(Char::isDigit) || parts.last().startsWith("0x")) {
                    if (parts.size != 4 || parts.any { it.toIntOrNull() !in 0..255 || it.toInt().toString() != it }) {
                        return null
                    }
                }
            }
            return Origin(url)
        }
    }
}

private val uuid = Regex("(?i)[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}")
fun validId(value: String) = uuid.matches(value)
