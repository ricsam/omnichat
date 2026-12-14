import XCTest
@testable import Omnichat

/// The same wording as the web client's `huddle-state.ts` and `HuddleNotice.tsx`.
final class HuddleTests: XCTestCase {
    private let me = "me"
    private let directory = ["a": "Jamie Chen", "b": "Sam", "c": "Alex", "d": "Robin", "e": "émile"]

    private func name(_ id: String) -> String { directory[id] ?? "Former member" }

    private func list(_ ids: [String]) -> String { HuddleState.nameList(ids, name: name, me: me) }

    private func state(_ started: String = "2026-01-01T10:00:00.000Z", ended: String?, people: [String] = [],
                       active: [String] = [], declined: [String] = []) -> HuddleState {
        HuddleState(startedAt: started, endedAt: ended, participantIds: people, activeIds: active, declinedIds: declined)
    }

    func testNameLists() {
        XCTAssertEqual(list(["a"]), "Jamie Chen")
        XCTAssertEqual(list(["a", "me"]), "Jamie Chen and you")
        XCTAssertEqual(list(["me", "a"]), "Jamie Chen and you")
        XCTAssertEqual(list(["me"]), "You")
        XCTAssertEqual(list(["a", "b"]), "Jamie Chen and Sam")
        XCTAssertEqual(list(["a", "b", "c"]), "Jamie Chen, Sam and Alex")
        XCTAssertEqual(list(["a", "me", "b"]), "Jamie Chen, Sam and you")
        XCTAssertEqual(list(["a", "b", "c", "d"]), "Jamie Chen, Sam and 2 others")
        XCTAssertEqual(list(["me", "a", "b", "c"]), "Jamie Chen, Sam and 2 others")
        XCTAssertEqual(list(["x"]), "Former member")
        XCTAssertEqual(list(["e", "a"]), "Émile and Jamie Chen")
        XCTAssertEqual(list([]), "")
    }

    func testHuddleLengths() {
        XCTAssertNil(state(ended: nil).length, "Live")
        XCTAssertNil(state(ended: "2026-01-01T10:00:00.000Z").length, "Older huddles end when they start")
        XCTAssertNil(state(ended: "2026-01-01T09:59:00.000Z").length)
        XCTAssertNil(state(ended: "not a date").length)
        let lengths = [
            "2026-01-01T10:00:29.999Z": "less than a minute",
            "2026-01-01T10:00:30.000Z": "1 min",
            "2026-01-01T10:01:29.999Z": "1 min",
            "2026-01-01T10:01:30.000Z": "2 min",
            "2026-01-01T10:59:29.999Z": "59 min",
            "2026-01-01T10:59:30.000Z": "1 h",
            "2026-01-01T11:00:00.000Z": "1 h",
            "2026-01-01T11:01:00.000Z": "1 h 1 min",
            "2026-01-01T12:05:00Z": "2 h 5 min",
            "2026-01-02T10:00:00.000Z": "24 h"
        ]
        for (ended, length) in lengths {
            XCTAssertEqual(state(ended: ended).length, length, ended)
        }
        XCTAssertEqual(state("2026-01-01T10:00:00Z", ended: "2026-01-01T10:05:00.000Z").length, "5 min")
    }

    func testNoticeTexts() {
        let live = state(ended: nil, people: ["a", "b", "me"], active: ["a"], declined: ["c"])
        XCTAssertTrue(live.live)
        XCTAssertEqual(live.title, "Huddle in progress")
        XCTAssertEqual(live.people, ["a"])
        XCTAssertEqual(live.summary(name: name, me: me), "Jamie Chen is in the huddle")
        XCTAssertEqual(live.declined(name: name, me: me), "Alex declined")
        XCTAssertEqual(state(ended: nil, active: ["me"]).summary(name: name, me: me), "You are in the huddle")
        XCTAssertEqual(state(ended: nil, active: ["a", "me"]).summary(name: name, me: me),
                       "Jamie Chen and you are in the huddle")
        XCTAssertEqual(state(ended: nil, active: ["a", "b"]).summary(name: name, me: me),
                       "Jamie Chen and Sam are in the huddle")
        XCTAssertEqual(state(ended: nil).summary(name: name, me: me), "")
        XCTAssertNil(state(ended: nil).declined(name: name, me: me))

        let ended = state(ended: "2026-01-01T10:05:00.000Z", people: ["a", "me"], declined: ["me", "b"])
        XCTAssertFalse(ended.live)
        XCTAssertEqual(ended.title, "Huddle ended")
        XCTAssertEqual(ended.people, ["a", "me"])
        XCTAssertEqual(ended.summary(name: name, me: me), "Lasted 5 min · Jamie Chen and you")
        XCTAssertEqual(ended.declined(name: name, me: me), "Sam and you declined")
        let unknown = state(ended: "2026-01-01T10:00:00.000Z", people: ["a"])
        XCTAssertEqual(unknown.summary(name: name, me: me), "Jamie Chen")
        XCTAssertEqual(state(ended: "2026-01-01T10:00:20.000Z").summary(name: name, me: me),
                       "Lasted less than a minute")

        XCTAssertEqual(HuddleState.chatLabel(0), "Chat")
        XCTAssertEqual(HuddleState.chatLabel(1), "1 message")
        XCTAssertEqual(HuddleState.chatLabel(12), "12 messages")
    }

    func testDecodesHuddleStateAndThreadFieldsFromEachServerVersion() throws {
        let user = #"{"id":"\#(UUID().uuidString)","name":"Alex","email":"alex@example.org"}"#
        let base = #""conversationId":"\#(UUID().uuidString)","author":\#(user),"markdown":"Started a huddle","attachments":[],"reactions":[],"createdAt":"2026-01-01T10:00:00.555Z""#
        let older = #"{"id":"\#(UUID().uuidString)",\#(base),"huddle":true}"#
        let message = try JSONDecoder().decode(Message.self, from: Data(older.utf8))
        XCTAssertEqual(message.huddle, true)
        XCTAssertNil(message.huddleState)
        XCTAssertNil(message.threadOnly)
        let current = #"{"id":"\#(UUID().uuidString)",\#(base),"huddle":true,"replyCount":3,"huddleState":{"startedAt":"2026-01-01T10:00:00.555Z","endedAt":null,"participantIds":["a"],"activeIds":["a"],"declinedIds":[]}}"#
        let notice = try JSONDecoder().decode(Message.self, from: Data(current.utf8))
        XCTAssertEqual(notice.huddleState?.live, true)
        XCTAssertEqual(notice.huddleState?.activeIds, ["a"])
        let root = UUID().uuidString
        let reply = #"{"id":"\#(UUID().uuidString)",\#(base),"threadRootId":"\#(root)","threadOnly":true,"replyTo":null}"#
        let threaded = try JSONDecoder().decode(Message.self, from: Data(reply.utf8))
        XCTAssertEqual(threaded.threadRootId, root)
        XCTAssertEqual(threaded.threadOnly, true)
        XCTAssertNil(threaded.replyTo)

        let config = try JSONDecoder().decode(PublicConfig.self, from: Data(#"{"name":"A","push":{"ios":true,"android":false}}"#.utf8))
        XCTAssertNil(config.callsEnabled)
        XCTAssertNil(config.push?.rings)
        let rings = try JSONDecoder().decode(PublicConfig.self, from: Data(#"{"name":"A","callsEnabled":true,"push":{"ios":true,"android":true,"rings":true}}"#.utf8))
        XCTAssertEqual(rings.callsEnabled, true)
        XCTAssertEqual(rings.push?.rings, true)
    }
}
