package io.github.ricsam.omnichat

import org.junit.Assert.*
import org.junit.Test
import java.time.Instant

class CallTest {
    private val me = "10fae36d-211d-473e-8ee8-e4fcb2f20536"
    private val ann = "689d6bf4-f77f-4fe7-8fd5-a091cf20d124"
    private val bob = "ed728a01-9a7a-4b9b-a2ff-56e224120679"
    private val dm = "64e0c596-a3f1-4f5c-b9d2-8b2f6f60ddfb"
    private val notice = "a3c1f9d2-6b7e-4f0a-9c3d-2e1b5a7f8c90"
    private val start = Instant.parse("2026-12-14T10:00:00Z")
    private val people = listOf(Person(me, "Robin", "r@example.test"), Person(ann, "Ann Lee", "a@example.test"),
        Person(bob, "Bob", "b@example.test")).associateBy { it.id }
    private val name = { id: String -> personName(people, id) }
    private val direct = Conversation(dm, "dm", "", "", true, listOf(me, ann), true)

    private fun state(active: List<String> = listOf(ann), joined: List<String> = active, declined: List<String> = emptyList(),
        ended: String? = null) = HuddleState(start.toString(), ended, joined, active, declined)

    private fun huddle(state: HuddleState? = state(), conversation: String = dm) =
        Message(notice, conversation, Person(ann, "Ann (old name)", "a@example.test"), "Started a huddle", start.toString(),
            huddle = true, huddleState = state)

    @Test fun aHuddleAsksForTheMicrophoneAndOnNewerAndroidForNotifications() {
        assertEquals(listOf("android.permission.RECORD_AUDIO"), huddlePermissions(32))
        assertEquals(listOf("android.permission.RECORD_AUDIO", "android.permission.POST_NOTIFICATIONS"), huddlePermissions(33))
    }

    @Test fun elapsedMatchesTheWebClock() {
        fun at(seconds: Double) = start.plusMillis((seconds * 1000).toLong())
        assertEquals("0:00", elapsed(start.toString(), start))
        assertEquals("0:59", elapsed(start.toString(), at(59.9)))
        assertEquals("4:05", elapsed(start.toString(), at(245.0)))
        assertEquals("59:59", elapsed(start.toString(), at(3599.0)))
        assertEquals("1:00:00", elapsed(start.toString(), at(3600.0)))
        assertEquals("1:02:09", elapsed(start.toString(), at(3729.0)))
        // A phone clock behind the server's never shows negative time.
        assertEquals("0:00", elapsed(start.toString(), at(-5.0)))
        assertEquals("0:00", elapsed("not a date", at(100.0)))
        assertEquals("1:40", elapsed(start.toEpochMilli(), at(100.0).toEpochMilli()))
    }

    @Test fun callStatusMatchesTheWebClient() {
        val soon = start.plusSeconds(5)
        val late = start.plusSeconds(31)
        val ringing = state(active = listOf(me))
        assertEquals("Calling Ann Lee…", callStatus(ringing, listOf(ann), name, soon))
        assertEquals("Ann Lee didn't answer", callStatus(ringing, listOf(ann), name, late))
        assertEquals("Ann Lee declined", callStatus(state(active = listOf(me), declined = listOf(ann)), listOf(ann), name, soon))
        assertEquals("Ann Lee declined. Calling Bob…",
            callStatus(state(active = listOf(me), declined = listOf(ann)), listOf(ann, bob), name, soon))
        assertEquals("Ann Lee declined. Bob didn't answer",
            callStatus(state(active = listOf(me), declined = listOf(ann)), listOf(ann, bob), name, late))
        // Someone answered, the huddle ended, or there is nobody to call.
        assertNull(callStatus(state(active = listOf(me, ann)), listOf(ann), name, soon))
        assertNull(callStatus(state(ended = start.plusSeconds(9).toString()), listOf(ann), name, soon))
        assertNull(callStatus(ringing, emptyList(), name, soon))
        assertNull(callStatus(null, listOf(ann), name, soon))
    }

    @Test fun ringsOnlyForAFreshLiveDirectHuddleIHaventAnswered() {
        val now = start.plusSeconds(3)
        assertNull(ringEnd(huddle(), direct, me, now, ringingMs = 1_000))
        assertEquals(RingEnd.GONE, ringEnd(null, direct, me, now, 0))
        assertEquals(RingEnd.ENDED, ringEnd(huddle(state(ended = now.toString())), direct, me, now, 0))
        assertEquals(RingEnd.ENDED, ringEnd(huddle(null), direct, me, now, 0))
        assertEquals(RingEnd.ENDED, ringEnd(huddle().copy(huddle = false), direct, me, now, 0))
        // Joined on another device (even after leaving again), or declined anywhere.
        assertEquals(RingEnd.JOINED, ringEnd(huddle(state(active = listOf(ann), joined = listOf(ann, me))), direct, me, now, 0))
        assertEquals(RingEnd.DECLINED, ringEnd(huddle(state(declined = listOf(me))), direct, me, now, 0))
        // Only direct messages this account belongs to ring.
        assertEquals(RingEnd.NOT_DIRECT, ringEnd(huddle(), null, me, now, 0))
        assertEquals(RingEnd.NOT_DIRECT, ringEnd(huddle(), direct.copy(kind = "channel"), me, now, 0))
        assertEquals(RingEnd.NOT_DIRECT, ringEnd(huddle(), direct.copy(memberIds = listOf(ann, bob)), me, now, 0))
        assertEquals(RingEnd.NOT_DIRECT, ringEnd(huddle(), direct.copy(joined = false), me, now, 0))
        assertEquals(RingEnd.NOT_DIRECT, ringEnd(huddle(conversation = bob), direct, me, now, 0))
        // A stale push doesn't ring, and a ring stops unanswered after 30 seconds.
        assertEquals(RingEnd.STALE, ringEnd(huddle(), direct, me, start.plusSeconds(60), 0))
        assertNull(ringEnd(huddle(), direct, me, start.plusSeconds(59), 0))
        assertEquals(RingEnd.STALE, ringEnd(huddle(state().copy(startedAt = "yesterday")), direct, me, now, 0))
        assertEquals(RingEnd.UNANSWERED, ringEnd(huddle(), direct, me, now, RING_MS))
        assertNull(ringEnd(huddle(), direct, me, now, RING_MS - 1))
    }

    @Test fun callersHeadingsAndErrors() {
        assertEquals("Omnichat huddle", ringCaller(null, direct, people, me))
        assertEquals("Omnichat huddle", ringCaller(huddle(), null, people, me))
        // The directory name wins over the name the message carried.
        assertEquals("Ann Lee", ringCaller(huddle(), direct, people, me))
        assertEquals("Invites you to a huddle", ringDetail(huddle(), direct, people, me))
        val group = direct.copy(memberIds = listOf(me, ann, bob))
        assertEquals("Huddle with Ann Lee, Bob", ringCaller(huddle(), group, people, me))
        assertEquals("Huddle with Ann Lee, Bob", ringDetail(huddle(), group, people, me))
        assertEquals("Ann Lee", ringAuthor(huddle(), people))
        assertEquals("Ann (old name)", ringAuthor(huddle(), emptyMap()))
        assertEquals("Incoming huddle", ringDetail(null, null, people, me))
        assertEquals("Huddle with Ann Lee", callHeading(direct, people, me))
        assertEquals("Huddle in #design", callHeading(direct.copy(kind = "channel", name = "design"), people, me))
        assertEquals("Calls are not configured on this server yet.", callError(HttpFailure(503)))
        assertEquals("This conversation is no longer available.", callError(HttpFailure(404)))
        assertEquals("Unable to join this huddle.", callError(HttpFailure(409)))
        assertEquals("Unable to join this huddle.", callError(IllegalArgumentException()))
        assertEquals("Unable to connect. Please try again.", callError(java.io.IOException()))
    }

    @Test fun grantsNeedTlsAndAToken() {
        val token = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl"
        assertTrue(validGrant(CallGrant(token, "wss://livekit.example.org", "omnichat-$dm")))
        assertTrue(validCallUrl("wss://livekit.example.org:7880/base"))
        assertTrue(validCallUrl("WSS://[2001:db8::1]:443"))
        for (bad in listOf("ws://livekit.example.org", "https://livekit.example.org", "wss://", "wss://user:pw@livekit.example.org",
            "wss://livekit.example.org/#x", "wss://live kit.example.org", "livekit.example.org", "", "wss://" + "a".repeat(2050))) {
            assertFalse(bad, validCallUrl(bad))
        }
        assertFalse(validGrant(CallGrant("", "wss://livekit.example.org", "room")))
        assertFalse(validGrant(CallGrant("$token token", "wss://livekit.example.org", "room")))
        assertFalse(validGrant(CallGrant(token, "wss://livekit.example.org", " ")))
        assertFalse(CallGrant(token, "wss://livekit.example.org", "room").toString().contains(token))
    }

    @Test fun ringStopEndsOnlyARingThatIsStillRinging() {
        val book = RingBook(limit = 4)
        var changes = 0
        book.listen { changes++ }
        assertTrue(book.ring("a"))
        assertTrue(book.ringing("a"))
        // A repeated push doesn't ring again.
        assertFalse(book.ring("a"))
        assertTrue(book.stop("a"))
        assertFalse(book.ringing("a"))
        assertEquals(RingBook.State.STOPPED, book.state("a"))
        assertFalse(book.ring("a"))
        // Answered: the ring-stop the server also sends to this phone changes nothing.
        assertTrue(book.ring("b"))
        assertTrue(book.answer("b"))
        assertFalse(book.stop("b"))
        assertFalse(book.decline("b"))
        assertEquals(RingBook.State.ANSWERED, book.state("b"))
        // Declined: answering afterwards is refused, so a stale tap never joins.
        assertTrue(book.ring("c"))
        assertTrue(book.decline("c"))
        assertFalse(book.answer("c"))
        assertEquals(RingBook.State.DECLINED, book.state("c"))
        // A stop that arrives before its ring keeps the late ring silent.
        assertFalse(book.stop("d"))
        assertFalse(book.ring("d"))
        assertEquals(RingBook.State.STOPPED, book.state("d"))
        // A ring this process forgot (it restarted) is declined once; it can't be answered.
        assertTrue(book.decline("e"))
        assertFalse(book.decline("e"))
        assertFalse(book.answer("f"))
        assertNull(book.state("f"))
        // Bounded: the oldest are forgotten.
        assertNull(book.state("a"))
        assertEquals(RingBook.State.ANSWERED, book.state("b"))
        // Showing a ring happens only while it rings.
        assertTrue(book.ring("g"))
        assertEquals(1, book.ifRinging("g") { 1 })
        assertNull(book.ifRinging("c") { 1 })
        assertNull(book.ifRinging("unknown") { 1 })
        assertEquals(8, changes)
    }
}
