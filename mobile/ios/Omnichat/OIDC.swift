import CryptoKit
import Foundation
import Security

enum OIDCError: LocalizedError, Equatable {
    case unavailable, invalidCallback, timedOut, exchange

    var errorDescription: String? {
        switch self {
        case .unavailable: "Could not start browser sign-in. Please try again."
        case .invalidCallback: "Could not verify the sign-in response. Start a new sign-in."
        case .timedOut: "Browser sign-in timed out. Please try again."
        case .exchange: "The server could not complete sign-in. Start a new sign-in."
        }
    }
}

struct BrowserCallback: Sendable {
    let url: URL
    var receivedAt: ContinuousClock.Instant = .now
}

/// One pending browser session. Its secrets stay in memory and never enter the start URL.
@MainActor
final class OIDCAttempt {
    static let scheme = "io.github.ricsam.omnichat"
    let startURL: URL
    let deadline: ContinuousClock.Instant
    private let server: Server
    private let state: String
    private let verifier: String
    private var consumed = false

    init(server: Server, providerID: String, startedAt: ContinuousClock.Instant = .now) throws {
        guard UUID(uuidString: providerID) != nil else { throw OIDCError.unavailable }
        self.server = server
        deadline = startedAt.advanced(by: .seconds(600))
        state = try Self.randomToken()
        verifier = try Self.randomToken()
        let challenge = Self.base64URL(Data(SHA256.hash(data: Data(verifier.utf8))))
        startURL = try server.url("/auth/oidc/\(providerID)/start", query: [
            .init(name: "mobile", value: "1"),
            .init(name: "app_state", value: state),
            .init(name: "code_challenge", value: challenge),
            .init(name: "code_challenge_method", value: "S256")
        ])
    }

    private static func randomToken() throws -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, 32, &bytes) == errSecSuccess else {
            throw OIDCError.unavailable
        }
        return base64URL(Data(bytes))
    }

    private static func base64URL(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    func complete(_ callback: BrowserCallback, on connection: Transport) async throws -> (Session, User) {
        // Consume before any suspension. Even an ambiguous network failure requires a new attempt.
        guard !consumed else { throw OIDCError.invalidCallback }
        consumed = true
        try Task.checkCancellation()
        let now = ContinuousClock.now
        guard now < deadline, callback.receivedAt <= now,
              now < callback.receivedAt.advanced(by: .seconds(120)) else { throw OIDCError.timedOut }
        // A browser copies the current URL's fragment onto a redirect whose Location has none, and
        // identity providers such as Microsoft Entra end their redirects with "#" (RFC 9700, 4.1.3).
        // The callback can therefore carry a fragment the server never sent. Nothing reads it, so
        // check only what precedes it.
        let raw = callback.url.absoluteString
        let address = raw.firstIndex(of: "#").map { String(raw[..<$0]) } ?? raw
        // The literal prefix excludes userinfo, ports, encoded host/path aliases and trailing slashes.
        guard connection.server == server, address.utf8.count <= 2048,
              address.hasPrefix("\(Self.scheme)://oauth/callback?"),
              let parts = URLComponents(string: address, encodingInvalidCharacters: false),
              let items = parts.queryItems, items.count == 3,
              let returnedState = items.first(where: { $0.name == "state" })?.value,
              returnedState.utf8.elementsEqual(state.utf8),
              let origin = items.first(where: { $0.name == "server" })?.value,
              origin.utf8.elementsEqual(server.origin.utf8),
              let code = items.first(where: { $0.name == "code" })?.value, Session.validToken(code) else {
            throw OIDCError.invalidCallback
        }
        // Never derive the destination from the callback. This is the original, cookie-free transport.
        return try await connection.exchange(code: code, verifier: verifier, state: state)
    }
}
