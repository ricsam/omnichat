package io.github.ricsam.omnichat

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import java.time.Instant

// `rings` (from servers after 0.3.0): devices may register to ring for direct message huddles.
// From 0.5.0 (docs/push-protocol.md): `encrypted` servers take content keys, `relay` names the push
// relay a server delivers through and the server's signing key, and `fcm` the only app its own
// Firebase account reaches.
@Serializable
data class Capabilities(
    val android: Boolean = false,
    val rings: Boolean = false,
    val encrypted: Boolean = false,
    val relay: RelayInfo? = null,
    val fcm: FcmTarget? = null,
)

@Serializable
data class RelayInfo(val url: String? = null, val serverKey: String? = null)

@Serializable
data class FcmTarget(val packageName: String? = null)

@Serializable
data class LoginProvider(val id: String, val label: String)

// The server's public configuration (GET /api/config). `name` is the server's name; a server with
// workspaces names each of them in GET /api/workspaces.
@Serializable
data class ServerConfig(
    val name: String,
    val push: Capabilities = Capabilities(),
    val providers: List<LoginProvider> = emptyList(),
    val mobileOidc: Boolean = false,
    val callsEnabled: Boolean = false,
) {
    // How this server's push reaches this build, if at all.
    fun pushMode(relay: RelayConfig? = RelayConfig.compiled, app: String = BuildConfig.APPLICATION_ID) =
        pushMode(push, app, relay)

    // Older servers reject a registration that asks for rings: ask only when advertised.
    fun rings(pushAvailable: Boolean, mode: PushMode) = pushAvailable && push.rings && mode != PushMode.NONE
}

@Serializable
data class Person(
    val id: String,
    val name: String,
    val email: String,
    // "admin" for server administrators, who act as owners in every workspace.
    val role: String? = null,
    // Directory listings on servers with workspaces: the person's role in each workspace I share
    // with them, by workspace ID.
    val workspaces: Map<String, String> = emptyMap(),
) {
    val serverAdmin get() = role == "admin"
}

@Serializable
data class Conversation(
    val id: String,
    val kind: String,
    val name: String,
    val description: String,
    @SerialName("private") val restricted: Boolean,
    val memberIds: List<String>,
    val joined: Boolean,
    val unreadCount: Int = 0,
    val mentionCount: Int = 0,
    val firstUnreadId: String? = null,
    val muted: Boolean = false,
    // From servers with workspaces; older ones send none of these.
    val workspaceId: String? = null,
    val topic: String? = null,
    // Channel managers, a subset of memberIds.
    val managerIds: List<String> = emptyList(),
    // Archived channels are read-only; their members keep the history.
    val archived: Boolean = false,
    val archivedAt: String? = null,
    val defaultChannel: Boolean = false,
    // "managers": only channel managers, owners and admins post; everyone can reply in threads.
    val posting: String? = null,
    val createdBy: String? = null,
) {
    val direct get() = kind == "dm"

    fun isSelf(me: String): Boolean = direct && memberIds.none { it != me }

    fun title(people: Map<String, Person>, me: String): String {
        if (!direct) return name
        val others = memberIds.filterNot { it == me }
        if (others.isEmpty()) return people[me]?.name?.let { "$it (you)" } ?: "Just you"
        return others.joinToString(", ") {
            people[it]?.name ?: "Former member"
        }
    }

    fun avatarName(people: Map<String, Person>, me: String): String =
        if (isSelf(me)) people[me]?.name ?: "Just you" else title(people, me)
}

// A workspace on a server that has them (0.7.0 and later), as GET /api/workspaces lists it. One account
// belongs to several, like Slack's Enterprise Grid, with a role in each.
@Serializable
data class Workspace(
    val id: String,
    val name: String,
    val description: String = "",
    val primaryOwnerId: String? = null,
    // "open": anyone with an account can join; "invite": owners and admins add people.
    val joinMode: String? = null,
    // Who creates channels: "members" (everyone but guests) or "admins" (owners and admins).
    val channelCreation: String? = null,
    val channelArchiving: String? = null,
    val defaultForNewAccounts: Boolean = false,
    val memberCount: Int = 0,
    // My role: owner, admin, member or guest; null where I'm not a member.
    val role: String? = null,
    val createdAt: String? = null,
)

// Mine in the order I joined them, and those I may join.
@Serializable
data class WorkspaceList(val workspaces: List<Workspace> = emptyList(), val joinable: List<Workspace> = emptyList())

@Serializable
data class Quote(val id: String, val authorName: String, val excerpt: String)

@Serializable
data class Attachment(val name: String)

@Serializable
data class Reaction(val emoji: String, val userIds: List<String>)

// Huddle notices carry their huddle's state from server 0.3.0. Huddles from before Omnichat
// tracked their end have endedAt equal to startedAt: their length is unknown.
@Serializable
data class HuddleState(
    val startedAt: String,
    // Null while anyone is connected.
    val endedAt: String? = null,
    // Everyone who joined, in the order they first joined.
    val participantIds: List<String> = emptyList(),
    // Who is connected now; empty once the huddle has ended.
    val activeIds: List<String> = emptyList(),
    // Members who chose not to answer and have not joined.
    val declinedIds: List<String> = emptyList(),
) {
    val live get() = endedAt == null
}

@Serializable
data class Message(
    val id: String,
    val conversationId: String,
    val author: Person,
    val markdown: String,
    val createdAt: String,
    val editedAt: String? = null,
    val attachments: List<Attachment> = emptyList(),
    val reactions: List<Reaction> = emptyList(),
    val replyTo: Quote? = null,
    val replyCount: Int = 0,
    val pinned: Boolean = false,
    val giphyId: String? = null,
    val huddle: Boolean = false,
    // A reply's thread root. Servers from 0.3.0 mark replies kept out of the history as threadOnly.
    val threadRootId: String? = null,
    val threadOnly: Boolean = false,
    val huddleState: HuddleState? = null,
) {
    // The thread a message belongs to: its own, or for a reply its root's.
    val threadRoot get() = threadRootId ?: id

    fun body(): String = buildList {
        if (markdown.isNotBlank()) add(displayMentions(markdown))
        if (huddle && markdown.isBlank()) add("Started a huddle")
        if (giphyId != null) add("GIF · GIPHY")
        attachments.forEach { add("File · ${it.name}") }
    }.joinToString("\n")
}

private val mention = Regex("""@\[([^\]\r\n]{1,100})]\(mention:([a-fA-F0-9-]{36})\)""")
fun displayMentions(text: String): String = mention.replace(text) { "@${it.groupValues[1]}" }

@Serializable
data class Page(val messages: List<Message>, val hasMore: Boolean) {
    // The server returns a chronological window. Replace its overlap rather than appending:
    // this incorporates edits, reactions and deletions, and never bridges a gap after a long sleep.
    fun refreshed(latest: Page): Page {
        if (!latest.hasMore) return latest
        val start = messages.indexOfFirst { it.id == latest.messages.firstOrNull()?.id }
        if (start < 0) return latest
        return Page(messages.take(start) + latest.messages, hasMore)
    }

    fun older(page: Page) = Page((page.messages + messages).distinctBy { it.id }, page.hasMore)

    // Put a newer copy of a loaded message in place, such as a thread root or a huddle notice.
    fun updated(message: Message) = copy(messages = messages.map { if (it.id == message.id) message else it })
}

@Serializable
data class ThreadPage(val root: Message, val messages: List<Message>, val hasMore: Boolean)

// An open thread: its root and the replies loaded from the start, without gaps. While more pages
// remain, replies sent from this device wait in `sent`, after the gap, so they never advance
// the paging cursor past replies nobody has loaded yet.
data class ThreadLog(
    val root: Message,
    val replies: List<Message>,
    val hasMore: Boolean,
    val sent: List<Message> = emptyList(),
) {
    // The divider: the root's count while more pages remain, else what is loaded.
    val count get() = if (hasMore) root.replyCount else replies.size

    // A poll re-fetches the first page while everything loaded fits in it (picking up edits,
    // reactions, deletions and the root's state); otherwise it asks for what follows.
    val pollAfter get() = if (replies.size <= POLL_LIMIT) null else replies.last().id

    fun has(id: String) = root.id == id || replies.any { it.id == id } || sent.any { it.id == id }

    // The next page, after the last loaded reply.
    fun more(page: ThreadPage) = merged(page.root, (replies + page.messages).distinctBy { it.id }, page.hasMore)

    // The first page replaces everything loaded.
    fun refreshed(page: ThreadPage) = merged(page.root, page.messages, page.hasMore)

    fun polled(page: ThreadPage, after: String?) = if (after == null) refreshed(page) else more(page)

    private fun merged(root: Message, replies: List<Message>, hasMore: Boolean): ThreadLog {
        val loaded = replies.mapTo(HashSet()) { it.id }
        return ThreadLog(root, replies, hasMore, if (hasMore) sent.filterNot { it.id in loaded } else emptyList())
    }

    // A reply this device sent, deduplicated by ID.
    fun added(message: Message): ThreadLog {
        if (has(message.id)) return this
        val counted = root.copy(replyCount = root.replyCount + 1)
        return if (hasMore) copy(root = counted, sent = sent + message) else copy(root = counted, replies = replies + message)
    }

    fun updated(change: (Message) -> Message) = ThreadLog(change(root), replies.map(change), hasMore, sent.map(change))

    companion object {
        const val PAGE = 50
        const val POLL_LIMIT = 100
        fun of(page: ThreadPage) = ThreadLog(page.root, page.messages, page.hasMore)
    }
}

@Serializable
data class Preferences(val dndUntil: String?) {
    val paused get() = dndUntil?.let { runCatching { Instant.parse(it).isAfter(Instant.now()) }.getOrNull() } == true
}

// One encrypted record: there is no freestanding cookie, last login or global push preference
// to pair accidentally with the next server or account. Don't print any of it to Android logs.
@Serializable
data class Session(
    val server: String,
    val userId: String,
    val cookie: String,
    val expiresAt: Long,
    // The FCM token registered with the server: null while push is off.
    val pushToken: String? = null,
    // Whether the push registration asked the server to ring this device for huddles.
    val pushRings: Boolean = false,
    // Encrypted push (servers from 0.5.0): "direct" or "relay", null for plaintext pushes; the
    // server key sealed into a relay registration; when the server last took the registration.
    val pushMode: String? = null,
    val pushServerKey: String? = null,
    val pushAt: Long = 0,
    // The content key the server encrypts with, and previous ones that still decrypt.
    val pushKey: ContentKey? = null,
    val pushOldKeys: List<ContentKey> = emptyList(),
) {
    override fun toString() = "Session(redacted)"
    fun current() = expiresAt > System.currentTimeMillis()
}
