package io.github.ricsam.omnichat

import org.junit.Assert.*
import org.junit.Test

class SafetyTest {
    private val user = "10fae36d-211d-473e-8ee8-e4fcb2f20536"
    private val room = "689d6bf4-f77f-4fe7-8fd5-a091cf20d124"
    private val message = "ed728a01-9a7a-4b9b-a2ff-56e224120679"
    private val server = "https://team.example:8443"
    private val session = Session(server, user, "a".repeat(43), Long.MAX_VALUE, "device")

    @Test fun canonicalOriginPreservesNonDefaultPort() {
        assertEquals(server, Origin.parse(" HTTPS://Team.Example:8443/ ")?.value)
        assertEquals("https://chat.test", Origin.parse("https://chat.test:443")?.value)
        assertEquals("https://[::1]:8000", Origin.parse("https://[::1]:8000/")?.value)
        assertEquals("https://192.0.2.1", Origin.parse("https://192.0.2.1")?.value)
    }

    @Test fun endpointCannotHideCredentialsPathOrDestination() {
        listOf("http://localhost:3000", "team.example", "https://", "https://@team.example",
            "https://user:pass@team.example", "$server/.", "$server///", "$server/api", "$server#",
            "$server?", "$server?redirect=https://elsewhere.test", "$server/%2e%2e", "$server\\foo",
            "https://in\nvalid", "https://example.test:0", "https://example.test:65536", "https://host:",
            "https://127.1", "https://010.0.0.1", "https://0x7f000001", "https://team..example",
            "https://example.org\u202E", "https://team%2eexample").forEach {
            assertNull(it, Origin.parse(it))
        }
    }

    @Test fun credentialsCannotBeReboundToAnotherHostOrPort() {
        listOf("https://other.example:8443", "https://team.example").forEach {
            assertThrows(IllegalArgumentException::class.java) { Api(Origin.parse(it)!!, session) }
        }
        assertFalse(session.toString().contains(session.cookie))
        assertFalse(session.toString().contains("device"))
    }

    @Test fun pushRequiresExactSessionAndOnlyUuidTargets() {
        val data = mapOf("server" to server, "userId" to user, "conversationId" to room, "messageId" to message)
        val target = PushTarget.parse(data::get)!!
        assertTrue(target.matches(session))
        assertFalse(target.matches(session.copy(server = "https://team.example")))
        assertFalse(target.matches(session.copy(userId = room)))
        assertFalse(target.matches(session.copy(pushToken = null)))
        assertFalse(target.matches(session.copy(expiresAt = 0)))
        data.keys.forEach { key ->
            assertNull(PushTarget.parse((data - key)::get))
            assertNull(PushTarget.parse((data + (key to "$server/../messages"))::get))
        }
    }

    @Test fun dmTitlesMentionsAndAttachmentsNeverFollowUrls() {
        val people = mapOf(user to Person(user, "Pat", "user@example.test"))
        val dm = Conversation(room, "dm", "", "", true, listOf(user, "me"), true)
        assertEquals("Pat", dm.title(people, "me"))
        assertFalse(dm.isSelf("me"))
        val selfDm = Conversation(room, "dm", "", "", true, listOf(user), true)
        assertTrue(selfDm.isSelf(user))
        assertEquals("Pat (you)", selfDm.title(people, user))
        assertEquals("Pat", selfDm.avatarName(people, user))
        assertEquals("Just you", selfDm.title(emptyMap(), user))
        val row = Message(message, room, people.getValue(user), "Hi @[Pat](mention:$user)", "",
            attachments = listOf(Attachment("design.webp")))
        assertEquals("Hi @Pat\nFile · design.webp", row.body())
    }

    @Test fun refreshPreservesPaginationAndIncorporatesEditsAndDeletions() {
        val person = Person(user, "Pat", "user@example.test")
        fun item(id: String) = Message(id, room, person, id, "")
        val page = Page(listOf(item("a"), item("b"), item("c")), true)
        val loaded = page.older(Page(listOf(item("0"), item("a")), false))
        val edited = item("b").copy(markdown = "edited")
        val updated = loaded.refreshed(Page(listOf(edited, item("d")), true))
        assertEquals(listOf(item("0"), item("a"), edited, item("d")), updated.messages)
        assertFalse(updated.hasMore)
        val gap = Page(listOf(item("x")), true)
        assertEquals(gap, loaded.refreshed(gap))
        assertEquals(emptyList<Message>(), loaded.refreshed(Page(emptyList(), false)).messages)
    }
}
