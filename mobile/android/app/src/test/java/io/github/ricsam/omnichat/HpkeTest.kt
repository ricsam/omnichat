package io.github.ricsam.omnichat

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import org.junit.Assert.*
import org.junit.Test

class HpkeTest {
    private val rfc get() = PushFixtures.vectors.getValue("hpke").jsonArray.map { it.jsonObject }

    private fun aead(vector: JsonObject) = when (vector.string("aead")) {
        "1" -> Hpke.Aead.AES_128_GCM
        "2" -> Hpke.Aead.AES_256_GCM
        else -> error("Unknown AEAD")
    }

    @Test fun sealsRfc9180VectorsForBothAeads() {
        assertEquals(listOf("1", "2"), rfc.map { it.string("aead") })
        for (vector in rfc) {
            val v = { name: String -> hex(vector.string(name)) }
            val aead = aead(vector)
            // Each step of the key schedule, then the sealed message itself.
            val dh = P256.agree(P256.privateKey(v("skEm")), P256.publicKey(v("pkRm")))
            val shared = Hpke.sharedSecret(dh, v("enc"), v("pkRm"))
            assertArrayEquals(v("sharedSecret"), shared)
            val schedule = Hpke.keySchedule(aead, shared, v("info"))
            assertArrayEquals(v("key"), schedule.key)
            assertArrayEquals(v("baseNonce"), schedule.baseNonce)
            val sealed = Hpke.seal(v("pkRm"), v("info"), v("aad"), v("plaintext"), aead, Hpke.EphemeralKey(v("skEm"), v("pkEm")))
            assertArrayEquals(v("enc"), sealed.enc)
            assertArrayEquals(v("ciphertext"), sealed.ciphertext)
            // The recipient's side opens it, and fresh ephemeral keys seal differently each time.
            assertArrayEquals(v("plaintext"), hpkeOpen(v("skRm"), v("pkRm"), sealed.enc, v("info"), v("aad"), sealed.ciphertext, aead))
            val fresh = Hpke.seal(v("pkRm"), v("info"), v("aad"), v("plaintext"), aead)
            val again = Hpke.seal(v("pkRm"), v("info"), v("aad"), v("plaintext"), aead)
            assertFalse(fresh.enc.contentEquals(again.enc) || fresh.enc.contentEquals(sealed.enc))
            assertEquals(65, fresh.enc.size)
            assertEquals(4.toByte(), fresh.enc[0])
            assertArrayEquals(v("plaintext"), hpkeOpen(v("skRm"), v("pkRm"), fresh.enc, v("info"), v("aad"), fresh.ciphertext, aead))
            // Other info or additional data don't open.
            assertTrue(runCatching { hpkeOpen(v("skRm"), v("pkRm"), fresh.enc, v("aad"), v("aad"), fresh.ciphertext, aead) }.isFailure)
            assertTrue(runCatching { hpkeOpen(v("skRm"), v("pkRm"), fresh.enc, v("info"), v("info"), fresh.ciphertext, aead) }.isFailure)
        }
    }

    @Test fun reproducesTheSharedSealedRegistrationsByteForByte() {
        val registrations = PushFixtures.vectors.getValue("registrations").jsonArray.map { it.jsonObject }
        assertEquals(listOf("ios", "android"), registrations.map { it.string("name") })
        for (registration in registrations) {
            val sealed = registration.string("sealed")
            val (id, data) = sealed.split(".")
            assertEquals("test", id)
            // The vector's ephemeral key: its scalar, and its public key from the first 65 bytes.
            val enc = fromBase64url(data).copyOfRange(0, 65)
            val ephemeral = Hpke.EphemeralKey(fromBase64url(registration.string("ephemeralKey"), 32), enc)
            val plaintext = registration.string("plaintext")
            assertEquals(sealed, sealRegistration(PushFixtures.relay, plaintext, ephemeral))
            assertEquals(plaintext, openRegistration(sealed))
        }
        // This app's claims come out exactly as the Android vector's.
        val android = registrations.single { it.string("name") == "android" }
        val claims = android.getValue("claims").jsonObject
        val text = registrationClaims(claims.string("app"), claims.string("token"), claims.string("server"),
            claims.getValue("iat").jsonPrimitive.long)
        assertEquals(android.string("plaintext"), text)
        assertEquals(claims, Json.parseToJsonElement(text))
        assertEquals(BuildConfig.APPLICATION_ID, claims.string("app"))
    }

    @Test fun refusesPointsOffTheCurveAndOtherEncodings() {
        val good = PushFixtures.relayPublic
        P256.publicKey(good)
        val bad = listOf(
            good.copyOf(64),
            good + byteArrayOf(0),
            good.copyOf().also { it[0] = 2 },
            good.copyOf().also { it[64] = (it[64] + 1).toByte() },
            byteArrayOf(4) + ByteArray(64),
            // X = p: not a field element.
            byteArrayOf(4) + hex("ffffffff00000001000000000000000000000000ffffffffffffffffffffffff") + good.copyOfRange(33, 65),
        )
        for (point in bad) {
            assertThrows(IllegalArgumentException::class.java) { P256.publicKey(point) }
            assertThrows(IllegalArgumentException::class.java) { Hpke.seal(point, ByteArray(0), ByteArray(0), ByteArray(1)) }
        }
    }

    @Test fun base64urlIsStrict() {
        assertArrayEquals(byteArrayOf(-1, -32), fromBase64url("_-A"))
        assertEquals("_-A", base64url(byteArrayOf(-1, -32)))
        for (bad in listOf("_-A=", "/+A", "_-B", "A", "AB C", "ab\n")) {
            assertTrue(bad, runCatching { fromBase64url(bad) }.isFailure)
        }
        assertTrue(runCatching { fromBase64url("_-A", 3) }.isFailure)
        assertEquals("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", sha256Hex(""))
    }
}
