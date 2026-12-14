import Foundation
import Observation

struct RoomRoute: Hashable {
    let id: String
    var focus: String?
}

struct Draft {
    var text = ""
    var reply: Message?
}

enum Panel: String, Identifiable {
    case settings = "Account"
    case compose = "New conversation"
    case saved = "Saved messages"
    case search = "Search messages"
    case pins = "Pinned messages"
    var id: String { rawValue }
}

/// Replaced wholesale on sign-out, including navigation, drafts and pending requests.
@MainActor @Observable
final class Workspace: Identifiable {
    let id: UUID
    let api: API
    let me: User
    let config: PublicConfig
    var rooms: [Conversation] = []
    var users: [String: User] = [:]
    var saved = Set<String>()
    var drafts: [String: Draft] = [:]
    var path: [RoomRoute] = []
    var panel: Panel?
    var notice: String?
    var syncError: String?
    var loaded = false
    var dndUntil: Date?
    var pushToken: String?
    var pendingTap: NotificationTarget?
    private var revision = 0

    init(id: UUID, api: API, me: User, config: PublicConfig) {
        self.id = id
        self.api = api
        self.me = me
        self.config = config
        self.pushToken = api.session.pushToken
    }

    func title(_ room: Conversation) -> String {
        if !room.isDM { return room.name }
        let people = room.memberIds.filter { $0 != me.id }.map { users[$0]?.name ?? "Unavailable user" }
        return people.isEmpty ? "\(users[me.id]?.name ?? me.name) (you)" : people.joined(separator: ", ")
    }

    func room(_ id: String) -> Conversation? { rooms.first { $0.id == id } }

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
                    open(tap.conversationID, focus: tap.messageID)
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
        path = [RoomRoute(id: room.id, focus: focus ?? room.firstUnreadId)]
    }

    func join(_ result: Conversation) {
        guard UUID(uuidString: result.id) != nil else { return }
        revision += 1
        rooms.removeAll { $0.id == result.id }
        rooms.append(result)
        open(result.id)
    }

    func toggleSaved(_ message: Message) async throws {
        let remove = saved.contains(message.id)
        try await api.update(remove ? "DELETE" : "PUT", "/messages/\(message.id)/save", [String: String]())
        if remove { saved.remove(message.id) } else { saved.insert(message.id) }
    }

    func quiet(until: Date?) async throws {
        let body = ["dndUntil": until?.ISO8601Format(.iso8601.time(includingFractionalSeconds: true))]
        let result = try await api.mutate(QuietHours.self, "PUT", "/me/notifications", body)
        dndUntil = result.dndUntil?.apiDate
    }
}
