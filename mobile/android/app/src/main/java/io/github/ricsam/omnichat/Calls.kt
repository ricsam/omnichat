package io.github.ricsam.omnichat

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.serialization.Serializable
import java.net.URI
import java.time.Instant
import java.time.OffsetDateTime

// Huddle calls and rings: the rules mirror the web client (frontend/huddle-state.ts,
// Huddle.tsx and IncomingHuddle.tsx) and docs/push.md "Huddle rings".

// How long a phone rings for a huddle before it counts as unanswered.
const val RING_MS = 30_000L
// A ring push for a huddle that started longer ago than this is stale and doesn't ring.
const val RING_STALE_MS = 60_000L
// Until the notice has been fetched, the ring names nobody.
const val RING_PLACEHOLDER = "Omnichat huddle"
// Waits before each POST /call/connected attempt.
val ANNOUNCE_WAITS = listOf(0L, 500L, 1_500L)

// What POST /api/conversations/:id/call grants: a short-lived LiveKit token for one room.
// Not a data class: keep the token out of toString().
@Serializable
class CallGrant(val token: String, val url: String, val room: String)

private val jwt = Regex("[A-Za-z0-9_.-]{20,8192}")

// LiveKit signalling must use TLS. The address comes from the signed-in server, never a push.
fun validCallUrl(url: String): Boolean {
    if (url.length > 2048) return false
    val uri = runCatching { URI(url) }.getOrNull() ?: return false
    return uri.scheme.equals("wss", ignoreCase = true) && !uri.host.isNullOrEmpty() &&
        uri.rawUserInfo == null && uri.rawFragment == null
}

fun validGrant(grant: CallGrant) =
    jwt.matches(grant.token) && validCallUrl(grant.url) && grant.room.isNotBlank() && grant.room.length <= 512

internal fun parseInstant(text: String): Instant? =
    runCatching { Instant.parse(text) }.getOrNull() ?: runCatching { OffsetDateTime.parse(text).toInstant() }.getOrNull()

/** Clock-style time since a huddle started, such as 4:05 or 1:02:09. */
fun elapsed(startedAt: String, now: Instant): String =
    elapsed(parseInstant(startedAt)?.toEpochMilli() ?: now.toEpochMilli(), now.toEpochMilli())

fun elapsed(since: Long, now: Long): String {
    val seconds = maxOf(0L, Math.floorDiv(now - since, 1000L))
    val hours = seconds / 3600
    val minutes = seconds / 60 % 60
    val clock = if (hours > 0) "$hours:${minutes.toString().padStart(2, '0')}" else minutes.toString()
    return "$clock:${(seconds % 60).toString().padStart(2, '0')}"
}

/** What the caller sees while nobody else has joined a direct message huddle. */
fun callStatus(state: HuddleState?, others: List<String>, name: (String) -> String, now: Instant): String? {
    if (state == null || !state.endedAt.isNullOrEmpty() || others.isEmpty()) return null
    if (others.any { it in state.activeIds }) return null
    val waiting = others.filter { it !in state.declinedIds }
    if (waiting.isEmpty()) return "${nameList(others, name, "")} declined"
    val started = parseInstant(state.startedAt)
    val ringing = started != null && now.toEpochMilli() - started.toEpochMilli() < RING_MS
    val declined = others.filter { it in state.declinedIds }
    val prefix = if (declined.isNotEmpty()) "${nameList(declined, name, "")} declined. " else ""
    return if (ringing) "${prefix}Calling ${nameList(waiting, name, "")}…" else "$prefix${nameList(waiting, name, "")} didn't answer"
}

enum class RingEnd { GONE, ENDED, JOINED, DECLINED, NOT_DIRECT, STALE, UNANSWERED }

/**
 * Why a phone should stop ringing for a huddle notice, or null while it should ring: the notice
 * exists, its huddle is live, I haven't joined or declined it, it is in a direct message I belong
 * to, it started less than a minute ago and the ring hasn't gone unanswered for 30 seconds.
 */
fun ringEnd(notice: Message?, room: Conversation?, me: String, now: Instant, ringingMs: Long): RingEnd? {
    if (notice == null) return RingEnd.GONE
    val state = notice.huddleState?.takeIf { notice.huddle } ?: return RingEnd.ENDED
    if (state.endedAt != null) return RingEnd.ENDED
    if (me in state.participantIds) return RingEnd.JOINED
    if (me in state.declinedIds) return RingEnd.DECLINED
    if (room == null || room.id != notice.conversationId || !room.direct || !room.joined || me !in room.memberIds) {
        return RingEnd.NOT_DIRECT
    }
    val started = parseInstant(state.startedAt) ?: return RingEnd.STALE
    if (now.toEpochMilli() - started.toEpochMilli() >= RING_STALE_MS) return RingEnd.STALE
    if (ringingMs >= RING_MS) return RingEnd.UNANSWERED
    return null
}

// Who rings in the notification: the notice's author in a direct message, the group in a group DM.
fun ringCaller(notice: Message?, room: Conversation?, people: Map<String, Person>, me: String): String {
    if (notice == null || room == null) return RING_PLACEHOLDER
    if (room.memberIds.size > 2) return "Huddle with ${room.title(people, me)}"
    return ringAuthor(notice, people)
}

fun ringAuthor(notice: Message, people: Map<String, Person>) = people[notice.author.id]?.name ?: notice.author.name

// The incoming huddle screen shows the author over this line, like the web client's card.
fun ringDetail(notice: Message?, room: Conversation?, people: Map<String, Person>, me: String): String {
    if (notice == null || room == null) return "Incoming huddle"
    if (room.memberIds.size > 2) return "Huddle with ${room.title(people, me)}"
    return "Invites you to a huddle"
}

// The huddle's title on the call screen, like the web client's heading.
fun callHeading(room: Conversation, people: Map<String, Person>, me: String) =
    if (room.direct) "Huddle with ${room.title(people, me)}" else "Huddle in #${room.name}"

/**
 * After LiveKit connects, the server checks that this user is really in the room and starts the
 * huddle, or returns the live one: its notice, or null once deleted. The control plane can take a
 * moment to see a new participant, so 409 and 503 (and network failures) are retried after 500 ms
 * and 1.5 s.
 */
suspend fun announce(api: Api, room: String, pause: suspend (Long) -> Unit = { delay(it) }): Message? {
    var failure: Exception? = null
    for (wait in ANNOUNCE_WAITS) {
        if (wait > 0) pause(wait)
        try {
            return api.connected(room)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            failure = e
            if (e is HttpFailure && e.status != 409 && e.status != 503) break
        }
    }
    throw checkNotNull(failure)
}

// The text for a failed POST /call, worded like the web client. The server explains its own
// refusals, such as "This channel is archived".
fun callError(error: Throwable) = serverReason(error) ?: when {
    error is HttpFailure && error.status == 503 -> "Calls are not configured on this server yet."
    error is HttpFailure && error.status == 404 -> "This conversation is no longer available."
    error is HttpFailure || error is IllegalArgumentException || error is IllegalStateException -> "Unable to join this huddle."
    else -> "Unable to connect. Please try again."
}

/**
 * The huddles this phone rings for, by notice ID. A ring ends once: answered, declined or stopped
 * (ring-stop, timeout or a ring decision). Later pushes about it change nothing: a repeated or
 * late ring doesn't ring again, and the ring-stop the server also sends to the phone that
 * answered never touches that call, which the call controller owns.
 */
class RingBook(private val limit: Int = 32) {
    enum class State { RINGING, ANSWERED, DECLINED, STOPPED }

    private val rings = LinkedHashMap<String, State>()
    private val listeners = mutableSetOf<() -> Unit>()

    @Synchronized fun state(id: String) = rings[id]
    @Synchronized fun ringing(id: String) = rings[id] == State.RINGING

    // Runs while the ring still rings, so that no ending can slip in between the check and the block.
    @Synchronized fun <T> ifRinging(id: String, block: () -> T): T? = if (rings[id] == State.RINGING) block() else null

    // True when this starts ringing; false for a ring this phone already handled.
    fun ring(id: String) = change { if (id in rings) false else set(id, State.RINGING) }

    // Answering needs a ringing ring.
    fun answer(id: String) = change { rings[id] == State.RINGING && set(id, State.ANSWERED) }

    // True when the server should hear the decline: a ringing ring, or one this process forgot
    // (it restarted while the notification still offered Decline).
    fun decline(id: String) = change { (id !in rings || rings[id] == State.RINGING) && set(id, State.DECLINED) }

    // True when a ring stopped ringing. A stop that arrives first keeps a late ring silent.
    fun stop(id: String) = change {
        when (rings[id]) {
            State.RINGING -> set(id, State.STOPPED)
            null -> { set(id, State.STOPPED); false }
            else -> false
        }
    }

    private fun set(id: String, state: State): Boolean {
        rings[id] = state
        while (rings.size > limit) rings.remove(rings.keys.first())
        return true
    }

    private fun change(block: () -> Boolean): Boolean {
        val changed = synchronized(this) { block() }
        if (changed) synchronized(this) { listeners.toList() }.forEach { it() }
        return changed
    }

    @Synchronized fun listen(listener: () -> Unit) { listeners += listener }
    @Synchronized fun unlisten(listener: () -> Unit) { listeners -= listener }
}

// What a check of a ring found: why to stop (null: keep ringing), and the notice, conversation
// and directory it saw. The conversation and directory are fetched once per ring.
class RingCheck(val end: RingEnd?, val notice: Message?, val room: Conversation?, val people: Map<String, Person>)

// The notice a ring is about, or null when this account can't see it: deleted, not visible, in
// another conversation than the push said, or signed out on the server.
private suspend fun ringNotice(api: Api, conversationId: String, noticeId: String): Message? = try {
    api.thread(conversationId, noticeId, limit = 1).root.takeIf { it.id == noticeId }
} catch (e: HttpFailure) {
    if (e.status == 401 || e.status == 403 || e.status == 404) null else throw e
} catch (_: IllegalStateException) {
    null
}

// The ring decisions on fresh data. Network failures throw: keep ringing until the next check
// or the 30-second limit decides.
suspend fun checkRing(
    api: Api,
    conversationId: String,
    noticeId: String,
    me: String,
    known: RingCheck?,
    now: () -> Instant,
    ringingMs: () -> Long,
): RingCheck = coroutineScope {
    val notice = async { ringNotice(api, conversationId, noticeId) }
    val rooms = if (known == null) async { api.conversations().find { it.id == conversationId } } else null
    val directory = if (known == null) async { api.people() } else null
    val room = if (known != null) known.room else rooms?.await()
    val people = known?.people ?: directory?.await().orEmpty()
    val found = notice.await()
    RingCheck(ringEnd(found, room, me, now(), ringingMs()), found, room, people)
}
