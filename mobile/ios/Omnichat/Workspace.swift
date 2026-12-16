import Foundation
import Observation

struct RoomRoute: Hashable {
    let id: String
    var focus: String?
}

/// A thread pushed above its conversation. `focus` is a reply to highlight once loaded.
struct ThreadRoute: Hashable {
    let roomID: String
    let rootID: String
    var focus: String?
}

enum Route: Hashable {
    case room(RoomRoute)
    case thread(ThreadRoute)

    var roomID: String {
        switch self {
        case .room(let room): room.id
        case .thread(let thread): thread.roomID
        }
    }
}

/// Where a notification tap or a link to a message leads.
enum Destination: Equatable {
    case room(String, focus: String?)
    /// A reply kept in its thread is not in the history: open the thread at it instead.
    case thread(room: String, root: String, focus: String?)

    init(_ message: Message) {
        if message.threadOnly == true, let root = message.threadRootId, root != message.id {
            self = .thread(room: message.conversationId, root: root, focus: message.id)
        } else {
            self = .room(message.conversationId, focus: message.id)
        }
    }
}

/// A composer's unsent text, in memory per conversation and per thread.
struct Draft {
    var text = ""
}

enum Panel: String, Identifiable {
    case settings = "Account"
    case compose = "New conversation"
    case saved = "Saved messages"
    case search = "Search messages"
    case pins = "Pinned messages"
    case huddle = "Huddle"
    var id: String { rawValue }
}

/// Replaced wholesale on sign-out, including navigation, drafts and pending requests.
@MainActor @Observable
final class Workspace: Identifiable {
    let id: UUID
    let api: API
    let me: User
    /// Fetched at sign-in, and again when the app returns to the foreground with push on.
    var config: PublicConfig
    var rooms: [Conversation] = []
    var users: [String: User] = [:]
    var saved = Set<String>()
    var drafts: [String: Draft] = [:]
    /// Thread composers' drafts by root ID, in memory like `drafts`.
    var threadDrafts: [String: Draft] = [:]
    /// The server predates thread-only replies (before 0.3.0) and shows every thread reply
    /// in the conversation. Learned from the first rejected thread-only reply.
    var legacyThreads = false
    var path: [Route] = []
    var panel: Panel?
    var notice: String?
    var syncError: String?
    var loaded = false
    var dndUntil: Date?
    var pushToken: String?
    /// The PushKit token registered with `pushToken`, on servers that ring phones for huddles.
    var voipToken: String?
    /// How `pushToken` is registered, and since when.
    var pushRegistration: PushRegistration?
    var pendingTap: NotificationTarget?
    private var revision = 0

    init(id: UUID, api: API, me: User, config: PublicConfig) {
        self.id = id
        self.api = api
        self.me = me
        self.config = config
        self.pushToken = api.session.pushToken
        self.voipToken = api.session.voipToken
        self.pushRegistration = api.session.pushRegistration
    }

    func title(_ room: Conversation) -> String {
        if !room.isDM { return room.name }
        let people = room.memberIds.filter { $0 != me.id }.map { users[$0]?.name ?? "Unavailable user" }
        return people.isEmpty ? "\(users[me.id]?.name ?? me.name) (you)" : people.joined(separator: ", ")
    }

    /// How CallKit and the huddle screen name a conversation's huddle.
    func callTitle(_ room: Conversation) -> String {
        room.isDM ? title(room) : "#\(room.name)"
    }

    func room(_ id: String) -> Conversation? { rooms.first { $0.id == id } }

    /// A member's name in huddle notices and similar lists.
    func name(_ id: String) -> String { users[id]?.name ?? "Former member" }

    func sync(directory: Bool = false) async {
        revision += 1
        let requested = revision
        do {
            let inbox = try await api.get(Inbox.self, "/conversations")
            guard revision == requested, !Task.isCancelled else { return }
            rooms = inbox.conversations.filter { UUID(uuidString: $0.id) != nil }
            loaded = true
            syncError = nil
            if let tap = pendingTap {
                pendingTap = nil
                if room(tap.conversationID)?.joined == true {
                    show(tap.destination)
                } else {
                    notice = "You no longer have access to that conversation."
                }
            }
            if directory || users.isEmpty {
                let people = try await api.get(Directory.self, "/users")
                users = Dictionary(people.users.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
                // Older servers do not expose saved messages or quiet hours.
                if let result = try? await api.get(Saved.self, "/saved/ids") { saved = Set(result.ids) }
                if let quiet = try? await api.get(QuietHours.self, "/me/notifications") {
                    dndUntil = quiet.dndUntil?.apiDate
                }
            }
        } catch {
            if !Task.isCancelled, revision == requested { syncError = error.localizedDescription }
        }
    }

    func open(_ id: String, focus: String? = nil) {
        guard let room = room(id), room.joined else {
            notice = "This conversation is unavailable."
            return
        }
        panel = nil
        path = [.room(RoomRoute(id: room.id, focus: focus ?? room.firstUnreadId))]
    }

    /// Search, saved and pinned results.
    func open(_ message: Message) { show(Destination(message)) }

    /// Pushes the thread above its conversation, or opens the conversation at the root first.
    func openThread(_ rootID: String, in roomID: String, focus: String? = nil) {
        guard let room = room(roomID), room.joined, UUID(uuidString: rootID) != nil,
              focus.map({ UUID(uuidString: $0) != nil }) ?? true else {
            notice = "This conversation is unavailable."
            return
        }
        panel = nil
        let thread = Route.thread(ThreadRoute(roomID: room.id, rootID: rootID, focus: focus))
        if case .room(let current)? = path.last, current.id == room.id {
            path.append(thread)
        } else {
            path = [.room(RoomRoute(id: room.id, focus: rootID)), thread]
        }
    }

    func show(_ destination: Destination) {
        switch destination {
        case .room(let id, let focus): open(id, focus: focus)
        case .thread(let room, let root, let focus): openThread(root, in: room, focus: focus)
        }
    }

    func join(_ result: Conversation) {
        guard UUID(uuidString: result.id) != nil else { return }
        revision += 1
        rooms.removeAll { $0.id == result.id }
        rooms.append(result)
        open(result.id)
    }

    /// Posts a reply in a thread, kept there unless `alsoSend`. Servers before 0.3.0 reject
    /// `threadOnly`: then nothing is posted, the workspace remembers it and this returns nil, so
    /// the person can send the reply again, now also to the conversation.
    func reply(_ draft: Draft, root rootID: String, in roomID: String, alsoSend: Bool) async throws -> Message? {
        let threadOnly = !alsoSend && !legacyThreads
        do {
            return try await api.post(draft, to: roomID, thread: rootID, threadOnly: threadOnly)
        } catch ChatError.invalidFields where threadOnly {
            legacyThreads = true
            return nil
        }
    }

    /// The web client's huddle page for a conversation, at the signed-in origin.
    func huddleURL(_ roomID: String) -> URL? {
        guard let room = room(roomID), UUID(uuidString: room.id) != nil,
              var parts = URLComponents(string: api.session.origin) else { return nil }
        parts.path = "/\(room.isDM ? "dm" : "channels")/\(room.id)/huddle"
        return parts.url
    }

    func toggleSaved(_ message: Message) async throws {
        let remove = saved.contains(message.id)
        try await api.update(remove ? "DELETE" : "PUT", "/messages/\(message.id)/save", [String: String]())
        if remove { saved.remove(message.id) } else { saved.insert(message.id) }
    }

    func quiet(until: Date?) async throws {
        // A full date and time with its zone: the server rejects anything less.
        let body = ["dndUntil": until?.ISO8601Format(Date.ISO8601FormatStyle(includingFractionalSeconds: true))]
        let result = try await api.mutate(QuietHours.self, "PUT", "/me/notifications", body)
        dndUntil = result.dndUntil?.apiDate
    }
}
