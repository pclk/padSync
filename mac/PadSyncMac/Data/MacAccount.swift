import AppKit
import AuthenticationServices
import CryptoKit
import Foundation
import Observation
import Security

/// Native macOS session (mirroring `ios/PadSync/Account/Account.swift`, worker/src/api/native-auth.ts):
/// GitHub PKCE sign-in via `ASWebAuthenticationSession`, stored in the macOS Keychain as
/// `Authorization: Session-Token …`. Until a native session exists, `Server` also accepts the
/// existing `WKWebsiteDataStore.default()` session cookie so upgrading never signs anyone out.
struct MacSession: Codable, Sendable, Equatable {
    var token: String
    var sessionId: String
    var login: String
    var expiresAt: Date
    var isExpired: Bool { expiresAt <= .now }
}

@MainActor @Observable
final class MacAccount {
    static let shared = MacAccount()

    private(set) var session: MacSession?
    var lastError: String?
    var nativeOnly: Bool { UserDefaults.standard.bool(forKey: Self.nativeOnlyKey) }
    static let nativeOnlyKey = "padsync.mac.account.nativeOnly"
    @ObservationIgnored var onChange: (MacSession?) -> Void = { _ in }

    static let service = "padsync.mac.session"
    static let callbackScheme = "padsync"
    static let redirect = "padsync://auth"

    private init() {
        #if DEBUG
        if Server.testBase != nil { return }
        #endif
        session = MacKeychain.read(service: Self.service, account: Server.host)
            .flatMap { try? JSONDecoder.iso.decode(MacSession.self, from: $0) }
        if session?.isExpired == true { session = nil }
    }

    struct Attempt: Sendable {
        let verifier: String
        let state: String
        let url: URL
    }

    func begin() -> Attempt {
        let verifier = Self.randomURLSafe(bytes: 48)
        let challenge = Data(SHA256.hash(data: Data(verifier.utf8))).macBase64URL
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
        let label = "Mac · \(Host.current().localizedName ?? "padSync")"
        req.httpBody = try JSONSerialization.data(withJSONObject: [
            "code": code, "verifier": attempt.verifier, "redirect_uri": Self.redirect, "label": label,
        ])
        let (data, res) = try await URLSession.shared.data(for: req)
        guard (res as? HTTPURLResponse)?.statusCode == 200 else {
            let message = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["error"] as? String
            throw SignInError.message(message ?? "The server didn't accept the sign-in.")
        }
        struct Reply: Decodable { let token: String; let sessionId: String; let login: String; let expiresAt: Date }
        let reply = try JSONDecoder.iso.decode(Reply.self, from: data)
        try store(MacSession(token: reply.token, sessionId: reply.sessionId, login: reply.login, expiresAt: reply.expiresAt))
        lastError = nil
    }

    /// Runs the interactive macOS `ASWebAuthenticationSession` flow in the given anchor window.
    func signIn(anchor: NSWindow?) async {
        let attempt = begin()
        do {
            let callback: URL = try await withCheckedThrowingContinuation { cont in
                let provider = WindowAnchor(window: anchor)
                let auth = ASWebAuthenticationSession(url: attempt.url, callbackURLScheme: Self.callbackScheme) { url, error in
                    _ = provider // keep alive until callback
                    if let url { cont.resume(returning: url) }
                    else { cont.resume(throwing: error ?? SignInError.message("Sign-in cancelled.")) }
                }
                auth.presentationContextProvider = provider
                auth.prefersEphemeralWebBrowserSession = false
                if !auth.start() {
                    cont.resume(throwing: SignInError.message("Could not start sign-in window."))
                }
            }
            try await complete(attempt, callback: callback)
        } catch {
            if (error as? ASWebAuthenticationSessionError)?.code != .canceledLogin {
                lastError = error.localizedDescription
            }
        }
    }

    func store(_ new: MacSession?) throws {
        if let new {
            guard MacKeychain.write(try JSONEncoder.iso.encode(new), service: Self.service, account: Server.host) else {
                throw SignInError.message("The sign-in couldn't be saved in Keychain.")
            }
        } else {
            MacKeychain.delete(service: Self.service, account: Server.host)
        }
        if new != nil { UserDefaults.standard.set(true, forKey: Self.nativeOnlyKey) }
        let changed = new != session
        session = new
        if changed { onChange(new) }
    }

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
    }

    func sessionRejected() {
        guard session != nil else { return }
        try? store(nil)
    }

    enum SignInError: LocalizedError {
        case message(String)
        var errorDescription: String? { if case .message(let m) = self { m } else { nil } }
    }

    static func randomURLSafe(bytes: Int) -> String {
        var raw = [UInt8](repeating: 0, count: bytes)
        _ = SecRandomCopyBytes(kSecRandomDefault, bytes, &raw)
        return Data(raw).macBase64URL
    }
}

@MainActor
private final class WindowAnchor: NSObject, ASWebAuthenticationPresentationContextProviding {
    weak var window: NSWindow?
    init(window: NSWindow?) { self.window = window }
    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        window ?? NSApp.keyWindow ?? NSApp.windows.first ?? ASPresentationAnchor()
    }
}

private enum MacKeychain {
    static func read(service: String, account: String) -> Data? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var result: AnyObject?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess else { return nil }
        return result as? Data
    }

    @discardableResult
    static func write(_ data: Data, service: String, account: String) -> Bool {
        delete(service: service, account: account)
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlock,
        ]
        return SecItemAdd(query as CFDictionary, nil) == errSecSuccess
    }

    static func delete(service: String, account: String) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        SecItemDelete(query as CFDictionary)
    }
}

private extension Data {
    var macBase64URL: String {
        base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }
}

private extension JSONDecoder {
    static var iso: JSONDecoder {
        let d = JSONDecoder()
        d.dateDecodingStrategy = .iso8601
        return d
    }
}

private extension JSONEncoder {
    static var iso: JSONEncoder {
        let e = JSONEncoder()
        e.dateEncodingStrategy = .iso8601
        return e
    }
}
