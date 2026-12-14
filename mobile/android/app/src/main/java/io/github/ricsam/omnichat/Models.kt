package io.github.ricsam.omnichat

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import java.time.Instant

@Serializable
data class Capabilities(val android: Boolean = false)

@Serializable
data class LoginProvider(val id: String, val label: String)

@Serializable
data class Workspace(
    val name: String,
    val push: Capabilities = Capabilities(),
    val providers: List<LoginProvider> = emptyList(),
    val mobileOidc: Boolean = false,
)

@Serializable
data class Person(val id: String, val name: String, val email: String)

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

@Serializable
data class Quote(val id: String, val authorName: String, val excerpt: String)

@Serializable
data class Attachment(val name: String)

@Serializable
data class Reaction(val emoji: String, val userIds: List<String>)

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
) {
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
}

@Serializable
data class Preferences(val dndUntil: String?) {
    val paused get() = dndUntil?.let { runCatching { Instant.parse(it).isAfter(Instant.now()) }.getOrNull() } == true
}

// One encrypted record: there is no freestanding cookie, last login or global push preference
// to pair accidentally with the next workspace. Don't print any of it to Android logs.
@Serializable
data class Session(
    val server: String,
    val userId: String,
    val cookie: String,
    val expiresAt: Long,
    val pushToken: String? = null,
) {
    override fun toString() = "Session(redacted)"
    fun current() = expiresAt > System.currentTimeMillis()
}
