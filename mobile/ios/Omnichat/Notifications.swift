import UIKit
import UserNotifications
#if OMNICHAT_PUSH
import PushKit
#endif

/// The identifiers of a push, never a URL. Act on it only after `matches` the signed-in session.
struct NotificationTarget: Equatable, Sendable {
    enum Kind: String, Sendable {
        case message, mention, huddle, ring
        case ringStop = "ring-stop"
    }

    let origin: String
    let userID: String
    let conversationID: String
    let messageID: String
    let kind: Kind
    /// Set for a thread-only reply, which opens in its thread. Older servers never send it.
    let threadRootID: String?

    init?(_ info: [AnyHashable: Any]) {
        guard let server = info["server"] as? String, let user = info["userId"] as? String,
              let kind = (info["kind"] as? String).flatMap(Kind.init(rawValue:)),
              let room = info["conversationId"] as? String, UUID(uuidString: room) != nil,
              let message = info["messageId"] as? String, UUID(uuidString: message) != nil else { return nil }
        origin = server
        userID = user
        conversationID = room
        messageID = message
        self.kind = kind
        // A malformed root only loses the thread: the conversation still opens at the message.
        threadRootID = (info["threadRootId"] as? String).flatMap { UUID(uuidString: $0) == nil ? nil : $0 }
    }

    func matches(_ session: Session) -> Bool {
        origin == session.origin && userID == session.userID
    }

    /// A thread-only reply opens in its thread (Back returns to the conversation); anything
    /// else, a ring's huddle notice included, opens the conversation at the message.
    var destination: Destination {
        if let root = threadRootID, root != messageID {
            return .thread(room: conversationID, root: root, focus: messageID)
        }
        return .room(conversationID, focus: messageID)
    }
}

final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    let account: Account
    /// Huddles on this phone. App-wide: CallKit and PushKit deliver calls without any screen open.
    let calls: CallCoordinator
    #if OMNICHAT_PUSH
    private var voip: PKPushRegistry?
    #endif

    override init() {
        let account = Account()
        let system = CallKitSystem()
        self.account = account
        calls = CallCoordinator(account: account, system: system)
        super.init()
        system.coordinator = calls
        account.calls = calls
    }

    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        #if OMNICHAT_PUSH
        // Created at launch so that a ring can start the app in the background.
        let registry = PKPushRegistry(queue: .main)
        registry.delegate = self
        registry.desiredPushTypes = account.mayRing ? [.voIP] : []
        account.ringRegistration = { [weak registry] on in registry?.desiredPushTypes = on ? [.voIP] : [] }
        voip = registry
        #endif
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken token: Data) {
        let hex = token.map { String(format: "%02x", $0) }.joined()
        Task { await account.registered(hex) }
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        Task { await account.registered(nil) }
    }

    /// `ring-stop` arrives as a background notification to the regular token, encrypted or (servers
    /// before 0.5.0) as plaintext.
    func application(_ application: UIApplication,
                     didReceiveRemoteNotification info: [AnyHashable: Any]) async -> UIBackgroundFetchResult {
        #if OMNICHAT_PUSH
        await calls.ringStop(info) ? .newData : .noData
        #else
        .noData
        #endif
    }

    /// The Notification Service Extension put the decrypted fields in `userInfo`. If it couldn't, for
    /// example before the phone's first unlock, the app decrypts them here.
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter,
                                            didReceive response: UNNotificationResponse,
                                            withCompletionHandler completion: @escaping () -> Void) {
        defer { completion() }
        let keys = account.pushKeychain
        guard response.actionIdentifier == UNNotificationDefaultActionIdentifier,
              let content = PushContent.content(of: response.notification.request.content.userInfo,
                                                record: { try? keys.read() }, now: .now),
              let target = NotificationTarget(content) else { return }
        Task { @MainActor in self.account.receive(target) }
    }
}

#if OMNICHAT_PUSH
/// Called on the main queue: the registry was created with it.
extension AppDelegate: @preconcurrency PKPushRegistryDelegate {
    func pushRegistry(_ registry: PKPushRegistry, didUpdate credentials: PKPushCredentials, for type: PKPushType) {
        let token = credentials.token.map { String(format: "%02x", $0) }.joined()
        Task { await account.voipTokenChanged(token) }
    }

    func pushRegistry(_ registry: PKPushRegistry, didInvalidatePushTokenFor type: PKPushType) {
        Task { await account.voipTokenChanged(nil) }
    }

    /// Reported to CallKit before this returns, as iOS requires for every VoIP push, decrypted or not.
    func pushRegistry(_ registry: PKPushRegistry, didReceiveIncomingPushWith payload: PKPushPayload,
                      for type: PKPushType, completion: @escaping () -> Void) {
        nonisolated(unsafe) let completion = completion
        calls.incoming(payload.dictionaryPayload) { completion() }
    }
}
#endif
