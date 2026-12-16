import Foundation
import Security
import Synchronization

/// What the Notification Service Extension needs to show an encrypted notification: the account the
/// phone is signed in to and this device's content keys (docs/push-protocol.md). The app keeps it in a
/// Keychain access group it shares with the extension; the session itself stays in the app's own group.
struct PushRecord: Codable, Equatable, Sendable {
    struct Key: Codable, Equatable, Sendable {
        /// The payload's `k`: 8 base64url characters.
        let id: String
        /// 32 bytes for AES-256-GCM.
        let secret: Data
        /// When the server got a newer key. Notifications already on their way still decrypt for a day.
        var retired: Date?
    }

    /// How long a replaced key still decrypts.
    static let retention: TimeInterval = 24 * 60 * 60

    /// The signed-in origin and user: a notification must name both.
    let origin: String
    let userID: String
    var keys: [Key]

    /// The key named `id`, unless it was replaced more than a day before `now`.
    func key(_ id: String, at now: Date) -> Key? {
        keys.first { $0.id == id && $0.retired.map { now.timeIntervalSince($0) < Self.retention } ?? true }
    }
}

struct PushKeychainError: LocalizedError {
    let status: OSStatus
    var errorDescription: String? { "Could not access the iOS Keychain. Unlock this device and try again." }
}

/// The push record in the Keychain group the app shares with its Notification Service Extension,
/// readable after the first unlock since the phone started, like the session. Safe to use from any
/// thread: the extension and the app's push handlers read it off the main actor.
final class PushKeychain: Sendable {
    private let service: String
    private let group: String?
    #if targetEnvironment(simulator)
    // An entirely unsigned Simulator executable lacks the Keychain entitlement. Keep the record in
    // memory there, like the session, and never in a file. The extension then shows generic text.
    private let volatile = Mutex<PushRecord?>(nil)
    #endif

    init(service: String = "org.omnichat.ios.push", group: String? = PushKeychain.sharedGroup) {
        self.service = service
        self.group = group
    }

    /// `$(AppIdentifierPrefix)$(OMNICHAT_BUNDLE_ID).shared`, from Info.plist: the access group that the
    /// app's and the extension's entitlements both list.
    static var sharedGroup: String? {
        guard let group = Bundle.main.object(forInfoDictionaryKey: "OmnichatKeychainGroup") as? String,
              !group.isEmpty else { return nil }
        return group
    }

    static var accessible: CFString { kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly }

    private var query: [String: Any] {
        var query: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                                    kSecAttrService as String: service,
                                    kSecAttrAccount as String: "active"]
        if let group { query[kSecAttrAccessGroup as String] = group }
        return query
    }

    /// Nil when there is no record, or one that doesn't decode. Throws when the Keychain can't be read,
    /// for example before the phone's first unlock.
    func read() throws -> PushRecord? {
        var item = query
        item[kSecReturnData as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(item as CFDictionary, &result)
        #if targetEnvironment(simulator)
        if status == errSecMissingEntitlement { return volatile.withLock { $0 } }
        #endif
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else { throw PushKeychainError(status: status) }
        return try? JSONDecoder().decode(PushRecord.self, from: data)
    }

    func store(_ record: PushRecord) throws {
        let attributes: [String: Any] = [
            kSecValueData as String: try JSONEncoder().encode(record),
            kSecAttrAccessible as String: Self.accessible
        ]
        let status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        #if targetEnvironment(simulator)
        if status == errSecMissingEntitlement {
            volatile.withLock { $0 = record }
            return
        }
        #endif
        if status == errSecItemNotFound {
            let added = SecItemAdd(query.merging(attributes) { _, value in value } as CFDictionary, nil)
            guard added == errSecSuccess else { throw PushKeychainError(status: added) }
        } else if status != errSecSuccess {
            throw PushKeychainError(status: status)
        }
    }

    func clear() throws {
        let status = SecItemDelete(query as CFDictionary)
        #if targetEnvironment(simulator)
        if status == errSecMissingEntitlement {
            volatile.withLock { $0 = nil }
            return
        }
        #endif
        guard status == errSecSuccess || status == errSecItemNotFound else { throw PushKeychainError(status: status) }
    }
}
