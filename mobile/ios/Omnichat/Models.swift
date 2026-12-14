import Foundation

struct PublicConfig: Decodable, Sendable {
    struct Push: Decodable { let ios: Bool }
    struct Provider: Decodable, Identifiable { let id: String; let label: String }
    let name: String
    let push: Push?
    let mobileOidc: Bool?
    let providers: [Provider]?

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

    var isDM: Bool { kind == "dm" }
    var unread: Bool { (unreadCount ?? 0) > 0 }
    var symbol: String { `private` ? "lock.fill" : "number" }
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
    let reactions: [Reaction]
    let replyTo: Preview?
    let replyCount: Int?
    let pinned: Bool?
    let huddle: Bool?
    let giphyId: String?
    let createdAt: String
    let editedAt: String?

    var displayText: String {
        if !markdown.isEmpty { return markdown.displayMentions }
        if let file = attachments.first { return file.name }
        return giphyId == nil ? "Message" : "GIF"
    }
}

struct MessagePage: Decodable, Sendable {
    var messages: [Message]
    var hasMore: Bool
    var hasNewer: Bool?
}

struct CurrentUser: Decodable { let user: User }
struct Directory: Decodable { let users: [User] }
struct Inbox: Decodable { let conversations: [Conversation] }
struct RoomResult: Decodable { let conversation: Conversation }
struct Sent: Decodable { let message: Message }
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
