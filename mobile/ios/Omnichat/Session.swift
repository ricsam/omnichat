import Foundation
import Security

/// How the server holds this device's push registration, and since when.
struct PushRegistration: Codable, Equatable, Sendable {
    enum Via: String, Codable, Sendable {
        /// Raw tokens on a server before 0.5.0, which sends plaintext notifications.
        case legacy
        /// Raw tokens with a content key, for the server's own APNs key.
        case direct
        /// Sealed for the push relay: the server has the token's hash, never the token.
        case relay
    }

    /// After a day, returning to the foreground registers again with a fresh `iat`.
    static let refresh: TimeInterval = 24 * 60 * 60

    var via: Via
    /// When the server last accepted it.
    var at: Date
    /// The content key the server encrypts for (direct and relay).
    var keyID: String?
    /// The server key sealed into a relay registration: a new one means registering again.
    var serverKey: String?
}

/// One record binds the session and any notification consent to the same server and user.
struct Session: Codable, Equatable, Sendable {
    let origin: String
    let userID: String
    let token: String
    var pushToken: String?
    /// The PushKit token registered with `pushToken` on servers that ring phones for huddles.
    var voipToken: String?
    /// How `pushToken` is registered. Nil in records from builds before encrypted push: a raw token.
    var pushRegistration: PushRegistration?

    static func validToken(_ token: String) -> Bool {
        token.utf8.count == 43 && token.allSatisfy {
            $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_")
        }
    }

    init(server: Server, userID: String, setCookie: String?) throws {
        guard let fields = setCookie?.components(separatedBy: ";"), let cookie = fields.first,
              cookie.hasPrefix(server.cookieName + "="), UUID(uuidString: userID) != nil else {
            throw ChatError.invalidResponse
        }
        let attributes = fields.dropFirst().map { $0.trimmingCharacters(in: .whitespaces).lowercased() }
        let token = String(cookie.dropFirst(server.cookieName.count + 1))
        guard Self.validToken(token), attributes.contains("httponly"), attributes.contains("path=/"),
              !attributes.contains(where: { $0.hasPrefix("domain=") }),
              attributes.contains("secure") == server.secure else { throw ChatError.invalidResponse }
        origin = server.origin
        self.userID = userID
        self.token = token
    }
}

@MainActor
final class Keychain {
    private let service: String
    #if targetEnvironment(simulator)
    // An entirely unsigned Simulator executable lacks the Keychain entitlement.
    // Keep that build usable without ever persisting a credential outside Keychain.
    private var volatileSession: Session?
    #endif

    init(service: String = "org.omnichat.ios.session") { self.service = service }

    private var query: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: service,
         kSecAttrAccount as String: "active"]
    }

    func read() throws -> Session? {
        var item = query
        item[kSecReturnData as String] = true
        item[kSecReturnAttributes as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(item as CFDictionary, &result)
        #if targetEnvironment(simulator)
        if status == errSecMissingEntitlement { return volatileSession }
        #endif
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let found = result as? [String: Any],
              let data = found[kSecValueData as String] as? Data,
              let session = try? JSONDecoder().decode(Session.self, from: data),
              Session.validToken(session.token), UUID(uuidString: session.userID) != nil else {
            throw ChatError.keychain
        }
        // Builds before huddle rings kept the record only while the phone was unlocked. Move it
        // to the class a locked phone can read; a failure is retried on the next read.
        if found[kSecAttrAccessible as String] as? String != Self.accessible as String {
            SecItemUpdate(query as CFDictionary, [kSecAttrAccessible as String: Self.accessible] as CFDictionary)
        }
        return session
    }

    /// Readable after the first unlock since the phone started, so a locked phone can answer or
    /// decline a huddle ring. Never synchronized or restored to another device.
    static let accessible = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly

    func store(_ session: Session) throws {
        let attributes: [String: Any] = [
            kSecValueData as String: try JSONEncoder().encode(session),
            kSecAttrAccessible as String: Self.accessible
        ]
        let status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        #if targetEnvironment(simulator)
        if status == errSecMissingEntitlement {
            volatileSession = session
            return
        }
        #endif
        if status == errSecItemNotFound {
            let item = query.merging(attributes) { _, value in value }
            guard SecItemAdd(item as CFDictionary, nil) == errSecSuccess else { throw ChatError.keychain }
        } else if status != errSecSuccess {
            throw ChatError.keychain
        }
    }

    func clear() throws {
        let status = SecItemDelete(query as CFDictionary)
        #if targetEnvironment(simulator)
        if status == errSecMissingEntitlement {
            volatileSession = nil
            return
        }
        #endif
        guard status == errSecSuccess || status == errSecItemNotFound else { throw ChatError.keychain }
    }
}
