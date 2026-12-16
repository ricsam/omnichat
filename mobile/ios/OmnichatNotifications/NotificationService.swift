import UserNotifications

/// Shows the sender and text of an encrypted notification (docs/push-protocol.md). It decrypts with
/// the content key the app keeps in the shared Keychain group and checks the signed-in origin and
/// user. Anything else, a phone not unlocked since it started included, keeps the generic alert
/// that came: an extension can't drop a notification.
final class NotificationService: UNNotificationServiceExtension {
    override func didReceive(_ request: UNNotificationRequest,
                             withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void) {
        let record = try? PushKeychain().read()
        contentHandler(PushContent.notification(request.content, record: record, now: .now) ?? request.content)
    }
}
