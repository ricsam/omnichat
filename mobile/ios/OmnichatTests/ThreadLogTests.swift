import XCTest
@testable import Omnichat

final class ThreadLogTests: XCTestCase {
    private let room = UUID().uuidString
    private let rootID = UUID().uuidString
    private let ids = (0..<130).map { _ in UUID().uuidString }

    private func message(_ id: String, room: String? = nil, root: String? = nil, replies: Int = 0,
                         markdown: String = "Text") -> Message {
        let user = User(id: UUID().uuidString, name: "Alex", email: "alex@example.org", portrait: nil)
        return Message(id: id, conversationId: room ?? self.room, author: user, markdown: markdown, attachments: [],
                       reactions: [], replyTo: nil, replyCount: replies, pinned: false, huddle: nil, giphyId: nil,
                       createdAt: "2026-01-01T10:00:00.555Z", editedAt: nil, threadRootId: root)
    }

    private func page(_ indexes: some Sequence<Int>, more: Bool = false, count: Int = 0,
                      markdown: String = "Text") -> ThreadPage {
        ThreadPage(root: message(rootID, replies: count),
                   messages: indexes.map { message(ids[$0], root: rootID, markdown: markdown) }, hasMore: more)
    }

    func testPagingAndPollsKeepOneOrderedThread() throws {
        var log = ThreadLog(roomID: room, rootID: rootID)
        XCTAssertFalse(log.loaded)
        XCTAssertEqual(log.poll, .first(limit: 100))
        try log.apply(page([0, 1], more: true, count: 5), as: .first(limit: 2))
        XCTAssertTrue(log.loaded)
        XCTAssertEqual(log.count, 5, "The root's count while more pages remain")
        // Paging appends without duplicates.
        try log.apply(page([1, 2, 3], count: 4), as: .more(after: ids[1], limit: 50))
        XCTAssertEqual(log.replies.map(\.id), (0...3).map { ids[$0] })
        XCTAssertFalse(log.hasMore)
        XCTAssertEqual(log.count, 4)
        // A poll that fits in one page replaces the list: deletions, edits and the root's state arrive.
        XCTAssertEqual(log.poll, .first(limit: 100))
        try log.apply(page([0, 2, 3, 4], count: 4, markdown: "Edited"), as: log.poll)
        XCTAssertEqual(log.replies.map(\.id), [0, 2, 3, 4].map { ids[$0] })
        XCTAssertEqual(Set(log.replies.map(\.markdown)), ["Edited"])
        XCTAssertEqual(log.count, 4)
        XCTAssertTrue(log.contains(rootID))
        XCTAssertTrue(log.contains(ids[4]))
        XCTAssertFalse(log.contains(ids[1]))
    }

    func testLongThreadsPollOnlyWhatFollows() throws {
        var log = ThreadLog(roomID: room, rootID: rootID)
        try log.apply(page(0..<100, more: true, count: 125), as: .first(limit: 100))
        try log.apply(page(100..<110, more: true, count: 125), as: .more(after: ids[99], limit: 10))
        // More is loaded than one page holds and later pages remain: only refresh the root.
        XCTAssertEqual(log.poll, .root)
        try log.apply(page([Int](), count: 126), as: .root)
        XCTAssertEqual(log.replies.count, 110)
        XCTAssertEqual(log.count, 126)
        try log.apply(page(110..<125, count: 125), as: .more(after: ids[109], limit: 50))
        XCTAssertFalse(log.hasMore)
        // Everything is loaded: poll after the last reply and append.
        XCTAssertEqual(log.poll, .more(after: ids[124], limit: 100))
        try log.apply(page([124, 125, 126], count: 127), as: log.poll)
        XCTAssertEqual(log.replies.count, 127)
        XCTAssertEqual(log.replies.last?.id, ids[126])
        XCTAssertEqual(ThreadLog.Fetch.more(after: ids[0], limit: 100).query.map(\.name), ["after", "limit"])
        XCTAssertEqual(ThreadLog.Fetch.root.query.first?.value, "1")
    }

    func testSentRepliesWaitAfterUnloadedPages() throws {
        var log = ThreadLog(roomID: room, rootID: rootID)
        try log.apply(page([0, 1], more: true, count: 4), as: .first(limit: 2))
        let sent = message(ids[3], root: rootID)
        log.add(sent)
        log.add(sent)
        log.add(message(ids[5], root: UUID().uuidString))
        log.add(message(ids[6], room: UUID().uuidString, root: rootID))
        XCTAssertEqual(log.replies.map(\.id), [ids[0], ids[1]])
        XCTAssertEqual(log.live.map(\.id), [ids[3]])
        // Still more to load: the sent reply stays after the page break.
        try log.apply(page([2], more: true, count: 4), as: .more(after: ids[1], limit: 1))
        XCTAssertEqual(log.live.map(\.id), [ids[3]])
        // The last page brings it in order.
        try log.apply(page([3], count: 4), as: .more(after: ids[2], limit: 50))
        XCTAssertEqual(log.replies.map(\.id), (0...3).map { ids[$0] })
        XCTAssertTrue(log.live.isEmpty)
        // With nothing left to load, a sent reply is appended directly.
        log.add(message(ids[4], root: rootID))
        XCTAssertEqual(log.replies.last?.id, ids[4])
        XCTAssertTrue(log.live.isEmpty)
    }

    func testRejectsOtherThreadsAndMalformedPages() throws {
        var log = ThreadLog(roomID: room, rootID: rootID)
        let otherRoot = ThreadPage(root: message(UUID().uuidString), messages: [], hasMore: false)
        XCTAssertThrowsError(try log.apply(otherRoot, as: .first(limit: 50))) { XCTAssertTrue($0 is ThreadLog.Unavailable) }
        let movedRoot = ThreadPage(root: message(rootID, room: UUID().uuidString), messages: [], hasMore: false)
        XCTAssertThrowsError(try log.apply(movedRoot, as: .first(limit: 50))) { XCTAssertTrue($0 is ThreadLog.Unavailable) }
        let foreign = ThreadPage(root: message(rootID), messages: [message(ids[0], room: UUID().uuidString)], hasMore: false)
        XCTAssertThrowsError(try log.apply(foreign, as: .first(limit: 50)))
        XCTAssertThrowsError(try log.apply(page([0, 0]), as: .first(limit: 50)))
        let rootAsReply = ThreadPage(root: message(rootID), messages: [message(rootID)], hasMore: false)
        XCTAssertThrowsError(try log.apply(rootAsReply, as: .first(limit: 50)))
        XCTAssertFalse(log.loaded)
    }

    func testConfirmedChangesUpdateTheLoadedCopy() throws {
        var log = ThreadLog(roomID: room, rootID: rootID)
        try log.apply(page([0], more: true, count: 2), as: .first(limit: 1))
        log.add(message(ids[1], root: rootID))
        for id in [rootID, ids[0], ids[1]] {
            log.update(id) {
                $0.reactions = [Message.Reaction(emoji: "👍", userIds: ["me"])]
                $0.pinned = true
            }
        }
        XCTAssertEqual(log.root?.reactions.first?.emoji, "👍")
        XCTAssertEqual(log.replies.first?.pinned, true)
        XCTAssertEqual(log.live.first?.reactions.count, 1)
    }
}
