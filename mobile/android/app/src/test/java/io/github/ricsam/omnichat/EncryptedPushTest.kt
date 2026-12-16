package io.github.ricsam.omnichat

import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.*
import org.junit.Test
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

// Encrypted push (docs/push-protocol.md) against the shared vectors: payloads, FCM data, modes,
// request bodies, content keys and when to register again.
class EncryptedPushTest {
    private val now = 1_765_800_000_000L
    private val day = 24 * 60 * 60 * 1000L
    private val app = "io.github.ricsam.omnichat"
    private val server = "https://chat.example.org"
    private val user = "6f2c1c8e-1b9a-4d4e-8c39-5a0e8f1d2b33"
    private val other = "10fae36d-211d-473e-8ee8-e4fcb2f20536"
    private val token = "fake-fcm-registration:APA91b_test-token"
    private val officialKey = "1:BP_HqEVT_f5_XYSfrTIzOCjuYEr02MtQVZUDP_yFqlmP_pCvCvSjvLxGxX7Nv6-fnW5fG7YDn4Pf8ATlgeBuSJs"
    private val official = checkNotNull(RelayConfig.parse("https://push.omnichat.fyi", officialKey))
    private val payloads get() = PushFixtures.vectors.getValue("payloads").jsonArray.map { it.jsonObject }
    private val config = Json { ignoreUnknownKeys = true }

    private fun JsonObject.strings(name: String) = getValue(name).jsonObject.mapValues { it.value.jsonPrimitive.content }
    private fun fcm(payload: JsonObject) = payload.getValue("fcm").jsonObject.strings("data")

    private fun relayed(rings: Boolean = true) = PushState(PushMode.RELAY, token, rings, PushFixtures.serverKey)

    // A signed-in session registered in `mode`, encrypting for `key`.
    private fun registered(mode: PushMode, key: ContentKey? = PushFixtures.contentKey, at: Long = now): Session {
        val start = Session(server, user, "a".repeat(43), Long.MAX_VALUE)
        val wanted = PushState(mode, token, rings = true, PushFixtures.serverKey.takeIf { mode == PushMode.RELAY })
        return (if (key == null) start else start.rotated(key)).registered(wanted, at)
    }

    // What a server sends: AES-256-GCM under the content key, with its ID as additional data.
    private fun encrypt(json: String, key: ContentKey = PushFixtures.contentKey): String {
        val nonce = ByteArray(12).also(SecureRandom()::nextBytes)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply {
            init(Cipher.ENCRYPT_MODE, SecretKeySpec(fromBase64url(key.secret, 32), "AES"), GCMParameterSpec(128, nonce))
            updateAAD(key.id.encodeToByteArray())
        }
        return base64url(nonce + cipher.doFinal(json.encodeToByteArray()))
    }

    private fun alert(json: String) = mapOf("c" to "alert", "k" to "test-key", "e" to encrypt(json))

    @Test fun payloadsDecryptToTheirFieldsWithoutPadding() {
        assertEquals(5, payloads.size)
        for (payload in payloads) {
            val fields = payload.strings("fields")
            assertEquals(fields, decryptPayload(PushFixtures.contentKey, payload.string("encrypted")))
            // FCM carries only the class, the key ID and the payload.
            val data = fcm(payload)
            assertEquals(setOf("c", "k", "e"), data.keys)
            assertEquals(payload.string("class"), data["c"])
            assertEquals(payload.string("encrypted"), data["e"])
            // The key ID is authenticated: the same secret under another ID doesn't decrypt.
            assertTrue(runCatching { decryptPayload(PushFixtures.contentKey.copy(id = "test-kez"), data.getValue("e")) }.isFailure)
        }
    }

    @Test fun fcmDataBecomesTargetsWithTitleBodyAndCaller() {
        val session = registered(PushMode.RELAY)
        val targets = payloads.associate { payload ->
            val fields = payload.strings("fields")
            val target = (incoming(fcm(payload), session, now) as Incoming.Push).target
            assertEquals(server, target.server)
            assertEquals(user, target.userId)
            assertEquals(fields["conversationId"], target.conversationId)
            assertEquals(fields["messageId"], target.messageId)
            assertEquals(fields["kind"], target.kind)
            assertEquals(fields["threadRootId"], target.threadRootId)
            assertEquals(fields["title"], target.title)
            assertEquals(fields["body"], target.body)
            assertEquals(fields["caller"], target.caller)
            payload.string("name") to target
        }
        val channel = targets.getValue("channel message")
        assertEquals("#general", channel.heading)
        assertEquals("Alice: Are we shipping today? \u2728", channel.message)
        val thread = targets.getValue("mention in a thread-only reply")
        assertEquals("Thread in #general", thread.heading)
        assertEquals("a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d", thread.destination.threadRootId)
        // A conversation's notification and a thread's in it are separate: each opens its own place.
        assertEquals(channel.conversationId, channel.notificationTag)
        assertEquals("${channel.conversationId}/a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d", thread.notificationTag)
        assertEquals("9e8d7c6b-5a49-4382-a1b0-c9d8e7f6a5b4", targets.getValue("direct message").notificationTag)
        assertEquals("Lunch at 12?\nI booked the usual place.", targets.getValue("direct message").message)
        val ring = targets.getValue("ring in a group direct message")
        assertEquals(PushTarget.RING, ring.kind)
        assertEquals("Huddle with Alice, Carol", ring.caller)
        val stop = targets.getValue("ring stop")
        assertTrue(stop.silent)
        assertNull(stop.title ?: stop.body ?: stop.caller)
        // A direct registration reads them the same way.
        for (payload in payloads) assertTrue(incoming(fcm(payload), registered(PushMode.DIRECT), now) is Incoming.Push)
    }

    @Test fun unreadableAlertsOfThisSessionShowGenericTextAndOthersNothing() {
        val session = registered(PushMode.RELAY)
        for (payload in payloads) {
            val data = fcm(payload)
            val e = data.getValue("e")
            val tampered = data + ("e" to e.replaceRange(20, 21, if (e[20] == 'A') "B" else "A"))
            val result = incoming(tampered, session, now)
            if (data["c"] == "alert") assertEquals("test-key", (result as Incoming.Unreadable).keyId)
            else assertSame(payload.string("name"), Incoming.Ignored, result)
            // A key this session doesn't have, such as another sign-in's: not this session's push.
            assertSame(Incoming.Ignored, incoming(data + ("k" to "other-key"), session, now))
            assertSame(Incoming.Ignored, incoming(data - "k", session, now))
            // No session, push off, or an expired session.
            assertSame(Incoming.Ignored, incoming(data, null, now))
            assertSame(Incoming.Ignored, incoming(data, session.withoutPush(), now))
            assertSame(Incoming.Ignored, incoming(data, session.copy(expiresAt = 1), now))
            // It decrypts, but names another account or server than the signed-in one.
            assertSame(Incoming.Ignored, incoming(data, session.copy(userId = other), now))
            assertSame(Incoming.Ignored, incoming(data, session.copy(server = "https://chat.example.org:8443"), now))
        }
        // Missing or malformed payloads of an alert are unreadable, of a call nothing.
        assertTrue(incoming(mapOf("c" to "alert", "k" to "test-key"), session, now) is Incoming.Unreadable)
        assertTrue(incoming(mapOf("c" to "alert", "k" to "test-key", "e" to "not base64!"), session, now) is Incoming.Unreadable)
        assertSame(Incoming.Ignored, incoming(mapOf("c" to "call", "k" to "test-key", "e" to "AAAA"), session, now))
        assertSame(Incoming.Ignored, incoming(mapOf("k" to "test-key", "e" to "AAAA"), session, now))
    }

    @Test fun payloadsAreVersionOneObjectsOfStrings() {
        val session = registered(PushMode.RELAY)
        val base = """"v":"1","server":"$server","userId":"$user","conversationId":"$other","messageId":"$other""""
        fun read(json: String) = incoming(alert(json), session, now)
        fun target(json: String) = (read(json) as Incoming.Push).target
        // Unknown fields and padding are ignored; a missing title or body falls back to generic text.
        val plain = target("""{$base,"kind":"message","future":"x","pad":"    "}""")
        assertEquals("Omnichat", plain.heading)
        assertEquals("New message", plain.message)
        assertEquals("Huddle started", target("""{$base,"kind":"huddle","title":" ","body":""}""").message)
        // Only rings name a caller, and ring-stop shows nothing.
        assertNull(target("""{$base,"kind":"message","title":"Alice","body":"Hi","caller":"Alice"}""").caller)
        val stop = target("""{$base,"kind":"ring-stop","title":"Alice","body":"Hi","caller":"Alice"}""")
        assertNull(stop.title ?: stop.body ?: stop.caller)
        // Long text is bounded without splitting a character; payloads beyond the protocol's size aren't read.
        val emoji = "\uD83D\uDE00"
        fun body(text: String) = target("""{$base,"kind":"message","title":"t","body":"$text"}""").message
        assertEquals("x".repeat(1997) + emoji + "\u2026", body("x".repeat(1997) + emoji.repeat(3)))
        assertEquals("x".repeat(1998) + "\u2026", body("x".repeat(1998) + emoji.repeat(3)))
        assertEquals("x".repeat(2000), body("x".repeat(2000)))
        assertTrue(read("""{$base,"kind":"message","body":"${"x".repeat(3100)}"}""") is Incoming.Unreadable)
        assertEquals("x".repeat(300), target("""{$base,"kind":"message","title":"${"x".repeat(300)}"}""").heading)
        assertEquals("x".repeat(299) + "\u2026", target("""{$base,"kind":"message","title":"${"x".repeat(301)}"}""").heading)
        // Other versions, other value types, other shapes and invalid routes don't decrypt to a target.
        for (json in listOf(
            """{$base,"kind":"message"}""".replace(""""v":"1"""", """"v":"2""""),
            """{${base.replace(""""v":"1",""", "")},"kind":"message"}""",
            """{$base,"kind":"message","sentAt":1765800000000}""",
            """{$base,"kind":"message","title":null}""",
            """{$base,"kind":"reaction"}""",
            """{$base,"kind":"message"}""".replace("\"server\":\"$server\"", "\"server\":\"$server/\""),
            """[{$base}]""",
            "not json",
        )) assertTrue(json, read(json) is Incoming.Unreadable)
    }

    @Test fun plaintextPushesCountOnlyForRegistrationsWithoutAKey() {
        val data = mapOf("server" to server, "userId" to user, "conversationId" to other, "messageId" to other, "kind" to "mention")
        val legacy = registered(PushMode.LEGACY, key = null)
        assertNull(legacy.pushMode ?: legacy.pushKey)
        assertEquals("New message", (incoming(data, legacy, now) as Incoming.Push).target.message)
        assertSame(Incoming.Ignored, incoming(data + ("userId" to other), legacy, now))
        // Once a phone gave its server a content key, nobody else's plaintext counts.
        assertSame(Incoming.Ignored, incoming(data, registered(PushMode.RELAY), now))
        assertSame(Incoming.Ignored, incoming(data, registered(PushMode.DIRECT), now))
    }

    @Test fun modesFollowTheProtocolOrderAndOnlyTheCompiledRelay() {
        val serverKey = PushFixtures.serverKey
        val relay = """"relay":{"url":"https://push.omnichat.fyi","serverKey":"$serverKey"}"""
        fun mode(push: String, relay: RelayConfig? = official, app: String = this.app) =
            config.decodeFromString<ServerConfig>("""{"name":"Team","push":$push}""").pushMode(relay, app)
        // Servers before 0.5.0: their own Firebase account, or nothing.
        assertEquals(PushMode.LEGACY, mode("""{"ios":true,"android":true}"""))
        assertEquals(PushMode.LEGACY, mode("""{"ios":false,"android":true,"rings":true}""", relay = null))
        assertEquals(PushMode.NONE, mode("""{"ios":true,"android":false,"rings":true}"""))
        assertEquals(PushMode.NONE, mode("{}"))
        // The protocol's example: the relay, with another app's APNs and Firebase settings.
        val example = """{"ios":false,"android":false,"rings":true,"encrypted":true,$relay,""" +
            """"apns":{"topic":"org.example.chat","environment":"production"},"fcm":{"packageName":"org.example.chat"}}"""
        assertEquals(PushMode.RELAY, mode(example))
        assertEquals(PushMode.RELAY, mode("""{"android":false,"encrypted":true,$relay}"""))
        // Only exactly the relay compiled into this build, with a valid server key.
        assertEquals(PushMode.NONE, mode(example, relay = null))
        for (wrong in listOf("https://push.omnichat.fyi/", "HTTPS://push.omnichat.fyi", "https://push.omnichat.fyi:443", "https://evil.example")) {
            assertEquals(wrong, PushMode.NONE, mode(example.replace("\"url\":\"https://push.omnichat.fyi\"", "\"url\":\"$wrong\"")))
        }
        for (key in listOf("", serverKey.dropLast(1), "$serverKey=", serverKey.dropLast(1) + "_")) {
            assertEquals(key, PushMode.NONE, mode(example.replace(serverKey, key)))
        }
        assertEquals(PushMode.NONE, mode("""{"android":true,"encrypted":true,"relay":{"url":"https://push.omnichat.fyi"}}"""))
        // The server's own Firebase account for this app comes first...
        val direct = """{"android":true,"rings":true,"encrypted":true,"fcm":{"packageName":"$app"}"""
        assertEquals(PushMode.DIRECT, mode("$direct,$relay}"))
        assertEquals(PushMode.DIRECT, mode("$direct}", relay = null))
        // ...but never plaintext for a server that encrypts, nor for another app.
        assertEquals(PushMode.NONE, mode("$direct}", app = "org.example.chat"))
        assertEquals(PushMode.RELAY, mode("$direct,$relay}", app = "org.example.chat"))
        // A ring is asked for only when advertised and reachable.
        val ringing = config.decodeFromString<ServerConfig>("""{"name":"Team","push":$example}""")
        assertTrue(ringing.rings(pushAvailable = true, ringing.pushMode(official, app)))
        assertFalse(ringing.rings(pushAvailable = true, ringing.pushMode(null, app)))
    }

    @Test fun relaySettingsMustBeAnExactOriginAndAP256Key() {
        assertEquals("https://push.omnichat.fyi", official.url)
        assertEquals("1", official.keyId)
        assertEquals(65, official.publicKey.size)
        assertNotNull(RelayConfig.parse("http://localhost:8787", officialKey))
        val point = officialKey.substringAfter(":")
        val offCurve = base64url(fromBase64url(point).also { it[64] = (it[64] + 1).toByte() })
        for ((url, key) in listOf(
            "" to officialKey,
            "https://push.omnichat.fyi/" to officialKey,
            "https://push.omnichat.fyi/v1" to officialKey,
            "push.omnichat.fyi" to officialKey,
            "https://Push.omnichat.fyi" to officialKey,
            "wss://push.omnichat.fyi" to officialKey,
            "https://user@push.omnichat.fyi" to officialKey,
            "https://push.omnichat.fyi" to "",
            "https://push.omnichat.fyi" to point,
            "https://push.omnichat.fyi" to ":$point",
            "https://push.omnichat.fyi" to "1:2:$point",
            "https://push.omnichat.fyi" to "${"k".repeat(17)}:$point",
            "https://push.omnichat.fyi" to "1:$point=",
            "https://push.omnichat.fyi" to "1:${point.dropLast(1)}",
            "https://push.omnichat.fyi" to "1:$offCurve",
        )) assertNull("$url $key", RelayConfig.parse(url, key))
        // This build's relay: valid when Gradle was given one, else none.
        if (BuildConfig.PUSH_RELAY_URL.isEmpty()) assertNull(RelayConfig.compiled)
        else assertEquals(BuildConfig.PUSH_RELAY_URL, checkNotNull(RelayConfig.compiled).url)
    }

    @Test fun registrationBodiesForEachMode() {
        val key = ContentKey.generate(now)
        val body = registration(relayed(), key, app, PushFixtures.relay, now)
        assertEquals(listOf("platform", "relay", "tokenHash", "rings", "key"), body.keys.toList())
        assertEquals("android", body.string("platform"))
        assertEquals("55f15c083f10ef5f1ddf4b7a142c6b2870827698bb3eb9e4071822788e846636", body.string("tokenHash"))
        assertEquals(JsonPrimitive(true), body["rings"])
        assertEquals(JsonObject(mapOf("id" to JsonPrimitive(key.id), "secret" to JsonPrimitive(key.secret))), body["key"])
        // Sealed for the relay's key with a fresh iat; the server never sees the token.
        val sealed = body.string("relay")
        assertTrue(Regex("test\\.[A-Za-z0-9_-]{100,}").matches(sealed))
        assertTrue(sealed.length <= 4096)
        assertEquals(
            """{"v":1,"app":"$app","platform":"android","token":"$token","server":"${PushFixtures.serverKey}","iat":${now / 1000}}""",
            openRegistration(sealed),
        )
        assertFalse(body.toString().contains(token))
        assertNotEquals(sealed, registration(relayed(), key, app, PushFixtures.relay, now).string("relay"))
        assertFalse("rings" in registration(relayed(rings = false), key, app, PushFixtures.relay, now))
        // Direct: the token and the key. Legacy: as before 0.5.0.
        assertEquals(
            """{"platform":"android","token":"$token","rings":true,"key":{"id":"${key.id}","secret":"${key.secret}"}}""",
            registration(PushState(PushMode.DIRECT, token, true), key, app, null, now).toString(),
        )
        assertEquals("""{"platform":"android","token":"$token"}""", registration(PushState(PushMode.LEGACY, token, false), key, app, null, now).toString())
        // Encrypted modes need a key and the relay its server key; no body for a server that can't reach this app.
        assertThrows(IllegalStateException::class.java) { registration(relayed(), null, app, PushFixtures.relay, now) }
        assertThrows(IllegalStateException::class.java) { registration(relayed().copy(serverKey = null), key, app, PushFixtures.relay, now) }
        assertThrows(IllegalStateException::class.java) { registration(relayed(), key, app, null, now) }
        assertThrows(IllegalArgumentException::class.java) { registration(PushState(PushMode.NONE, token, false), key, app, null, now) }
        // Revocation: a relay registration by its token hash, others by their token.
        assertEquals("""{"platform":"android","tokenHash":"${sha256Hex(token)}"}""", revocationBody(registered(PushMode.RELAY)).toString())
        assertEquals("""{"platform":"android","token":"$token"}""", revocationBody(registered(PushMode.DIRECT)).toString())
        assertEquals("""{"platform":"android","token":"$token"}""", revocationBody(registered(PushMode.LEGACY, null)).toString())
        assertNull(revocationBody(registered(PushMode.RELAY).withoutPush()))
    }

    @Test fun contentKeysAreRandomAndPreviousOnesDecryptForADay() {
        val keys = List(64) { ContentKey.generate(now) }
        for (key in keys) {
            assertTrue(Regex("[A-Za-z0-9_-]{8}").matches(key.id))
            assertEquals(32, fromBase64url(key.secret, 32).size)
            assertEquals(now, key.created)
            assertFalse(key.toString().contains(key.secret))
        }
        assertEquals(keys.size, keys.map { it.id }.toSet().size)
        assertEquals(keys.size, keys.map { it.secret }.toSet().size)

        val first = keys[0]
        val second = keys[1]
        var session = registered(PushMode.RELAY, first)
        // A new key: the previous one still decrypts, for as long as the server may use it...
        session = session.rotated(second)
        assertEquals(second, session.pushKey)
        assertEquals(listOf(first.id), session.pushOldKeys.map { it.id })
        assertNull(session.pushOldKeys.single().retired)
        assertEquals(first.id, session.contentKey(first.id, now + 30 * day)?.id)
        assertEquals(Refresh.REGISTER, session.refresh(relayed(), now + 1, launch = false))
        // Until the server confirms it, the new key is used again, even for another token.
        assertEquals(Refresh.REGISTER, session.refresh(relayed().copy(token = "$token-2"), now + 1, launch = false))
        assertEquals(Refresh.NEW_KEY, session.refresh(relayed(), now + 1 + KEY_LIFETIME_MS, launch = false))
        // ...and for 24 hours once the server has the new one.
        session = session.registered(relayed(), now + 5)
        assertEquals(now + 5, session.pushOldKeys.single().retired)
        assertEquals(first.id, session.contentKey(first.id, now + 5 + day - 1)?.id)
        assertNull(session.contentKey(first.id, now + 5 + day))
        assertEquals(second.id, session.contentKey(second.id, now + 365 * day)?.id)
        assertNull(session.contentKey("unknown", now))
        // Push that names it: decrypted within the day, ignored after (it may be another sign-in's).
        val retiredKey = keys[2]
        val replaced = registered(PushMode.RELAY, retiredKey).rotated(second).registered(relayed(), now)
        val data = mapOf("c" to "alert", "k" to retiredKey.id, "e" to encrypt("""{"v":"1","server":"$server","userId":"$user","conversationId":"$other","messageId":"$other","kind":"message","title":"t","body":"b"}""", retiredKey))
        assertTrue(incoming(data, replaced, now + day - 1) is Incoming.Push)
        assertSame(Incoming.Ignored, incoming(data, replaced, now + day))
        // The next registration forgets it; at most 8 previous keys are kept meanwhile.
        assertTrue(session.registered(relayed(), now + 5 + day).pushOldKeys.isEmpty())
        val many = keys.drop(3).fold(session) { s, key -> s.rotated(key) }
        assertEquals(MAX_OLD_KEYS, many.pushOldKeys.size)
        assertEquals(keys.last(), many.pushKey)
        // The session record keeps them, encrypted by SessionStore, and never prints them.
        assertEquals(session, Json.decodeFromString<Session>(Json.encodeToString(session)))
        assertFalse(session.toString().contains(second.secret))
        // Opt-out (and sign-out, which deletes the record) leaves no key.
        val off = session.withoutPush()
        assertNull(off.pushKey ?: off.pushToken ?: off.pushMode ?: off.pushServerKey)
        assertTrue(off.pushOldKeys.isEmpty())
        assertEquals(0L, off.pushAt)
    }

    @Test fun registrationsRefreshAtLaunchDailyAndOnChanges() {
        val key = ContentKey.generate(now)
        val session = registered(PushMode.RELAY, key)
        assertEquals(now, session.pushAt)
        assertEquals(PushFixtures.serverKey, session.pushServerKey)
        assertEquals(Refresh.NONE, session.refresh(relayed(), now + 1, launch = false))
        // At launch, and in the foreground once a day (or if the clock went back), with the same key.
        assertEquals(Refresh.REGISTER, session.refresh(relayed(), now + 1, launch = true))
        assertEquals(Refresh.NONE, session.refresh(relayed(), now + day - 1, launch = false))
        assertEquals(Refresh.REGISTER, session.refresh(relayed(), now + day, launch = false))
        assertEquals(Refresh.REGISTER, session.refresh(relayed(), now - 1, launch = false))
        assertEquals(Refresh.REGISTER, session.refresh(relayed(rings = false), now + 1, launch = false))
        // A new token, server key or mode, or a key 30 days old, gets a new key.
        assertEquals(Refresh.NEW_KEY, session.refresh(relayed().copy(token = "$token-2"), now + 1, launch = false))
        assertEquals(Refresh.NEW_KEY, session.refresh(relayed().copy(serverKey = base64url(ByteArray(32))), now + 1, launch = false))
        assertEquals(Refresh.NEW_KEY, session.refresh(PushState(PushMode.DIRECT, token, true), now + 1, launch = false))
        assertEquals(Refresh.NEW_KEY, session.refresh(relayed(), now + KEY_LIFETIME_MS, launch = false))
        assertEquals(Refresh.NEW_KEY, session.copy(pushKey = null).refresh(relayed(), now + 1, launch = false))
        // Direct registrations have no server key to follow.
        val direct = registered(PushMode.DIRECT, key)
        assertNull(direct.pushServerKey)
        assertEquals(Refresh.NONE, direct.refresh(PushState(PushMode.DIRECT, token, true), now + 1, launch = false))
        assertEquals(Refresh.NEW_KEY, direct.refresh(relayed(), now + 1, launch = false))
        // A legacy registration gets its first key when its server starts encrypting...
        val legacy = registered(PushMode.LEGACY, null)
        assertEquals(Refresh.NEW_KEY, legacy.refresh(relayed(), now + 1, launch = false))
        // ...and a server back before encryption gets the token alone, the keys retiring.
        val back = session.registered(PushState(PushMode.LEGACY, token, false), now + 2)
        assertNull(back.pushKey ?: back.pushMode ?: back.pushServerKey)
        assertEquals(listOf(key.id to now + 2), back.pushOldKeys.map { it.id to it.retired })
        assertThrows(IllegalArgumentException::class.java) { session.refresh(PushState(PushMode.NONE, token, true), now, true) }
    }
}
