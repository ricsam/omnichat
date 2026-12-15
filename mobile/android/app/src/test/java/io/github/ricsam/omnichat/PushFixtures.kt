package io.github.ricsam.omnichat

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.io.File
import javax.crypto.Cipher

// The vectors shared with the server and the iOS app (tests/fixtures/push-vectors.json, made by
// tests/backend/push-vectors.ts), and the relay's side of HPKE, which only tests need.
object PushFixtures {
    val dir: File get() = File(checkNotNull(System.getProperty("omnichat.fixtures")) { "Run the tests through Gradle" })

    val vectors: JsonObject by lazy { Json.parseToJsonElement(dir.resolve("push-vectors.json").readText()).jsonObject }

    private val relayKey get() = vectors.getValue("relayKey").jsonObject

    /** The test relay's key: "test", its private scalar and its public key. */
    val relayId get() = relayKey.string("id")
    val relayPrivate get() = fromBase64url(relayKey.string("privateKey"), 32)
    val relayPublic get() = fromBase64url(relayKey.string("publicKey"), 65)

    /** The test relay as an app build would compile it in. */
    val relay get() = checkNotNull(RelayConfig.parse("https://push.example.test", relayKey.string("compiled")))

    /** The test server's signing key, as `push.relay.serverKey`. */
    val serverKey get() = vectors.getValue("server").jsonObject.string("publicKey")

    val contentKey: ContentKey
        get() = vectors.getValue("contentKey").jsonObject.let { ContentKey(it.string("id"), it.string("secret"), created = 0) }
}

fun JsonObject.string(name: String) = getValue(name).jsonPrimitive.content

fun hex(value: String): ByteArray = ByteArray(value.length / 2) { value.substring(2 * it, 2 * it + 2).toInt(16).toByte() }

/** HPKE's receiving side (RFC 9180 OpenBase, single shot), as the relay opens registrations. */
fun hpkeOpen(
    recipientPrivate: ByteArray,
    recipientPublic: ByteArray,
    enc: ByteArray,
    info: ByteArray,
    aad: ByteArray,
    ciphertext: ByteArray,
    aead: Hpke.Aead = Hpke.Aead.AES_256_GCM,
): ByteArray {
    val dh = P256.agree(P256.privateKey(recipientPrivate), P256.publicKey(enc))
    val schedule = Hpke.keySchedule(aead, Hpke.sharedSecret(dh, enc, recipientPublic), info)
    return Hpke.aead(Cipher.DECRYPT_MODE, schedule, aad, ciphertext)
}

/** Opens a sealed registration with the test relay's private key: the claims' JSON text. */
fun openRegistration(sealed: String): String {
    val (id, data) = sealed.split(".").also { check(it.size == 2) }
    check(id == PushFixtures.relayId)
    val bytes = fromBase64url(data)
    return hpkeOpen(
        PushFixtures.relayPrivate, PushFixtures.relayPublic, bytes.copyOfRange(0, 65), REGISTRATION_INFO, ByteArray(0),
        bytes.copyOfRange(65, bytes.size),
    ).decodeToString()
}
