import UIKit
import UserNotifications

struct NotificationTarget: Sendable {
    let origin: String
    let userID: String
    let conversationID: String
    let messageID: String

    init?(_ info: [AnyHashable: Any]) {
        guard let server = info["server"] as? String, let user = info["userId"] as? String,
              let kind = info["kind"] as? String, ["message", "mention", "huddle"].contains(kind),
              let room = info["conversationId"] as? String, UUID(uuidString: room) != nil,
              let message = info["messageId"] as? String, UUID(uuidString: message) != nil else { return nil }
        origin = server
        userID = user
        conversationID = room
        messageID = message
    }

    func matches(_ session: Session) -> Bool {
        origin == session.origin && userID == session.userID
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
