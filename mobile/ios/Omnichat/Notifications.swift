import UIKit
import UserNotifications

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
    let account = Account()

    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken token: Data) {
        let hex = token.map { String(format: "%02x", $0) }.joined()
        Task { await account.registered(hex) }
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        Task { await account.registered(nil) }
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter,
                                            didReceive response: UNNotificationResponse,
                                            withCompletionHandler completion: @escaping () -> Void) {
        defer { completion() }
        guard response.actionIdentifier == UNNotificationDefaultActionIdentifier,
              let target = NotificationTarget(response.notification.request.content.userInfo) else { return }
        Task { @MainActor in self.account.receive(target) }
    }
}
