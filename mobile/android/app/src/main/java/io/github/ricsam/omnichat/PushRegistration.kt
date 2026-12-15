package io.github.ricsam.omnichat

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

// How this phone registers for a server's push (docs/push-protocol.md "What a server advertises"
// and "Registering").

/** How a server's notifications reach this app. */
enum class PushMode(val stored: String?) {
    /** The server's own Firebase account reaches this app, and it encrypts for a content key. */
    DIRECT("direct"),

    /** Through the push relay compiled into this app, encrypted for a content key. */
    RELAY("relay"),

    /** A server before 0.5.0 with its own Firebase account: generic plaintext pushes. */
    LEGACY(null),

    /** The server can't reach this app: no push. */
    NONE(null),
}

/** The push relay this build trusts: its exact origin, and its public key and key ID. */
class RelayConfig private constructor(val url: String, val keyId: String, val publicKey: ByteArray) {
    companion object {
        private val origin = Regex("https?://[a-z0-9.-]+(:[0-9]{1,5})?")
        private val id = Regex("[A-Za-z0-9_-]{1,16}")

        /** From an origin and "<key ID>:<base64url of the uncompressed public key>", or null. */
        fun parse(url: String, key: String): RelayConfig? {
            val parts = key.split(":")
            if (!origin.matches(url) || parts.size != 2 || !id.matches(parts[0])) return null
            return try {
                val point = fromBase64url(parts[1], 65)
                P256.publicKey(point)
                RelayConfig(url, parts[0], point)
            } catch (_: Exception) {
                null
            }
        }

        /** Gradle's pushRelayUrl and pushRelayKey: none unless the build passed both. */
        val compiled: RelayConfig? by lazy { parse(BuildConfig.PUSH_RELAY_URL, BuildConfig.PUSH_RELAY_KEY) }
    }
}

private fun validServerKey(key: String?) = key != null && runCatching { fromBase64url(key, 32) }.isSuccess

/**
 * The first that applies: the server's own Firebase account reaches this app and it encrypts;
 * it delivers through exactly the relay compiled into this app; it predates encryption and has
 * its own Firebase account; else no push. Never a relay a server names.
 */
fun pushMode(push: Capabilities, app: String, relay: RelayConfig?): PushMode = when {
    push.encrypted && push.fcm?.packageName == app -> PushMode.DIRECT
    relay != null && push.relay?.let { it.url == relay.url && validServerKey(it.serverKey) } == true -> PushMode.RELAY
    !push.encrypted && push.android -> PushMode.LEGACY
    else -> PushMode.NONE
}

/** The registration this phone wants on its server. `serverKey`, the server's signing key, only for the relay. */
data class PushState(val mode: PushMode, val token: String, val rings: Boolean, val serverKey: String? = null) {
    override fun toString() = "PushState($mode, rings=$rings)"
}

val REGISTRATION_INFO = "omnichat-push registration v1".encodeToByteArray()

/** What the relay reads: this app, its FCM token and the server allowed to push to it. */
fun registrationClaims(app: String, token: String, serverKey: String, iat: Long): String = buildJsonObject {
    put("v", 1)
    put("app", app)
    put("platform", "android")
    put("token", token)
    put("server", serverKey)
    put("iat", iat)
}.toString()

/** HPKE-sealed claims for the relay's key: "<relay key ID>.<base64url(enc ‖ ciphertext)>". */
internal fun sealRegistration(relay: RelayConfig, claims: String, ephemeral: Hpke.EphemeralKey? = null): String {
    val sealed = Hpke.seal(relay.publicKey, REGISTRATION_INFO, ByteArray(0), claims.encodeToByteArray(), Hpke.Aead.AES_256_GCM, ephemeral)
    return "${relay.keyId}.${base64url(sealed.enc + sealed.ciphertext)}"
}

/**
 * The body of PUT /api/push/device. Relay: the sealed registration and the token's hash, never the
 * token. Direct and legacy: the token. Encrypted modes add the content key. `rings` only when
 * wanted: servers before 0.4.0 refuse it.
 */
fun registrationBody(wanted: PushState, key: ContentKey?, sealed: String?): JsonObject = buildJsonObject {
    put("platform", "android")
    when (wanted.mode) {
        PushMode.RELAY -> {
            put("relay", checkNotNull(sealed))
            put("tokenHash", sha256Hex(wanted.token))
        }
        PushMode.DIRECT, PushMode.LEGACY -> put("token", wanted.token)
        PushMode.NONE -> throw IllegalArgumentException("This server can't reach this app")
    }
    if (wanted.rings) put("rings", true)
    if (wanted.mode != PushMode.LEGACY) {
        val current = checkNotNull(key)
        putJsonObject("key") {
            put("id", current.id)
            put("secret", current.secret)
        }
    }
}

/** The registration for `wanted` as of `now`, sealing a relay registration with a fresh `iat`. */
fun registration(wanted: PushState, key: ContentKey?, app: String, relay: RelayConfig?, now: Long): JsonObject {
    val sealed = if (wanted.mode != PushMode.RELAY) null else {
        sealRegistration(checkNotNull(relay), registrationClaims(app, wanted.token, checkNotNull(wanted.serverKey), now / 1000))
    }
    return registrationBody(wanted, key, sealed)
}

/** The body of DELETE /api/push/device: a relay registration by its token hash, any other by its token. */
fun revocationBody(session: Session): JsonObject? {
    val token = session.pushToken ?: return null
    return buildJsonObject {
        put("platform", "android")
        if (session.pushMode == PushMode.RELAY.stored) put("tokenHash", sha256Hex(token)) else put("token", token)
    }
}

/** An app in the foreground registers again once its registration is this old. */
const val REFRESH_MS = 24 * 60 * 60 * 1000L

enum class Refresh { NONE, REGISTER, NEW_KEY }

/**
 * Whether to register again, and with a new content key. Encrypted registrations are refreshed at
 * launch, once a day, after a failed attempt and when rings change, keeping their key; a new FCM
 * token, server key or mode, or a key older than 30 days, gets a new key, unless the last new key
 * is still unconfirmed: that one is used again. Legacy registrations change only with the token or
 * rings, as before 0.5.0.
 */
fun Session.refresh(wanted: PushState, now: Long, launch: Boolean): Refresh {
    require(wanted.mode != PushMode.NONE)
    val moved = pushToken != wanted.token || pushMode != wanted.mode.stored ||
        (wanted.mode == PushMode.RELAY && pushServerKey != wanted.serverKey)
    if (wanted.mode == PushMode.LEGACY) {
        return if (moved || pushRings != wanted.rings) Refresh.REGISTER else Refresh.NONE
    }
    val key = pushKey
    // A previous key the server may still use: the last registration with a new key failed.
    val pending = pushOldKeys.any { it.retired == null }
    if (key == null || now - key.created >= KEY_LIFETIME_MS || (moved && !pending)) return Refresh.NEW_KEY
    val due = moved || pending || launch || pushRings != wanted.rings || now - pushAt >= REFRESH_MS || now < pushAt
    return if (due) Refresh.REGISTER else Refresh.NONE
}

/** Starts using `key`. The previous one stays until the server confirms its replacement. */
fun Session.rotated(key: ContentKey) = copy(pushKey = key, pushOldKeys = (listOfNotNull(pushKey) + pushOldKeys).take(MAX_OLD_KEYS))

/** The server took `wanted`. Keys it no longer uses decrypt for 24 more hours. */
fun Session.registered(wanted: PushState, now: Long): Session {
    require(wanted.mode != PushMode.NONE)
    val legacy = wanted.mode == PushMode.LEGACY
    val old = (if (legacy) listOfNotNull(pushKey) + pushOldKeys else pushOldKeys)
        .map { if (it.retired == null) it.copy(retired = now) else it }
        .filter { it.usable(now) }
        .take(MAX_OLD_KEYS)
    return copy(
        pushToken = wanted.token,
        pushRings = wanted.rings,
        pushMode = wanted.mode.stored,
        pushServerKey = wanted.serverKey.takeIf { wanted.mode == PushMode.RELAY },
        pushAt = now,
        pushKey = if (legacy) null else checkNotNull(pushKey),
        pushOldKeys = old,
    )
}

/** Opted out: no registration, no keys. */
fun Session.withoutPush() =
    copy(pushToken = null, pushRings = false, pushMode = null, pushServerKey = null, pushAt = 0, pushKey = null, pushOldKeys = emptyList())

/** The key a push names, while it still decrypts. */
fun Session.contentKey(id: String, now: Long): ContentKey? =
    pushKey?.takeIf { it.id == id } ?: pushOldKeys.firstOrNull { it.id == id && it.usable(now) }
