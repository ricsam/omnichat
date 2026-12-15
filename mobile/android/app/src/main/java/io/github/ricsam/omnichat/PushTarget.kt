package io.github.ricsam.omnichat

// Notification payloads are untrusted hints, never deep links or proof of membership.
class PushTarget private constructor(
    val server: String,
    val userId: String,
    val conversationId: String,
    val messageId: String,
    // message, mention, huddle, ring (a direct message huddle rings this device) or ring-stop.
    val kind: String,
    // For a thread-only reply (server 0.3.0 and later): its thread's root.
    val threadRootId: String?,
    // What an encrypted push (server 0.5.0 and later) says, such as "#general" and "Alice: Hi!",
    // and for a ring the call screen's name. Plaintext pushes have none.
    val title: String? = null,
    val body: String? = null,
    val caller: String? = null,
) {
    fun matches(session: Session) = session.pushToken != null && session.current() &&
        server == session.server && userId == session.userId

    // ring-stop only tells a ringing device to stop: there is nothing to show.
    val silent get() = kind == RING_STOP

    // Generic, like the server's APNs alerts before encryption: no names or message text travel
    // through plaintext pushes. A ring the phone doesn't present as a call (it is in a huddle, or
    // the call channel is off) alerts like a huddle.
    val text get() = if (kind == HUDDLE || kind == RING) "Huddle started" else "New message"

    // The notification: the server's title and text when encrypted, else generic ones.
    val heading get() = title ?: "Omnichat"
    val message get() = body ?: text

    // A thread-only reply opens its thread with the reply highlighted; anything else opens the
    // conversation at the message. Back from the thread returns to the conversation.
    val destination get() = Destination(conversationId, messageId, threadRootId)

    // One notification per conversation, and one per thread for replies kept in their thread, so
    // that each lists its own messages and opens where they are.
    val notificationTag get() = threadRootId?.let { "$conversationId/$it" } ?: conversationId

    companion object {
        const val MESSAGE = "message"
        const val HUDDLE = "huddle"
        const val RING = "ring"
        const val RING_STOP = "ring-stop"
        private val kinds = setOf(MESSAGE, "mention", HUDDLE, RING, RING_STOP)
        // Bounds on what a notification shows; servers send at most 1000 characters of text.
        private const val MAX_NAME = 300
        private const val MAX_BODY = 2000

        fun parse(get: (String) -> String?): PushTarget? {
            val server = get("server") ?: return null
            val userId = get("userId") ?: return null
            val room = get("conversationId") ?: return null
            val message = get("messageId") ?: return null
            if (Origin.parse(server)?.value != server || !listOf(userId, room, message).all(::validId)) return null
            // Every server with push sends a kind. Unknown kinds may need handling this app lacks.
            val kind = get("kind") ?: MESSAGE
            if (kind !in kinds) return null
            // An invalid root only loses the thread: the conversation still opens.
            val root = get("threadRootId")?.takeIf(::validId)
            return PushTarget(server, userId, room, message, kind, root)
        }

        // The fields of a decrypted payload (docs/push-protocol.md "Payload"), version 1: the same
        // routing as a plaintext push, and what to show. ring-stop shows nothing.
        fun decrypted(fields: Map<String, String>): PushTarget? {
            if (fields["v"] != "1") return null
            val target = parse(fields::get) ?: return null
            if (target.silent) return target
            fun text(name: String, limit: Int) = fields[name]?.takeIf { it.isNotBlank() }?.let { clip(it, limit) }
            return PushTarget(
                target.server, target.userId, target.conversationId, target.messageId, target.kind, target.threadRootId,
                title = text("title", MAX_NAME),
                body = text("body", MAX_BODY),
                caller = if (target.kind == RING) text("caller", MAX_NAME) else null,
            )
        }
    }
}

data class Destination(val conversationId: String, val messageId: String, val threadRootId: String?)

// At most `limit` characters, ending in an ellipsis when cut, without splitting a surrogate pair.
private fun clip(text: String, limit: Int): String {
    if (text.length <= limit) return text
    var end = limit - 1
    if (Character.isHighSurrogate(text[end - 1])) end--
    return text.substring(0, end) + "…"
}
