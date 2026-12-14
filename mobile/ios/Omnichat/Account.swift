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
    @ObservationIgnored private var restoration: Task<Void, Never>?
    /// The huddles to end on sign-out.
    @ObservationIgnored weak var calls: CallCoordinator?
    /// Turns this device's PushKit registration on or off (push builds only).
    @ObservationIgnored var ringRegistration: ((Bool) -> Void)?
    /// The current PushKit token, registered as `voipToken` on servers that ring phones.
    @ObservationIgnored private(set) var voipToken: String?

    init(keychain: Keychain = Keychain(), makeTransport: @escaping (Server) -> Transport = { Transport($0) }) {
        self.keychain = keychain
        self.makeTransport = makeTransport
    }

    /// Restores the stored session once. A caller arriving while it runs waits for the same restore.
    func restore() async {
        if let restoration { return await restoration.value }
        guard restoring, !busy else { return }
        let task = Task { await performRestore() }
        restoration = task
        await task.value
        restoration = nil
    }

    /// The signed-in workspace, restoring the stored session first if nothing did yet, for
    /// example when iOS starts the app in the background for a huddle ring.
    func signedIn() async -> Workspace? {
        if restoring { await restore() }
        return workspace
    }

    /// Whether the stored session consented to push, so PushKit should deliver rings at launch.
    /// When the Keychain can't be read yet, deliver: a ring that can't be matched is ended at once.
    var mayRing: Bool {
        do { return try keychain.read()?.pushToken != nil } catch { return true }
    }

    private func performRestore() async {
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
        ringRegistration?(session.pushToken != nil && config.push?.rings == true)
        if session.pushToken != nil {
            if let tap = pendingTap, tap.matches(session) { space.pendingTap = tap }
            if config.push?.ios == true { Task { await register(space, requestPermission: false) } }
        }
        #endif
        pendingTap = nil
    }

    private func reset() {
        calls?.signedOut()
        workspace = nil
        registration = nil
        registering = false
        pendingTap = nil
        error = nil
        restoring = false
        #if OMNICHAT_PUSH
        ringRegistration?(false)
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
                // A ring is answered with the microphone on: ask now, not on a locked phone.
                if space.config.push?.rings == true, let calls { _ = await calls.microphone.request() }
            }
            let status = await center.notificationSettings().authorizationStatus
            guard workspace === space else { return }
            guard status == .authorized || status == .provisional else { throw ChatError.notifications }
            registration = space.id
            ringRegistration?(space.config.push?.rings == true)
            UIApplication.shared.registerForRemoteNotifications()
        } catch {
            guard workspace === space else { return }
            registering = false
            space.notice = ChatError.notifications.localizedDescription
        }
    }

    /// The VoIP token to register next to `token`: only for servers that ring phones.
    private func ringToken(for space: Workspace) -> String? {
        space.config.push?.rings == true ? voipToken ?? space.voipToken : nil
    }

    func registered(_ token: String?) async {
        guard let space = workspace, registration == space.id else { return }
        registration = nil
        defer { if workspace === space { registering = false } }
        do {
            guard let token else { throw ChatError.notifications }
            let voip = ringToken(for: space)
            try await space.api.push(token, voipToken: voip, enabled: true)
            guard workspace === space else {
                try? await space.api.push(token, enabled: false)
                return
            }
            do { try remember(space, push: token, voip: voip) }
            catch {
                try? await space.api.push(token, enabled: false)
                throw error
            }
        } catch { space.notice = error.localizedDescription }
    }

    /// PushKit issued a new VoIP token, or invalidated it (nil). Registers it with the push token
    /// already registered, which turns rings on or off for this device.
    func voipTokenChanged(_ token: String?) async {
        voipToken = token
        guard let space = workspace, !registering, let push = space.pushToken,
              space.config.push?.rings == true, space.voipToken != token else { return }
        do {
            try await space.api.push(push, voipToken: token, enabled: true)
            guard workspace === space, space.pushToken == push else { return }
            try remember(space, push: push, voip: token)
        } catch {
            // Registering again on the next start or opt-in retries it.
        }
    }

    func disablePush(_ space: Workspace) async {
        guard workspace === space, !registering, let token = space.pushToken else { return }
        registering = true
        defer { if workspace === space { registering = false } }
        do {
            try await space.api.push(token, enabled: false)
            guard workspace === space else { return }
            try remember(space, push: nil, voip: nil)
            ringRegistration?(false)
            UIApplication.shared.unregisterForRemoteNotifications()
            UNUserNotificationCenter.current().removeAllDeliveredNotifications()
        } catch { space.notice = error.localizedDescription }
    }

    /// Keeps the registered tokens with the session in the Keychain.
    private func remember(_ space: Workspace, push: String?, voip: String?) throws {
        var record = space.api.session
        record.pushToken = push
        record.voipToken = voip
        try keychain.store(record)
        space.pushToken = push
        space.voipToken = voip
    }
}
