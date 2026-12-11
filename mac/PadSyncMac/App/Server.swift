import Foundation
import WebKit

/// The padSync deployment the Mac app talks to (`PADSYNC_HOST` / `PADSYNC_SYNC_HOST` in
/// `Config/Base.xcconfig`), matching `ios/PadSync/Server.swift`.
enum Server {
    #if DEBUG
    /// A local Worker for the Mac app check (`scripts/two-device/mac-app.mjs`): its address
    /// (`PADSYNC_TEST_BASE_URL`, http on loopback) and a session cookie value
    /// (`PADSYNC_TEST_SESSION`). Debug builds only; release builds always use the deployment.
    static let testBase: URL? = {
        guard let raw = ProcessInfo.processInfo.environment["PADSYNC_TEST_BASE_URL"], let url = URL(string: raw),
              url.scheme == "http" || url.scheme == "https", url.host != nil else { return nil }
        return url
    }()
    nonisolated(unsafe) static var testSession = ProcessInfo.processInfo.environment["PADSYNC_TEST_SESSION"]
    #else
    static let testBase: URL? = nil
    static let testSession: String? = nil
    #endif

    static let host: String = testBase?.host ?? Bundle.main.object(forInfoDictionaryKey: "PadSyncHost") as? String ?? "p.siew.dev"
    static let syncHost: String = Bundle.main.object(forInfoDictionaryKey: "PadSyncSyncHost") as? String ?? "sync.siew.dev"
    static let baseURL = testBase ?? URL(string: "https://\(host)")!

    /// A path on this site (`/cards?tab=approve`) as a full URL.
    static func url(_ path: String) -> URL {
        URL(string: path, relativeTo: baseURL)!.absoluteURL
    }

    static func isServer(_ url: URL) -> Bool {
        url.scheme == baseURL.scheme && url.host == host && url.port == baseURL.port
    }

    /// Same name as SESSION_COOKIE in worker/src/api/router.ts.
    static let sessionCookieName = "padsync_session"

    /// Against a local Worker, the harness's session, so the page starts signed in.
    static var testCookie: HTTPCookie? {
        guard testBase != nil, let value = testSession else { return nil }
        return HTTPCookie(properties: [.name: sessionCookieName, .value: value, .domain: host, .path: "/"])
    }

    /// Reads the active session cookie from either the test harness or the default WKWebView cookie store.
    @MainActor
    static func webSessionCookie() async -> HTTPCookie? {
        if let testCookie { return testCookie }
        let cookies = await WKWebsiteDataStore.default().httpCookieStore.allCookies()
        return cookies.first { $0.name == sessionCookieName && ($0.domain == host || $0.domain == ".\(host)") }
    }

    /// A signed-in request to the server: prefers `MacAccount`'s native `Session-Token`,
    /// falling back to the WKWebView session cookie so upgrades never sign users out.
    @MainActor
    static func request(_ path: String) async -> URLRequest {
        var req = URLRequest(url: url(path))
        if testBase == nil, let session = MacAccount.shared.session, !session.isExpired {
            req.httpShouldHandleCookies = false
            req.setValue("Session-Token \(session.token)", forHTTPHeaderField: "Authorization")
        } else if testBase != nil || !MacAccount.shared.nativeOnly, let cookie = await webSessionCookie() {
            req.setValue("\(cookie.name)=\(cookie.value)", forHTTPHeaderField: "Cookie")
        }
        return req
    }

    @MainActor
    static func signedIn() async -> Bool {
        if testBase == nil, let session = MacAccount.shared.session, !session.isExpired { return true }
        if testBase == nil, MacAccount.shared.nativeOnly { return false }
        return await webSessionCookie() != nil
    }

    @MainActor
    static func noteUnauthorized(_ request: URLRequest) {
        if request.value(forHTTPHeaderField: "Authorization")?.hasPrefix("Session-Token ") == true {
            MacAccount.shared.sessionRejected()
        }
    }

    /// The sync room WebSocket request with a short-lived ticket from `POST /api/sync/ticket`.
    @MainActor
    static func syncSocketRequest() async -> URLRequest? {
        var ticketRequest = await request("/api/sync/ticket")
        ticketRequest.httpMethod = "POST"
        ticketRequest.timeoutInterval = 10
        guard let (data, res) = try? await URLSession.shared.data(for: ticketRequest),
              (res as? HTTPURLResponse)?.statusCode == 200,
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              json["enabled"] as? Bool == true,
              let ticket = json["ticket"] as? String else { return nil }
        var req = URLRequest(url: socketURL(offered: json["url"] as? String))
        req.setValue("padsync.v1, ticket.\(ticket)", forHTTPHeaderField: "Sec-WebSocket-Protocol")
        return req
    }

    static func socketURL(offered: String?) -> URL {
        if let base = testBase {
            if let offered, let url = URL(string: offered),
               url.scheme == "ws" || url.scheme == "wss", url.host == base.host {
                return url
            }
            var parts = URLComponents(url: base, resolvingAgainstBaseURL: false)!
            parts.scheme = base.scheme == "https" ? "wss" : "ws"
            parts.path = "/ws"
            return parts.url!
        }
        return URL(string: "wss://\(syncHost)/ws")!
    }
}
