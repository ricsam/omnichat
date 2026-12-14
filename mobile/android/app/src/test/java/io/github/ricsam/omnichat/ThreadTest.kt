package io.github.ricsam.omnichat

import org.junit.Assert.*
import org.junit.Test

class ThreadTest {
    private val room = "689d6bf4-f77f-4fe7-8fd5-a091cf20d124"
    private val person = Person("10fae36d-211d-473e-8ee8-e4fcb2f20536", "Pat", "pat@example.test")
    private val root = message("root", replies = 3)

    private fun message(id: String, replies: Int = 0, text: String = id, only: Boolean = true) =
        Message(id, room, person, text, "2026-12-14T10:00:00Z", replyCount = replies,
            threadRootId = if (id == "root") null else "root", threadOnly = id != "root" && only)

    private fun replies(vararg ids: String) = ids.map { message(it) }
    private fun numbered(count: Int, from: Int = 0) = (from until from + count).map { message("r$it") }

    @Test fun pagesAppendAndRefreshReplacesTheFirstPage() {
        val first = ThreadLog.of(ThreadPage(root, replies("a", "b"), hasMore = true))
        assertEquals(3, first.count)
        assertNull(first.pollAfter)
        val more = first.more(ThreadPage(root.copy(replyCount = 4), replies("b", "c", "d"), hasMore = false))
        assertEquals(listOf("a", "b", "c", "d"), more.replies.map { it.id })
        assertFalse(more.hasMore)
        assertEquals(4, more.count)

        // Everything loaded fits in the first page: replace it, picking up edits, reactions,
        // deletions and the root's state.
        val edited = message("a", text = "edited").copy(reactions = listOf(Reaction("👍", listOf(person.id))))
        val polled = more.polled(ThreadPage(root.copy(replyCount = 3, pinned = true), listOf(edited, message("c"), message("e")), false), null)
        assertEquals(listOf(edited, message("c"), message("e")), polled.replies)
        assertTrue(polled.root.pinned)
        assertEquals(3, polled.count)
    }

    @Test fun largeThreadsPollOnlyWhatFollowsTheLastReply() {
        val big = ThreadLog(root.copy(replyCount = 101), numbered(101), hasMore = false)
        assertEquals("r100", big.pollAfter)
        val polled = big.polled(ThreadPage(root.copy(replyCount = 102), listOf(message("r100"), message("r101")), false), "r100")
        assertEquals(102, polled.replies.size)
        assertEquals("r101", polled.replies.last().id)
        assertEquals(102, polled.root.replyCount)
        assertNull(ThreadLog(root, numbered(100), true).pollAfter)
    }

    @Test fun sentRepliesWaitAfterTheGapUntilPagingReachesThem() {
        val complete = ThreadLog.of(ThreadPage(root, replies("a"), hasMore = false))
        val appended = complete.added(message("mine"))
        assertEquals(listOf("a", "mine"), appended.replies.map { it.id })
        assertEquals(4, appended.root.replyCount)
        assertSame(appended, appended.added(message("mine")))

        val partial = ThreadLog.of(ThreadPage(root.copy(replyCount = 60), numbered(50), hasMore = true))
        val waiting = partial.added(message("mine"))
        assertEquals(50, waiting.replies.size)
        assertEquals(listOf("mine"), waiting.sent.map { it.id })
        assertEquals(61, waiting.count)
        assertTrue(waiting.has("mine"))
        // The cursor stays at the last contiguous reply.
        assertEquals("r49", waiting.replies.last().id)
        val stillMissing = waiting.more(ThreadPage(root.copy(replyCount = 61), numbered(10, 50), hasMore = true))
        assertEquals(listOf("mine"), stillMissing.sent.map { it.id })
        val reached = stillMissing.more(ThreadPage(root.copy(replyCount = 61), listOf(message("mine")), hasMore = false))
        assertEquals(emptyList<Message>(), reached.sent)
        assertEquals("mine", reached.replies.last().id)
        assertEquals(61, reached.replies.size)
        // A refresh that already contains it drops the waiting copy.
        val refreshed = waiting.refreshed(ThreadPage(root, numbered(50) + message("mine"), hasMore = true))
        assertEquals(emptyList<Message>(), refreshed.sent)
    }

    @Test fun positionsDividerAndEmptyTexts() {
        val log = ThreadLog(root, replies("a", "b"), hasMore = true, sent = replies("c"))
        assertEquals(0, threadIndex(log, "root"))
        assertEquals(1, threadIndex(log, "a"))
        assertEquals(2, threadIndex(log, "b"))
        assertEquals(4, threadIndex(log, "c"))
        assertEquals(3, threadIndex(log.copy(hasMore = false), "c"))
        assertEquals(-1, threadIndex(log, "zzz"))
        assertEquals(-1, threadIndex(log, null))

        // While more pages remain the root's count says how many replies there are.
        assertEquals("3 replies", threadDivider(log))
        assertEquals("2 replies", threadDivider(log.copy(hasMore = false, sent = emptyList())))
        assertEquals("1 reply", threadDivider(ThreadLog(root, replies("a"), false)))
        assertEquals("0 replies", threadDivider(ThreadLog(root, emptyList(), false)))
        val huddle = root.copy(huddle = true)
        assertEquals("1 message", threadDivider(ThreadLog(huddle, replies("a"), false)))
        assertEquals("0 messages", threadDivider(ThreadLog(huddle, emptyList(), false)))
        assertEquals("Be the first to reply.", threadEmpty(root))
        assertEquals("No messages yet. Everyone in this conversation can read the huddle chat, also after the huddle ends.",
            threadEmpty(huddle))
        assertEquals("1 reply", replies(1))
        assertEquals("12 replies", replies(12))
    }

    @Test fun alsoSendWording() {
        val channel = Conversation(room, "channel", "design", "", false, listOf(person.id), true)
        assertEquals("Also send to #design", alsoSendLabel(channel))
        assertEquals("Also sent to #design", alsoSentNote(channel))
        val dm = channel.copy(kind = "dm", name = "")
        assertEquals("Also send as direct message", alsoSendLabel(dm))
        assertEquals("Also sent as direct message", alsoSentNote(dm))
    }

    @Test fun onlyAnInvalidFieldsRefusalOfThreadOnlyMeansAnOlderServer() {
        // Thread-only by default; also-sent replies and servers known to predate it send no field.
        assertTrue(keepsInThread(supported = true, alsoSend = false))
        assertFalse(keepsInThread(supported = true, alsoSend = true))
        assertFalse(keepsInThread(supported = false, alsoSend = false))
        assertFalse(keepsInThread(supported = false, alsoSend = true))
        val old = HttpFailure(400, INVALID_FIELDS)
        assertTrue(predatesThreadOnly(old, sentThreadOnly = true))
        assertFalse(predatesThreadOnly(old, sentThreadOnly = false))
        assertFalse(predatesThreadOnly(HttpFailure(400, "Only a reply can stay in its thread"), true))
        assertFalse(predatesThreadOnly(HttpFailure(400), true))
        assertFalse(predatesThreadOnly(HttpFailure(422, INVALID_FIELDS), true))
        assertFalse(predatesThreadOnly(IllegalStateException(INVALID_FIELDS), true))
        assertTrue(invalidCursor(HttpFailure(400, INVALID_CURSOR)))
        assertFalse(invalidCursor(HttpFailure(404, INVALID_CURSOR)))
        assertFalse(invalidCursor(HttpFailure(400, INVALID_FIELDS)))
        assertEquals("This server shows every thread reply in the conversation. Send again to post it there.", THREAD_ONLY_NOTE)
    }

    @Test fun updatesKeepTheirPlaceInHistoryAndThread() {
        val page = Page(listOf(message("x"), root, message("y")), hasMore = true)
        val counted = root.copy(replyCount = 9)
        assertEquals(listOf(message("x"), counted, message("y")), page.updated(counted).messages)
        assertEquals(page, page.updated(message("elsewhere")))
        val log = ThreadLog(root, replies("a"), true, replies("b"))
        val changed = log.updated { it.copy(markdown = "changed") }
        assertTrue((listOf(changed.root) + changed.replies + changed.sent).all { it.markdown == "changed" })
    }
}
