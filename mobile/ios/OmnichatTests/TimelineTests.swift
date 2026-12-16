import XCTest
@testable import Omnichat

final class TimelineTests: XCTestCase {
    private let room = UUID().uuidString
    private let ids = (0...6).map { _ in UUID().uuidString }

    private func page(_ indexes: [Int], older: Bool = false, newer: Bool = false) -> MessagePage {
        let user = User(id: ids[0], name: "Alex", email: "alex@example.org", portrait: nil)
        let messages = indexes.map { index in
            Message(id: ids[index], conversationId: room, author: user, markdown: "Message \(index)",
                    attachments: [], reactions: [], replyTo: nil, replyCount: nil, pinned: nil,
                    huddle: nil, giphyId: nil, createdAt: "2026-01-01T10:00:00.555Z", editedAt: nil)
        }
        return MessagePage(messages: messages, hasMore: older, hasNewer: newer)
    }

    func testPagingAndDeletionKeepContiguousHistory() throws {
        var history = Timeline(roomID: room)
        try history.apply(page([2, 3], older: true, newer: true), window: .around(ids[2]))
        try history.apply(page([0, 1]), window: .earlier(ids[2]))
        XCTAssertTrue(history.newer)
        XCTAssertFalse(history.older)
        try history.apply(page([4, 5], older: true), window: .later(ids[3]))
        XCTAssertFalse(history.newer)
        XCTAssertEqual(history.messages.map(\.id), Array(ids.prefix(6)))
        try history.apply(page([3, 5, 6], older: true), window: .poll)
        XCTAssertEqual(history.messages.map(\.id), [0, 1, 2, 3, 5, 6].map { ids[$0] })
        XCTAssertFalse(history.older)
    }

    func testMissingBoundaryDoesNotInventContiguousPages() throws {
        var history = Timeline(roomID: room)
        try history.apply(page([0, 1]), window: .latest)
        try history.apply(page([5, 6], older: true), window: .poll)
        XCTAssertEqual(history.messages.map(\.id), [ids[5], ids[6]])
        XCTAssertTrue(history.older)
        XCTAssertThrowsError(try history.apply(page([5, 5]), window: .poll))
        var other = Timeline(roomID: UUID().uuidString)
        XCTAssertThrowsError(try other.apply(page([2]), window: .latest))
    }

    func testReadRequiresForegroundAndVisibleLatestMessage() throws {
        var history = Timeline(roomID: room)
        try history.apply(page([2, 3], older: true, newer: true), window: .around(ids[2]))
        XCTAssertNil(history.readTarget(active: true, visibleTail: ids[3]))
        try history.apply(page([4]), window: .later(ids[3]))
        XCTAssertNil(history.readTarget(active: false, visibleTail: ids[4]))
        XCTAssertNil(history.readTarget(active: true, visibleTail: ids[3]))
        XCTAssertNil(history.readTarget(active: true, visibleTail: nil))
        XCTAssertEqual(history.readTarget(active: true, visibleTail: ids[4]), ids[4])
    }

    func testMessageFormatting() {
        XCTAssertEqual("Hello @[Jane Doe](mention:\(ids[1]))!".displayMentions, "Hello @Jane Doe!")
        XCTAssertNotNil("2026-01-01T10:00:00.555Z".apiDate)
        XCTAssertNotNil("2026-01-01T10:00:00Z".apiDate)
    }

    func testLiveHuddlesOutsideThePollAreRefreshedAFewAtATime() throws {
        let user = User(id: ids[0], name: "Alex", email: "alex@example.org", portrait: nil)
        func notice(_ index: Int, ended: String? = nil, active: [String] = []) -> Message {
            Message(id: ids[index], conversationId: room, author: user, markdown: "Started a huddle", attachments: [],
                    reactions: [], replyTo: nil, replyCount: 0, pinned: false, huddle: true, giphyId: nil,
                    createdAt: "2026-01-01T10:00:00.555Z", editedAt: nil,
                    huddleState: HuddleState(startedAt: "2026-01-01T10:00:00.555Z", endedAt: ended,
                                             participantIds: active, activeIds: active, declinedIds: []))
        }
        var history = Timeline(roomID: room)
        var listed = page([0, 1, 2, 3, 4, 5])
        listed.messages[0] = notice(0)
        listed.messages[1] = notice(1, ended: "2026-01-01T10:05:00.555Z")
        listed.messages[2] = notice(2)
        listed.messages[3] = notice(3)
        listed.messages[4] = notice(4)
        try history.apply(listed, window: .latest)
        // Newest first, at most three, never those the poll just returned.
        XCTAssertEqual(history.liveHuddles(excluding: [ids[4]]), [ids[3], ids[2], ids[0]])
        XCTAssertEqual(history.liveHuddles(excluding: [], limit: 1), [ids[4]])
        history.refresh(notice(3, ended: "2026-01-01T10:09:00.555Z", active: []))
        history.refresh(Message(id: ids[6], conversationId: room, author: user, markdown: "Not loaded", attachments: [],
                                reactions: [], replyTo: nil, replyCount: nil, pinned: nil, huddle: nil, giphyId: nil,
                                createdAt: "2026-01-01T10:00:00.555Z", editedAt: nil))
        history.remove(ids[2])
        XCTAssertEqual(history.liveHuddles(excluding: [ids[4]]), [ids[0]])
        XCTAssertEqual(history.messages.map(\.id), [0, 1, 3, 4, 5].map { ids[$0] })
        XCTAssertEqual(history.messages[2].huddleState?.live, false)
    }
}
