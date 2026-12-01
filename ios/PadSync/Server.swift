import Foundation
import WebKit

/// The padSync deployment the app talks to (PADSYNC_HOST in Config/Base.xcconfig).
enum Server {
    static let host: String = Bundle.main.object(forInfoDictionaryKey: "PadSyncHost") as? String ?? "p.siew.dev"
    static let baseURL = URL(string: "https://\(host)")!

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
        var req = URLRequest(url: URL(string: "wss://\(syncHost)/ws")!)
        req.setValue("padsync.v1, ticket.\(ticket)", forHTTPHeaderField: "Sec-WebSocket-Protocol")
        return req
    }

    static func isServer(_ url: URL) -> Bool {
        url.scheme == "https" && url.host == host
    }

    /// Same name as SESSION_COOKIE in worker/src/api/router.ts.
    static let sessionCookieName = "padsync_session"

    /// The session the user signed in with in the web view. Native requests send it as a Cookie
    /// header, so there's one sign-in for both halves of the app.
    @MainActor
    static func sessionCookie() async -> HTTPCookie? {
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
