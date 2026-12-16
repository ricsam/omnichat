import Darwin
import Foundation

/// The selected authority, not a base URL supplied by /config or by a push.
struct Server: Equatable, Sendable {
    let origin: String

    init(_ input: String) throws {
        let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
        let address = trimmed.lowercased()
        guard trimmed.utf8.count <= 280,
              trimmed.utf8.allSatisfy({ (33...126).contains($0) }),
              let parts = URLComponents(string: address, encodingInvalidCharacters: false),
              let scheme = parts.scheme, let host = parts.host,
              Self.validHost(host), parts.port.map({ (1...65535).contains($0) }) ?? true
        else { throw ChatError.address }

        // Require an exact round trip. Also rejects empty ports, backslashes, credentials,
        // empty queries/fragments, escaped delimiters and arbitrary paths.
        let port = parts.port.map { ":\($0)" } ?? ""
        let authority = "\(scheme)://\(host)"
        guard address == authority + port || address == authority + port + "/" else {
            throw ChatError.address
        }
        if scheme != "https" {
            #if DEBUG
            guard scheme == "http", host == "127.0.0.1" else { throw ChatError.address }
            #else
            throw ChatError.address
            #endif
        }
        let defaultPort = scheme == "https" ? 443 : 80
        origin = authority + (parts.port == defaultPort ? "" : port)
    }

    private static func validHost(_ host: String) -> Bool {
        if host.hasPrefix("["), host.hasSuffix("]") {
            var ip = in6_addr()
            return inet_pton(AF_INET6, String(host.dropFirst().dropLast()), &ip) == 1
        }
        guard host.utf8.count <= 253 else { return false }
        var ip = in_addr()
        if inet_pton(AF_INET, host, &ip) == 1 { return true }
        let labels = host.split(separator: ".", omittingEmptySubsequences: false)
        // Avoid shorthand / octal / hex address syntax that URL parsers interpret differently.
        guard let last = labels.last, !last.allSatisfy(\.isNumber),
              !(last.hasPrefix("0x") && last.dropFirst(2).allSatisfy(\.isHexDigit)) else { return false }
        return labels.allSatisfy { label in
            (1...63).contains(label.count) && label.first != "-" && label.last != "-"
                && label.allSatisfy { $0.isLetter || $0.isNumber || $0 == "-" }
        }
    }

    var secure: Bool { origin.hasPrefix("https://") }
    var cookieName: String { secure ? "__Host-omnichat_session" : "omnichat_session" }

    func url(_ path: String, query: [URLQueryItem] = []) throws -> URL {
        guard path.hasPrefix("/"), !path.contains(".."), !path.contains("//"),
              path.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "/") }),
              var parts = URLComponents(string: origin) else { throw ChatError.invalidResponse }
        parts.path = "/api" + path
        if !query.isEmpty {
            parts.queryItems = query
            // URLSearchParams treats '+' as a space.
            parts.percentEncodedQuery = parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        }
        guard let url = parts.url else { throw ChatError.address }
        return url
    }
}

enum ChatError: LocalizedError, Equatable {
    case address, redirected, invalidResponse, expired, credentials, offline, keychain, notifications
    /// 400 "Invalid request fields": the server does not know a field this client sent.
    case invalidFields
    /// 400 "Invalid thread cursor": the reply a thread page continued from is gone.
    case invalidCursor
    /// A 400, 403 or 409 with the server's reason, such as "This channel is archived" or "A channel
    /// with this name already exists", which is shown as the server wrote it.
    case refused(Int, String)
    case status(Int)

    /// The HTTP status the server answered with, where it did.
    var httpStatus: Int? {
        switch self {
        case .invalidFields, .invalidCursor: 400
        case .refused(let code, _), .status(let code): code
        default: nil
        }
    }

    /// Every 400 response, whichever reason the server gave.
    var badRequest: Bool { httpStatus == 400 }

    var errorDescription: String? {
        switch self {
        case .address: "Enter an HTTPS server address, with no path, password, query or fragment."
        case .redirected: "This server redirects requests. Use the final Omnichat address instead."
        case .invalidResponse: "The server did not return a valid Omnichat response."
        case .expired: "Your session has ended. Sign in again."
        case .credentials: "Check your email address and password."
        case .offline: "Cannot reach the server. Check your connection, address and server certificate."
        case .keychain: "Could not access the iOS Keychain. Unlock this device and try again."
        case .notifications: "Could not enable push. Check notification permissions and app signing."
        case .invalidFields: "The server did not accept this request. Check your input, or ask your administrator to upgrade Omnichat."
        case .invalidCursor, .status(400): "Check your input and try again. The selected message may no longer exist."
        case .refused(_, let reason): reason
        case .status(403): "Access denied. Check the server address with your administrator."
        case .status(404): "Not found. The item may have been removed or access changed."
        case .status(429): "Too many requests. Wait a minute and try again."
        case .status(let code): "The server could not complete this request (\(code))."
        }
    }
}
