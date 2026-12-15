package io.github.ricsam.omnichat

import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import org.junit.Assert.*
import org.junit.Test

class PushTest {
    private val user = "10fae36d-211d-473e-8ee8-e4fcb2f20536"
    private val room = "689d6bf4-f77f-4fe7-8fd5-a091cf20d124"
    private val message = "ed728a01-9a7a-4b9b-a2ff-56e224120679"
    private val root = "64e0c596-a3f1-4f5c-b9d2-8b2f6f60ddfb"
    private val server = "https://team.example:8443"
    private val data = mapOf("server" to server, "userId" to user, "conversationId" to room, "messageId" to message)

    private fun parse(extra: Map<String, String>) = PushTarget.parse((data + extra)::get)

    @Test fun acceptsTheFiveKindsAndNothingElse() {
        for (kind in listOf("message", "mention", "huddle", "ring", "ring-stop")) {
            assertEquals(kind, parse(mapOf("kind" to kind))?.kind)
        }
        // Every server with push sends a kind; a missing one is treated as a message.
        assertEquals("message", PushTarget.parse(data::get)?.kind)
        for (kind in listOf("", "RING", "call", "ring-stop ", "reaction")) {
            assertNull(kind, parse(mapOf("kind" to kind)))
        }
    }

    @Test fun ringStopIsSilentAndAlertsStayGeneric() {
        assertTrue(parse(mapOf("kind" to "ring-stop"))!!.silent)
        for (kind in listOf("message", "mention", "huddle", "ring")) assertFalse(kind, parse(mapOf("kind" to kind))!!.silent)
        assertEquals("Huddle started", parse(mapOf("kind" to "huddle"))!!.text)
        // Until the app presents rings itself, a ring shows like any huddle alert.
        assertEquals("Huddle started", parse(mapOf("kind" to "ring"))!!.text)
        assertEquals("New message", parse(mapOf("kind" to "message"))!!.text)
        assertEquals("New message", parse(mapOf("kind" to "mention"))!!.text)
        // Plaintext pushes carry no text of their own, even if a sender adds some.
        val plain = parse(mapOf("kind" to "ring", "title" to "Alice", "body" to "Hi", "caller" to "Alice"))!!
        assertEquals("Omnichat", plain.heading)
        assertEquals("Huddle started", plain.message)
        assertNull(plain.title ?: plain.body ?: plain.caller)
    }

    @Test fun threadRootIsOptionalAndInvalidValuesAreIgnored() {
        assertEquals(root, parse(mapOf("threadRootId" to root))?.threadRootId)
        for (bad in listOf("", "../../messages", "$server/threads/$root", "$root?x=1", root.dropLast(1))) {
            val target = parse(mapOf("threadRootId" to bad, "kind" to "message"))
            assertNotNull(bad, target)
            assertNull(bad, target!!.threadRootId)
        }
        assertNull(PushTarget.parse(data::get)!!.threadRootId)
        // Required fields stay required.
        assertNull(PushTarget.parse((data - "messageId" + ("threadRootId" to root))::get))
    }

    @Test fun tapsOpenTheThreadOfAThreadOnlyReplyElseTheConversation() {
        assertEquals(Destination(room, message, root), parse(mapOf("threadRootId" to root, "kind" to "mention"))!!.destination)
        assertEquals(Destination(room, message, null), parse(mapOf("kind" to "message"))!!.destination)
        // Huddles and rings open the conversation at their notice.
        assertEquals(Destination(room, message, null), parse(mapOf("kind" to "ring"))!!.destination)
        assertEquals(Destination(room, message, null), parse(mapOf("kind" to "huddle", "threadRootId" to "nope"))!!.destination)
    }

    @Test fun registrationRingsFollowTheServerAndAreRemembered() {
        val session = Session(server, user, "a".repeat(43), Long.MAX_VALUE, "device")
        // Old encrypted records have no ring flag or push mode: a legacy registration. Register
        // again once the server offers rings, or for a new token.
        val record = """{"server":"$server","userId":"$user","cookie":"${"a".repeat(43)}","expiresAt":${Long.MAX_VALUE},"pushToken":"device"}"""
        val old = Json.decodeFromString<Session>(record)
        assertEquals(session, old)
        assertFalse(old.pushRings)
        assertNull(old.pushMode ?: old.pushKey)
        fun legacy(token: String, rings: Boolean) = PushState(PushMode.LEGACY, token, rings)
        // Legacy registrations don't expire: launches and days change nothing.
        assertEquals(Refresh.NONE, old.refresh(legacy("device", rings = false), Long.MAX_VALUE / 2, launch = true))
        assertEquals(Refresh.REGISTER, old.refresh(legacy("device", rings = true), 0, launch = false))
        assertEquals(Refresh.REGISTER, old.refresh(legacy("other", rings = false), 0, launch = false))
        val ringing = old.registered(legacy("device", rings = true), 5)
        assertTrue(ringing.pushRings)
        assertEquals(Refresh.NONE, ringing.refresh(legacy("device", rings = true), 6, launch = true))
        assertEquals(Refresh.REGISTER, ringing.refresh(legacy("device", rings = false), 6, launch = false))
        assertEquals(ringing, Json.decodeFromString<Session>(Json.encodeToString(ringing)))
        assertFalse(ringing.toString().contains("device"))
        assertNull(session.withoutPush().pushToken)
    }
}
