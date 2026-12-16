import Foundation

/// Why a huddle call on this phone ended without the person hanging up here.
enum CallEnd: Equatable, Sendable {
    /// The huddle ended or its notice was deleted.
    case remoteEnded
    /// I joined the huddle, on this or another device.
    case answeredElsewhere
    /// I declined it, on this or another device.
    case declinedElsewhere
    /// Nobody answered in time, or the ring arrived too late to start.
    case unanswered
    /// Not a ring this phone may show, or the huddle couldn't be joined.
    case failed
}

/// When a phone rings for a direct message huddle, as in the web client's `ringsFor`.
enum Ringing {
    /// How long a huddle rings before it counts as unanswered (the web client's `RING_MS`).
    static let timeout: TimeInterval = 30
    /// A huddle that started longer ago than this doesn't start ringing: its push was delayed.
    static let stale: TimeInterval = 60

    /// Checked when the notice is first fetched and on every later check. `notice` is nil when the
    /// server no longer has it, `room` when this account doesn't belong to the conversation.
    /// Returns nil while the phone should go on ringing.
    static func decide(notice: Message?, noticeID: String, conversationID: String, room: Conversation?,
                       me: String, receivedAt: Date, now: Date, timeout: TimeInterval = Ringing.timeout) -> CallEnd? {
        guard let notice else { return .remoteEnded }
        guard notice.id == noticeID, notice.conversationId == conversationID,
              let state = notice.huddleState else { return .failed }
        if !state.live { return .remoteEnded }
        if state.participantIds.contains(me) { return .answeredElsewhere }
        if state.declinedIds.contains(me) { return .declinedElsewhere }
        guard let room, room.id == conversationID, room.isDM, room.joined else { return .failed }
        guard let started = state.startedAt.apiDate, now.timeIntervalSince(started) < stale,
              now.timeIntervalSince(receivedAt) < timeout else { return .unanswered }
        return nil
    }

    /// The name CallKit shows: who started a huddle in a direct message, or the group in a group
    /// direct message (like the web client's incoming huddle card).
    static func caller(of notice: Message, in room: Conversation?, name: (String) -> String?,
                       title: (Conversation) -> String) -> String {
        if let room, room.memberIds.count > 2 { return "Huddle with \(title(room))" }
        return name(notice.author.id) ?? notice.author.name
    }

    /// Before the notice is fetched, for a ring that doesn't name its caller (servers before 0.5.0).
    static let unknownCaller = "Omnichat huddle"

    /// The caller an encrypted ring names (`Alice`, or `Huddle with Alice, Carol`), shown until the
    /// notice is fetched.
    static func caller(named value: Any?) -> String {
        guard let name = (value as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty else {
            return unknownCaller
        }
        return String(name.prefix(200))
    }
}
