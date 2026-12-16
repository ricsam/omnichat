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
            case 400, 403, 409: throw await Self.rejection(bytes, http)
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

    /// The `{error}` of a 400, 403 or 409. A 400 names the few conditions callers handle; anything else
    /// the server says is shown as its reason, except its origin checks, which mean a wrong address.
    private static func rejection(_ bytes: URLSession.AsyncBytes, _ http: HTTPURLResponse) async -> ChatError {
        struct Failure: Decodable { let error: String }
        let status = http.statusCode, maximum = 4096
        guard http.mimeType == "application/json", http.expectedContentLength <= maximum else { return .status(status) }
        var data = Data()
        do {
            for try await byte in bytes {
                guard data.count < maximum else { return .status(status) }
                data.append(byte)
            }
        } catch { return .status(status) }
        guard let reason = (try? JSONDecoder().decode(Failure.self, from: data))?.error.trimmed else {
            return .status(status)
        }
        switch (status, reason) {
        case (400, "Invalid request fields"): return .invalidFields
        case (400, "Invalid thread cursor"): return .invalidCursor
        case (403, "Request origin is not allowed"), (403, "Cross-site request is not allowed"): return .status(403)
        default:
            // One short line of text: no control or formatting characters, such as direction overrides.
            let unreadable = reason.unicodeScalars.contains {
                [.control, .format, .lineSeparator, .paragraphSeparator].contains($0.properties.generalCategory)
            }
            return (1...300).contains(reason.count) && !unreadable ? .refused(status, reason) : .status(status)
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

    /// Posts to the conversation, or as a reply in the thread of `rootID`. `threadOnly` keeps a
    /// thread reply out of the history; servers before 0.3.0 reject it.
    func post(_ draft: Draft, to roomID: String, thread rootID: String? = nil,
              threadOnly: Bool = false) async throws -> Message {
        struct Body: Encodable { let markdown: String; let replyToId: String?; let threadOnly: Bool? }
        guard rootID.map({ UUID(uuidString: $0) != nil }) ?? true else { throw ChatError.invalidResponse }
        // Leave out `false`: it is the default, and older servers reject the field.
        let body = Body(markdown: draft.text, replyToId: rootID, threadOnly: threadOnly && rootID != nil ? true : nil)
        let result = try await mutate(Sent.self, "POST", "/conversations/\(roomID)/messages", body)
        guard result.message.conversationId == roomID else { throw ChatError.invalidResponse }
        return result.message
    }

    /// Deletes this device's push registration: by the token's hash when it was sealed for the relay,
    /// so that the server never learns the token, else by the token.
    func unregisterPush(_ token: String, via: PushRegistration.Via?) async throws {
        try await update("DELETE", "/push/device", PushDevice.revocation(token: token, via: via))
    }

    func logout() async throws {
        try await update("POST", "/auth/logout", [String: String]())
    }
}
