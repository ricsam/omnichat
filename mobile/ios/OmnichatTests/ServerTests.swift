import XCTest
@testable import Omnichat

private let sampleID = "0c70a1d2-beaa-4ba7-94f1-0564ad3a279c"
private let cookie = "__Host-omnichat_session=\(String(repeating: "A", count: 43)); Max-Age=604800; Path=/; HttpOnly; Secure; SameSite=Lax"

final class ServerTests: XCTestCase {
    func testCanonicalServerAndQuery() throws {
        XCTAssertEqual(try Server(" HTTPS://CHAT.Example.org:443/ ").origin, "https://chat.example.org")
        let server = try Server("https://chat.example.org:8443")
        let url = try server.url("/search", query: [.init(name: "q", value: "a+b & c=#")])
        XCTAssertEqual(url.absoluteString, "https://chat.example.org:8443/api/search?q=a%2Bb%20%26%20c%3D%23")
        XCTAssertEqual(try Server("https://[::1]:8080").origin, "https://[::1]:8080")
        #if DEBUG
        XCTAssertEqual(try Server("http://127.0.0.1:3000").cookieName, "omnichat_session")
        #endif
    }

    func testRejectsAmbiguousHostsAndNonOrigins() {
        for input in ["", "chat.example.org", "https://", "file:///x", "https://@chat.example.org",
                      "https://name:secret@chat.example.org", "https://chat.example.org?", "https://chat.example.org#",
                      "https://chat.example.org/api", "https://chat.example.org//", "https://chat.example.org:99999",
                      "https://chat.example.org:0", "https://chat.example.org:", "https://a%40b", "https://a\\@b",
                      "https://a..b", "https://.example.org", "https://a\nb", "https://-a.example.org", "https://127.1",
                      "https://0x7f000001", "http://127.0.0.1.example.org", "http://example.org", "http://localhost",
                      "http://127.0.0.2", "http://2130706433", "http://10.0.0.1"] {
            XCTAssertThrowsError(try Server(input), input)
        }
    }

    func testCredentialsAreScopedToOneOriginIncludingPort() throws {
        let server = try Server("https://chat.example.org:8443")
        let transport = Transport(server)
        let session = try Session(server: server, userID: sampleID, setCookie: cookie)
        let request = try transport.request("/conversations", method: "POST", session: session)
        XCTAssertEqual(request.value(forHTTPHeaderField: "Origin"), server.origin)
        XCTAssertEqual(request.value(forHTTPHeaderField: "Cookie"), "\(server.cookieName)=\(session.token)")
        XCTAssertFalse(request.httpShouldHandleCookies)
        XCTAssertNil(try transport.request("/config").value(forHTTPHeaderField: "Cookie"))
        let otherPort = try Transport(Server("https://chat.example.org"))
        XCTAssertThrowsError(try otherPort.request("/me", session: session))
        XCTAssertThrowsError(try transport.request("//different.example.org", session: session))
        XCTAssertThrowsError(try transport.request("/messages/../admin", session: session))
    }

    func testOnlyAcceptsBackendSessionCookie() throws {
        let server = try Server("https://chat.example.org")
        for invalid in [nil, "omnichat_session=abc", cookie + "; Domain=example.org",
                        cookie.replacingOccurrences(of: "Secure", with: ""),
                        cookie.replacingOccurrences(of: "HttpOnly", with: ""),
                        cookie.replacingOccurrences(of: "AAA", with: "A\r\n"),
                        cookie.replacingOccurrences(of: "__Host-", with: "")] {
            XCTAssertThrowsError(try Session(server: server, userID: sampleID, setCookie: invalid))
        }
    }

    func testRefusesLocationEvenWhenPostBodyWouldBeReplayed() async throws {
        let original = try XCTUnwrap(URL(string: "https://chat.example.org/api/auth/login"))
        let other = try XCTUnwrap(URL(string: "https://example.net"))
        let session = URLSession(configuration: .ephemeral)
        defer { session.invalidateAndCancel() }
        let task = session.dataTask(with: original) // suspended; never starts a network connection
        let response = try XCTUnwrap(HTTPURLResponse(url: original, statusCode: 307, httpVersion: nil,
                                                    headerFields: ["Location": other.absoluteString]))
        let next: URLRequest? = await withCheckedContinuation { completion in
            OriginPolicy().urlSession(session, task: task, willPerformHTTPRedirection: response,
                                      newRequest: URLRequest(url: other)) { completion.resume(returning: $0) }
        }
        XCTAssertNil(next)
    }

    func testRejectsForeignPushTargets() throws {
        let server = try Server("https://chat.example.org")
        let session = try Session(server: server, userID: sampleID, setCookie: cookie)
        var info = ["server": server.origin, "userId": sampleID, "conversationId": UUID().uuidString,
                    "messageId": UUID().uuidString, "kind": "mention", "url": "https://ignored.example.net"]
        XCTAssertTrue(try XCTUnwrap(NotificationTarget(info)).matches(session))
        info["server"] = server.origin + ":1234"
        XCTAssertFalse(try XCTUnwrap(NotificationTarget(info)).matches(session))
        info["server"] = server.origin
        info["userId"] = UUID().uuidString
        XCTAssertFalse(try XCTUnwrap(NotificationTarget(info)).matches(session))
        info["conversationId"] = "../admin"
        XCTAssertNil(NotificationTarget(info))
    }

    func testPushTargetKindsAndThreadRoots() throws {
        let room = UUID().uuidString, message = UUID().uuidString, root = UUID().uuidString
        var info: [AnyHashable: Any] = ["server": "https://chat.example.org", "userId": sampleID,
                                        "conversationId": room, "messageId": message]
        for kind in ["message", "mention", "huddle", "ring", "ring-stop"] {
            info["kind"] = kind
            XCTAssertEqual(NotificationTarget(info)?.kind.rawValue, kind)
        }
        for kind: Any in ["call", "Ring", "", 1] {
            info["kind"] = kind
            XCTAssertNil(NotificationTarget(info))
        }
        info["kind"] = "message"
        let plain = try XCTUnwrap(NotificationTarget(info))
        XCTAssertNil(plain.threadRootID)
        XCTAssertEqual(plain.destination, .room(room, focus: message))
        info["threadRootId"] = root
        let reply = try XCTUnwrap(NotificationTarget(info))
        XCTAssertEqual(reply.threadRootID, root)
        XCTAssertEqual(reply.destination, .thread(room: room, root: root, focus: message))
        // A malformed root loses only the thread, never the conversation.
        for invalid: Any in ["../admin", "", "https://example.net", 42, [root]] {
            info["threadRootId"] = invalid
            let target = try XCTUnwrap(NotificationTarget(info))
            XCTAssertNil(target.threadRootID)
            XCTAssertEqual(target.destination, .room(room, focus: message))
        }
        info["threadRootId"] = message
        XCTAssertEqual(NotificationTarget(info)?.destination, .room(room, focus: message))
        // A ring opens the conversation at its huddle notice.
        info["threadRootId"] = nil
        info["kind"] = "ring"
        XCTAssertEqual(NotificationTarget(info)?.destination, .room(room, focus: message))
    }

    func testLinksToThreadOnlyRepliesOpenTheirThread() {
        let room = UUID().uuidString, root = UUID().uuidString, reply = UUID().uuidString
        let author = User(id: sampleID, name: "Alex", email: "alex@example.org", portrait: nil)
        func message(_ id: String, root: String? = nil, threadOnly: Bool? = nil) -> Message {
            Message(id: id, conversationId: room, author: author, markdown: "Text", attachments: [], reactions: [],
                    replyTo: nil, replyCount: 0, pinned: false, huddle: nil, giphyId: nil,
                    createdAt: "2026-01-01T10:00:00.555Z", editedAt: nil, threadRootId: root, threadOnly: threadOnly)
        }
        XCTAssertEqual(Destination(message(reply, root: root, threadOnly: true)),
                       .thread(room: room, root: root, focus: reply))
        XCTAssertEqual(Destination(message(reply, root: root)), .room(room, focus: reply))
        XCTAssertEqual(Destination(message(reply, threadOnly: true)), .room(room, focus: reply))
        XCTAssertEqual(Destination(message(root)), .room(room, focus: root))
        XCTAssertEqual(message(reply, root: root).thread.rootID, root)
        XCTAssertEqual(message(reply, root: root).thread.focus, reply)
        XCTAssertEqual(message(root).thread.rootID, root)
        XCTAssertNil(message(root).thread.focus)
    }

    func testEveryBadRequestStaysABadRequest() {
        for error in [ChatError.invalidFields, .invalidCursor, .status(400), .refused(400, "Original message is unavailable")] {
            XCTAssertTrue(error.badRequest)
            XCTAssertNotNil(error.errorDescription)
        }
        for error in [ChatError.status(404), .expired, .invalidResponse, .refused(403, "This channel is archived")] {
            XCTAssertFalse(error.badRequest)
        }
    }

    @MainActor func testKeychainStoresOneSessionAndClearsIt() throws {
        let keychain = Keychain(service: "org.omnichat.tests.\(UUID().uuidString)")
        defer { try? keychain.clear() }
        let server = try Server("https://chat.example.org")
        var session = try Session(server: server, userID: sampleID, setCookie: cookie)
        XCTAssertNil(try keychain.read())
        try keychain.store(session)
        XCTAssertEqual(try keychain.read(), session)
        session.pushToken = "test"
        try keychain.store(session)
        XCTAssertEqual(try keychain.read(), session)
        try keychain.clear()
        XCTAssertNil(try keychain.read())
    }
}
