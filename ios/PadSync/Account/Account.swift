import WidgetKit
import CryptoKit
import Foundation
import Observation
import Security

/// The app's own sign-in (docs/native-app-plan.md §7.13, worker/src/api/native-auth.ts): a native
/// session from GitHub through `ASWebAuthenticationSession` and PKCE, kept in this device's Keychain
/// and sent as `Authorization: Session-Token …` (`Server.request`). Until it exists the web view's
/// cookie still signs requests in, so upgrading never signs anyone out.
struct NativeSession: Codable, Sendable, Equatable {
    var token: String
    var sessionId: String
    var login: String
    var expiresAt: Date
    var isExpired: Bool { expiresAt <= .now }
}

@MainActor @Observable
final class Account {
    static let shared = Account()

    /// The native session; nil before sign-in, after sign-out, or once it expired.
    private(set) var session: NativeSession?
    /// Why the last sign-in didn't finish.
    var lastError: String?
    /// This device has signed in natively at least once: from then on requests never fall back to
    /// the web view's cookie, so a session revoked from the Mac really signs this device out.
    var nativeOnly: Bool { UserDefaults.standard.bool(forKey: Self.nativeOnlyKey) }
    static let nativeOnlyKey = "padsync.account.nativeOnly"
    /// Called when who is signed in changes (sign-in, sign-out, a revoked session): the socket and
    /// sync start over for the new state (AppModel).
    @ObservationIgnored var onChange: (NativeSession?) -> Void = { _ in }

    private init() {
        #if DEBUG
        // The test harness drives the app with a session of its own (Server.testSession).
        if Server.testBase != nil { return }
        #endif
        session = Keychain.read(service: Self.service, account: Server.host).flatMap { try? JSONDecoder.iso.decode(NativeSession.self, from: $0) }
        if session?.isExpired == true { session = nil }
    }

    static let service = "padsync.session"
    /// Where GitHub sends the app back (NATIVE_REDIRECT in native-auth.ts).
    static let callbackScheme = "padsync"
    static let redirect = "padsync://auth"

    /// A sign-in in progress: what the callback must match.
    struct Attempt: Sendable {
        let verifier: String
        let state: String
        let url: URL
    }

    /// Step 1: the address to open in `ASWebAuthenticationSession`, with a fresh PKCE verifier and state.
    func begin() -> Attempt {
        let verifier = Self.randomURLSafe(bytes: 48)
        let challenge = Data(SHA256.hash(data: Data(verifier.utf8))).base64URL
        let state = Self.randomURLSafe(bytes: 24)
        var parts = URLComponents(url: Server.url("/api/auth/native/start"), resolvingAgainstBaseURL: false)!
        parts.queryItems = [
            URLQueryItem(name: "code_challenge", value: challenge),
            URLQueryItem(name: "code_challenge_method", value: "S256"),
            URLQueryItem(name: "state", value: state),
            URLQueryItem(name: "redirect_uri", value: Self.redirect),
        ]
        return Attempt(verifier: verifier, state: state, url: parts.url!)
    }

    /// Steps 3–5: GitHub came back to `padsync://auth`; swap its one-time code for a session.
    func complete(_ attempt: Attempt, callback: URL) async throws {
        let q = URLComponents(url: callback, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let value = { (name: String) in q.first { $0.name == name }?.value }
        guard callback.scheme == Self.callbackScheme, callback.host == "auth", value("state") == attempt.state else {
            throw SignInError.message("The sign-in reply didn't match this sign-in. Try again.")
        }
        if let error = value("error") { throw SignInError.message(error) }
        guard let code = value("code") else { throw SignInError.message("GitHub didn't finish the sign-in. Try again.") }
        var req = URLRequest(url: Server.url("/api/auth/native/exchange"))
        req.httpMethod = "POST"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: [
            "code": code, "verifier": attempt.verifier, "redirect_uri": Self.redirect, "label": Self.deviceLabel,
        ])
        let (data, res) = try await URLSession.shared.data(for: req)
        guard (res as? HTTPURLResponse)?.statusCode == 200 else {
            let message = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["error"] as? String
            throw SignInError.message(message ?? "The server didn't accept the sign-in.")
        }
        struct Reply: Decodable { let token: String; let sessionId: String; let login: String; let expiresAt: Date }
        let reply = try JSONDecoder.iso.decode(Reply.self, from: data)
        try store(NativeSession(token: reply.token, sessionId: reply.sessionId, login: reply.login, expiresAt: reply.expiresAt))
        lastError = nil
    }

    func store(_ new: NativeSession?) throws {
        if let new {
            guard Keychain.write(try JSONEncoder.iso.encode(new), service: Self.service, account: Server.host) else {
                throw SignInError.message("The sign-in couldn't be saved on this device.")
            }
        } else {
            Keychain.delete(service: Self.service, account: Server.host)
        }
        if new != nil { UserDefaults.standard.set(true, forKey: Self.nativeOnlyKey) }
        let changed = new != session
        session = new
        if changed { onChange(new) }
    }

    /// Signs this device out: the server ends the session (its sockets close), then the Keychain
    /// forgets it. Offline, it's forgotten here and the server's copy expires on its own.
    func signOut() async {
        if let session {
            var req = URLRequest(url: Server.url("/api/auth/native/revoke"))
            req.httpMethod = "POST"
            req.httpShouldHandleCookies = false
            req.setValue("Session-Token \(session.token)", forHTTPHeaderField: "Authorization")
            req.timeoutInterval = 10
            _ = try? await URLSession.shared.data(for: req)
        }
        try? store(nil)
        // The Review widget's count belongs to the account signed out of.
        ReviewSnapshot.clear()
        WidgetCenter.shared.reloadTimelines(ofKind: "ReviewCards")
    }

    /// The server refused the session (revoked from the Mac, expired): forget it. Local data stays.
    func sessionRejected() {
        guard session != nil else { return }
        try? store(nil)
    }

    enum SignInError: LocalizedError {
        case message(String)
        var errorDescription: String? { if case .message(let m) = self { m } else { nil } }
    }

    private static var deviceLabel: String {
        #if canImport(UIKit)
        UIDeviceLabel.current
        #else
        "padSync app"
        #endif
    }

    static func randomURLSafe(bytes: Int) -> String {
        var raw = [UInt8](repeating: 0, count: bytes)
        _ = SecRandomCopyBytes(kSecRandomDefault, bytes, &raw)
        return Data(raw).base64URL
    }
}

#if canImport(UIKit)
import UIKit
enum UIDeviceLabel {
    @MainActor static var current: String {
        let d = UIDevice.current
        return "\(d.userInterfaceIdiom == .pad ? "iPad" : d.userInterfaceIdiom == .phone ? "iPhone" : d.model) · \(d.name)"
    }
}
#endif

/// The app's own Keychain items: this device only, readable after the first unlock (so a background
/// sync can sign in), never synced to iCloud, no shared access group (a free signing team has none).
enum Keychain {
    static func read(service: String, account: String) -> Data? {
        var out: CFTypeRef?
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
                                    kSecAttrAccount as String: account, kSecReturnData as String: true]
        return SecItemCopyMatching(query as CFDictionary, &out) == errSecSuccess ? out as? Data : nil
    }

    @discardableResult
    static func write(_ data: Data, service: String, account: String) -> Bool {
        delete(service: service, account: account)
        let item: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
                                   kSecAttrAccount as String: account, kSecValueData as String: data,
                                   kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
                                   kSecAttrSynchronizable as String: false]
        return SecItemAdd(item as CFDictionary, nil) == errSecSuccess
    }

    static func delete(service: String, account: String) {
        SecItemDelete([kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
                       kSecAttrAccount as String: account] as CFDictionary)
    }
}

extension Data {
    /// base64url without padding, as the Worker's `base64url` writes it.
    var base64URL: String {
        base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
}

extension JSONDecoder {
    static let iso: JSONDecoder = {
        let d = JSONDecoder()
        d.dateDecodingStrategy = .custom { decoder in
            let s = try decoder.singleValueContainer().decode(String.self)
            let f = ISO8601DateFormatter()
            f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            if let date = f.date(from: s) ?? ISO8601DateFormatter().date(from: s) { return date }
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "not an ISO date: \(s)"))
        }
        return d
    }()
}

extension JSONEncoder {
    static let iso: JSONEncoder = {
        let e = JSONEncoder()
        e.dateEncodingStrategy = .iso8601
        return e
    }()
}
