import CryptoKit
import XCTest
@testable import Omnichat

/// State shared between the tests and the stub server, which answers on URLSession's threads.
final class Locked<Value>: @unchecked Sendable {
    private let lock = NSLock()
    private var value: Value
    init(_ value: Value) { self.value = value }
    func callAsFunction<Result>(_ body: (inout Value) -> Result) -> Result {
        lock.lock()
        defer { lock.unlock() }
        return body(&value)
    }
    var current: Value { self { $0 } }
}

// No sockets or real provider calls. URLSession must pass these checks on the actual
// outgoing requests, not just on the pre-flight URLRequest built by the client.
final class StubServer: URLProtocol {
    static let providerID = "0c64832d-5b58-4d15-9b41-beb7a80844ae"
    static let origin = "https://chat.example.invalid:8443"
    static let id = "b7f03b66-0981-4611-a959-0fb30d81d62d"
    static let room = "7fc83e46-d5c3-4611-881a-b718cb8d98b2"
    /// A direct message on which the stub behaves like a server before 0.3.0.
    static let legacyRoom = "3c1f0c4e-8d0e-4f43-9f0b-0f6d2a7f6a51"
    static let legacyRootID = "e1b2c3d4-0a1b-4c2d-8e3f-5a6b7c8d9e0f"
    static let user = #"{"id":"\#(id)","name":"Alex","email":"alex@example.invalid"}"#
    /// Jamie shares a direct message with Alex and starts huddles there.
    static let jamieID = "9e3f1c2a-7b6d-4e5f-8a9b-0c1d2e3f4a5b"
    static let jamie = #"{"id":"\#(jamieID)","name":"Jamie Chen","email":"jamie@example.invalid"}"#
    static let dm = "2f4e6a8c-1b3d-4e5f-9a7b-8c9d0e1f2a3b"
    static let noticeID = "6c8e0a2b-4d6f-4a1b-8c3d-5e7f9a0b1c2d"

    enum Huddle { case live, ended, joinedByMe, declinedByMe, deleted, stale }
    enum CallGrant { case ok(String), notConfigured }
    /// Each test resets these.
    static let huddle = Locked(Huddle.live)
    static let grant = Locked(CallGrant.ok("wss://livekit.example.invalid"))
    /// Statuses `call/connected` answers with, in order, then 200.
    static let connectedStatuses = Locked([Int]())
    static let rings = Locked(false)
    static let callsEnabled = Locked(true)
    /// `push.ios`, and further members of `push` in `/api/config`, such as `,"encrypted":true`.
    static let ios = Locked(false)
    static let pushConfig = Locked("")
    /// "METHOD /path" of every request, and the body of each push device registration.
    static let requests = Locked([String]())
    static let deviceBodies = Locked([[String: String]]())
    /// Every push device request, with its body as JSON.
    static let devices = Locked([(method: String, body: [String: Any])]())
    /// Registrations fail with 503, as when the server is busy.
    static let failDevices = Locked(false)
    /// `GET /api/workspaces`; nil answers 404, like servers before workspaces.
    static let workspaces = Locked<String?>(nil)
    /// The `workspace` that `POST /api/workspaces/:id/join` returns; nil refuses with 403.
    static let joined = Locked<String?>(nil)
    /// Replacements for `GET /api/conversations` and `GET /api/users`, such as a server with workspaces.
    static let conversations = Locked<String?>(nil)
    static let users = Locked<String?>(nil)
    /// Every request's URL, query included, and the bodies of new channels and direct messages.
    static let urls = Locked([URL]())
    static let bodies = Locked([(path: String, fields: [String: Any])]())

    static func reset() {
        huddle { $0 = .live }
        grant { $0 = .ok("wss://livekit.example.invalid") }
        connectedStatuses { $0 = [] }
        rings { $0 = false }
        callsEnabled { $0 = true }
        ios { $0 = false }
        pushConfig { $0 = "" }
        requests { $0 = [] }
        deviceBodies { $0 = [] }
        devices { $0 = [] }
        failDevices { $0 = false }
        workspaces { $0 = nil }
        joined { $0 = nil }
        conversations { $0 = nil }
        users { $0 = nil }
        urls { $0 = [] }
        bodies { $0 = [] }
    }

    static func notice(_ mode: Huddle) -> String {
        let started = Date().addingTimeInterval(mode == .stale ? -120 : -5)
            .ISO8601Format(Date.ISO8601FormatStyle(includingFractionalSeconds: true))
        let ended = mode == .ended ? #""\#(started)""# : "null"
        let participants = mode == .joinedByMe ? #"["\#(jamieID)","\#(id)"]"# : #"["\#(jamieID)"]"#
        let declined = mode == .declinedByMe ? #"["\#(id)"]"# : "[]"
        let active = mode == .ended ? "[]" : participants
        return #"{"id":"\#(noticeID)","conversationId":"\#(dm)","author":\#(jamie),"markdown":"Started a huddle","attachments":[],"reactions":[],"replyCount":0,"huddle":true,"huddleState":{"startedAt":"\#(started)","endedAt":\#(ended),"participantIds":\#(participants),"activeIds":\#(active),"declinedIds":\#(declined)},"createdAt":"\#(started)"}"#
    }
    static let cookie = "__Host-omnichat_session=\(String(repeating: "z", count: 43))"
    static let parentID = "4791e2c6-2857-49b3-ac15-61491d8fc2d5"
    static let message = #"{"id":"\#(parentID)","conversationId":"\#(room)","author":\#(user),"markdown":"Hello","attachments":[],"reactions":[],"createdAt":"2026-01-01T10:00:00.555Z"}"#
    /// The thread of `parentID`: a thread-only reply, then one also sent to the conversation.
    static let threadReplyID = "a2f4c6e8-1b3d-4f5a-8c7e-9d0b1a2c3e4f"
    static let alsoSentID = "c0ffee00-1234-4abc-9def-0123456789ab"
    static let root = #"{"id":"\#(parentID)","conversationId":"\#(room)","author":\#(user),"markdown":"Hello","attachments":[],"reactions":[],"replyCount":2,"createdAt":"2026-01-01T10:00:00.555Z"}"#
    static let replies = [
        #"{"id":"\#(threadReplyID)","conversationId":"\#(room)","author":\#(user),"markdown":"Only here","attachments":[],"reactions":[],"replyCount":0,"threadRootId":"\#(parentID)","threadOnly":true,"replyTo":{"id":"\#(parentID)","authorName":"Alex","excerpt":"Hello"},"createdAt":"2026-01-01T10:02:00.555Z"}"#,
        #"{"id":"\#(alsoSentID)","conversationId":"\#(room)","author":\#(user),"markdown":"Here too","attachments":[],"reactions":[],"replyCount":0,"threadRootId":"\#(parentID)","replyTo":{"id":"\#(threadReplyID)","authorName":"Alex","excerpt":"Only here"},"createdAt":"2026-01-01T10:03:00.555Z"}"#
    ]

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
        let invalidFields = #"{"error":"Invalid request fields"}"#
        Self.requests { $0.append("\(request.httpMethod ?? "") \(url.path)") }
        Self.urls { $0.append(url) }
        switch (request.httpMethod, url.path) {
        case ("GET", "/api/config") where cookie == nil:
            let rings = Self.rings.current ? #","rings":true"# : ""
            respond(200, #"{"name":"Test workspace","callsEnabled":\#(Self.callsEnabled.current),"push":{"ios":\#(Self.ios.current)\#(rings)\#(Self.pushConfig.current)},"mobileOidc":true,"providers":[{"id":"\#(Self.providerID)","label":"Test SSO"}]}"#)
        case ("POST", "/api/auth/oidc/mobile/exchange") where cookie == nil:
            // The synthetic provider uses the start challenge as its opaque code. Verify it
            // against the secret verifier independently at the receiving end of URLSession.
            guard url.query == nil, request.value(forHTTPHeaderField: "Content-Type") == "application/json",
                  let data = request.httpBody ?? request.httpBodyStream.flatMap(Self.read),
                  let fields = try? JSONDecoder().decode([String: String].self, from: data), fields.count == 3,
                  let state = fields["state"], Session.validToken(state),
                  let verifier = fields["verifier"], Session.validToken(verifier), state != verifier else {
                respond(400, invalidFields)
                return
            }
            let challenge = Data(SHA256.hash(data: Data(verifier.utf8))).base64EncodedString()
                .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").dropLast()
            guard fields["code"] == String(challenge) else {
                respond(400, #"{"error":"Invalid or expired mobile sign-in"}"#)
                return
            }
            respond(200, #"{"user":\#(Self.user)}"#, cookie: Self.cookie + "; Path=/; HttpOnly; Secure; SameSite=Lax")
        case ("POST", "/api/auth/login") where cookie == nil:
            respond(200, #"{"user":\#(Self.user)}"#, cookie: Self.cookie + "; Path=/; HttpOnly; Secure; SameSite=Lax")
        case ("GET", "/api/me") where cookie == Self.cookie:
            respond(200, #"{"user":\#(Self.user)}"#)
        case ("GET", "/api/conversations") where cookie == Self.cookie:
            if let replacement = Self.conversations.current { return respond(200, replacement) }
            respond(200, #"{"conversations":[{"id":"\#(Self.room)","name":"General","description":"","memberIds":[],"kind":"channel","joined":true,"private":false,"unreadCount":2},{"id":"\#(Self.legacyRoom)","name":"","description":"","memberIds":["\#(Self.id)"],"kind":"dm","joined":true,"private":true},{"id":"\#(Self.dm)","name":"","description":"","memberIds":["\#(Self.id)","\#(Self.jamieID)"],"kind":"dm","joined":true,"private":true}]}"#)
        case ("GET", "/api/conversations/\(Self.room)/messages") where cookie == Self.cookie:
            respond(200, #"{"messages":[\#(Self.message)],"hasMore":false,"hasNewer":false}"#)
        case ("POST", "/api/conversations/\(Self.room)/messages") where cookie == Self.cookie:
            let fields = Self.json(request) ?? [:]
            if fields.count == 1, fields["markdown"] as? String == "Hello again" {
                respond(201, #"{"message":{"id":"8a7b6c5d-4e3f-4a2b-9c1d-0e9f8a7b6c5d","conversationId":"\#(Self.room)","author":\#(Self.user),"markdown":"Hello again","attachments":[],"reactions":[],"createdAt":"2026-01-01T10:01:00.555Z"}}"#)
            } else if fields.count == 1, fields["markdown"] as? String == "Elsewhere" {
                // A broken server places the message in another conversation.
                respond(201, #"{"message":{"id":"5b4a3c2d-1e0f-4a9b-8c7d-6e5f4a3b2c1d","conversationId":"\#(Self.legacyRoom)","author":\#(Self.user),"markdown":"Elsewhere","attachments":[],"reactions":[],"createdAt":"2026-01-01T10:01:30.555Z"}}"#)
            } else if fields.count == 2, fields["markdown"] as? String == "A reply", fields["replyToId"] as? String == Self.parentID {
                respond(201, #"{"message":{"id":"b9d01851-1e75-4912-9f7e-41f8da7595d3","conversationId":"\#(Self.room)","author":\#(Self.user),"markdown":"A reply","attachments":[],"reactions":[],"createdAt":"2026-01-01T10:01:00.555Z","threadRootId":"\#(Self.parentID)","replyTo":{"id":"\#(Self.parentID)","authorName":"Alex","excerpt":"Hello"}}}"#)
            } else if fields.count == 3, fields["markdown"] as? String == "In thread",
                      fields["replyToId"] as? String == Self.parentID, fields["threadOnly"] as? Bool == true {
                respond(201, #"{"message":{"id":"d5e6f7a8-9b0c-4d1e-8f2a-3b4c5d6e7f80","conversationId":"\#(Self.room)","author":\#(Self.user),"markdown":"In thread","attachments":[],"reactions":[],"createdAt":"2026-01-01T10:04:00.555Z","threadRootId":"\#(Self.parentID)","threadOnly":true,"replyTo":{"id":"\#(Self.parentID)","authorName":"Alex","excerpt":"Hello"}}}"#)
            } else {
                respond(400, invalidFields)
            }
        case ("POST", "/api/conversations/\(Self.legacyRoom)/messages") where cookie == Self.cookie:
            // Before 0.3.0 the strict request schema has no `threadOnly`.
            guard let fields = Self.json(request), fields.count == 2, fields["markdown"] as? String == "In thread",
                  fields["replyToId"] as? String == Self.legacyRootID else {
                respond(400, invalidFields)
                return
            }
            respond(201, #"{"message":{"id":"f0e1d2c3-b4a5-4968-8776-655443322110","conversationId":"\#(Self.legacyRoom)","author":\#(Self.user),"markdown":"In thread","attachments":[],"reactions":[],"createdAt":"2026-01-01T10:05:00.555Z","threadRootId":"\#(Self.legacyRootID)","replyTo":{"id":"\#(Self.legacyRootID)","authorName":"Alex","excerpt":"Hello"}}}"#)
        case ("GET", "/api/messages/\(Self.parentID)/thread") where cookie == Self.cookie:
            thread(url)
        case ("GET", "/api/messages/\(Self.threadReplyID)/thread") where cookie == Self.cookie:
            thread(url) // A reply's thread is its root's.
        case ("GET", "/api/messages/\(Self.noticeID)/thread") where cookie == Self.cookie:
            let mode = Self.huddle.current
            if mode == .deleted { return respond(404, #"{"error":"Thread not found"}"#) }
            respond(200, #"{"root":\#(Self.notice(mode)),"messages":[],"hasMore":false}"#)
        case ("GET", _) where cookie == Self.cookie && url.path.hasPrefix("/api/messages/"):
            respond(404, #"{"error":"Thread not found"}"#)
        case ("POST", "/api/messages/\(Self.noticeID)/huddle/decline") where cookie == Self.cookie:
            Self.huddle { $0 = .declinedByMe }
            respond(200, #"{"message":\#(Self.notice(.declinedByMe))}"#)
        case ("POST", let path) where cookie == Self.cookie && path.hasPrefix("/api/conversations/") && path.contains("/call"):
            call(path)
        case (let method?, "/api/push/device") where cookie == Self.cookie && (method == "PUT" || method == "DELETE"):
            guard let fields = Self.json(request), Self.validDevice(fields, method: method) else {
                return respond(400, invalidFields)
            }
            if method == "PUT", Self.failDevices.current { return respond(503, #"{"error":"Unavailable"}"#) }
            Self.devices { $0.append((method, fields)) }
            if let flat = fields as? [String: String] { Self.deviceBodies { $0.append(flat) } }
            respond(200, #"{"ok":true}"#)
        case ("GET", "/api/users") where cookie == Self.cookie:
            respond(200, Self.users.current ?? #"{"users":[\#(Self.user),\#(Self.jamie)]}"#)
        case ("GET", "/api/workspaces") where cookie == Self.cookie:
            if let list = Self.workspaces.current { respond(200, list) }
            else { respond(404, #"{"error":"API route not found"}"#) }
        case ("POST", let path) where cookie == Self.cookie && path.hasPrefix("/api/workspaces/") && path.hasSuffix("/join"):
            if let workspace = Self.joined.current { respond(200, #"{"workspace":\#(workspace)}"#) }
            else { respond(403, #"{"error":"This workspace is invite only"}"#) }
        case ("POST", "/api/dms") where cookie == Self.cookie:
            Self.bodies { $0.append((url.path, Self.json(request) ?? [:])) }
            respond(200, #"{"conversation":{"id":"\#(Self.dm)","name":"","description":"","memberIds":["\#(Self.id)","\#(Self.jamieID)"],"kind":"dm","joined":true,"private":true}}"#)
        case ("POST", "/api/conversations") where cookie == Self.cookie:
            let fields = Self.json(request) ?? [:]
            Self.bodies { $0.append((url.path, fields)) }
            if fields["name"] as? String == "taken" {
                return respond(409, #"{"error":"A channel with this name already exists"}"#)
            }
            respond(201, #"{"conversation":{"id":"\#(Self.room)","name":"general","description":"","memberIds":["\#(Self.id)"],"kind":"channel","joined":true,"private":false}}"#)
        case ("GET", let path) where cookie == Self.cookie
            && (path == "/api/search" || path == "/api/saved" || path.hasSuffix("/pins")):
            respond(200, #"{"messages":[],"hasMore":false}"#)
        case ("GET", "/api/refuse") where cookie == Self.cookie:
            // Answers with the status and `{error}` the query names, as the server refuses actions.
            let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
            let status = query.first { $0.name == "status" }?.value.flatMap(Int.init) ?? 400
            let reason = query.first { $0.name == "error" }?.value
            let body = reason.flatMap { try? JSONSerialization.data(withJSONObject: ["error": $0]) }
            respond(status, body.flatMap { String(data: $0, encoding: .utf8) } ?? "{}")
        case ("GET", "/api/saved/ids") where cookie == Self.cookie:
            respond(200, #"{"ids":[]}"#)
        case ("GET", "/api/me/notifications") where cookie == Self.cookie:
            respond(200, #"{"dndUntil":null}"#)
        case ("PUT", "/api/me/notifications") where cookie == Self.cookie:
            // Like the server: an ISO date and time with a zone, or null.
            let format = ISO8601DateFormatter()
            format.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            guard let fields = Self.json(request), fields.count == 1, fields.keys.first == "dndUntil" else {
                return respond(400, invalidFields)
            }
            switch fields["dndUntil"] {
            case let until as String where format.date(from: until) != nil:
                respond(200, #"{"dndUntil":"\#(until)"}"#)
            case is NSNull: respond(200, #"{"dndUntil":null}"#)
            default: respond(400, invalidFields)
            }
        case ("POST", "/api/auth/logout") where cookie == Self.cookie:
            respond(200, #"{"ok":true}"#)
        default: respond(401, "{}")
        }
    }

    /// `call`, `call/connected` and `call/left` for the channel and the direct message.
    private func call(_ path: String) {
        let parts = path.split(separator: "/")
        guard parts.count >= 4, [Self.room, Self.dm].contains(String(parts[2])) else {
            return respond(404, #"{"error":"Conversation not found"}"#)
        }
        let room = String(parts[2])
        switch parts.dropFirst(3).joined(separator: "/") {
        case "call":
            switch Self.grant.current {
            case .notConfigured: respond(503, #"{"error":"Calls are not configured"}"#)
            case .ok(let address):
                respond(200, #"{"token":"livekit-token","url":"\#(address)","room":"omnichat-\#(room)"}"#)
            }
        case "call/connected":
            if let status = Self.connectedStatuses({ $0.isEmpty ? nil : $0.removeFirst() }) {
                return respond(status, #"{"error":"Not connected"}"#)
            }
            let notice = room == Self.dm ? Self.notice(.joinedByMe) : "null"
            respond(200, #"{"ok":true,"message":\#(notice)}"#)
        case "call/left": respond(200, #"{"ok":true}"#)
        default: respond(404, #"{"error":"Not found"}"#)
        }
    }

    private func thread(_ url: URL) {
        let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let limit = query.first { $0.name == "limit" }?.value.flatMap(Int.init) ?? 50
        var start = 0
        if let after = query.first(where: { $0.name == "after" })?.value, after != Self.parentID {
            guard let index = [Self.threadReplyID, Self.alsoSentID].firstIndex(of: after) else {
                respond(400, #"{"error":"Invalid thread cursor"}"#)
                return
            }
            start = index + 1
        }
        let page = Self.replies[start...].prefix(limit)
        let more = start + page.count < Self.replies.count
        respond(200, #"{"root":\#(Self.root),"messages":[\#(page.joined(separator: ","))],"hasMore":\#(more)}"#)
    }

    /// The server's strict schemas for `/api/push/device` (backend/push.ts): raw tokens, a sealed
    /// registration, or (DELETE only) a token hash.
    private static func validDevice(_ fields: [String: Any], method: String) -> Bool {
        let hex = { (value: Any?) in
            (value as? String).map { $0.count.isMultiple(of: 2) && $0.count >= 32 && $0.allSatisfy(\.isHexDigit) } ?? false
        }
        let key = { (value: Any?) -> Bool in
            guard let key = value as? [String: Any], key.count == 2, let id = key["id"] as? String,
                  let secret = key["secret"] as? String else { return false }
            return PushRelay.validKeyID(id) && Data(base64URL: secret)?.count == 32
        }
        guard fields["platform"] as? String == "ios" else { return false }
        let names = Set(fields.keys)
        if names.isSubset(of: ["platform", "token", "voipToken", "key"]), hex(fields["token"]) {
            return (fields["voipToken"] == nil || hex(fields["voipToken"])) && (fields["key"] == nil || key(fields["key"]))
        }
        let hash = (fields["tokenHash"] as? String).map { $0.count == 64 && $0.allSatisfy { "0123456789abcdef".contains($0) } } ?? false
        if names.isSubset(of: ["platform", "relay", "tokenHash", "rings", "key"]), names.contains("relay") {
            return hash && key(fields["key"]) && (fields["rings"] == nil || fields["rings"] is Bool)
                && (fields["relay"] as? String)?.wholeMatch(of: /[A-Za-z0-9_-]{1,16}\.[A-Za-z0-9_-]{100,}/) != nil
        }
        return method == "DELETE" && names == ["platform", "tokenHash"] && hash
    }

    private static func json(_ request: URLRequest) -> [String: Any]? {
        guard let data = request.httpBody ?? request.httpBodyStream.flatMap(read) else { return nil }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }

    private static func read(_ stream: InputStream) -> Data? {
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 256)
        while true {
            let count = stream.read(&buffer, maxLength: buffer.count)
            guard count > 0 else { break }
            data.append(contentsOf: buffer.prefix(count))
        }
        return data.isEmpty ? nil : data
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
        Account(keychain: keychain, pushKeychain: PushKeychain(service: "org.omnichat.tests.push.\(UUID().uuidString)")) { server in
            let configuration = URLSessionConfiguration.ephemeral
            configuration.protocolClasses = [StubServer.self]
            return Transport(server, configuration: configuration)
        }
    }

    private func signedIn(_ keychain: Keychain) async throws -> Workspace {
        let client = account(keychain)
        await client.restore()
        await client.connect(StubServer.origin)
        await client.login(email: "alex@example.invalid", password: "example")
        let space = try XCTUnwrap(client.workspace, client.error ?? "Login failed")
        await space.sync(directory: true)
        return space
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
        oldSpace.threadDrafts[StubServer.parentID] = Draft(text: "Not persisted either")
        let second = account(keychain)
        await second.restore()
        let space = try XCTUnwrap(second.workspace, second.error ?? "Restore failed")
        XCTAssertEqual(space.me.id, StubServer.id)
        XCTAssertTrue(space.drafts.isEmpty)
        XCTAssertTrue(space.threadDrafts.isEmpty)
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

    func testDoNotDisturbSendsAFullDateAndTime() async throws {
        let keychain = Keychain(service: "org.omnichat.tests.\(UUID().uuidString)")
        defer { try? keychain.clear() }
        let space = try await signedIn(keychain)
        let until = Date.now.addingTimeInterval(3600)
        try await space.quiet(until: until)
        let paused = try XCTUnwrap(space.dndUntil)
        XCTAssertEqual(paused.timeIntervalSince1970, until.timeIntervalSince1970, accuracy: 0.01)
        try await space.quiet(until: nil)
        XCTAssertNil(space.dndUntil)
    }

    func testHistoryAndPostsUseTheCurrentConversationAndSession() async throws {
        let keychain = Keychain(service: "org.omnichat.tests.\(UUID().uuidString)")
        defer { try? keychain.clear() }
        let client = account(keychain)
        await client.restore()
        await client.connect(StubServer.origin)
        await client.login(email: "alex@example.invalid", password: "example")
        let api = try XCTUnwrap(client.workspace?.api)
        let page = try await api.get(MessagePage.self, "/conversations/\(StubServer.room)/messages", query: Window.latest.query)
        XCTAssertEqual(page.messages.map(\.id), [StubServer.parentID])
        // Replying happens in threads: a message in the conversation is only its text.
        let outgoing = Draft(text: "Hello again")
        let result = try await api.post(outgoing, to: StubServer.room)
        XCTAssertEqual(result.markdown, outgoing.text)
        XCTAssertNil(result.replyTo)
        XCTAssertNil(result.threadRootId)
        do {
            _ = try await api.post(Draft(text: "Elsewhere"), to: StubServer.room)
            XCTFail("A message must stay in the conversation it was sent to")
        } catch ChatError.invalidResponse { }
        // A thread root that isn't a message ID is refused before anything is sent.
        let posts = { StubServer.requests.current.filter { $0 == "POST /api/conversations/\(StubServer.room)/messages" }.count }
        let sent = posts()
        do {
            _ = try await api.post(Draft(text: "In thread"), to: StubServer.room, thread: "../admin", threadOnly: true)
            XCTFail("A thread root must be a message ID")
        } catch ChatError.invalidResponse { }
        XCTAssertEqual(posts(), sent)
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

    func testThreadPagesCursorsAndMissingThreads() async throws {
        let keychain = Keychain(service: "org.omnichat.tests.\(UUID().uuidString)")
        defer { try? keychain.clear() }
        let space = try await signedIn(keychain)
        let endpoint = "/messages/\(StubServer.parentID)/thread"
        var log = ThreadLog(roomID: StubServer.room, rootID: StubServer.parentID)
        let first = ThreadLog.Fetch.first(limit: 1)
        try log.apply(try await space.api.get(ThreadPage.self, endpoint, query: first.query), as: first)
        XCTAssertEqual(log.replies.map(\.id), [StubServer.threadReplyID])
        XCTAssertTrue(log.hasMore)
        XCTAssertEqual(log.count, 2)
        let more = ThreadLog.Fetch.more(after: StubServer.threadReplyID, limit: ThreadLog.pageSize)
        try log.apply(try await space.api.get(ThreadPage.self, endpoint, query: more.query), as: more)
        XCTAssertEqual(log.replies.map(\.id), [StubServer.threadReplyID, StubServer.alsoSentID])
        XCTAssertFalse(log.hasMore)
        XCTAssertEqual(log.replies.map(\.threadOnly), [true, nil])
        // A reply's thread is its root's; the client only accepts the thread it asked for.
        let viaReply = try await space.api.get(ThreadPage.self, "/messages/\(StubServer.threadReplyID)/thread",
                                                query: first.query)
        var other = ThreadLog(roomID: StubServer.room, rootID: StubServer.threadReplyID)
        XCTAssertThrowsError(try other.apply(viaReply, as: first)) { XCTAssertTrue($0 is ThreadLog.Unavailable) }
        do {
            let stale = ThreadLog.Fetch.more(after: UUID().uuidString, limit: ThreadLog.pageSize)
            _ = try await space.api.get(ThreadPage.self, endpoint, query: stale.query)
            XCTFail("A deleted cursor must be reported")
        } catch ChatError.invalidCursor { }
        do {
            _ = try await space.api.get(ThreadPage.self, "/messages/\(UUID().uuidString)/thread")
            XCTFail("A deleted thread must be reported")
        } catch ChatError.status(404) { }
    }

    func testThreadOnlyRepliesFallBackOnServersBefore030() async throws {
        let keychain = Keychain(service: "org.omnichat.tests.\(UUID().uuidString)")
        defer { try? keychain.clear() }
        let space = try await signedIn(keychain)
        // Kept in the thread unless also sent; `false` is never sent.
        let kept = try await space.reply(Draft(text: "In thread"), root: StubServer.parentID, in: StubServer.room,
                                         alsoSend: false)
        XCTAssertEqual(kept?.threadOnly, true)
        XCTAssertEqual(kept?.threadRootId, StubServer.parentID)
        let shared = try await space.reply(Draft(text: "A reply"), root: StubServer.parentID, in: StubServer.room,
                                           alsoSend: true)
        XCTAssertNotNil(shared)
        XCTAssertNil(shared?.threadOnly)
        XCTAssertFalse(space.legacyThreads)
        // An older server rejects the field: nothing is posted and the workspace remembers it.
        let rejected = try await space.reply(Draft(text: "In thread"), root: StubServer.legacyRootID,
                                             in: StubServer.legacyRoom, alsoSend: false)
        XCTAssertNil(rejected)
        XCTAssertTrue(space.legacyThreads)
        let resent = try await space.reply(Draft(text: "In thread"), root: StubServer.legacyRootID,
                                           in: StubServer.legacyRoom, alsoSend: false)
        XCTAssertEqual(resent?.threadRootId, StubServer.legacyRootID)
        XCTAssertEqual(resent?.conversationId, StubServer.legacyRoom)
        // Other rejections stay errors.
        do {
            _ = try await space.reply(Draft(text: "Unexpected"), root: StubServer.parentID, in: StubServer.room,
                                      alsoSend: true)
            XCTFail("Only a rejected threadOnly field falls back")
        } catch ChatError.invalidFields { }
    }

    func testTapsAndLinksOpenThreadsAboveTheirConversation() async throws {
        let keychain = Keychain(service: "org.omnichat.tests.\(UUID().uuidString)")
        defer { try? keychain.clear() }
        let space = try await signedIn(keychain)
        let room = StubServer.room, root = StubServer.parentID, reply = StubServer.threadReplyID
        var info = ["server": StubServer.origin, "userId": StubServer.id, "conversationId": room,
                    "messageId": reply, "kind": "message", "threadRootId": root]
        space.pendingTap = NotificationTarget(info)
        await space.sync()
        XCTAssertNil(space.pendingTap)
        XCTAssertEqual(space.path, [.room(RoomRoute(id: room, focus: root)),
                                    .thread(ThreadRoute(roomID: room, rootID: root, focus: reply))])
        // Older servers send no root: the conversation opens at the message.
        info["threadRootId"] = nil
        space.pendingTap = NotificationTarget(info)
        await space.sync()
        XCTAssertEqual(space.path, [.room(RoomRoute(id: room, focus: reply))])
        // From an open conversation the thread is pushed above it.
        space.openThread(root, in: room)
        XCTAssertEqual(space.path, [.room(RoomRoute(id: room, focus: reply)),
                                    .thread(ThreadRoute(roomID: room, rootID: root, focus: nil))])
        // Search, saved and pinned results: a thread-only reply opens its thread.
        let page = try await space.api.get(ThreadPage.self, "/messages/\(root)/thread")
        space.panel = .search
        space.open(page.messages[0])
        XCTAssertNil(space.panel)
        XCTAssertEqual(space.path.last, .thread(ThreadRoute(roomID: room, rootID: root, focus: reply)))
        XCTAssertEqual(space.path.count, 2)
        space.open(page.messages[1])
        XCTAssertEqual(space.path, [.room(RoomRoute(id: room, focus: StubServer.alsoSentID))])
        space.open(page.root)
        XCTAssertEqual(space.path, [.room(RoomRoute(id: room, focus: root))])
        // Unknown conversations and malformed IDs are refused without navigating.
        space.openThread(root, in: UUID().uuidString)
        space.openThread("../admin", in: room)
        XCTAssertEqual(space.path, [.room(RoomRoute(id: room, focus: root))])
        XCTAssertNotNil(space.notice)
        info["conversationId"] = UUID().uuidString
        space.notice = nil
        space.pendingTap = NotificationTarget(info)
        await space.sync()
        XCTAssertEqual(space.notice, "You no longer have access to that conversation.")
        XCTAssertEqual(space.path, [.room(RoomRoute(id: room, focus: root))])
    }

    func testJoinInBrowserUsesTheSignedInOriginAndConversationKind() async throws {
        let keychain = Keychain(service: "org.omnichat.tests.\(UUID().uuidString)")
        defer { try? keychain.clear() }
        let space = try await signedIn(keychain)
        XCTAssertEqual(space.huddleURL(StubServer.room)?.absoluteString,
                       "\(StubServer.origin)/channels/\(StubServer.room)/huddle")
        XCTAssertEqual(space.huddleURL(StubServer.legacyRoom)?.absoluteString,
                       "\(StubServer.origin)/dm/\(StubServer.legacyRoom)/huddle")
        XCTAssertNil(space.huddleURL(UUID().uuidString))
    }
}
