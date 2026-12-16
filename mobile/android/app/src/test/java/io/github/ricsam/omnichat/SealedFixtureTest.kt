package io.github.ricsam.omnichat

import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put
import org.junit.Assert.*
import org.junit.Test

// tests/fixtures/push-sealed-android.json: registrations this app sealed for the test relay key,
// which the relay's TypeScript tests open (tests/backend/relay.test.ts). Write it anew with
//   ./gradlew testDebugUnitTest --tests '*SealedFixtureTest*' -PwritePushFixture=true
// Every other run checks the committed file.
class SealedFixtureTest {
    private val file get() = PushFixtures.dir.resolve("push-sealed-android.json")

    @OptIn(ExperimentalSerializationApi::class)
    private val pretty = Json {
        prettyPrint = true
        prettyPrintIndent = "  "
    }

    // Claims an Android phone could seal: FCM-shaped tokens, server keys and times.
    private fun claims() = listOf(
        Triple("fake-fcm-registration:APA91b_android-sealed-1", PushFixtures.serverKey, 1_765_800_000L),
        Triple("dXJ5Wm9iQ2VGSG1vY2t0b2tlbg:APA91b" + "Q".repeat(128) + "_-x", PushFixtures.serverKey, 1_765_886_400L),
        Triple("token-without-a-colon-for-the-relay", base64url(ByteArray(32) { it.toByte() }), 1_767_225_600L),
    ).map { (token, server, iat) -> registrationClaims(BuildConfig.APPLICATION_ID, token, server, iat) }

    private fun write() {
        val registrations = claims().map { claims ->
            val sealed = sealRegistration(PushFixtures.relay, claims)
            check(openRegistration(sealed) == claims)
            buildJsonObject {
                put("claims", Json.parseToJsonElement(claims))
                put("sealed", sealed)
            }
        }
        file.writeText(pretty.encodeToString(JsonObject.serializer(), JsonObject(mapOf("registrations" to JsonArray(registrations)))) + "\n")
    }

    @Test fun registrationsSealedByThisAppOpenWithTheRelayKey() {
        if (System.getProperty("omnichat.writePushFixture") == "true") write()
        val fixture = Json.parseToJsonElement(file.readText()).jsonObject
        assertEquals(setOf("registrations"), fixture.keys)
        val registrations = fixture.getValue("registrations").jsonArray.map { it.jsonObject }
        assertEquals(3, registrations.size)
        for (registration in registrations) {
            assertEquals(setOf("claims", "sealed"), registration.keys)
            val claims = registration.getValue("claims").jsonObject
            val sealed = registration.string("sealed")
            // The relay's checks: its key ID, the size the server stores, and valid Android claims.
            assertTrue(Regex("test\\.[A-Za-z0-9_-]{100,}").matches(sealed))
            assertTrue(sealed.length <= 4096)
            assertEquals(claims, Json.parseToJsonElement(openRegistration(sealed)))
            assertEquals(listOf("v", "app", "platform", "token", "server", "iat"), claims.keys.toList())
            assertEquals(1L, claims.getValue("v").jsonPrimitive.long)
            assertEquals(BuildConfig.APPLICATION_ID, claims.string("app"))
            assertEquals("android", claims.string("platform"))
            val token = claims.string("token")
            assertTrue(token.length in 20..4096 && Regex("[A-Za-z0-9_-]+(?::[A-Za-z0-9_-]+)?").matches(token))
            assertEquals(32, fromBase64url(claims.string("server"), 32).size)
            assertTrue(claims.getValue("iat").jsonPrimitive.long > 0)
        }
        // Each with its own ephemeral key.
        val ephemeral = registrations.map { fromBase64url(it.string("sealed").substringAfter(".")).copyOf(65).toList() }
        assertEquals(registrations.size, ephemeral.toSet().size)
    }
}
