import Foundation

/// `POST /api/conversations/:id/call`: a short-lived LiveKit token for the conversation's room.
struct CallGrant: Decodable, Sendable {
    let token: String
    let url: String
    let room: String
}

struct CallConnected: Decodable, Sendable {
    let ok: Bool
    /// The huddle's notice; null once it was deleted.
    let message: Message?
}

enum CallError: LocalizedError, Equatable {
    case notConfigured, incomplete, insecureMedia, connection, announce, microphone

    var errorDescription: String? {
        switch self {
        case .notConfigured: "Calls are not configured on this server yet."
        case .incomplete: "The call service returned an incomplete connection. Please try again."
        case .insecureMedia: "The call service doesn't use an encrypted (wss://) address. Ask your administrator to fix it."
        case .connection: "Could not connect to the huddle. Check your connection and try again."
        case .announce: "Connected, but the huddle couldn't be announced in chat."
        case .microphone: "You joined muted: Omnichat can't use the microphone. Allow it in Settings > Apps > Omnichat to talk."
        }
    }
}

/// How a phone joins and leaves a huddle, the same steps as the web client's `Huddle.tsx`.
enum HuddleProtocol {
    /// The media server must be encrypted. Like `Server`, Debug builds also accept a local one.
    static func mediaURL(_ address: String) -> URL? {
        guard address.utf8.count <= 2048, address.utf8.allSatisfy({ (33...126).contains($0) }),
              let parts = URLComponents(string: address, encodingInvalidCharacters: false),
              let host = parts.host, !host.isEmpty, parts.user == nil, parts.password == nil,
              parts.query == nil, parts.fragment == nil, let url = parts.url else { return nil }
        switch parts.scheme {
        case "wss": return url
        #if DEBUG
        case "ws" where host == "127.0.0.1" && parts.port != nil: return url
        #endif
        default: return nil
        }
    }

    static func grant(_ api: API, room: String) async throws -> (token: String, url: URL) {
        let grant: CallGrant
        do {
            grant = try await api.mutate(CallGrant.self, "POST", "/conversations/\(room)/call", [String: String]())
        } catch ChatError.status(503) {
            throw CallError.notConfigured
        }
        guard !grant.token.isEmpty, !grant.room.isEmpty, !grant.url.isEmpty else { throw CallError.incomplete }
        guard let url = mediaURL(grant.url) else { throw CallError.insecureMedia }
        return (grant.token, url)
    }

    /// After LiveKit connected. The server can take a moment to see the new participant, so 409 and 503
    /// are retried after each delay. Returns the huddle's notice, nil once it was deleted.
    static func announce(_ api: API, room: String,
                         retries: [Duration] = [.milliseconds(500), .milliseconds(1500)]) async throws -> Message? {
        var delays = retries[...]
        while true {
            do {
                let result = try await api.mutate(CallConnected.self, "POST", "/conversations/\(room)/call/connected",
                                                  [String: String]())
                guard result.message.map({ $0.conversationId == room && $0.huddle == true }) ?? true else {
                    throw ChatError.invalidResponse
                }
                return result.message
            } catch let error as ChatError where error == .status(409) || error == .status(503) {
                guard let delay = delays.popFirst() else { throw error }
                try await Task.sleep(for: delay)
            }
        }
    }

    /// A hint after leaving: LiveKit, not this request, decides who is still connected.
    static func left(_ api: API, room: String) async {
        try? await api.update("POST", "/conversations/\(room)/call/left", [String: String]())
    }

    /// Declines a ringing huddle, which also stops it on the person's other devices.
    static func decline(_ api: API, notice: String) async {
        _ = try? await api.mutate(Sent.self, "POST", "/messages/\(notice)/huddle/decline", [String: String]())
    }
}

enum MediaEvent: Sendable {
    /// Someone joined or left.
    case participants
    /// The connection is gone for good (LiveKit gave up reconnecting, or this person joined elsewhere).
    case disconnected
}

/// A huddle's audio: LiveKit in the app, a fake in tests.
@MainActor protocol HuddleMedia: AnyObject {
    /// Who is connected, by user ID (LiveKit identities are Omnichat user IDs), this phone included.
    var participants: [String] { get }
    var onEvent: ((MediaEvent) -> Void)? { get set }
    /// Connects and listens to everyone's audio, without video or screen sharing.
    func connect(url: URL, token: String) async throws
    func setMicrophone(_ enabled: Bool) async throws
    func disconnect() async
}
