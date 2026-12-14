import CryptoKit
import XCTest
@testable import Omnichat

// No sockets or real provider calls. URLSession must pass these checks on the actual
// outgoing requests, not just on the pre-flight URLRequest built by the client.
final class StubServer: URLProtocol {
    static let providerID = "0c64832d-5b58-4d15-9b41-beb7a80844ae"
    static let origin = "https://chat.example.invalid:8443"
    static let id = "b7f03b66-0981-4611-a959-0fb30d81d62d"
    static let room = "7fc83e46-d5c3-4611-881a-b718cb8d98b2"
    static let user = #"{"id":"\#(id)","name":"Alex","email":"alex@example.invalid"}"#
    static let cookie = "__Host-omnichat_session=\(String(repeating: "z", count: 43))"
    static let parentID = "4791e2c6-2857-49b3-ac15-61491d8fc2d5"
    static let message = #"{"id":"\#(parentID)","conversationId":"\#(room)","author":\#(user),"markdown":"Hello","attachments":[],"reactions":[],"createdAt":"2026-01-01T10:00:00.555Z"}"#

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        guard let url = request.url, url.absoluteString.hasPrefix(Self.origin + "/api/"),
              request.httpMethod == "GET" || request.value(forHTTPHeaderField: "Origin") == Self.origin else {
            respond(403, "{}")
            return
        }
        let cookie = request.value(forHTTPHeaderField: "Cookie")
        switch (request.httpMethod, url.path) {
        case ("GET", "/api/config") where cookie == nil:
            respond(200, #"{"name":"Test workspace","push":{"ios":false},"mobileOidc":true,"providers":[{"id":"\#(Self.providerID)","label":"Test SSO"}]}"#)
        case ("POST", "/api/auth/oidc/mobile/exchange") where cookie == nil:
            // The synthetic provider uses the start challenge as its opaque code. Verify it
            // against the secret verifier independently at the receiving end of URLSession.
            guard url.query == nil, request.value(forHTTPHeaderField: "Content-Type") == "application/json",
                  let data = request.httpBody ?? request.httpBodyStream.flatMap(Self.read),
                  let fields = try? JSONDecoder().decode([String: String].self, from: data), fields.count == 3,
                  let state = fields["state"], Session.validToken(state),
                  let verifier = fields["verifier"], Session.validToken(verifier), state != verifier else {
                respond(400, "{}")
                return
            }
            let challenge = Data(SHA256.hash(data: Data(verifier.utf8))).base64EncodedString()
                .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").dropLast()
            guard fields["code"] == String(challenge) else { respond(400, "{}"); return }
            respond(200, #"{"user":\#(Self.user)}"#, cookie: Self.cookie + "; Path=/; HttpOnly; Secure; SameSite=Lax")
        case ("POST", "/api/auth/login") where cookie == nil:
            respond(200, #"{"user":\#(Self.user)}"#, cookie: Self.cookie + "; Path=/; HttpOnly; Secure; SameSite=Lax")
        case ("GET", "/api/me") where cookie == Self.cookie:
            respond(200, #"{"user":\#(Self.user)}"#)
        case ("GET", "/api/conversations") where cookie == Self.cookie:
            respond(200, #"{"conversations":[{"id":"\#(Self.room)","name":"General","description":"","memberIds":[],"kind":"channel","joined":true,"private":false,"unreadCount":2}]}"#)
        case ("GET", "/api/conversations/\(Self.room)/messages") where cookie == Self.cookie:
            respond(200, #"{"messages":[\#(Self.message)],"hasMore":false,"hasNewer":false}"#)
        case ("POST", "/api/conversations/\(Self.room)/messages") where cookie == Self.cookie:
            guard let data = request.httpBody ?? request.httpBodyStream.flatMap(Self.read),
                  let fields = try? JSONDecoder().decode([String: String].self, from: data),
                  fields == ["markdown": "A reply", "replyToId": Self.parentID] else {
                respond(400, "{}")
                return
            }
            respond(201, #"{"message":{"id":"b9d01851-1e75-4912-9f7e-41f8da7595d3","conversationId":"\#(Self.room)","author":\#(Self.user),"markdown":"A reply","attachments":[],"reactions":[],"createdAt":"2026-01-01T10:01:00.555Z","replyTo":{"id":"\#(Self.parentID)","authorName":"Alex","excerpt":"Hello"}}}"#)
        case ("GET", "/api/users") where cookie == Self.cookie:
            respond(200, #"{"users":[\#(Self.user)]}"#)
        case ("GET", "/api/saved/ids") where cookie == Self.cookie:
            respond(200, #"{"ids":[]}"#)
        case ("GET", "/api/me/notifications") where cookie == Self.cookie:
            respond(200, #"{"dndUntil":null}"#)
        case ("POST", "/api/auth/logout") where cookie == Self.cookie:
            respond(200, #"{"ok":true}"#)
        default: respond(401, "{}")
        }
    }

    private static func read(_ stream: InputStream) -> Data? {
        stream.open()
        defer { stream.close() }
        var buffer = [UInt8](repeating: 0, count: 256)
        let count = stream.read(&buffer, maxLength: 256)
        return count > 0 ? Data(buffer.prefix(count)) : nil
    }

    private func respond(_ status: Int, _ body: String, cookie: String? = nil) {
        var headers = ["Content-Type": "application/json; charset=utf-8"]
        headers["Set-Cookie"] = cookie
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: headers)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}

@MainActor
final class SessionFlowTests: XCTestCase {
    private func account(_ keychain: Keychain) -> Account {
        Account(keychain: keychain) { server in
            let configuration = URLSessionConfiguration.ephemeral
            configuration.protocolClasses = [StubServer.self]
            return Transport(server, configuration: configuration)
        }
    }

    func testProbeLoginRestoreInboxAndSwitch() async throws {
        let keychain = Keychain(service: "org.omnichat.tests.\(UUID().uuidString)")
        defer { try? keychain.clear() }
        let first = account(keychain)
        await first.restore()
        await first.connect(StubServer.origin)
        XCTAssertEqual(first.config?.name, "Test workspace")
        await first.login(email: "alex@example.invalid", password: "example")
        let oldSpace = try XCTUnwrap(first.workspace, first.error ?? "Login failed")
        oldSpace.drafts[StubServer.room] = Draft(text: "Not persisted")
        let second = account(keychain)
        await second.restore()
        let space = try XCTUnwrap(second.workspace, second.error ?? "Restore failed")
        XCTAssertEqual(space.me.id, StubServer.id)
        XCTAssertTrue(space.drafts.isEmpty)
        await space.sync(directory: true)
        XCTAssertEqual(space.rooms.first?.unreadCount, 2)
        XCTAssertEqual(space.users[StubServer.id]?.name, "Alex")
        let selfDm = Conversation(id: StubServer.room, kind: "dm", name: "", description: "",
                                  private: true, joined: true, memberIds: [StubServer.id],
                                  unreadCount: 0, mentionCount: 0, firstUnreadId: nil, muted: false)
        XCTAssertEqual(space.title(selfDm), "Alex (you)")
        await second.logout(switchServer: true)
        XCTAssertNil(second.error)
        XCTAssertNil(second.workspace)
        XCTAssertNil(second.transport)
        XCTAssertNil(try keychain.read())
    }

    func testHistoryAndReplyUseTheCurrentConversationAndSession() async throws {
        let keychain = Keychain(service: "org.omnichat.tests.\(UUID().uuidString)")
        defer { try? keychain.clear() }
        let client = account(keychain)
        await client.restore()
        await client.connect(StubServer.origin)
        await client.login(email: "alex@example.invalid", password: "example")
        let api = try XCTUnwrap(client.workspace?.api)
        let page = try await api.get(MessagePage.self, "/conversations/\(StubServer.room)/messages", query: Window.latest.query)
        let parent = try XCTUnwrap(page.messages.first)
        let outgoing = Draft(text: "A reply", reply: parent)
        let result = try await api.post(outgoing, to: StubServer.room)
        XCTAssertEqual(result.markdown, outgoing.text)
        XCTAssertEqual(result.replyTo?.id, parent.id)
        do {
            _ = try await api.post(outgoing, to: UUID().uuidString)
            XCTFail("A reply must stay in the same room")
        } catch ChatError.invalidResponse { }
    }

    func test401ClearsSessionAndUnrelatedLate401CannotClearNewLogin() async throws {
        let keychain = Keychain(service: "org.omnichat.tests.\(UUID().uuidString)")
        defer { try? keychain.clear() }
        let client = account(keychain)
        await client.restore()
        await client.connect(StubServer.origin)
        await client.login(email: "alex@example.invalid", password: "example")
        let first = try XCTUnwrap(client.workspace)
        _ = try? await first.api.get(OK.self, "/expired")
        XCTAssertNil(client.workspace)
        XCTAssertNil(try keychain.read())
        await client.login(email: "alex@example.invalid", password: "example")
        let next = try XCTUnwrap(client.workspace)
        _ = try? await first.api.get(OK.self, "/expired")
        XCTAssertEqual(client.workspace?.id, next.id)
        XCTAssertNotNil(try keychain.read())
    }
}
