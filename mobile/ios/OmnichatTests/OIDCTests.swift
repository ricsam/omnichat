import XCTest
@testable import Omnichat

@MainActor
final class OIDCTests: XCTestCase {
    private let provider = StubServer.providerID
    private let base = "io.github.ricsam.omnichat://oauth/callback"
    private let origin = "https%3A%2F%2Fchat.example.invalid%3A8443"

    private func transport(_ server: Server) -> Transport {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StubServer.self]
        return Transport(server, configuration: configuration)
    }

    private func callback(_ start: URL) throws -> BrowserCallback {
        let parts = try XCTUnwrap(URLComponents(url: start, resolvingAgainstBaseURL: false))
        let query = try XCTUnwrap(parts.queryItems)
        XCTAssertEqual(start.absoluteString.split(separator: "?").first.map(String.init),
                       StubServer.origin + "/api/auth/oidc/\(provider)/start")
        XCTAssertEqual(query.map(\.name), ["mobile", "app_state", "code_challenge", "code_challenge_method"])
        XCTAssertEqual(query.first?.value, "1")
        XCTAssertEqual(query.last?.value, "S256")
        let state = try XCTUnwrap(query.first { $0.name == "app_state" }?.value)
        let challenge = try XCTUnwrap(query.first { $0.name == "code_challenge" }?.value)
        XCTAssertTrue(Session.validToken(state))
        XCTAssertTrue(Session.validToken(challenge))
        XCTAssertNotEqual(state, challenge)
        let url = try XCTUnwrap(URL(string: "\(base)?state=\(state)&code=\(challenge)&server=\(origin)"))
        return BrowserCallback(url: url)
    }

    func testProviderCapabilitiesAndIDs() throws {
        let list = #"[{"id":"\#(provider)","label":"Team"},{"id":"../admin","label":"No"}]"#
        for flag in ["", ",\"mobileOidc\":false", ",\"mobileOidc\":true"] {
            let json = #"{"name":"Test","providers":\#(list)\#(flag)}"#
            let config = try JSONDecoder().decode(PublicConfig.self, from: Data(json.utf8))
            XCTAssertEqual(config.signInProviders.map(\.id), flag.hasSuffix("true") ? [provider] : [])
        }
        XCTAssertThrowsError(try OIDCAttempt(server: Server(StubServer.origin), providerID: "../admin"))
    }

    func testCancellationThenRetryCreatesNewPKCEAndKeychainSession() async throws {
        let keychain = Keychain(service: "org.omnichat.tests.\(UUID().uuidString)")
        defer { try? keychain.clear() }
        let account = Account(keychain: keychain, makeTransport: transport)
        await account.restore()
        await account.connect(StubServer.origin)
        await account.login(providerID: UUID().uuidString) { _, _ in
            XCTFail("Unadvertised provider must not launch")
            throw CancellationError()
        }
        var first: BrowserCallback?
        await account.login(providerID: provider) { start, deadline in
            XCTAssertLessThanOrEqual(deadline, .now.advanced(by: .seconds(600)))
            first = try self.callback(start)
            throw CancellationError()
        }
        XCTAssertNil(account.workspace)
        XCTAssertNil(account.error)
        XCTAssertNil(try keychain.read())
        XCTAssertFalse(account.busy)
        XCTAssertNil(account.pendingProviderID)
        let previous = try XCTUnwrap(first)
        await account.login(providerID: provider) { _, _ in previous }
        XCTAssertNil(account.workspace)
        XCTAssertNotNil(account.error)
        await account.login(providerID: provider) { start, _ in
            let reply = try self.callback(start)
            let before = try XCTUnwrap(URLComponents(url: previous.url, resolvingAgainstBaseURL: false)?.queryItems)
            let after = try XCTUnwrap(URLComponents(url: reply.url, resolvingAgainstBaseURL: false)?.queryItems)
            for field in ["state", "code"] {
                XCTAssertNotEqual(before.first { $0.name == field }?.value, after.first { $0.name == field }?.value)
            }
            return reply
        }
        XCTAssertNil(account.error)
        XCTAssertEqual(account.workspace?.me.id, StubServer.id)
        XCTAssertEqual(try keychain.read()?.origin, StubServer.origin)
        let restored = Account(keychain: keychain, makeTransport: transport)
        await restored.restore()
        XCTAssertEqual(restored.workspace?.me.id, StubServer.id)
    }

    private func reject(_ reply: BrowserCallback, for attempt: OIDCAttempt, on connection: Transport,
                        expecting reason: OIDCError = .invalidCallback) async {
        do {
            _ = try await attempt.complete(reply, on: connection)
            XCTFail("Unexpected exchange")
        } catch { XCTAssertEqual(error as? OIDCError, reason) }
    }

    func testInvalidRedirectsStateDuplicatesAndOtherOrigin() async throws {
        let server = try Server(StubServer.origin)
        let connection = transport(server)
        let changes = [
            ("io.github.ricsam.omnichat:", "other:"), ("//oauth", "//wrong"), ("//oauth", "//name:secret@oauth"),
            ("//oauth", "//oauth:443"), ("/callback?", "/callback/?"), ("/callback?", "/%63allback?"),
            ("?state=", "?state=wrong&state="), ("?state=", "?state=wrong&unused="), ("?state=", "?stale="),
            ("&code=", "&code=short&code="), ("&code=", "&code=short&other="), ("&server=", "&server=&server="),
            ("%3A8443", ""), ("%3A8443", "%3A8443%2F"), ("%3A8443", "%3A8443&extra=x"),
            // A fragment cannot supply fields: whatever follows "#" is not part of the query.
            ("&code=", "#&code="), ("&server=", "#&server=")
        ]
        for (from, to) in changes {
            let attempt = try OIDCAttempt(server: server, providerID: provider)
            let valid = try callback(attempt.startURL)
            let url = try XCTUnwrap(URL(string: valid.url.absoluteString.replacingOccurrences(of: from, with: to)))
            await reject(BrowserCallback(url: url), for: attempt, on: connection)
        }
        let attempt = try OIDCAttempt(server: server, providerID: provider)
        let otherPort = try Server("https://chat.example.invalid")
        await reject(try callback(attempt.startURL), for: attempt, on: transport(otherPort))
    }

    /// Microsoft Entra ends its redirect with "#". The browser copies that fragment onto every later
    /// redirect without one (Keycloak, then Omnichat's callback), so it reaches the app's callback.
    func testFragmentCarriedOverByBrowserRedirectsIsIgnored() async throws {
        let server = try Server(StubServer.origin)
        let connection = transport(server)
        let fragments = ["#", "#_", "#_=_", "#&code=\(String(repeating: "x", count: 43))&state=other",
                         "#?server=https%3A%2F%2Fother.example.invalid"]
        for fragment in fragments {
            let attempt = try OIDCAttempt(server: server, providerID: provider)
            let reply = try callback(attempt.startURL)
            let url = try XCTUnwrap(URL(string: reply.url.absoluteString + fragment))
            let (session, user) = try await attempt.complete(BrowserCallback(url: url), on: connection)
            XCTAssertEqual(user.id, StubServer.id, fragment)
            XCTAssertEqual(session.origin, StubServer.origin, fragment)
        }
    }

    func testTimeoutAndSingleUseExchange() async throws {
        let server = try Server(StubServer.origin)
        let connection = transport(server)
        let stale = try OIDCAttempt(server: server, providerID: provider, startedAt: .now.advanced(by: .seconds(-601)))
        await reject(try callback(stale.startURL), for: stale, on: connection, expecting: .timedOut)
        let delayed = try OIDCAttempt(server: server, providerID: provider)
        var expired = try callback(delayed.startURL)
        expired.receivedAt = .now.advanced(by: .seconds(-120))
        await reject(expired, for: delayed, on: connection, expecting: .timedOut)
        let attempt = try OIDCAttempt(server: server, providerID: provider)
        let reply = try callback(attempt.startURL)
        _ = try await attempt.complete(reply, on: connection)
        await reject(reply, for: attempt, on: connection)
    }

    /// The server names its 400s ("Invalid request fields", "Invalid or expired mobile sign-in").
    /// Every one of them still ends this sign-in with the same error.
    func testEveryRejectedExchangeIsOneSignInError() async throws {
        let connection = transport(try Server(StubServer.origin))
        let token = String(repeating: "a", count: 43)
        for (state, verifier) in [("short", token), (token, String(repeating: "b", count: 43))] {
            do {
                _ = try await connection.exchange(code: token, verifier: verifier, state: state)
                XCTFail("Unexpected exchange")
            } catch { XCTAssertEqual(error as? OIDCError, .exchange) }
        }
    }
}
