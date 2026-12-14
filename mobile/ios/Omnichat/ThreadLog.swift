import Foundation

/// One thread: its root, then replies in server order. Replies sent from this device while
/// later pages are unloaded wait after the page break, so they never move the paging cursor.
struct ThreadLog {
    /// The thread's root is gone, or the server returned another thread or conversation.
    struct Unavailable: Error {}

    enum Fetch: Equatable {
        /// The first page, replacing everything loaded: the first load and later reloads.
        case first(limit: Int)
        /// The page after a loaded reply, appended.
        case more(after: String, limit: Int)
        /// Only the root, refreshed while later pages stay unloaded.
        case root

        var query: [URLQueryItem] {
            switch self {
            case .first(let limit): [.init(name: "limit", value: String(limit))]
            case .more(let after, let limit): [.init(name: "after", value: after), .init(name: "limit", value: String(limit))]
            case .root: [.init(name: "limit", value: "1")]
            }
        }
    }

    static let pageSize = 50
    /// The server's largest page.
    static let pollSize = 100

    let roomID: String
    let rootID: String
    private(set) var root: Message?
    private(set) var replies: [Message] = []
    private(set) var live: [Message] = []
    private(set) var hasMore = false

    var loaded: Bool { root != nil }

    /// The divider's count: the root's while more pages remain, else what is loaded.
    var count: Int { hasMore ? root?.replyCount ?? replies.count : replies.count }

    func contains(_ id: String) -> Bool {
        root?.id == id || replies.contains { $0.id == id } || live.contains { $0.id == id }
    }

    /// While the thread is open: re-read the first page while everything loaded fits in it, which
    /// picks up edits, reactions and deletions, else only what follows the last reply. Without
    /// that end, refresh just the root (its state and count) rather than paging on unasked.
    var poll: Fetch {
        if replies.count <= Self.pollSize { return .first(limit: Self.pollSize) }
        if !hasMore, let last = replies.last { return .more(after: last.id, limit: Self.pollSize) }
        return .root
    }

    mutating func apply(_ page: ThreadPage, as fetch: Fetch) throws {
        guard page.root.id == rootID, page.root.conversationId == roomID else { throw Unavailable() }
        let incoming = page.messages
        guard incoming.allSatisfy({ $0.conversationId == roomID && $0.id != rootID && UUID(uuidString: $0.id) != nil }),
              Set(incoming.map(\.id)).count == incoming.count else { throw ChatError.invalidResponse }
        root = page.root
        switch fetch {
        case .root: return
        case .first:
            replies = incoming
        case .more:
            let known = Set(replies.map(\.id))
            replies += incoming.filter { !known.contains($0.id) }
        }
        hasMore = page.hasMore
        let loaded = Set(replies.map(\.id))
        // Once the last page is loaded, it holds everything sent from here.
        live = hasMore ? live.filter { !loaded.contains($0.id) } : []
    }

    /// A reply sent from this device.
    mutating func add(_ message: Message) {
        guard message.conversationId == roomID, message.threadRootId == rootID, UUID(uuidString: message.id) != nil,
              !contains(message.id) else { return }
        if hasMore { live.append(message) } else { replies.append(message) }
    }

    /// Applies a confirmed change, such as new reactions, to the loaded copy of a message.
    mutating func update(_ id: String, _ change: (inout Message) -> Void) {
        if root?.id == id, var message = root {
            change(&message)
            root = message
        }
        if let index = replies.firstIndex(where: { $0.id == id }) { change(&replies[index]) }
        if let index = live.firstIndex(where: { $0.id == id }) { change(&live[index]) }
    }
}
