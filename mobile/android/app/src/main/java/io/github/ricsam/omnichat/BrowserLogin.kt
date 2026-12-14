package io.github.ricsam.omnichat

import okhttp3.HttpUrl
import java.net.URLDecoder
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64

private const val CALLBACK = "io.github.ricsam.omnichat://oauth/callback?"
private val opaque = Regex("[A-Za-z0-9_-]{43}")
private val random = SecureRandom()
private val base64 = Base64.getUrlEncoder().withoutPadding()
private fun nonce(): String = base64.encodeToString(ByteArray(32).also(random::nextBytes))

// One in-memory attempt, owned by the sign-in view model on the main thread. A cold
// callback (e.g. after process death) cannot restore a destination or select an account.
internal class BrowserLogin {
    private class Pending(val origin: Origin, val startedAt: Long) {
        val verifier = nonce()
        val state = nonce()
    }

    // Not a data class: don't put the handoff code or verifier in toString().
    class Exchange(val origin: Origin, val code: String, val state: String, val verifier: String)

    private var pending: Pending? = null

    fun start(origin: Origin, providerId: String, now: Long): HttpUrl {
        require(validId(providerId))
        val next = Pending(origin, now)
        pending = next
        val digest = MessageDigest.getInstance("SHA-256").digest(next.verifier.toByteArray(Charsets.US_ASCII))
        return origin.url.newBuilder()
            .addPathSegments("api/auth/oidc/$providerId/start")
            .addQueryParameter("mobile", "1")
            .addQueryParameter("app_state", next.state)
            .addQueryParameter("code_challenge", base64.encodeToString(digest))
            .addQueryParameter("code_challenge_method", "S256")
            .build()
    }

    fun cancel() { pending = null }

    fun consume(callback: String, selected: Origin?, now: Long): Exchange? {
        val attempt = pending ?: return null
        // Consume before any network I/O; no retry or second intent can reuse an attempt.
        cancel()
        if (selected !== attempt.origin || now - attempt.startedAt !in 0..MAX_AGE_MS) return null

        // A browser copies the current URL's fragment onto a redirect whose Location has none, and
        // identity providers such as Microsoft Entra end their redirects with "#" (RFC 9700, 4.1.3).
        // The callback can therefore carry a fragment the server never sent. Nothing reads it, so
        // check only what precedes it.
        val address = callback.substringBefore('#')
        // Match the exact raw endpoint before any decoding or path normalization. This
        // excludes userinfo, ports, dot segments, escaped path/parameter names and
        // ambiguous forms such as multiple values for the same key.
        if (address.length > 2048 || !address.startsWith(CALLBACK)) return null
        val parts = address.substring(CALLBACK.length).split('&')
        if (parts.size != 3) return null
        val fields = parts.associate { it.substringBefore('=') to it.substringAfter('=', "") }
        val code = fields["code"] ?: return null
        val server = fields["server"] ?: return null
        if (!opaque.matches(code) || fields["state"] != attempt.state) return null
        val decoded = try {
            URLDecoder.decode(server, "UTF-8")
        } catch (_: IllegalArgumentException) {
            return null
        }
        if (decoded != attempt.origin.value) return null
        return Exchange(attempt.origin, code, attempt.state, attempt.verifier)
    }

    companion object {
        const val MAX_AGE_MS = 10 * 60_000L
    }
}
