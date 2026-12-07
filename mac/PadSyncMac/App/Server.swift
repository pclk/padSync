import Foundation
import WebKit

/// The padSync deployment the app shows (PADSYNC_HOST in Config/Base.xcconfig), as in the iPad app
/// (ios/PadSync/Server.swift).
enum Server {
    #if DEBUG
    /// A local Worker for the Mac app check (scripts/two-device/mac-app.mjs): its address
    /// (`PADSYNC_TEST_BASE_URL`, http on loopback) and a session cookie value
    /// (`PADSYNC_TEST_SESSION`). Debug builds only; release builds always use the deployment.
    static let testBase: URL? = {
        guard let raw = ProcessInfo.processInfo.environment["PADSYNC_TEST_BASE_URL"], let url = URL(string: raw),
              url.scheme == "http" || url.scheme == "https", url.host != nil else { return nil }
        return url
    }()
    static let testSession = ProcessInfo.processInfo.environment["PADSYNC_TEST_SESSION"]
    #else
    static let testBase: URL? = nil
    static let testSession: String? = nil
    #endif

    static let host: String = testBase?.host ?? Bundle.main.object(forInfoDictionaryKey: "PadSyncHost") as? String ?? "p.siew.dev"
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
}
