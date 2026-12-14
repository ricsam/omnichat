import SwiftUI
import UserNotifications

@MainActor @Observable
final class Account {
    private let keychain: Keychain
    private let makeTransport: (Server) -> Transport
    private(set) var workspace: Workspace?
    private(set) var transport: Transport?
    private(set) var config: PublicConfig?
    private(set) var restoring = true
    private(set) var busy = false
    private(set) var pendingProviderID: String?
    private(set) var registering = false
    var error: String?
    private var pendingTap: NotificationTarget?
    private var registration: UUID?

    init(keychain: Keychain = Keychain(), makeTransport: @escaping (Server) -> Transport = { Transport($0) }) {
        self.keychain = keychain
        self.makeTransport = makeTransport
    }

    func restore() async {
        guard restoring, !busy else { return }
        busy = true
        error = nil
        defer { busy = false }
        do {
            guard let session = try keychain.read() else {
                restoring = false
                pendingTap = nil
                return
            }
            let connection = makeTransport(try Server(session.origin))
            let api = API(transport: connection, session: session)
            let profile = try await api.get(CurrentUser.self, "/me")
            guard profile.user.id == session.userID else { throw ChatError.expired }
            let config = try await connection.configuration()
            self.config = config
            transport = connection
            enter(session, user: profile.user, connection: connection, config: config)
        } catch ChatError.expired {
            clearExpired()
        } catch {
            // Network errors must not erase a valid session or silently sign into another server.
            self.error = error.localizedDescription
        }
    }

    func connect(_ address: String) async {
        guard !busy, workspace == nil, !restoring else { return }
        error = nil
        busy = true
        defer { busy = false }
        do {
            let candidate = makeTransport(try Server(address))
            let config = try await candidate.configuration()
            self.transport = candidate
            self.config = config
        } catch { self.error = error.localizedDescription }
    }

    func login(email: String, password: String) async {
        await authenticate { try await $0.login(email: email, password: password) }
    }

    func login(providerID: String,
               browser: @MainActor (URL, ContinuousClock.Instant) async throws -> BrowserCallback = SignInBrowser.open) async {
        guard config?.signInProviders.contains(where: { $0.id == providerID }) == true else { return }
        await authenticate(providerID: providerID) { connection in
            let attempt = try OIDCAttempt(server: connection.server, providerID: providerID)
            let callback = try await browser(attempt.startURL, attempt.deadline)
            return try await attempt.complete(callback, on: connection)
        }
    }

    private func authenticate(providerID: String? = nil,
                              using signIn: (Transport) async throws -> (Session, User)) async {
        guard !busy, let transport, let config, workspace == nil, !restoring else { return }
        error = nil
        busy = true
        pendingProviderID = providerID
        defer { busy = false; pendingProviderID = nil }
        do {
            let (session, user) = try await signIn(transport)
            do {
                try Task.checkCancellation()
                try keychain.store(session)
            } catch {
                try? await API(transport: transport, session: session).logout()
                throw error
            }
            enter(session, user: user, connection: transport, config: config)
        } catch is CancellationError {
            // Dismissing the browser leaves the same server selected for a fresh attempt.
        } catch { self.error = error.localizedDescription }
    }

    private func enter(_ session: Session, user: User, connection: Transport, config: PublicConfig) {
        let id = UUID()
        let api = API(transport: connection, session: session) { [weak self] in
            guard let self, self.workspace?.id == id else { return }
            self.clearExpired()
        }
        let space = Workspace(id: id, api: api, me: user, config: config)
        workspace = space
        restoring = false
        #if OMNICHAT_PUSH
        if session.pushToken != nil {
            if let tap = pendingTap, tap.matches(session) { space.pendingTap = tap }
            if config.push?.ios == true { Task { await register(space, requestPermission: false) } }
        }
        #endif
        pendingTap = nil
    }

    private func reset() {
        workspace = nil
        registration = nil
        registering = false
        pendingTap = nil
        error = nil
        restoring = false
        #if OMNICHAT_PUSH
        UIApplication.shared.unregisterForRemoteNotifications()
        UNUserNotificationCenter.current().removeAllDeliveredNotifications()
        #endif
    }

    private func clearExpired() {
        reset()
        do {
            try keychain.clear()
            error = ChatError.expired.localizedDescription
        } catch {
            restoring = true
            self.error = error.localizedDescription
        }
    }

    /// Local sign-out succeeds even offline. Do not select another server until the
    /// Keychain is cleared. Remote revocation uses only the captured, original origin.
    func logout(switchServer: Bool) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        var stored = try? keychain.read()
        if let workspace {
            stored = workspace.api.session
            stored?.pushToken = workspace.pushToken
        }
        do { try keychain.clear() }
        catch {
            workspace?.notice = error.localizedDescription
            self.error = error.localizedDescription
            return
        }
        reset()
        if switchServer {
            config = nil
            transport = nil
        }
        guard let stored, let server = try? Server(stored.origin) else { return }
        let api = API(transport: makeTransport(server), session: stored)
        if let token = stored.pushToken { try? await api.push(token, enabled: false) }
        do { try await api.logout() }
        catch ChatError.expired { return }
        catch { self.error = "Signed out on this device. Could not confirm revocation on the server." }
    }

    func selectServer() {
        guard !busy, !restoring, workspace == nil else { return }
        transport = nil
        config = nil
        error = nil
    }

    func receive(_ target: NotificationTarget) {
        #if OMNICHAT_PUSH
        if restoring { pendingTap = target; return }
        guard let space = workspace, space.pushToken != nil,
              target.matches(space.api.session) else { return }
        space.pendingTap = target
        Task { await space.sync() }
        #endif
    }

    func register(_ space: Workspace, requestPermission: Bool) async {
        guard workspace === space, !registering, space.config.push?.ios == true else { return }
        registering = true
        do {
            let center = UNUserNotificationCenter.current()
            if requestPermission {
                _ = try await center.requestAuthorization(options: [.alert, .sound])
            }
            let status = await center.notificationSettings().authorizationStatus
            guard workspace === space else { return }
            guard status == .authorized || status == .provisional else { throw ChatError.notifications }
            registration = space.id
            UIApplication.shared.registerForRemoteNotifications()
        } catch {
            guard workspace === space else { return }
            registering = false
            space.notice = ChatError.notifications.localizedDescription
        }
    }

    func registered(_ token: String?) async {
        guard let space = workspace, registration == space.id else { return }
        registration = nil
        defer { if workspace === space { registering = false } }
        do {
            guard let token else { throw ChatError.notifications }
            try await space.api.push(token, enabled: true)
            guard workspace === space else {
                try? await space.api.push(token, enabled: false)
                return
            }
            var record = space.api.session
            record.pushToken = token
            do { try keychain.store(record) }
            catch {
                try? await space.api.push(token, enabled: false)
                throw error
            }
            space.pushToken = token
        } catch { space.notice = error.localizedDescription }
    }

    func disablePush(_ space: Workspace) async {
        guard workspace === space, !registering, let token = space.pushToken else { return }
        registering = true
        defer { if workspace === space { registering = false } }
        do {
            try await space.api.push(token, enabled: false)
            guard workspace === space else { return }
            var record = space.api.session
            record.pushToken = nil
            try keychain.store(record)
            space.pushToken = nil
            UIApplication.shared.unregisterForRemoteNotifications()
            UNUserNotificationCenter.current().removeAllDeliveredNotifications()
        } catch { space.notice = error.localizedDescription }
    }
}
