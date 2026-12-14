package io.github.ricsam.omnichat

// Notification payloads are untrusted hints, never deep links or proof of membership.
class PushTarget private constructor(
    val server: String,
    val userId: String,
    val conversationId: String,
    val messageId: String,
) {
    fun matches(session: Session) = session.pushToken != null && session.current() &&
        server == session.server && userId == session.userId

    companion object {
        fun parse(get: (String) -> String?): PushTarget? {
            val server = get("server") ?: return null
            val userId = get("userId") ?: return null
            val room = get("conversationId") ?: return null
            val message = get("messageId") ?: return null
            if (Origin.parse(server)?.value != server || !listOf(userId, room, message).all(::validId)) return null
            return PushTarget(server, userId, room, message)
        }
    }
}
