import CryptoKit
import Security
import UserNotifications
import XCTest
@testable import Omnichat

/// tests/fixtures/push-vectors.json, which the server, the relay and the Android app share. The test
/// bundle copies it from the repository (see the project's Fixtures group).
struct PushVectors: Decodable {
    struct HPKEVector: Decodable {
        let aead: Int
        let info, skRm, pkRm, enc, aad, plaintext, ciphertext: String
    }
    struct RelayKey: Decodable { let id, privateKey, publicKey, compiled: String }
    struct ServerKey: Decodable { let publicKey: String }
    struct Registration: Decodable { let name, plaintext, sealed: String }
    struct ContentKey: Decodable { let id, secret: String }
    struct Payload: Decodable {
        let name: String
        let `class`: String
        let fields: [String: String]
        let nonce: String
        let encrypted: String
    }

    let hpke: [HPKEVector]
    let relayKey: RelayKey
    let server: ServerKey
    let registrations: [Registration]
    let contentKey: ContentKey
    let payloads: [Payload]
}

enum PushFixtures {
    private final class Marker {}

    static func vectorsData() throws -> Data {
        let url = try XCTUnwrap(Bundle(for: Marker.self).url(forResource: "push-vectors", withExtension: "json"),
                                "The test bundle copies tests/fixtures/push-vectors.json")
        return try Data(contentsOf: url)
    }

    static func vectors() throws -> PushVectors { try JSONDecoder().decode(PushVectors.self, from: vectorsData()) }

    /// Each payload vector's exact APNs payload, as iOS hands it to the app or the extension.
    static func envelopes() throws -> [[String: Any]] {
        let file = try XCTUnwrap(JSONSerialization.jsonObject(with: vectorsData()) as? [String: Any])
        let payloads = try XCTUnwrap(file["payloads"] as? [[String: Any]])
        return try payloads.map { try XCTUnwrap(($0["apns"] as? [String: Any])?["payload"] as? [String: Any]) }
    }

    static let relayURL = "https://push.example.invalid"

    /// The test relay key, compiled in as `test:<public key>`.
    static func relay() throws -> PushRelay {
        try XCTUnwrap(PushRelay(url: relayURL, key: vectors().relayKey.compiled))
    }

    static func relayPrivateKey() throws -> P256.KeyAgreement.PrivateKey {
        try P256.KeyAgreement.PrivateKey(rawRepresentation: XCTUnwrap(Data(base64URL: vectors().relayKey.privateKey)))
    }

    /// Opens a sealed registration as the relay does (backend/push-crypto.ts `openRegistration`).
    static func open(_ sealed: String) throws -> Data {
        let parts = sealed.split(separator: ".", omittingEmptySubsequences: false)
        XCTAssertEqual(parts.count, 2)
        XCTAssertEqual(String(parts[0]), try vectors().relayKey.id)
        let bytes = try XCTUnwrap(Data(base64URL: String(parts[1])))
        XCTAssertEqual(bytes.first, 4, "enc is an uncompressed P-256 point")
        var recipient = try HPKE.Recipient(privateKey: relayPrivateKey(), ciphersuite: .P256_SHA256_AES_GCM_256,
                                           info: PushRelay.registrationInfo, encapsulatedKey: Data(bytes.prefix(65)))
        return try recipient.open(Data(bytes.dropFirst(65)))
    }

    /// Encrypts `fields` for `key` the way the server does (backend/push-crypto.ts `encryptPayload`).
    static func encrypt(_ fields: [String: String], key: PushRecord.Key) throws -> String {
        var padded = fields
        padded["pad"] = ""
        let bare = try JSONSerialization.data(withJSONObject: padded)
        padded["pad"] = String(repeating: " ", count: (256 - bare.count % 256) % 256)
        let box = try AES.GCM.seal(JSONSerialization.data(withJSONObject: padded), using: SymmetricKey(data: key.secret),
                                   authenticating: Data(key.id.utf8))
        return try XCTUnwrap(box.combined).base64URL
    }

    /// An alert as the relay sends it and iOS hands it to the extension.
    static func alert(_ envelope: [String: Any]) -> UNNotificationContent {
        let content = UNMutableNotificationContent()
        let alert = (envelope["aps"] as? [String: Any])?["alert"] as? [String: String]
        content.title = alert?["title"] ?? ""
        content.body = alert?["body"] ?? ""
        content.userInfo = envelope
        return content
    }

    /// The relay's alert envelope around `fields`, encrypted for `key`.
    static func alert(_ fields: [String: String], key: PushRecord.Key) throws -> UNNotificationContent {
        alert(["aps": ["alert": ["title": "Omnichat", "body": "New notification"], "sound": "default", "mutable-content": 1],
               "k": key.id, "e": try encrypt(fields, key: key)])
    }

    /// The repository's tests/fixtures, found from this file's path: only Simulator runs see it.
    static let fixtures = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("tests/fixtures")
}

extension Data {
    init(hex: String) {
        self.init()
        var index = hex.startIndex
        while index < hex.endIndex {
            let next = hex.index(index, offsetBy: 2)
            append(UInt8(hex[index..<next], radix: 16)!)
            index = next
        }
    }
}

@MainActor
final class PushTests: XCTestCase {
    // MARK: Shared vectors

    func testHPKEOpensTheRFC9180Vectors() throws {
        let vectors = try PushFixtures.vectors()
        XCTAssertEqual(Set(vectors.hpke.map(\.aead)), [1, 2])
        for vector in vectors.hpke {
            // 2 is the suite registrations use; 1 (AES-128-GCM) checks the rest of the key schedule.
            let suite = vector.aead == 2 ? HPKE.Ciphersuite.P256_SHA256_AES_GCM_256
                : HPKE.Ciphersuite(kem: .P256_HKDF_SHA256, kdf: .HKDF_SHA256, aead: .AES_GCM_128)
            let key = try P256.KeyAgreement.PrivateKey(rawRepresentation: Data(hex: vector.skRm))
            XCTAssertEqual(key.publicKey.x963Representation, Data(hex: vector.pkRm))
            var recipient = try HPKE.Recipient(privateKey: key, ciphersuite: suite, info: Data(hex: vector.info),
                                               encapsulatedKey: Data(hex: vector.enc))
            XCTAssertEqual(try recipient.open(Data(hex: vector.ciphertext), authenticating: Data(hex: vector.aad)),
                           Data(hex: vector.plaintext), "aead \(vector.aead)")
        }
    }

    func testTheRelayKeyOpensTheSealedRegistrationVectors() throws {
        let vectors = try PushFixtures.vectors()
        XCTAssertEqual(try PushFixtures.relayPrivateKey().publicKey.x963Representation.base64URL, vectors.relayKey.publicKey)
        XCTAssertEqual(vectors.registrations.map(\.name), ["ios", "android"])
        for registration in vectors.registrations {
            XCTAssertEqual(String(decoding: try PushFixtures.open(registration.sealed), as: UTF8.self), registration.plaintext,
                           registration.name)
        }
        let ios = try JSONDecoder().decode(RelayClaims.self, from: PushFixtures.open(vectors.registrations[0].sealed))
        XCTAssertEqual(ios, RelayClaims(app: "io.github.ricsam.omnichat", environment: "production",
                                        token: String(repeating: "a1", count: 32), voipToken: String(repeating: "b2", count: 32),
                                        server: vectors.server.publicKey, sealed: Date(timeIntervalSince1970: 1_765_800_000)))
    }

    func testRegistrationsSealedHereOpenForTheRelay() throws {
        let relay = try PushFixtures.relay()
        let claims = RelayClaims(app: "io.github.ricsam.omnichat", environment: "production",
                                 token: String(repeating: "c3", count: 32), voipToken: nil,
                                 server: try PushFixtures.vectors().server.publicKey, sealed: .now)
        let plaintext = try JSONEncoder().encode(claims)
        let sealed = try relay.seal(plaintext)
        XCTAssertTrue(sealed.hasPrefix("test."))
        XCTAssertNotNil(sealed.wholeMatch(of: /[A-Za-z0-9_-]{1,16}\.[A-Za-z0-9_-]{100,}/), "The server's schema")
        XCTAssertEqual(Data(base64URL: String(sealed.dropFirst(5)))?.count, 65 + plaintext.count + 16)
        XCTAssertEqual(try JSONDecoder().decode(RelayClaims.self, from: PushFixtures.open(sealed)), claims)
        XCTAssertNotEqual(try relay.seal(plaintext), sealed, "A fresh ephemeral key every time")
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: plaintext) as? [String: Any])
        XCTAssertEqual(Set(json.keys), ["v", "app", "platform", "environment", "token", "server", "iat"],
                       "No voipToken without rings")
        XCTAssertEqual(json["v"] as? Int, 1)
    }

    /// The relay's TypeScript tests open tests/fixtures/push-sealed-ios.json to check that CryptoKit's
    /// HPKE and theirs agree. `TEST_RUNNER_OMNICHAT_WRITE_SEALED_FIXTURE=1 xcodebuild test …` writes it
    /// again; every run checks the committed file.
    func testSealedRegistrationsForTheRelayTests() throws {
        let vectors = try PushFixtures.vectors()
        let relay = try PushFixtures.relay()
        let sealedAt = Date(timeIntervalSince1970: 1_765_800_000)
        let claims = [
            RelayClaims(app: "io.github.ricsam.omnichat", environment: "production", token: String(repeating: "c3", count: 32),
                        voipToken: String(repeating: "d4", count: 32), server: vectors.server.publicKey, sealed: sealedAt),
            RelayClaims(app: "io.github.ricsam.omnichat", environment: "production", token: String(repeating: "e5", count: 32),
                        voipToken: nil, server: vectors.server.publicKey, sealed: sealedAt),
            RelayClaims(app: "org.omnichat.ios", environment: "sandbox", token: String(repeating: "f6", count: 100),
                        voipToken: String(repeating: "07", count: 32), server: vectors.server.publicKey, sealed: sealedAt)
        ]
        let registrations = try claims.map { (claims: $0, sealed: try relay.seal(JSONEncoder().encode($0))) }
        for registration in registrations {
            XCTAssertEqual(try JSONDecoder().decode(RelayClaims.self, from: PushFixtures.open(registration.sealed)),
                           registration.claims)
        }
        let file = PushFixtures.fixtures.appendingPathComponent("push-sealed-ios.json")
        if ProcessInfo.processInfo.environment["OMNICHAT_WRITE_SEALED_FIXTURE"] == "1" {
            try Self.fixture(registrations).write(to: file, atomically: true, encoding: .utf8)
        }
        guard FileManager.default.fileExists(atPath: file.path) else {
            throw XCTSkip("No \(file.path): write it with TEST_RUNNER_OMNICHAT_WRITE_SEALED_FIXTURE=1 in a Simulator run")
        }
        let committed = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])
        let entries = try XCTUnwrap(committed["registrations"] as? [[String: Any]])
        XCTAssertEqual(entries.count, claims.count)
        for entry in entries {
            let expected = try XCTUnwrap(entry["claims"] as? NSDictionary)
            let opened = try JSONSerialization.jsonObject(with: PushFixtures.open(XCTUnwrap(entry["sealed"] as? String)))
            XCTAssertEqual(opened as? NSDictionary, expected)
            XCTAssertNoThrow(try JSONDecoder().decode(RelayClaims.self, from: JSONSerialization.data(withJSONObject: expected)))
        }
    }

    /// The fixture in the repository's Prettier style: two spaces, claims in the protocol's order.
    private static func fixture(_ registrations: [(claims: RelayClaims, sealed: String)]) throws -> String {
        func string(_ value: String) throws -> String {
            String(decoding: try JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed, .withoutEscapingSlashes]),
                   as: UTF8.self)
        }
        var lines = ["{", "  \"registrations\": ["]
        for (index, registration) in registrations.enumerated() {
            let claims = registration.claims
            var fields = [("v", "\(claims.v)"), ("app", try string(claims.app)), ("platform", try string(claims.platform)),
                          ("environment", try string(claims.environment)), ("token", try string(claims.token))]
            if let voip = claims.voipToken { fields.append(("voipToken", try string(voip))) }
            fields += [("server", try string(claims.server)), ("iat", "\(claims.iat)")]
            lines += ["    {", "      \"claims\": {"]
            lines += fields.enumerated().map { "        \"\($1.0)\": \($1.1)\($0 < fields.count - 1 ? "," : "")" }
            lines += ["      },", "      \"sealed\": \(try string(registration.sealed))",
                      "    }\(index < registrations.count - 1 ? "," : "")"]
        }
        return (lines + ["  ]", "}", ""]).joined(separator: "\n")
    }

    func testEveryPayloadVectorDecrypts() throws {
        let vectors = try PushFixtures.vectors()
        let secret = try XCTUnwrap(Data(base64URL: vectors.contentKey.secret))
        XCTAssertEqual(vectors.payloads.map(\.class), ["alert", "alert", "alert", "call", "cancel"])
        for payload in vectors.payloads {
            XCTAssertTrue(payload.encrypted.hasPrefix(payload.nonce))
            XCTAssertEqual(try PushContent.open(payload.encrypted, key: secret, id: vectors.contentKey.id), payload.fields,
                           payload.name)
            // The key ID is authenticated, and so is every byte.
            XCTAssertThrowsError(try PushContent.open(payload.encrypted, key: secret, id: "other-key"))
            var tampered = Array(payload.encrypted)
            tampered[20] = tampered[20] == "A" ? "B" : "A"
            XCTAssertThrowsError(try PushContent.open(String(tampered), key: secret, id: vectors.contentKey.id))
            XCTAssertThrowsError(try PushContent.open(payload.encrypted, key: Data(repeating: 7, count: 32),
                                                      id: vectors.contentKey.id))
        }
    }

    func testEveryAPNsEnvelopeOpensToANotificationTarget() throws {
        let vectors = try PushFixtures.vectors()
        let key = PushRecord.Key(id: vectors.contentKey.id, secret: try XCTUnwrap(Data(base64URL: vectors.contentKey.secret)))
        let fields = vectors.payloads[0].fields
        let record = PushRecord(origin: try XCTUnwrap(fields["server"]), userID: try XCTUnwrap(fields["userId"]), keys: [key])
        let envelopes = try PushFixtures.envelopes()
        XCTAssertEqual(envelopes.count, vectors.payloads.count)
        for (payload, envelope) in zip(vectors.payloads, envelopes) {
            let content = try XCTUnwrap(PushContent.content(of: envelope, record: { record }, now: .now), payload.name)
            let target = try XCTUnwrap(NotificationTarget(content), payload.name)
            XCTAssertEqual(target.kind.rawValue, payload.fields["kind"])
            XCTAssertEqual(target.origin, record.origin)
            XCTAssertEqual(target.userID, record.userID)
            XCTAssertEqual(target.conversationID, payload.fields["conversationId"])
            XCTAssertEqual(target.messageID, payload.fields["messageId"])
            XCTAssertEqual(target.threadRootID, payload.fields["threadRootId"])
            // iOS hands only alerts to the extension: rings go to PushKit, ring-stops to the app.
            guard payload.class == "alert" else { continue }
            // What the extension shows, and what a tap then opens.
            let shown = try XCTUnwrap(PushContent.notification(PushFixtures.alert(envelope), record: record, now: .now))
            XCTAssertEqual(shown.title, payload.fields["title"])
            XCTAssertEqual(shown.body, payload.fields["body"])
            XCTAssertEqual(shown.threadIdentifier, payload.fields["conversationId"])
            XCTAssertEqual(NotificationTarget(shown.userInfo), target)
        }
        let mention = try XCTUnwrap(NotificationTarget(PushContent.content(of: envelopes[1], record: { record }, now: .now) ?? [:]))
        XCTAssertEqual(mention.destination, .thread(room: mention.conversationID, root: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
                                                     focus: mention.messageID))
        XCTAssertEqual(PushContent.content(of: envelopes[3], record: { record }, now: .now)?["caller"] as? String,
                       "Huddle with Alice, Carol")
    }

    func testTheExtensionShowsOnlyWhatDecryptsForTheSignedInAccount() throws {
        let vectors = try PushFixtures.vectors()
        let secret = try XCTUnwrap(Data(base64URL: vectors.contentKey.secret))
        let key = PushRecord.Key(id: vectors.contentKey.id, secret: secret)
        let fields = vectors.payloads[0].fields
        let origin = try XCTUnwrap(fields["server"]), user = try XCTUnwrap(fields["userId"])
        let record = PushRecord(origin: origin, userID: user, keys: [key])
        let envelope = try PushFixtures.envelopes()[0]
        let alert = PushFixtures.alert(envelope)
        let now = Date()
        XCTAssertEqual(PushContent.notification(alert, record: record, now: now)?.body, fields["body"])

        // Each of these keeps the relay's generic alert.
        XCTAssertNil(PushContent.notification(alert, record: nil, now: now), "Signed out, or not unlocked since the phone started")
        XCTAssertNil(PushContent.notification(alert, record: PushRecord(origin: "https://other.example.org", userID: user, keys: [key]),
                                              now: now), "Another server")
        XCTAssertNil(PushContent.notification(alert, record: PushRecord(origin: origin, userID: UUID().uuidString, keys: [key]),
                                              now: now), "Another user")
        XCTAssertNil(PushContent.notification(alert, record: PushRecord(origin: origin, userID: user, keys: [.random()]),
                                              now: now), "An unknown key")
        var renamed = envelope
        renamed["k"] = "other-key"
        XCTAssertNil(PushContent.notification(PushFixtures.alert(renamed),
                                              record: PushRecord(origin: origin, userID: user,
                                                                 keys: [PushRecord.Key(id: "other-key", secret: secret)]),
                                              now: now), "The key ID is authenticated")
        var tampered = envelope
        tampered["e"] = String((envelope["e"] as? String ?? "").dropLast(4)) + "AAAA"
        XCTAssertNil(PushContent.notification(PushFixtures.alert(tampered), record: record, now: now), "Tampered")
        var plain = envelope
        plain["k"] = nil
        plain["e"] = nil
        plain.merge(fields) { $1 }
        XCTAssertNil(PushContent.notification(PushFixtures.alert(plain), record: record, now: now),
                     "Plaintext is never shown as decrypted")
        var future = fields
        future["v"] = "2"
        XCTAssertNil(PushContent.notification(try PushFixtures.alert(future, key: key), record: record, now: now),
                     "Another payload version")
        var untitled = fields
        untitled["title"] = nil
        untitled["body"] = nil
        XCTAssertNil(PushContent.notification(try PushFixtures.alert(untitled, key: key), record: record, now: now))

        // A replaced key decrypts for a day after the server got the new one.
        let retired = PushRecord(origin: origin, userID: user,
                                 keys: [.random(), PushRecord.Key(id: key.id, secret: secret, retired: now)])
        XCTAssertNotNil(PushContent.notification(alert, record: retired, now: now + PushRecord.retention - 1))
        XCTAssertNil(PushContent.notification(alert, record: retired, now: now + PushRecord.retention))
    }

    // MARK: Keys and records

    func testContentKeysAndTheirRetention() throws {
        let key = PushRecord.Key.random()
        XCTAssertEqual(key.id.utf8.count, 8)
        XCTAssertTrue(PushRelay.validKeyID(key.id))
        XCTAssertEqual(key.secret.count, 32)
        XCTAssertNotEqual(PushRecord.Key.random(), key)
        let now = Date()
        var record = PushRecord(origin: "https://chat.example.org", userID: UUID().uuidString,
                                keys: [key, .random(), .random()])
        record.confirm(record.keys[1].id, at: now)
        XCTAssertEqual(record.keys.map(\.retired), [now, nil, now])
        XCTAssertEqual(record.key(key.id, at: now + PushRecord.retention - 1), record.keys[0])
        XCTAssertNil(record.key(key.id, at: now + PushRecord.retention))
        XCTAssertEqual(record.key(record.keys[1].id, at: now + 365 * PushRecord.retention), record.keys[1], "The current key stays")
        var later = record
        later.confirm(record.keys[1].id, at: now + PushRecord.retention - 1)
        XCTAssertEqual(later, record, "Retired keys keep their date")
        later.confirm(record.keys[1].id, at: now + PushRecord.retention)
        XCTAssertEqual(later.keys.map(\.id), [record.keys[1].id])
        XCTAssertEqual(try JSONDecoder().decode(PushRecord.self, from: JSONEncoder().encode(record)), record)
    }

    func testThePushRecordGoesToTheSharedGroupAndTheSessionStaysInTheAppsOwn() throws {
        let service = "org.omnichat.tests.push.\(UUID().uuidString)"
        let keys = PushKeychain(service: service)
        defer { try? keys.clear() }
        let record = PushRecord(origin: "https://chat.example.org", userID: UUID().uuidString, keys: [.random()])
        XCTAssertNil(try keys.read())
        try keys.store(record)
        XCTAssertEqual(try keys.read(), record)
        let attributes = { (service: String) throws -> [String: Any] in
            var result: CFTypeRef?
            let status = SecItemCopyMatching([kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
                                              kSecReturnAttributes as String: true] as CFDictionary, &result)
            if status == errSecMissingEntitlement { throw XCTSkip("This unsigned test host has no Keychain") }
            XCTAssertEqual(status, errSecSuccess)
            return try XCTUnwrap(result as? [String: Any])
        }
        let shared = try attributes(service)
        let group = try XCTUnwrap(PushKeychain.sharedGroup)
        XCTAssertEqual(shared[kSecAttrAccessGroup as String] as? String, group)
        XCTAssertEqual(shared[kSecAttrAccessible as String] as? String, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String)

        // The session keeps the app's default group, where builds before the extension stored it.
        let sessionService = "org.omnichat.tests.\(UUID().uuidString)"
        let sessions = Keychain(service: sessionService)
        defer { try? sessions.clear() }
        let cookie = "__Host-omnichat_session=\(String(repeating: "A", count: 43)); Path=/; HttpOnly; Secure"
        try sessions.store(Session(server: Server("https://chat.example.org"), userID: UUID().uuidString, setCookie: cookie))
        let own = try XCTUnwrap(try attributes(sessionService)[kSecAttrAccessGroup as String] as? String)
        XCTAssertNotEqual(own, group)
        XCTAssertTrue(own.hasSuffix(try XCTUnwrap(Bundle.main.bundleIdentifier)), own)

        try keys.clear()
        XCTAssertNil(try keys.read())
    }

    // MARK: Settings and modes

    func testRelaySettings() throws {
        let vectors = try PushFixtures.vectors()
        let official = "1:BP_HqEVT_f5_XYSfrTIzOCjuYEr02MtQVZUDP_yFqlmP_pCvCvSjvLxGxX7Nv6-fnW5fG7YDn4Pf8ATlgeBuSJs"
        XCTAssertEqual(PushRelay(url: "https://push.omnichat.fyi", key: official)?.keyID, "1", "docs/push-protocol.md")
        let relay = try XCTUnwrap(PushRelay(url: "https://push.example.invalid:8443", key: vectors.relayKey.compiled))
        XCTAssertEqual(relay.keyID, "test")
        XCTAssertEqual(relay.publicKey.base64URL, vectors.relayKey.publicKey)
        for url in ["", "https:", "https://", "push.omnichat.fyi", "https://push.omnichat.fyi/", "https://push.omnichat.fyi/v1",
                    "https://user@push.omnichat.fyi", "ftp://push.omnichat.fyi", "https://push.omnichat.fyi?x=1",
                    " https://push.omnichat.fyi"] {
            XCTAssertNil(PushRelay(url: url, key: official), url)
        }
        #if DEBUG
        XCTAssertNotNil(PushRelay(url: "http://127.0.0.1:8787", key: official), "Debug builds accept a local relay")
        #endif
        let point = vectors.relayKey.publicKey
        var offCurve = try XCTUnwrap(Data(base64URL: point))
        offCurve[64] ^= 1
        for key in ["", "test", ":\(point)", "test:", "test:\(point)=", "test:\(point):x", "seventeen-chars-x:\(point)",
                    "te st:\(point)", "test:\(point.dropLast(2))", "test:\(offCurve.base64URL)"] {
            XCTAssertNil(PushRelay(url: "https://push.example.invalid", key: key), key)
        }
    }

    func testTheBuildCarriesTheRelaySettingsAndEmbedsTheExtension() throws {
        let info = try XCTUnwrap(Bundle.main.infoDictionary)
        XCTAssertNotNil(info["OmnichatPushRelayURL"] as? String, "Info.plist and Debug.plist carry OMNICHAT_PUSH_RELAY_URL")
        XCTAssertNotNil(info["OmnichatPushRelayKey"] as? String, "and OMNICHAT_PUSH_RELAY_KEY")
        let bundleID = try XCTUnwrap(Bundle.main.bundleIdentifier)
        let group = try XCTUnwrap(PushKeychain.sharedGroup)
        XCTAssertTrue(group.hasSuffix("\(bundleID).shared"), group)
        let appex = try XCTUnwrap(Bundle.main.builtInPlugInsURL?.appendingPathComponent("OmnichatNotifications.appex"))
        let notifications = try XCTUnwrap(Bundle(url: appex))
        XCTAssertEqual(notifications.bundleIdentifier, "\(bundleID).notifications")
        XCTAssertEqual(notifications.object(forInfoDictionaryKey: "OmnichatKeychainGroup") as? String, group)
        let point = try XCTUnwrap(notifications.object(forInfoDictionaryKey: "NSExtension") as? [String: String])
        XCTAssertEqual(point["NSExtensionPointIdentifier"], "com.apple.usernotifications.service")
        XCTAssertEqual(point["NSExtensionPrincipalClass"], "OmnichatNotifications.NotificationService")
        for version in ["CFBundleVersion", "CFBundleShortVersionString"] {
            XCTAssertEqual(notifications.object(forInfoDictionaryKey: version) as? String,
                           Bundle.main.object(forInfoDictionaryKey: version) as? String, version)
        }
        // Lean: none of the app's frameworks.
        let files = try XCTUnwrap(FileManager.default.enumerator(at: appex, includingPropertiesForKeys: nil)?.allObjects as? [URL])
        XCTAssertFalse(files.contains { $0.pathComponents.contains("Frameworks") })
        for file in files where file.pathExtension == "dylib" || file.lastPathComponent == "OmnichatNotifications" {
            XCTAssertNil(try Data(contentsOf: file).range(of: Data("LiveKit".utf8)), "\(file.lastPathComponent) mentions LiveKit")
        }
    }

    func testModeSelection() throws {
        let vectors = try PushFixtures.vectors()
        let relay = try PushFixtures.relay()
        let serverKey = vectors.server.publicKey
        let official = PushApp(bundleID: "io.github.ricsam.omnichat", environment: "production", relay: relay)
        func mode(_ push: String, app: PushApp = official) throws -> PushMode {
            PushMode(try JSONDecoder().decode(PublicConfig.Push.self, from: Data(push.utf8)), app: app)
        }
        let relayed = #""relay":{"url":"\#(PushFixtures.relayURL)","serverKey":"\#(serverKey)"}"#
        let apns = #""apns":{"topic":"io.github.ricsam.omnichat","environment":"production"}"#
        XCTAssertEqual(try mode(#"{"ios":true,"rings":true,"encrypted":true,\#(apns),\#(relayed)}"#), .direct,
                       "The server's own APNs key for this app comes first")
        XCTAssertEqual(try mode(#"{"ios":true,"encrypted":true,\#(apns),\#(relayed)}"#,
                                app: PushApp(bundleID: "io.github.ricsam.omnichat", environment: "sandbox", relay: relay)),
                       .relay(relay, serverKey: serverKey), "Another APNs environment")
        XCTAssertEqual(try mode(#"{"ios":true,"encrypted":true,"apns":{"topic":"org.example.chat","environment":"production"},\#(relayed)}"#),
                       .relay(relay, serverKey: serverKey), "Another app")
        XCTAssertEqual(try mode(#"{"ios":false,"rings":true,"encrypted":true,\#(relayed)}"#), .relay(relay, serverKey: serverKey))
        XCTAssertEqual(try mode(#"{"ios":false,"encrypted":true,"relay":{"url":"https://push.omnichat.fyi","serverKey":"\#(serverKey)"}}"#),
                       .none, "Only the relay compiled in, never one a server names")
        XCTAssertEqual(try mode(#"{"ios":false,"encrypted":true,"relay":{"url":"\#(PushFixtures.relayURL)/","serverKey":"\#(serverKey)"}}"#),
                       .none, "Character for character")
        XCTAssertEqual(try mode(#"{"ios":false,"encrypted":true,"relay":{"url":"\#(PushFixtures.relayURL)","serverKey":"short"}}"#),
                       .none, "An invalid server key")
        XCTAssertEqual(try mode(#"{"ios":false,"encrypted":true,\#(relayed)}"#,
                                app: PushApp(bundleID: "io.github.ricsam.omnichat", environment: "production", relay: nil)),
                       .none, "A build without a relay")
        XCTAssertEqual(try mode(#"{"ios":true,"encrypted":true,"apns":{"topic":"org.example.chat","environment":"production"}}"#),
                       .none, "A server whose APNs key reaches another app")
        XCTAssertEqual(try mode(#"{"ios":true}"#), .legacy, "Before 0.4.0")
        XCTAssertEqual(try mode(#"{"ios":true,"rings":true}"#), .legacy, "0.4.0")
        XCTAssertEqual(try mode(#"{"ios":false,"rings":true}"#), .none)
        XCTAssertEqual(PushMode(nil, app: official), .none)
        // A member this build doesn't understand only loses that way of pushing.
        XCTAssertEqual(try mode(#"{"ios":true,"encrypted":true,"apns":"io.github.ricsam.omnichat",\#(relayed)}"#),
                       .relay(relay, serverKey: serverKey))
        let config = try JSONDecoder().decode(PublicConfig.self, from: Data(#"{"name":"W","push":{"ios":true,"relay":[1]}}"#.utf8))
        XCTAssertEqual(config.push?.ios, true)
        XCTAssertNil(config.push?.relay)
        XCTAssertEqual([PushMode.direct, .relay(relay, serverKey: serverKey), .legacy, .none].map(\.via),
                       [.direct, .relay, .legacy, nil])
    }

    func testTheAccountScreenSaysHowNotificationsTravel() throws {
        let relay = try PushFixtures.relay()
        let origin = "https://chat.example.org"
        let relayed = AccountView.explanation(.relay(relay, serverKey: "key"), rings: true, origin: origin)
        XCTAssertTrue(relayed.contains("Omnichat push relay (push.example.invalid)"), relayed)
        XCTAssertTrue(relayed.contains("Apple delivers them"), relayed)
        XCTAssertTrue(relayed.contains("encrypted"), relayed)
        XCTAssertTrue(relayed.hasSuffix("Huddles in direct messages ring this phone."), relayed)
        XCTAssertFalse(AccountView.explanation(.relay(relay, serverKey: "key"), rings: false, origin: origin).contains("ring"))
        XCTAssertTrue(AccountView.explanation(.direct, rings: true, origin: origin).contains("APNs and PushKit tokens to \(origin)"))
        XCTAssertEqual(AccountView.explanation(.legacy, rings: false, origin: origin),
                       "Sends this device’s APNs token to \(origin) for this account.")
    }
}

/// Registration against the stub server in each way a server can deliver (docs/push-protocol.md).
@MainActor
final class PushRegistrationTests: XCTestCase {
    private var keychain: Keychain!
    private var pushKeychain: PushKeychain!
    private var account: Account!
    private var clock = Date(timeIntervalSince1970: 1_800_000_000)
    private var serverKey = ""
    private let token = String(repeating: "c3", count: 32)
    private let voip = String(repeating: "d4", count: 32)

    override func setUp() async throws {
        StubServer.reset()
        serverKey = try PushFixtures.vectors().server.publicKey
        keychain = Keychain(service: "org.omnichat.tests.\(UUID().uuidString)")
        pushKeychain = PushKeychain(service: "org.omnichat.tests.push.\(UUID().uuidString)")
        let app = PushApp(bundleID: "io.github.ricsam.omnichat", environment: "production", relay: try PushFixtures.relay())
        account = Account(keychain: keychain, pushKeychain: pushKeychain, pushApp: app) { server in
            let configuration = URLSessionConfiguration.ephemeral
            configuration.protocolClasses = [StubServer.self]
            return Transport(server, configuration: configuration)
        }
        account.now = { [unowned self] in clock }
    }

    override func tearDown() async throws {
        try? keychain.clear()
        try? pushKeychain.clear()
        StubServer.reset()
    }

    /// A server from 0.5.0 that delivers through the test relay.
    private func relayServer(serverKey: String? = nil, rings: Bool = true) {
        StubServer.rings { $0 = rings }
        StubServer.pushConfig {
            $0 = #","encrypted":true,"relay":{"url":"\#(PushFixtures.relayURL)","serverKey":"\#(serverKey ?? self.serverKey)"}"#
        }
    }

    private func signIn() async throws -> Workspace {
        await account.restore()
        await account.connect(StubServer.origin)
        await account.login(email: "alex@example.invalid", password: "example")
        return try XCTUnwrap(account.workspace, account.error ?? "Login failed")
    }

    private var last: (method: String, body: [String: Any])? { StubServer.devices.current.last }

    private func key(_ body: [String: Any]?) -> String? { (body?["key"] as? [String: String])?["id"] }

    /// A registration opened as the relay opens it.
    private func claims(_ body: [String: Any]?) throws -> RelayClaims {
        try JSONDecoder().decode(RelayClaims.self, from: PushFixtures.open(XCTUnwrap(body?["relay"] as? String)))
    }

    /// A message notification from the stub server, encrypted for `key`.
    private func alert(_ key: PushRecord.Key, body: String = "Are we shipping today?") throws -> UNNotificationContent {
        try PushFixtures.alert(["v": "1", "server": StubServer.origin, "userId": StubServer.id, "conversationId": StubServer.room,
                                "messageId": StubServer.parentID, "kind": "message", "sentAt": "1800000000000",
                                "title": "#General", "body": "Alex: \(body)"], key: key)
    }

    func testRelayRegistrationSealsTheTokensAndGivesTheServerOnlyTheirHash() async throws {
        relayServer()
        let space = try await signIn()
        XCTAssertEqual(account.pushMode(space.config), .relay(try PushFixtures.relay(), serverKey: serverKey))
        try await account.submit(space, push: token, voip: voip)
        let (method, body) = try XCTUnwrap(last)
        XCTAssertEqual(method, "PUT")
        XCTAssertEqual(Set(body.keys), ["platform", "relay", "tokenHash", "rings", "key"])
        XCTAssertEqual(body["platform"] as? String, "ios")
        XCTAssertEqual(body["tokenHash"] as? String, SHA256.hash(data: Data(token.utf8)).map { String(format: "%02x", $0) }.joined())
        XCTAssertEqual(body["rings"] as? Bool, true)
        let text = String(decoding: try JSONSerialization.data(withJSONObject: body), as: UTF8.self)
        XCTAssertFalse(text.contains(token) || text.contains(voip), "The server never sees the tokens")
        XCTAssertEqual(try claims(body), RelayClaims(app: "io.github.ricsam.omnichat", environment: "production", token: token,
                                                     voipToken: voip, server: serverKey, sealed: clock))
        let sent = try XCTUnwrap(body["key"] as? [String: String])
        let record = try XCTUnwrap(pushKeychain.read())
        XCTAssertEqual(record.origin, StubServer.origin)
        XCTAssertEqual(record.userID, StubServer.id)
        XCTAssertEqual(record.keys.map(\.id), [sent["id"]])
        XCTAssertEqual(record.keys.first?.secret.base64URL, sent["secret"])
        XCTAssertNil(record.keys.first?.retired)
        let stored = try XCTUnwrap(keychain.read())
        XCTAssertEqual(stored.pushToken, token)
        XCTAssertEqual(stored.voipToken, voip)
        XCTAssertEqual(stored.pushRegistration, PushRegistration(via: .relay, at: clock, keyID: sent["id"], serverKey: serverKey))
        XCTAssertEqual(space.pushRegistration, stored.pushRegistration)
        // What the server encrypts for that key, the extension shows.
        let shown = PushContent.notification(try alert(record.keys[0]), record: try pushKeychain.read(), now: clock)
        XCTAssertEqual(shown?.title, "#General")
        XCTAssertEqual(shown?.body, "Alex: Are we shipping today?")
        XCTAssertEqual(shown?.threadIdentifier, StubServer.room)
    }

    func testWithoutRingsNoVoIPTokenIsSealed() async throws {
        relayServer(rings: false)
        let space = try await signIn()
        try await account.submit(space, push: token, voip: account.ringToken(for: space))
        await account.voipTokenChanged(voip)
        XCTAssertEqual(StubServer.devices.current.count, 1, "Servers that don't ring never get a VoIP token")
        clock += PushRegistration.refresh
        await account.refresh(space)
        let body = try XCTUnwrap(last?.body)
        XCTAssertEqual(Set(body.keys), ["platform", "relay", "tokenHash", "key"])
        XCTAssertNil(try claims(body).voipToken)
        XCTAssertNil(space.voipToken)
    }

    func testRefreshKeepsTheKeyAndANewServerKeyReplacesIt() async throws {
        relayServer()
        let space = try await signIn()
        await account.voipTokenChanged(voip)
        try await account.submit(space, push: token, voip: account.ringToken(for: space))
        let first = try XCTUnwrap(pushKeychain.read()?.keys.first)
        let registered = clock

        // Within a day, returning to the foreground only fetches the server's settings.
        clock += 3600
        StubServer.devices { $0 = [] }
        await account.foreground()
        XCTAssertTrue(StubServer.devices.current.isEmpty)
        XCTAssertTrue(StubServer.requests.current.contains("GET /api/config"))

        // A day later: sealed again with a fresh iat, for the same key.
        clock = registered + PushRegistration.refresh
        XCTAssertTrue(account.pushDue(space))
        await account.foreground()
        XCTAssertEqual(key(last?.body), first.id)
        XCTAssertEqual(try claims(last?.body).iat, Int(clock.timeIntervalSince1970))
        XCTAssertEqual(try claims(last?.body).voipToken, voip)
        XCTAssertEqual(try pushKeychain.read()?.keys, [first])
        XCTAssertFalse(account.pushDue(space))

        // The server signs with a new key (a new APP_SECRET): a new content key, and the old one
        // decrypts for another day.
        let rotated = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }.base64URL
        relayServer(serverKey: rotated)
        clock += 60
        await account.foreground()
        let second = try XCTUnwrap(key(last?.body))
        XCTAssertNotEqual(second, first.id)
        XCTAssertEqual(try claims(last?.body).server, rotated)
        let record = try XCTUnwrap(pushKeychain.read())
        XCTAssertEqual(record.keys.map(\.id), [first.id, second])
        XCTAssertEqual(record.keys.map(\.retired), [clock, nil])
        XCTAssertEqual(space.pushRegistration?.serverKey, rotated)
        XCTAssertNotNil(PushContent.notification(try alert(first), record: record, now: clock + PushRecord.retention - 1))
        XCTAssertNil(PushContent.notification(try alert(first), record: record, now: clock + PushRecord.retention))
        XCTAssertNotNil(PushContent.notification(try alert(record.keys[1]), record: record, now: clock + PushRecord.retention))

        // A new PushKit token registers again with the same content key; by then the old key is gone.
        clock += PushRecord.retention
        let replaced = String(repeating: "e5", count: 32)
        await account.voipTokenChanged(replaced)
        XCTAssertEqual(try claims(last?.body).voipToken, replaced)
        XCTAssertEqual(key(last?.body), second)
        XCTAssertEqual(try pushKeychain.read()?.keys.map(\.id), [second])
        XCTAssertEqual(try keychain.read()?.voipToken, replaced)
    }

    func testAFailedRegistrationKeepsItsNewKeyForTheNextAttempt() async throws {
        relayServer()
        let space = try await signIn()
        try await account.submit(space, push: token, voip: nil)
        let first = try XCTUnwrap(key(last?.body))
        // The server signs with a new key, and its registration fails once.
        relayServer(serverKey: SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }.base64URL)
        StubServer.failDevices { $0 = true }
        clock += 60
        await account.foreground()
        let pending = try XCTUnwrap(pushKeychain.read()?.keys)
        XCTAssertEqual(pending.count, 2)
        XCTAssertEqual(pending.map(\.retired), [nil, nil], "Both decrypt until the server confirms the new one")
        XCTAssertEqual(space.pushRegistration?.keyID, first)
        StubServer.failDevices { $0 = false }
        await account.foreground()
        XCTAssertEqual(key(last?.body), pending[1].id, "The next attempt registers the same new key")
        let record = try XCTUnwrap(pushKeychain.read())
        XCTAssertEqual(record.keys.map(\.id), [first, pending[1].id])
        XCTAssertEqual(record.keys.map(\.retired), [clock, nil])
        XCTAssertEqual(space.pushRegistration?.keyID, pending[1].id)
    }

    func testOptOutAndSignOutDeleteByTheTokenHashAndForgetTheKeys() async throws {
        relayServer()
        let space = try await signIn()
        try await account.submit(space, push: token, voip: voip)
        let first = try XCTUnwrap(key(last?.body))
        let hash = PushDevice.tokenHash(token)
        await account.disablePush(space)
        XCTAssertEqual(last?.method, "DELETE")
        XCTAssertEqual(last?.body as? [String: String], ["platform": "ios", "tokenHash": hash])
        XCTAssertNil(try pushKeychain.read(), "Opting out deletes the content keys")
        XCTAssertNil(space.pushToken)
        XCTAssertNil(space.pushRegistration)
        XCTAssertNil(try keychain.read()?.pushRegistration)

        // Turning push on again makes a new key.
        try await account.submit(space, push: token, voip: voip)
        let second = try XCTUnwrap(pushKeychain.read()?.keys)
        XCTAssertEqual(second.map(\.id), [key(last?.body)])
        XCTAssertNotEqual(second.first?.id, first)

        await account.logout(switchServer: false)
        XCTAssertEqual(StubServer.devices.current.map { $0.method }, ["PUT", "DELETE", "PUT", "DELETE"])
        XCTAssertEqual(last?.body as? [String: String], ["platform": "ios", "tokenHash": hash])
        XCTAssertNil(try pushKeychain.read(), "Signing out deletes the content keys")
        XCTAssertFalse(StubServer.devices.current.contains { $0.body["token"] != nil }, "The server never sees the token")
    }

    func testDirectModeSendsTheTokensWithAContentKey() async throws {
        StubServer.ios { $0 = true }
        StubServer.rings { $0 = true }
        StubServer.pushConfig {
            $0 = #","encrypted":true,"apns":{"topic":"io.github.ricsam.omnichat","environment":"production"},"relay":{"url":"\#(PushFixtures.relayURL)","serverKey":"\#(self.serverKey)"}"#
        }
        let space = try await signIn()
        XCTAssertEqual(account.pushMode(space.config), .direct)
        try await account.submit(space, push: token, voip: voip)
        let body = try XCTUnwrap(last?.body)
        XCTAssertEqual(Set(body.keys), ["platform", "token", "voipToken", "key"])
        XCTAssertEqual(body["token"] as? String, token)
        XCTAssertEqual(body["voipToken"] as? String, voip)
        XCTAssertEqual(try pushKeychain.read()?.keys.map(\.id), [try XCTUnwrap(key(body))])
        XCTAssertEqual(space.pushRegistration, PushRegistration(via: .direct, at: clock, keyID: key(body), serverKey: nil))
        // Refreshing keeps the key.
        clock += PushRegistration.refresh
        await account.foreground()
        XCTAssertEqual(StubServer.devices.current.count, 2)
        XCTAssertEqual(key(last?.body), key(body))
        await account.disablePush(space)
        XCTAssertEqual(last?.body as? [String: String], ["platform": "ios", "token": token])
        XCTAssertNil(try pushKeychain.read())
    }

    func testAServerThatCantReachThisAppOffersNoPush() async throws {
        StubServer.ios { $0 = true }
        StubServer.pushConfig { $0 = #","encrypted":true,"apns":{"topic":"org.example.chat","environment":"production"}"# }
        let space = try await signIn()
        XCTAssertEqual(account.pushMode(space.config), .none)
        do {
            try await account.submit(space, push: token, voip: nil)
            XCTFail("Nothing to register with")
        } catch ChatError.notifications {}
        space.pushToken = token
        XCTAssertFalse(account.pushDue(space))
        await account.foreground()
        XCTAssertTrue(StubServer.devices.current.isEmpty)
    }

    func testARegistrationFromBeforeEncryptedPushMovesToTheRelay() async throws {
        // A server before 0.5.0, where builds before encrypted push registered raw tokens.
        StubServer.ios { $0 = true }
        let space = try await signIn()
        try await account.submit(space, push: token, voip: nil)
        XCTAssertEqual(last?.body as? [String: String], ["platform": "ios", "token": token])
        XCTAssertEqual(space.pushRegistration?.via, .legacy)
        XCTAssertNil(try pushKeychain.read(), "Plaintext needs no key")
        // Records from those builds have no registration at all.
        space.pushRegistration = nil
        XCTAssertTrue(account.pushDue(space))
        space.pushRegistration = PushRegistration(via: .legacy, at: clock)
        // The server upgrades and turns on the relay: the next return to the foreground moves there.
        StubServer.ios { $0 = false }
        relayServer()
        clock += 60
        await account.foreground()
        let body = try XCTUnwrap(last?.body)
        XCTAssertNotNil(body["relay"])
        XCTAssertNil(body["token"])
        XCTAssertEqual(space.pushRegistration?.via, .relay)
        XCTAssertEqual(try pushKeychain.read()?.keys.map(\.id), [try XCTUnwrap(key(body))])
    }

    func testAnExpiredSessionForgetsTheContentKeys() async throws {
        relayServer()
        let space = try await signIn()
        try await account.submit(space, push: token, voip: nil)
        XCTAssertNotNil(try pushKeychain.read())
        _ = try? await space.api.get(OK.self, "/expired")
        XCTAssertNil(account.workspace)
        XCTAssertNil(try pushKeychain.read())
    }
}
