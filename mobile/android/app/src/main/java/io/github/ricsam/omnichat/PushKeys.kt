package io.github.ricsam.omnichat

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

// Content keys and the notifications encrypted for them (docs/push-protocol.md "Keys" and
// "Notifications"). The keys live in the session record, which SessionStore encrypts.

/** How long a replaced content key still decrypts notifications already on their way. */
const val KEY_RETENTION_MS = 24 * 60 * 60 * 1000L

/** A registration after a content key is this old replaces it. */
const val KEY_LIFETIME_MS = 30 * KEY_RETENTION_MS

/** Previous content keys kept at most. */
const val MAX_OLD_KEYS = 8

// 2816 bytes of padded plaintext with its nonce and tag, in base64url, and some room.
private const val MAX_PAYLOAD_CHARS = 4096

/**
 * A content key: 32 random bytes that this phone's server encrypts its notifications with, and a
 * random ID of 8 base64url characters. `retired` is when the server confirmed a newer key, after
 * which this one decrypts for 24 more hours. It is null for the current key, and for a previous
 * key while the server may still use it (its replacement isn't confirmed yet).
 */
@Serializable
data class ContentKey(val id: String, val secret: String, val created: Long, val retired: Long? = null) {
    override fun toString() = "ContentKey(redacted)"

    fun usable(now: Long) = retired == null || now - retired < KEY_RETENTION_MS

    companion object {
        private val random = SecureRandom()

        fun generate(now: Long): ContentKey {
            val id = ByteArray(6).also(random::nextBytes)
            val secret = ByteArray(32).also(random::nextBytes)
            return ContentKey(base64url(id), base64url(secret), now)
        }
    }
}

/**
 * The fields of an encrypted notification: base64url of a 12-byte nonce, the AES-256-GCM
 * ciphertext and its tag, with the key ID's UTF-8 bytes as additional data. Throws unless it
 * decrypts to a JSON object of strings. The padding is left out.
 */
fun decryptPayload(key: ContentKey, encoded: String): Map<String, String> {
    require(encoded.length <= MAX_PAYLOAD_CHARS)
    val bytes = fromBase64url(encoded)
    require(bytes.size >= 12 + 16)
    val plaintext = Cipher.getInstance("AES/GCM/NoPadding").run {
        init(Cipher.DECRYPT_MODE, SecretKeySpec(fromBase64url(key.secret, 32), "AES"), GCMParameterSpec(128, bytes, 0, 12))
        updateAAD(key.id.encodeToByteArray())
        doFinal(bytes, 12, bytes.size - 12)
    }
    val fields = Json.parseToJsonElement(plaintext.decodeToString(throwOnInvalidSequence = true)) as? JsonObject
    requireNotNull(fields)
    return buildMap {
        for ((name, value) in fields) {
            require(value is JsonPrimitive && value.isString)
            if (name != "pad") put(name, value.content)
        }
    }
}

/** What an FCM data message is to this phone. */
sealed interface Incoming {
    /** For the signed-in, opted-in account: decrypted, or plaintext from a server before 0.5.0. */
    class Push(val target: PushTarget) : Incoming

    /** An alert for one of this session's keys that didn't decrypt: show a generic notification. */
    class Unreadable(val keyId: String) : Incoming

    /** Not for this session, or nothing to show. */
    data object Ignored : Incoming
}

/**
 * Reads an FCM data message for `session`. Encrypted ones are `{c, k, e}`: the class (alert, call
 * or cancel), the key ID and the payload. Only a push that names the session's server and account
 * counts. One that names a key of this session but doesn't decrypt is still this session's: an
 * alert then shows generic text, and a call or cancel shows nothing.
 */
fun incoming(data: Map<String, String>, session: Session?, now: Long): Incoming {
    if (session?.pushToken == null || !session.current()) return Incoming.Ignored
    val keyId = data["k"]
    val encoded = data["e"]
    if (keyId == null && encoded == null) {
        // Plaintext pushes come from servers before 0.5.0. A phone that gave its server a content
        // key takes only encrypted ones, which nobody else can make.
        if (session.pushMode != null) return Incoming.Ignored
        val target = PushTarget.parse(data::get) ?: return Incoming.Ignored
        return if (target.matches(session)) Incoming.Push(target) else Incoming.Ignored
    }
    val key = keyId?.let { session.contentKey(it, now) } ?: return Incoming.Ignored
    val target = try {
        PushTarget.decrypted(decryptPayload(key, requireNotNull(encoded)))
    } catch (_: Exception) {
        null
    }
    return when {
        target == null -> if (data["c"] == "alert") Incoming.Unreadable(key.id) else Incoming.Ignored
        target.matches(session) -> Incoming.Push(target)
        else -> Incoming.Ignored
    }
}
