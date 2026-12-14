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
) {
    fun matches(session: Session) = session.pushToken != null && session.current() &&
        server == session.server && userId == session.userId

    // ring-stop only tells a ringing device to stop: there is nothing to show.
    val silent get() = kind == RING_STOP

    // Generic, like the server's APNs alerts: no names or message text travel through push. A
    // ring the phone doesn't present as a call (it is in a huddle, or the call channel is off)
    // alerts like a huddle.
    val text get() = if (kind == HUDDLE || kind == RING) "Huddle started" else "New message"

    // A thread-only reply opens its thread with the reply highlighted; anything else opens the
    // conversation at the message. Back from the thread returns to the conversation.
    val destination get() = Destination(conversationId, messageId, threadRootId)

    companion object {
        const val MESSAGE = "message"
        const val HUDDLE = "huddle"
        const val RING = "ring"
        const val RING_STOP = "ring-stop"
        private val kinds = setOf(MESSAGE, "mention", HUDDLE, RING, RING_STOP)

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
    }
}

data class Destination(val conversationId: String, val messageId: String, val threadRootId: String?)
