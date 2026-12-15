import CryptoKit
import Foundation
import UserNotifications

extension Data {
    /// Strict base64url without padding, as the server writes it; nil for anything else.
    init?(base64URL text: String) {
        guard text.utf8.allSatisfy({ byte in
            (UInt8(ascii: "A")...UInt8(ascii: "Z")).contains(byte) || (UInt8(ascii: "a")...UInt8(ascii: "z")).contains(byte)
                || (UInt8(ascii: "0")...UInt8(ascii: "9")).contains(byte) || byte == UInt8(ascii: "-") || byte == UInt8(ascii: "_")
        }), text.utf8.count % 4 != 1 else { return nil }
        var base64 = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        base64 += String(repeating: "=", count: (4 - base64.utf8.count % 4) % 4)
        guard let data = Data(base64Encoded: base64), data.base64URL == text else { return nil }
        self = data
    }

    var base64URL: String {
        base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }
}

/// Encrypted notifications (docs/push-protocol.md, "Notifications"): the server encrypts the fields of
/// each notification for this device's content key; the relay, Apple and Google carry only `k` and `e`.
enum PushContent {
    struct Invalid: Error {}

    /// The fields of a payload: base64url of the 12-byte nonce, the AES-256-GCM ciphertext and its tag,
    /// which authenticates the UTF-8 key ID. Every value is a string; `pad` is left out.
    static func open(_ payload: String, key: Data, id: String) throws -> [String: String] {
        guard key.count == 32, let bytes = Data(base64URL: payload), bytes.count >= 12 + 16 else { throw Invalid() }
        let plaintext = try AES.GCM.open(AES.GCM.SealedBox(combined: bytes), using: SymmetricKey(data: key),
                                         authenticating: Data(id.utf8))
        guard let object = try JSONSerialization.jsonObject(with: plaintext) as? [String: Any] else { throw Invalid() }
        var fields: [String: String] = [:]
        for (name, value) in object {
            guard let text = value as? String else { throw Invalid() }
            fields[name] = text
        }
        fields["pad"] = nil
        return fields
    }

    /// An encrypted push's fields, if it decrypts with one of `record`'s keys and names its origin and
    /// user. Nil for anything else, including a push without `k` and `e`.
    static func decrypt(_ info: [AnyHashable: Any], record: PushRecord?, now: Date) -> [String: String]? {
        guard let id = info["k"] as? String, let payload = info["e"] as? String, let record,
              let key = record.key(id, at: now), let fields = try? open(payload, key: key.secret, id: id),
              fields["v"] == "1", fields["server"] == record.origin, fields["userId"] == record.userID else { return nil }
        return fields
    }

    /// What a push says: its decrypted fields, or a plaintext push from a server before encrypted push
    /// as it came. Nil when it is encrypted but doesn't decrypt for the signed-in account.
    static func content(of info: [AnyHashable: Any], record: () -> PushRecord?, now: Date) -> [AnyHashable: Any]? {
        guard info["e"] != nil || info["k"] != nil else { return info }
        return decrypt(info, record: record(), now: now)
    }

    /// What the Notification Service Extension shows: the decrypted title and body, grouped by
    /// conversation, with the decrypted fields as `userInfo` for the app's tap handling. Nil to keep
    /// the original: an extension can't drop an alert.
    static func notification(_ original: UNNotificationContent, record: PushRecord?, now: Date) -> UNNotificationContent? {
        guard let fields = decrypt(original.userInfo, record: record, now: now) else { return nil }
        let title = fields["title"] ?? "", body = fields["body"] ?? ""
        guard !title.isEmpty || !body.isEmpty,
              let content = original.mutableCopy() as? UNMutableNotificationContent else { return nil }
        content.title = title
        content.body = body
        if let conversation = fields["conversationId"] { content.threadIdentifier = conversation }
        content.userInfo = fields
        return content
    }
}
