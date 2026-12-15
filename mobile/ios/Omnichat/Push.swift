import CryptoKit
import Foundation

/// This build as push sees it: its bundle ID, its APNs environment and the relay compiled into it.
struct PushApp: Sendable {
    let bundleID: String
    /// `production` for TestFlight and App Store builds, `sandbox` for development-signed ones.
    let environment: String
    let relay: PushRelay?

    static let current = PushApp(bundleID: Bundle.main.bundleIdentifier ?? "", environment: apnsEnvironment(),
                                 relay: PushRelay.compiled)

    /// The `aps-environment` that signing put in the embedded provisioning profile. App Store and
    /// TestFlight builds carry no profile and use production; so does an ad hoc profile.
    private static func apnsEnvironment() -> String {
        #if targetEnvironment(simulator)
        return "sandbox"
        #else
        guard let url = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision"),
              let data = try? Data(contentsOf: url),
              let start = data.range(of: Data("<?xml".utf8)),
              let end = data.range(of: Data("</plist>".utf8), in: start.lowerBound..<data.endIndex),
              let profile = try? PropertyListSerialization.propertyList(from: data[start.lowerBound..<end.upperBound],
                                                                         format: nil) as? [String: Any],
              let entitlements = profile["Entitlements"] as? [String: Any] else { return "production" }
        return entitlements["aps-environment"] as? String == "development" ? "sandbox" : "production"
        #endif
    }
}

/// The push relay this build trusts, from `OMNICHAT_PUSH_RELAY_URL` and `OMNICHAT_PUSH_RELAY_KEY`. The
/// app never uses a relay or key that a server names.
struct PushRelay: Equatable, Sendable {
    /// An exact origin, compared with a server's `push.relay.url` character for character.
    let url: String
    let keyID: String
    /// The relay's P-256 public key, uncompressed (65 bytes).
    let publicKey: Data

    /// `key` is `<key ID>:<base64url of the uncompressed P-256 point>`. Nil unless both are valid.
    init?(url: String, key: String) {
        let parts = key.split(separator: ":", omittingEmptySubsequences: false)
        guard Self.validOrigin(url), parts.count == 2, Self.validKeyID(String(parts[0])),
              let point = Data(base64URL: String(parts[1])), point.count == 65,
              (try? P256.KeyAgreement.PublicKey(x963Representation: point)) != nil else { return nil }
        self.url = url
        keyID = String(parts[0])
        publicKey = point
    }

    static let compiled: PushRelay? = {
        let info = Bundle.main.infoDictionary ?? [:]
        guard let url = info["OmnichatPushRelayURL"] as? String, let key = info["OmnichatPushRelayKey"] as? String
        else { return nil }
        return PushRelay(url: url, key: key)
    }()

    /// `[A-Za-z0-9_-]{1,16}`, for relay and content key IDs alike.
    static func validKeyID(_ id: String) -> Bool {
        (1...16).contains(id.utf8.count) && id.utf8.allSatisfy {
            $0.isASCIIAlphanumeric || $0 == UInt8(ascii: "-") || $0 == UInt8(ascii: "_")
        }
    }

    /// Like the server's `PUSH_RELAY_URL`: an HTTPS origin, without path, query or credentials. An
    /// xcconfig value cut at `//` fails here rather than never matching.
    private static func validOrigin(_ url: String) -> Bool {
        guard let parts = URLComponents(string: url), let host = parts.host, !host.isEmpty,
              parts.scheme == "https" || parts.scheme == "http" else { return false }
        #if !DEBUG
        guard parts.scheme == "https" else { return false }
        #endif
        let port = parts.port.map { ":\($0)" } ?? ""
        return url == "\(parts.scheme ?? "")://\(host)\(port)" && parts.user == nil
    }

    static let registrationInfo = Data("omnichat-push registration v1".utf8)

    /// `<key ID>.<base64url(enc ‖ ciphertext)>`: `plaintext` sealed for this relay with HPKE (RFC 9180,
    /// DHKEM(P-256, HKDF-SHA256), HKDF-SHA256, AES-256-GCM), single shot, with an empty `aad`.
    func seal(_ plaintext: Data) throws -> String {
        var sender = try HPKE.Sender(recipientKey: P256.KeyAgreement.PublicKey(x963Representation: publicKey),
                                     ciphersuite: .P256_SHA256_AES_GCM_256, info: Self.registrationInfo)
        let ciphertext = try sender.seal(plaintext)
        return keyID + "." + (sender.encapsulatedKey + ciphertext).base64URL
    }
}

private extension UInt8 {
    var isASCIIAlphanumeric: Bool {
        (UInt8(ascii: "A")...UInt8(ascii: "Z")).contains(self) || (UInt8(ascii: "a")...UInt8(ascii: "z")).contains(self)
            || (UInt8(ascii: "0")...UInt8(ascii: "9")).contains(self)
    }
}

/// What a phone seals for the relay: only the relay reads it, the server never does.
struct RelayClaims: Codable, Equatable, Sendable {
    let v: Int
    let app: String
    let platform: String
    let environment: String
    /// The APNs token, lowercase hex.
    let token: String
    /// The PushKit token, only for a phone that rings for huddles.
    let voipToken: String?
    /// The server's Ed25519 public key: the relay delivers only requests it signed.
    let server: String
    /// When it was sealed, in Unix seconds. The relay refuses registrations older than 60 days.
    let iat: Int

    init(app: String, environment: String, token: String, voipToken: String?, server: String, sealed: Date) {
        v = 1
        self.app = app
        platform = "ios"
        self.environment = environment
        self.token = token
        self.voipToken = voipToken
        self.server = server
        iat = Int(sealed.timeIntervalSince1970)
    }
}

/// How a server can send push to this app (docs/push-protocol.md, "What a server advertises").
enum PushMode: Equatable, Sendable {
    /// The server's own APNs key reaches this app: tokens with a content key.
    case direct
    /// Through the relay compiled into this app: a sealed registration with a content key.
    case relay(PushRelay, serverKey: String)
    /// A server before 0.5.0 with its own APNs key: raw tokens and plaintext notifications.
    case legacy
    /// The server can't reach this app: don't offer push.
    case none

    /// The first of direct, relay and legacy that applies.
    init(_ push: PublicConfig.Push?, app: PushApp) {
        guard let push else { self = .none; return }
        if push.encrypted == true, let apns = push.apns, apns.topic == app.bundleID, apns.environment == app.environment {
            self = .direct
        } else if let advertised = push.relay, let relay = app.relay, advertised.url == relay.url,
                  Self.validServerKey(advertised.serverKey) {
            self = .relay(relay, serverKey: advertised.serverKey)
        } else if push.encrypted == nil, push.ios {
            self = .legacy
        } else {
            self = .none
        }
    }

    /// A raw Ed25519 public key in base64url: 43 characters.
    static func validServerKey(_ key: String) -> Bool { key.utf8.count == 43 && Data(base64URL: key)?.count == 32 }

    var via: PushRegistration.Via? {
        switch self {
        case .direct: .direct
        case .relay: .relay
        case .legacy: .legacy
        case .none: nil
        }
    }

    var serverKey: String? {
        if case .relay(_, let key) = self { return key }
        return nil
    }
}

/// A `PUT /api/push/device` body, or what deletes one (docs/push-protocol.md, "Registration request").
struct PushDevice: Encodable, Equatable, Sendable {
    struct Key: Encodable, Equatable, Sendable {
        let id: String
        let secret: String
    }

    var platform = "ios"
    var token: String?
    var voipToken: String?
    var relay: String?
    var tokenHash: String?
    var rings: Bool?
    var key: Key?

    /// Raw tokens, as before 0.5.0 (legacy servers), or with the content key (direct).
    static func direct(token: String, voip: String?, key: PushRecord.Key?) -> PushDevice {
        PushDevice(token: token, voipToken: voip, key: key.map(Key.init))
    }

    /// A registration sealed for the relay. The server gets the token's hash, never the token.
    static func relay(_ sealed: String, token: String, rings: Bool, key: PushRecord.Key) -> PushDevice {
        PushDevice(relay: sealed, tokenHash: tokenHash(token), rings: rings ? true : nil, key: Key(key))
    }

    /// What deletes a registration made `via`: the token's hash for the relay, else the token.
    static func revocation(token: String, via: PushRegistration.Via?) -> PushDevice {
        via == .relay ? PushDevice(tokenHash: tokenHash(token)) : PushDevice(token: token)
    }

    /// Lowercase hex SHA-256 of the token exactly as sealed.
    static func tokenHash(_ token: String) -> String {
        SHA256.hash(data: Data(token.utf8)).map { String(format: "%02x", $0) }.joined()
    }
}

private extension PushDevice.Key {
    init(_ key: PushRecord.Key) { self.init(id: key.id, secret: key.secret.base64URL) }
}

extension PushRecord.Key {
    /// A new random content key with a random 8-character ID.
    static func random() -> PushRecord.Key {
        let id = SymmetricKey(size: SymmetricKeySize(bitCount: 48)).withUnsafeBytes { Data($0) }.base64URL
        let secret = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }
        return PushRecord.Key(id: id, secret: secret, retired: nil)
    }
}

extension PushRecord {
    /// The server has `id` now: the other keys retire, and those retired a day ago go.
    mutating func confirm(_ id: String, at now: Date) {
        for index in keys.indices where keys[index].id != id && keys[index].retired == nil {
            keys[index].retired = now
        }
        keys.removeAll { key in key.retired.map { now.timeIntervalSince($0) >= Self.retention } ?? false }
    }
}
