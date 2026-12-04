import Foundation
import WebKit

/// The padSync deployment the app talks to (PADSYNC_HOST in Config/Base.xcconfig).
enum Server {
    #if DEBUG
    /// A local Worker for the native-to-web check (scripts/two-device/native-web.mjs): its address
    /// (`PADSYNC_TEST_BASE_URL`, http on loopback) and a session cookie value (`PADSYNC_TEST_SESSION`).
    /// Debug builds only; release builds always talk to the deployment over https.
    static let testBase: URL? = {
        guard let raw = ProcessInfo.processInfo.environment["PADSYNC_TEST_BASE_URL"], let url = URL(string: raw),
              url.scheme == "http" || url.scheme == "https", url.host != nil else { return nil }
        return url
    }()
    /// Mutable so the harness can sign out and back in (TestControlServer, `setSession`).
    nonisolated(unsafe) static var testSession = ProcessInfo.processInfo.environment["PADSYNC_TEST_SESSION"]
    #else
    static let testBase: URL? = nil
    static let testSession: String? = nil
    #endif

    static let host: String = testBase?.host ?? Bundle.main.object(forInfoDictionaryKey: "PadSyncHost") as? String ?? "p.siew.dev"
    static let baseURL = testBase ?? URL(string: "https://\(host)")!

    static func url(_ path: String) -> URL {
        URL(string: path, relativeTo: baseURL)!.absoluteURL
    }

    /// The sync Worker (worker/ in the repo; PADSYNC_SYNC_HOST in Config/Base.xcconfig).
    static let syncHost: String = Bundle.main.object(forInfoDictionaryKey: "PadSyncSyncHost") as? String ?? "sync.siew.dev"

    /// The socket to this user's sync room, with a two-minute ticket the server issues for the web
    /// view's session (POST /api/sync/ticket; worker/src/auth.ts). Nil when signed out or offline.
    @MainActor
    static func syncSocketRequest() async -> URLRequest? {
        var ticketRequest = await request("/api/sync/ticket")
        ticketRequest.httpMethod = "POST"
        ticketRequest.timeoutInterval = 10
        guard let (data, res) = try? await URLSession.shared.data(for: ticketRequest),
              (res as? HTTPURLResponse)?.statusCode == 200,
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              json["enabled"] as? Bool == true, let ticket = json["ticket"] as? String else { return nil }
        var req = URLRequest(url: socketURL(offered: json["url"] as? String))
        req.setValue("padsync.v1, ticket.\(ticket)", forHTTPHeaderField: "Sec-WebSocket-Protocol")
        return req
    }

    /// The deployment's sync host, or, against a local Worker, the socket the ticket names on it.
    static func socketURL(offered: String?) -> URL {
        if let base = testBase {
            if let offered, let url = URL(string: offered), url.scheme == "ws" || url.scheme == "wss", url.host == base.host { return url }
            var parts = URLComponents(url: base, resolvingAgainstBaseURL: false)!
            parts.scheme = base.scheme == "https" ? "wss" : "ws"
            parts.path = "/ws"
            return parts.url!
        }
        return URL(string: "wss://\(syncHost)/ws")!
    }

    static func isServer(_ url: URL) -> Bool {
        url.scheme == baseURL.scheme && url.host == host && url.port == baseURL.port
    }

    /// Same name as SESSION_COOKIE in worker/src/api/router.ts.
    static let sessionCookieName = "padsync_session"

    /// The session the user signed in with in the web view. Native requests send it as a Cookie
    /// header, so there's one sign-in for both halves of the app.
    @MainActor
    static func sessionCookie() async -> HTTPCookie? {
        if testBase != nil, let value = testSession {
            return HTTPCookie(properties: [.name: sessionCookieName, .value: value, .domain: host, .path: "/"])
        }
        let cookies = await WKWebsiteDataStore.default().httpCookieStore.allCookies()
        return cookies.first { $0.name == sessionCookieName && host.hasSuffix($0.domain.trimmingPrefix(".")) }
    }

    /// A request to the server carrying the web view's session.
    @MainActor
    static func request(_ path: String) async -> URLRequest {
        var req = URLRequest(url: url(path))
        if let cookie = await sessionCookie() {
            req.setValue("\(cookie.name)=\(cookie.value)", forHTTPHeaderField: "Cookie")
        }
        return req
    }
}

/// GET /api/status (worker/src/api/account.ts), the fields the app uses.
struct ServerStatus: Decodable {
    let authed: Bool
    let login: String?
    let db: Bool
}
