import SwiftUI
import UserNotifications

@MainActor @Observable
final class Account {
    private let keychain: Keychain
    /// The content keys and signed-in account the Notification Service Extension reads.
    nonisolated let pushKeychain: PushKeychain
    /// This build's bundle ID, APNs environment and compiled-in relay.
    let pushApp: PushApp
    /// Where each account's chosen workspace is remembered.
    private let preferences: UserDefaults
    private let makeTransport: (Server) -> Transport
    /// The time push registrations and content keys go by. Tests replace it.
    @ObservationIgnored var now: () -> Date = Date.init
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

    init(keychain: Keychain = Keychain(), pushKeychain: PushKeychain = PushKeychain(), pushApp: PushApp = .current,
         preferences: UserDefaults = .standard,
         makeTransport: @escaping (Server) -> Transport = { Transport($0) }) {
        self.keychain = keychain
        self.pushKeychain = pushKeychain
        self.pushApp = pushApp
        self.preferences = preferences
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
        let space = Workspace(id: id, api: api, me: user, config: config, preferences: preferences)
        workspace = space
        restoring = false
        #if OMNICHAT_PUSH
        ringRegistration?(session.pushToken != nil && config.push?.rings == true)
        if session.pushToken != nil {
            if let tap = pendingTap, tap.matches(session) { space.pendingTap = tap }
            // At launch: register again with a fresh `iat` and whatever token iOS has now.
            if pushMode(config) != .none { Task { await register(space, requestPermission: false) } }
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
            // The server dropped the registration with the session; its content keys go too.
            try? pushKeychain.clear()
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
            stored?.pushRegistration = workspace.pushRegistration
        }
        do { try keychain.clear() }
        catch {
            workspace?.notice = error.localizedDescription
            self.error = error.localizedDescription
            return
        }
        // Sign-out deletes every content key.
        try? pushKeychain.clear()
        reset()
        if switchServer {
            config = nil
            transport = nil
        }
        guard let stored, let server = try? Server(stored.origin) else { return }
        let api = API(transport: makeTransport(server), session: stored)
        if let token = stored.pushToken {
            try? await api.unregisterPush(token, via: stored.pushRegistration?.via)
        }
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

    // MARK: Push

    /// How `config`'s server can send push to this build (docs/push-protocol.md).
    func pushMode(_ config: PublicConfig) -> PushMode { PushMode(config.push, app: pushApp) }

    /// A push's fields: decrypted with this device's content keys, or as an older server sent them.
    /// Nil when an encrypted push doesn't decrypt for the signed-in account.
    func pushContent(_ info: [AnyHashable: Any]) -> [AnyHashable: Any]? {
        PushContent.content(of: info, record: { try? pushKeychain.read() }, now: now())
    }

    func register(_ space: Workspace, requestPermission: Bool) async {
        guard workspace === space, !registering, pushMode(space.config) != .none else { return }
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
    func ringToken(for space: Workspace) -> String? {
        space.config.push?.rings == true ? voipToken ?? space.voipToken : nil
    }

    func registered(_ token: String?) async {
        guard let space = workspace, registration == space.id else { return }
        registration = nil
        defer { if workspace === space { registering = false } }
        do {
            guard let token else { throw ChatError.notifications }
            try await submit(space, push: token, voip: ringToken(for: space))
        } catch { space.notice = error.localizedDescription }
    }

    /// PushKit issued a new VoIP token, or invalidated it (nil). Registers it with the push token
    /// already registered, which turns rings on or off for this device.
    func voipTokenChanged(_ token: String?) async {
        voipToken = token
        guard let space = workspace, !registering, let push = space.pushToken,
              space.config.push?.rings == true, space.voipToken != token else { return }
        registering = true
        defer { if workspace === space { registering = false } }
        // Registering again on the next start or opt-in retries a failure.
        try? await submit(space, push: push, voip: token)
    }

    /// The app returned to the foreground. With push on, the server's settings are fetched again: a
    /// registration a day old, or one for another server key or delivery, is registered again.
    func foreground() async {
        guard let space = workspace, !restoring, !registering, space.pushToken != nil else { return }
        guard let config = try? await space.api.transport.configuration(), workspace === space else { return }
        space.config = config
        guard pushDue(space) else { return }
        await refresh(space)
    }

    /// Whether to register again with a fresh `iat`: when the last registration is a day old, or the
    /// server now delivers another way or signs with another key.
    func pushDue(_ space: Workspace) -> Bool {
        let mode = pushMode(space.config)
        guard space.pushToken != nil, mode != .none else { return false }
        guard let last = space.pushRegistration else { return true }
        return last.via != mode.via || last.serverKey != mode.serverKey
            || now().timeIntervalSince(last.at) >= PushRegistration.refresh
    }

    /// Registers the tokens already registered again. A failure is retried on the next launch or
    /// return to the foreground.
    func refresh(_ space: Workspace) async {
        guard workspace === space, !registering, let token = space.pushToken else { return }
        registering = true
        defer { if workspace === space { registering = false } }
        try? await submit(space, push: token, voip: ringToken(for: space))
    }

    /// Registers this device with the server the way its settings allow (docs/push-protocol.md): raw
    /// tokens on older servers, tokens with a content key for its own APNs key, or a registration
    /// sealed for the relay with a content key. Keeps it with the session once the server has it.
    func submit(_ space: Workspace, push token: String, voip: String?) async throws {
        let mode = pushMode(space.config)
        let date = now()
        let via: PushRegistration.Via, key: PushRecord.Key?, device: PushDevice
        switch mode {
        case .relay(let relay, let serverKey):
            let content = try contentKey(for: space, mode: mode, at: date)
            let claims = RelayClaims(app: pushApp.bundleID, environment: pushApp.environment, token: token,
                                     voipToken: voip, server: serverKey, sealed: date)
            (via, key) = (.relay, content)
            device = .relay(try relay.seal(JSONEncoder().encode(claims)), token: token, rings: voip != nil, key: content)
        case .direct:
            (via, key) = (.direct, try contentKey(for: space, mode: mode, at: date))
            device = .direct(token: token, voip: voip, key: key)
        case .legacy:
            (via, key) = (.legacy, nil)
            device = .direct(token: token, voip: voip, key: nil)
        case .none:
            throw ChatError.notifications
        }
        try await space.api.update("PUT", "/push/device", device)
        guard workspace === space else {
            try? await space.api.unregisterPush(token, via: via)
            return
        }
        do {
            try remember(space, push: token, voip: voip,
                         registration: PushRegistration(via: via, at: date, keyID: key?.id, serverKey: mode.serverKey))
        } catch {
            try? await space.api.unregisterPush(token, via: via)
            throw error
        }
        if let key {
            confirm(key, for: space.api.session, at: date)
        } else {
            // Plaintext from now on: no content key is needed any more.
            try? pushKeychain.clear()
        }
    }

    /// The content key to register: the one already registered while the registration is refreshed,
    /// else a new one, stored before the server can encrypt for it. A new opt-in, session or
    /// upgrade from a build before encrypted push starts over; a new server key keeps the old key
    /// until the server has the new one.
    private func contentKey(for space: Workspace, mode: PushMode, at date: Date) throws -> PushRecord.Key {
        let session = space.api.session
        let stored: PushRecord?
        do { stored = try pushKeychain.read() } catch { throw ChatError.keychain }
        if var record = stored, record.origin == session.origin, record.userID == session.userID,
           let registered = space.pushRegistration, let current = registered.keyID {
            if registered.serverKey == mode.serverKey, let key = record.key(current, at: date), key.retired == nil {
                return key
            }
            // An earlier attempt may already have stored the new key.
            if let pending = record.keys.last(where: { $0.retired == nil && $0.id != current }) { return pending }
            let key = PushRecord.Key.random()
            record.keys.append(key)
            try store(record)
            return key
        }
        let key = PushRecord.Key.random()
        try store(PushRecord(origin: session.origin, userID: session.userID, keys: [key]))
        return key
    }

    private func store(_ record: PushRecord) throws {
        do { try pushKeychain.store(record) } catch { throw ChatError.keychain }
    }

    /// The server encrypts for `key` now. The other keys still decrypt for a day; older ones go.
    private func confirm(_ key: PushRecord.Key, for session: Session, at date: Date) {
        guard var record = try? pushKeychain.read(), record.origin == session.origin, record.userID == session.userID,
              record.keys.contains(where: { $0.id == key.id }) else { return }
        record.confirm(key.id, at: date)
        try? pushKeychain.store(record)
    }

    func disablePush(_ space: Workspace) async {
        guard workspace === space, !registering, let token = space.pushToken else { return }
        registering = true
        defer { if workspace === space { registering = false } }
        do {
            try await space.api.unregisterPush(token, via: space.pushRegistration?.via)
            guard workspace === space else { return }
            try remember(space, push: nil, voip: nil, registration: nil)
            // Opting out deletes every content key.
            try? pushKeychain.clear()
            ringRegistration?(false)
            UIApplication.shared.unregisterForRemoteNotifications()
            UNUserNotificationCenter.current().removeAllDeliveredNotifications()
        } catch { space.notice = error.localizedDescription }
    }

    /// Keeps the registered tokens, and how they are registered, with the session in the Keychain.
    private func remember(_ space: Workspace, push: String?, voip: String?, registration: PushRegistration?) throws {
        var record = space.api.session
        record.pushToken = push
        record.voipToken = voip
        record.pushRegistration = registration
        try keychain.store(record)
        space.pushToken = push
        space.voipToken = voip
        space.pushRegistration = registration
    }
}
