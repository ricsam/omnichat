import Foundation

enum Window {
    case around(String), earlier(String), later(String), latest, poll

    var query: [URLQueryItem] {
        var items = [URLQueryItem(name: "limit", value: "50")]
        switch self {
        case .around(let id): items.append(.init(name: "around", value: id))
        case .earlier(let id): items.append(.init(name: "before", value: id))
        case .later(let id): items.append(.init(name: "after", value: id))
        case .latest, .poll: break
        }
        return items
    }
}

/// One contiguous window in server order. A poll replaces its entire overlap, so edits,
/// reactions and deletions arrive without dropping history loaded above the overlap.
struct Timeline {
    let roomID: String
    private(set) var messages: [Message] = []
    private(set) var older = false
    private(set) var newer = false
    private(set) var loaded = false

    mutating func apply(_ page: MessagePage, window: Window) throws {
        let incoming = page.messages
        guard incoming.allSatisfy({ $0.conversationId == roomID && UUID(uuidString: $0.id) != nil }),
              Set(incoming.map(\.id)).count == incoming.count else { throw ChatError.invalidResponse }
        let known = Set(messages.map(\.id))
        switch window {
        case .earlier:
            messages = incoming.filter { !known.contains($0.id) } + messages
            older = page.hasMore
        case .later:
            messages += incoming.filter { !known.contains($0.id) }
            newer = page.hasNewer == true
        case .poll where page.hasMore:
            if let first = incoming.first, let overlap = messages.firstIndex(where: { $0.id == first.id }) {
                messages.replaceSubrange(overlap..., with: incoming)
            } else {
                // No common boundary: a large burst or deleted cursor. Never splice disjoint pages.
                messages = incoming
                older = true
            }
            newer = false
        case .latest, .around, .poll:
            messages = incoming
            older = page.hasMore
            newer = page.hasNewer == true
        }
        loaded = true
    }

    func readTarget(active: Bool, visibleTail: String?) -> String? {
        guard active, !newer, let id = messages.last?.id, visibleTail == id else { return nil }
        return id
    }
}
