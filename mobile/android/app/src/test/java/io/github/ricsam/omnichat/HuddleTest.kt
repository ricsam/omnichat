package io.github.ricsam.omnichat

import kotlinx.serialization.json.Json
import org.junit.Assert.*
import org.junit.Test

class HuddleTest {
    private val me = "10fae36d-211d-473e-8ee8-e4fcb2f20536"
    private val ann = "689d6bf4-f77f-4fe7-8fd5-a091cf20d124"
    private val bob = "ed728a01-9a7a-4b9b-a2ff-56e224120679"
    private val cy = "64e0c596-a3f1-4f5c-b9d2-8b2f6f60ddfb"
    private val dee = "0b6c3f55-2f0c-4b37-9b7f-3c8f5e8d2a11"
    private val gone = "5d2b0c7e-8f41-4d0a-a6c2-9b1e7f3d4c25"
    private val people = listOf(Person(me, "Robin Me", "me@example.test"), Person(ann, "ann Lee", "a@example.test"),
        Person(bob, "Bob", "b@example.test"), Person(cy, "Cy", "c@example.test"), Person(dee, "Dee", "d@example.test"))
        .associateBy { it.id }
    private val name = { id: String -> personName(people, id) }
    private val start = "2026-12-14T10:00:00.000Z"
    private val json = Json { ignoreUnknownKeys = true }

    private fun ended(end: String, ids: List<String> = emptyList(), declined: List<String> = emptyList()) =
        HuddleState(start, end, ids, emptyList(), declined)

    private fun live(active: List<String>, joined: List<String> = active, declined: List<String> = emptyList()) =
        HuddleState(start, null, joined, active, declined)

    @Test fun nameListMatchesTheWebClient() {
        assertEquals("", nameList(emptyList(), name, me))
        assertEquals("Ann Lee", nameList(listOf(ann), name, me))
        assertEquals("You", nameList(listOf(me), name, me))
        assertEquals("Ann Lee and you", nameList(listOf(me, ann), name, me))
        assertEquals("Ann Lee and Bob", nameList(listOf(ann, bob), name, me))
        assertEquals("Ann Lee, Bob and Cy", nameList(listOf(ann, bob, cy), name, me))
        assertEquals("Ann Lee, Bob and you", nameList(listOf(ann, me, bob), name, me))
        assertEquals("Ann Lee, Bob and 2 others", nameList(listOf(ann, bob, cy, dee), name, me))
        assertEquals("Ann Lee, Bob and 2 others", nameList(listOf(me, ann, bob, cy), name, me))
        assertEquals("Former member and you", nameList(listOf(gone, me), name, me))
        // Only the first character changes, like JavaScript's charAt(0).toUpperCase().
        assertEquals("SStraße", nameList(listOf(ann), { "ßtraße" }, me))
    }

    @Test fun huddleLengthRoundsLikeTheWebClient() {
        assertNull(huddleLength(live(listOf(ann))))
        // Older huddles have endedAt == startedAt: unknown length.
        assertNull(huddleLength(ended(start)))
        assertNull(huddleLength(ended("2026-12-14T09:59:00Z")))
        assertNull(huddleLength(ended("not a date")))
        assertNull(huddleLength(ended("")))
        assertNull(huddleLength(HuddleState("yesterday", "2026-12-14T10:05:00Z")))
        assertEquals("less than a minute", huddleLength(ended("2026-12-14T10:00:20Z")))
        assertEquals("less than a minute", huddleLength(ended("2026-12-14T10:00:29.999Z")))
        assertEquals("1 min", huddleLength(ended("2026-12-14T10:00:30Z")))
        assertEquals("5 min", huddleLength(ended("2026-12-14T10:05:00Z")))
        assertEquals("59 min", huddleLength(ended("2026-12-14T10:59:29Z")))
        assertEquals("1 h", huddleLength(ended("2026-12-14T10:59:30Z")))
        assertEquals("1 h", huddleLength(ended("2026-12-14T11:00:00Z")))
        assertEquals("1 h 1 min", huddleLength(ended("2026-12-14T11:01:00Z")))
        assertEquals("2 h 5 min", huddleLength(ended("2026-12-14T12:05:10Z")))
        assertEquals("25 h", huddleLength(ended("2026-12-15T11:00:00Z")))
        assertEquals("10 min", huddleLength(ended("2026-12-14T11:10:00+01:00")))
    }

    @Test fun liveNoticeNamesWhoIsInTheHuddle() {
        val one = huddleNotice(live(listOf(ann)), name, me)
        assertTrue(one.live)
        assertEquals("Huddle in progress", one.title)
        assertEquals("Ann Lee is in the huddle", one.meta)
        assertNull(one.declined)
        assertEquals(listOf(ann), one.people)
        assertEquals("You are in the huddle", huddleNotice(live(listOf(me)), name, me).meta)
        assertEquals("Ann Lee and you are in the huddle", huddleNotice(live(listOf(me, ann)), name, me).meta)
        assertEquals("Ann Lee and Bob are in the huddle", huddleNotice(live(listOf(ann, bob)), name, me).meta)
        // Everyone left, but the huddle hasn't been closed yet: no names, no length.
        val empty = huddleNotice(live(emptyList(), joined = listOf(ann)), name, me)
        assertEquals("", empty.meta)
        assertEquals(emptyList<String>(), empty.people)
        val declined = huddleNotice(live(listOf(ann), declined = listOf(bob, me)), name, me)
        assertEquals("Bob and you declined", declined.declined)
    }

    @Test fun endedNoticeListsParticipantsAndLength() {
        val notice = huddleNotice(ended("2026-12-14T10:05:00Z", listOf(ann, me, bob)), name, me)
        assertFalse(notice.live)
        assertEquals("Huddle ended", notice.title)
        assertEquals("Lasted 5 min · Ann Lee, Bob and you", notice.meta)
        assertEquals(listOf(ann, me, bob), notice.people)
        assertEquals("Ann Lee", huddleNotice(ended(start, listOf(ann)), name, me).meta)
        assertEquals("Lasted 1 h", huddleNotice(ended("2026-12-14T11:00:00Z"), name, me).meta)
        assertEquals("", huddleNotice(ended(start), name, me).meta)
        assertEquals("Cy declined", huddleNotice(ended(start, listOf(ann), listOf(cy)), name, me).declined)
    }

    private fun notice(state: HuddleState?, replies: Int) = Message("a3c1f9d2-6b7e-4f0a-9c3d-2e1b5a7f8c90", ann,
        Person(ann, "Ann", "a@example.test"), "Started a huddle", start, replyCount = replies, huddle = true, huddleState = state)

    @Test fun chatAndJoinActions() {
        assertEquals("Chat", huddleChat(notice(live(listOf(ann)), 0)))
        assertEquals("1 message", huddleChat(notice(live(listOf(ann)), 1)))
        assertEquals("3 messages", huddleChat(notice(ended(start), 3)))
        // An ended huddle offers its chat only if anything was said in it.
        assertNull(huddleChat(notice(ended(start), 0)))
        assertNull(huddleChat(notice(null, 0)))
        // Join (native audio) or Leave while this phone is in it, plus Open in browser.
        val join = callActions(live(listOf(ann)), callsEnabled = true, here = false)
        assertTrue(join.join && !join.leave && join.browser)
        val leave = callActions(live(listOf(ann, me)), callsEnabled = true, here = true)
        assertTrue(!leave.join && leave.leave && leave.browser)
        // In it from another device: this phone can still join, which moves the call here.
        assertTrue(callActions(live(listOf(ann, me)), callsEnabled = true, here = false).join)
        for (none in listOf(callActions(live(listOf(ann)), callsEnabled = false, here = false),
            callActions(ended(start, listOf(ann)), callsEnabled = true, here = true))) {
            assertFalse(none.join || none.leave || none.browser)
        }
    }

    @Test fun joinUrlUsesOnlyTheSelectedOriginAndCheckedIds() {
        val origin = Origin.parse("https://team.example:8443")!!
        val channel = Conversation(ann, "channel", "general", "", false, listOf(me), true)
        assertEquals("https://team.example:8443/channels/$ann/huddle", huddleUrl(origin, channel))
        assertEquals("https://team.example:8443/dm/$ann/huddle", huddleUrl(origin, channel.copy(kind = "dm")))
        assertEquals("https://team.example:8443/dm/$ann/huddle", huddleUrl(origin, ann, direct = true))
        assertThrows(IllegalArgumentException::class.java) { huddleUrl(origin, channel.copy(id = "../../login")) }
        assertThrows(IllegalArgumentException::class.java) { huddleUrl(origin, "https://evil.test", direct = false) }
    }

    @Test fun decodesHuddleStateAndConfigWithSafeDefaults() {
        val author = """{"id":"$ann","name":"Ann","email":"a@example.test","portrait":null}"""
        val base = """"id":"$bob","conversationId":"$cy","author":$author,"markdown":"Started a huddle","createdAt":"$start","editedAt":null,"mentionIds":[]"""
        val old = json.decodeFromString<Message>("""{$base,"huddle":true}""")
        assertNull(old.huddleState)
        assertNull(old.threadRootId)
        assertFalse(old.threadOnly)
        val state = """{"startedAt":"$start","endedAt":null,"participantIds":["$ann","$me"],"activeIds":["$ann"],"declinedIds":["$dee"]}"""
        val current = json.decodeFromString<Message>("""{$base,"huddle":true,"huddleState":$state,"replyCount":2}""")
        assertEquals(HuddleState(start, null, listOf(ann, me), listOf(ann), listOf(dee)), current.huddleState)
        assertTrue(current.huddleState!!.live)
        assertEquals("2 messages", huddleChat(current))
        val reply = json.decodeFromString<Message>("""{$base,"replyTo":null,"threadRootId":"$dee","threadOnly":true}""")
        assertEquals(dee, reply.threadRootId)
        assertEquals(dee, reply.threadRoot)
        assertTrue(reply.threadOnly)
        assertEquals(bob, old.threadRoot)

        val legacy = json.decodeFromString<ServerConfig>("""{"name":"Team","push":{"ios":true,"android":true}}""")
        assertFalse(legacy.callsEnabled)
        assertFalse(legacy.push.rings)
        assertFalse(legacy.rings(pushAvailable = true, legacy.pushMode(relay = null)))
        val ringing = json.decodeFromString<ServerConfig>("""{"name":"Team","callsEnabled":true,"push":{"ios":false,"android":true,"rings":true}}""")
        assertTrue(ringing.callsEnabled)
        assertTrue(ringing.rings(pushAvailable = true, ringing.pushMode(relay = null)))
        assertFalse(ringing.rings(pushAvailable = false, ringing.pushMode(relay = null)))
        // A server that can't reach this app doesn't ring it either.
        val unreachable = ringing.copy(push = Capabilities(android = false, rings = true))
        assertFalse(unreachable.rings(pushAvailable = true, unreachable.pushMode(relay = null)))
    }
}
