import Foundation

struct PublicConfig: Decodable, Sendable {
    /// How the server sends push (docs/push-protocol.md). Servers before 0.5.0 only have `ios` and `rings`.
    struct Push: Decodable, Sendable {
        struct Relay: Decodable, Equatable, Sendable { let url: String; let serverKey: String }
        struct APNs: Decodable, Equatable, Sendable { let topic: String; let environment: String }
        /// The server has its own APNs key, for the app `apns` names (or any, before 0.5.0).
        let ios: Bool
        /// Phones can register to ring for direct message huddles. Older servers omit it.
        let rings: Bool?
        /// Registrations may carry a content key: notifications are encrypted for the phone.
        let encrypted: Bool?
        /// The relay the server delivers through, and the key it signs with.
        let relay: Relay?
        let apns: APNs?

        /// A field this app doesn't understand only loses that way of pushing, never the server.
        init(from decoder: Decoder) throws {
            enum Field: String, CodingKey { case ios, rings, encrypted, relay, apns }
            let fields = try decoder.container(keyedBy: Field.self)
            ios = try fields.decode(Bool.self, forKey: .ios)
            rings = try? fields.decodeIfPresent(Bool.self, forKey: .rings)
            encrypted = try? fields.decodeIfPresent(Bool.self, forKey: .encrypted)
            relay = try? fields.decodeIfPresent(Relay.self, forKey: .relay)
            apns = try? fields.decodeIfPresent(APNs.self, forKey: .apns)
        }
    }
    struct Provider: Decodable, Identifiable { let id: String; let label: String }
    let name: String
    let push: Push?
    let mobileOidc: Bool?
    let providers: [Provider]?
    /// The server has LiveKit, so people can join huddles in the web client.
    let callsEnabled: Bool?

    var signInProviders: [Provider] {
        guard mobileOidc == true else { return [] }
        var seen = Set<String>()
        return (providers ?? []).filter {
            UUID(uuidString: $0.id) != nil && !$0.label.trimmed.isEmpty && seen.insert($0.id).inserted
        }
    }
}

struct User: Decodable, Identifiable, Hashable, Sendable {
    let id: String
    let name: String
    let email: String
    let portrait: Int?
    /// `"admin"` for the server's administrators, who manage every workspace like its primary owner.
    var role: String? = nil
    /// Directory listings from servers with workspaces: the person's role in each workspace the
    /// signed-in person shares with them, by workspace ID.
    var workspaces: [String: String]? = nil
}

struct Conversation: Decodable, Identifiable, Sendable {
    let id: String
    let kind: String
    let name: String
    let description: String
    let `private`: Bool
    let joined: Bool
    let memberIds: [String]
    let unreadCount: Int?
    let mentionCount: Int?
    let firstUnreadId: String?
    let muted: Bool?
    /// Servers with workspaces (0.7.0) add the rest; older ones leave them out.
    var workspaceId: String? = nil
    var topic: String? = nil
    /// Channel managers, a subset of `memberIds`.
    var managerIds: [String]? = nil
    /// Archived channels are read-only; their members keep the history.
    var archived: Bool? = nil
    var archivedAt: String? = nil
    var defaultChannel: Bool? = nil
    /// `"everyone"`, or `"managers"`: only channel managers, owners and admins post, and everyone can
    /// still reply in threads.
    var posting: String? = nil
    var createdBy: String? = nil

    var isDM: Bool { kind == "dm" }
    var unread: Bool { (unreadCount ?? 0) > 0 }
    var symbol: String { `private` ? "lock.fill" : "number" }
    var isArchived: Bool { archived == true }
}

/// A workspace on a server with workspaces (`GET /api/workspaces`, 0.7.0). Called a team here, as in
/// Slack's API, because `Workspace` is this app's signed-in state.
struct Team: Decodable, Identifiable, Equatable, Sendable {
    let id: String
    let name: String
    var description: String? = nil
    var primaryOwnerId: String? = nil
    /// Who can create channels: `"members"` (everyone but guests) or `"admins"` (owners and admins).
    var channelCreation: String? = nil
    var memberCount: Int? = nil
    /// The signed-in person's role: `"owner"`, `"admin"`, `"member"` or `"guest"`; null in `joinable`.
    var role: String? = nil

    /// "Primary owner", "Owner", "Admin", "Member" or "Guest", like `roleLabel` in shared/permissions.ts.
    func roleLabel(for userID: String) -> String? {
        if role == "owner", primaryOwnerId == userID { return "Primary owner" }
        return role.flatMap { ["owner": "Owner", "admin": "Admin", "member": "Member", "guest": "Guest"][$0] }
    }
}

/// A huddle notice's state, from server 0.3.0. Older huddle notices only have `huddle`.
struct HuddleState: Decodable, Equatable, Sendable {
    let startedAt: String
    /// Null while anyone is connected. Huddles from before Omnichat tracked their end
    /// have `endedAt` equal to `startedAt`: their length is unknown.
    let endedAt: String?
    /// Everyone who joined, in the order they first joined.
    let participantIds: [String]
    /// Who is connected now; empty once the huddle has ended.
    let activeIds: [String]
    /// Members who chose not to answer and have not joined.
    let declinedIds: [String]

    var live: Bool { endedAt == nil }
}

struct Message: Decodable, Identifiable, Sendable {
    struct Reaction: Decodable { let emoji: String; let userIds: [String] }
    struct Attachment: Decodable { let name: String }
    struct Preview: Decodable { let id: String; let authorName: String; let excerpt: String }
    let id: String
    let conversationId: String
    let author: User
    let markdown: String
    let attachments: [Attachment]
    var reactions: [Reaction]
    let replyTo: Preview?
    let replyCount: Int?
    var pinned: Bool?
    let huddle: Bool?
    let giphyId: String?
    let createdAt: String
    let editedAt: String?
    /// Set on every reply: the root of its thread.
    var threadRootId: String? = nil
    /// True for a reply kept in its thread, out of the conversation history (server 0.3.0).
    var threadOnly: Bool? = nil
    var huddleState: HuddleState? = nil

    var displayText: String {
        if !markdown.isEmpty { return markdown.displayMentions }
        if let file = attachments.first { return file.name }
        return giphyId == nil ? "Message" : "GIF"
    }

    /// The thread this message belongs to: its root, and the reply to highlight there.
    var thread: (rootID: String, focus: String?) {
        if let root = threadRootId, root != id { return (root, id) }
        return (id, nil)
    }
}

struct MessagePage: Decodable, Sendable {
    var messages: [Message]
    var hasMore: Bool
    var hasNewer: Bool?
}

/// `GET /api/messages/:id/thread`: the root, then replies after the cursor, oldest first.
struct ThreadPage: Decodable, Sendable {
    let root: Message
    let messages: [Message]
    let hasMore: Bool
}

struct CurrentUser: Decodable { let user: User }
struct Directory: Decodable { let users: [User] }
struct Inbox: Decodable { let conversations: [Conversation] }
/// `GET /api/workspaces`: mine in the order I joined them, and those I may join.
struct TeamList: Decodable { let workspaces: [Team]; var joinable: [Team]? = nil }
struct TeamResult: Decodable { let workspace: Team }
struct RoomResult: Decodable { let conversation: Conversation }
struct Sent: Decodable { let message: Message }
struct Reactions: Decodable { let reactions: [Message.Reaction] }
struct Saved: Decodable { let ids: [String] }
struct QuietHours: Decodable { let dndUntil: String? }
struct OK: Decodable { let ok: Bool }

extension String {
    var trimmed: String { trimmingCharacters(in: .whitespacesAndNewlines) }

    var displayMentions: String {
        replacingOccurrences(
            of: #"@\[([^\]\r\n]{1,100})\]\(mention:[0-9a-fA-F-]{36}\)"#,
            with: "@$1", options: .regularExpression
        )
    }

    var apiDate: Date? {
        (try? Date(self, strategy: .iso8601.time(includingFractionalSeconds: true))) ??
            (try? Date(self, strategy: .iso8601))
    }
}
