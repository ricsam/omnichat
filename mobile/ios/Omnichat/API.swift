import Foundation

/// Never follow Location, even on a 307/308 that would resend a password or APNs token.
final class OriginPolicy: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }

    func urlSession(
        _ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        let serverTrust = challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust
        completionHandler(serverTrust ? .performDefaultHandling : .cancelAuthenticationChallenge, nil)
    }
}

/// One private transport per selected server. No WebKit, shared cookies, cache or stored credentials.
final class Transport: Sendable {
    let server: Server
    private let network: URLSession

    init(_ server: Server, configuration: URLSessionConfiguration = .ephemeral) {
        self.server = server
        configuration.urlCredentialStorage = nil
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.urlCache = nil
        configuration.timeoutIntervalForRequest = 12
        configuration.timeoutIntervalForResource = 20
        network = URLSession(configuration: configuration, delegate: OriginPolicy(), delegateQueue: nil)
    }

    deinit { network.invalidateAndCancel() }

    func request(
        _ path: String, query: [URLQueryItem] = [], method: String = "GET", body: Data? = nil,
        session: Session? = nil
    ) throws -> URLRequest {
        var result = URLRequest(url: try server.url(path, query: query))
        result.httpMethod = method
        result.httpShouldHandleCookies = false
        result.setValue("application/json", forHTTPHeaderField: "Accept")
        if method != "GET" {
            result.setValue(server.origin, forHTTPHeaderField: "Origin")
            result.setValue("application/json", forHTTPHeaderField: "Content-Type")
            result.httpBody = body
        }
        if let session {
            guard session.origin == server.origin, Session.validToken(session.token) else { throw ChatError.expired }
            result.setValue("\(server.cookieName)=\(session.token)", forHTTPHeaderField: "Cookie")
        }
        return result
    }

    fileprivate func perform<T: Decodable>(_ type: T.Type, _ request: URLRequest) async throws -> (T, HTTPURLResponse) {
        do {
            let (bytes, result) = try await network.bytes(for: request)
            defer { bytes.task.cancel() }
            guard let http = result as? HTTPURLResponse, http.url == request.url else { throw ChatError.redirected }
            switch http.statusCode {
            case 200...299: break
            case 300...399: throw ChatError.redirected
            case 400: throw await Self.rejection(bytes, http)
            case 401: throw ChatError.expired
            default: throw ChatError.status(http.statusCode)
            }
            let maximum = 16 * 1024 * 1024
            guard http.mimeType == "application/json", http.expectedContentLength <= maximum else {
                throw ChatError.invalidResponse
            }
            var data = Data()
            for try await byte in bytes {
                guard data.count < maximum else { throw ChatError.invalidResponse }
                data.append(byte)
            }
            guard let payload = try? JSONDecoder().decode(type, from: data) else { throw ChatError.invalidResponse }
            return (payload, http)
        } catch let error as ChatError {
            throw error
        } catch {
            try Task.checkCancellation()
            throw ChatError.offline
        }
    }

    /// A 400's `{error}` names the few conditions callers handle. Anything else stays `.status(400)`.
    private static func rejection(_ bytes: URLSession.AsyncBytes, _ http: HTTPURLResponse) async -> ChatError {
        struct Failure: Decodable { let error: String }
        let maximum = 4096
        guard http.mimeType == "application/json", http.expectedContentLength <= maximum else { return .status(400) }
        var data = Data()
        do {
            for try await byte in bytes {
                guard data.count < maximum else { return .status(400) }
                data.append(byte)
            }
        } catch { return .status(400) }
        switch (try? JSONDecoder().decode(Failure.self, from: data))?.error {
        case "Invalid request fields": return .invalidFields
        case "Invalid thread cursor": return .invalidCursor
        default: return .status(400)
        }
    }

    func configuration() async throws -> PublicConfig {
        try await perform(PublicConfig.self, request("/config")).0
    }

    func login(email: String, password: String) async throws -> (Session, User) {
        let body = try JSONEncoder().encode(["email": email.trimmed, "password": password])
        do {
            return try await authenticate("/auth/login", body: body)
        } catch ChatError.expired {
            throw ChatError.credentials
        }
    }

    func exchange(code: String, verifier: String, state: String) async throws -> (Session, User) {
        let body = try JSONEncoder().encode(["code": code, "verifier": verifier, "state": state])
        do {
            return try await authenticate("/auth/oidc/mobile/exchange", body: body)
        } catch let error as ChatError where error == .expired || error.badRequest {
            throw OIDCError.exchange
        }
    }

    private func authenticate(_ path: String, body: Data) async throws -> (Session, User) {
        let (result, http) = try await perform(CurrentUser.self, request(path, method: "POST", body: body))
        let session = try Session(server: server, userID: result.user.id,
                                  setCookie: http.value(forHTTPHeaderField: "Set-Cookie"))
        return (session, result.user)
    }
}

/// Immutable: even a request delayed past logout cannot use a different account's credentials.
struct API: Sendable {
    let transport: Transport
    let session: Session
    var expired: @MainActor @Sendable () -> Void = {}

    private func send<T: Decodable>(_ type: T.Type, _ request: URLRequest) async throws -> T {
        do {
            return try await transport.perform(type, request).0
        } catch ChatError.expired {
            await expired()
            throw ChatError.expired
        }
    }

    func get<T: Decodable>(_ type: T.Type, _ path: String, query: [URLQueryItem] = []) async throws -> T {
        try await send(type, transport.request(path, query: query, session: session))
    }

    func mutate<T: Decodable>(_ type: T.Type, _ method: String, _ path: String,
                              _ body: some Encodable & Sendable) async throws -> T {
        let request = try transport.request(path, method: method, body: JSONEncoder().encode(body), session: session)
        return try await send(type, request)
    }

    func update(_ method: String, _ path: String, _ body: some Encodable & Sendable) async throws {
        let result = try await mutate(OK.self, method, path, body)
        guard result.ok else { throw ChatError.invalidResponse }
    }

    /// Posts to the conversation, or as a reply in the thread of `rootID` (quoting `draft.reply` if
    /// set). `threadOnly` keeps a thread reply out of the history; servers before 0.3.0 reject it.
    func post(_ draft: Draft, to roomID: String, thread rootID: String? = nil,
              threadOnly: Bool = false) async throws -> Message {
        struct Body: Encodable { let markdown: String; let replyToId: String?; let threadOnly: Bool? }
        guard draft.reply == nil || draft.reply?.conversationId == roomID,
              rootID.map({ UUID(uuidString: $0) != nil }) ?? true else { throw ChatError.invalidResponse }
        let replyTo = draft.reply?.id ?? rootID
        // Leave out `false`: it is the default, and older servers reject the field.
        let body = Body(markdown: draft.text, replyToId: replyTo, threadOnly: threadOnly && replyTo != nil ? true : nil)
        let result = try await mutate(Sent.self, "POST", "/conversations/\(roomID)/messages", body)
        guard result.message.conversationId == roomID else { throw ChatError.invalidResponse }
        return result.message
    }

    /// Registers or deletes this device's push token. With a VoIP token the server rings this phone
    /// for direct message huddles; only servers that advertise `push.rings` accept the field.
    func push(_ token: String, voipToken: String? = nil, enabled: Bool) async throws {
        try await update(enabled ? "PUT" : "DELETE", "/push/device",
                         Self.device(token, voipToken: enabled ? voipToken : nil))
    }

    static func device(_ token: String, voipToken: String?) -> [String: String] {
        var body = ["platform": "ios", "token": token]
        body["voipToken"] = voipToken
        return body
    }

    func logout() async throws {
        try await update("POST", "/auth/logout", [String: String]())
    }
}
