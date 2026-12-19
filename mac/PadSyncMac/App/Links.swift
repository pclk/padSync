import Foundation

/// What the app opens from outside: padsync:// links and Handoff from the iPad app. Each becomes a
/// path on the site, which the page opens the way a link would (WebController.show).
///
///   padsync://notebook/<id>                  the notebook (the same links as the iPad app's widget)
///   padsync://notebook/<id>?section=<id>     at one of its pages
///   padsync://library, cards, settings, doc  a screen
///   padsync://open?path=/sources?course=…    any path on the site
enum Links {
    /// The Handoff activity the iPad app's editor publishes (ios/PadSync/Notebook/Handoff.swift).
    static let notebookActivity = "com.weiheng.padsync.notebook"

    static let screens = ["library": "/", "cards": "/cards", "settings": "/settings", "doc": "/doc", "sources": "/sources"]

    /// The path a padsync:// link opens, or nil for a link it doesn't understand.
    static func path(from url: URL) -> String? {
        guard url.scheme?.lowercased() == "padsync", let kind = url.host?.lowercased() else { return nil }
        let parts = URLComponents(url: url, resolvingAgainstBaseURL: false)
        let query = parts?.queryItems ?? []
        switch kind {
        case "notebook":
            let id = url.pathComponents.dropFirst().first ?? query.first { $0.name == "id" }?.value
            return notebookPath(id: id, section: query.first { $0.name == "section" }?.value)
        case "open":
            return safePath(query.first { $0.name == "path" }?.value)
        default:
            guard let path = screens[kind] else { return nil }
            return path + (parts?.percentEncodedQuery.map { "?" + $0 } ?? "")
        }
    }

    /// The path a Handoff activity opens: its notebook and page, else the web page it names on this
    /// site (the iPad app sets both, so Safari can continue it when this app isn't installed).
    static func path(activityType: String, userInfo: [AnyHashable: Any]?, webpageURL: URL?, isServer: (URL) -> Bool) -> String? {
        if activityType == notebookActivity,
           let path = notebookPath(id: userInfo?["notebookId"] as? String, section: userInfo?["sectionId"] as? String) {
            return path
        }
        guard let url = webpageURL, isServer(url) else { return nil }
        var path = url.path.isEmpty ? "/" : url.path
        if let q = url.query, !q.isEmpty { path += "?" + q }
        if let f = url.fragment, !f.isEmpty { path += "#" + f }
        return safePath(path)
    }

    static func notebookPath(id: String?, section: String?) -> String? {
        guard let id, valid(id) else { return nil }
        var path = "/notebook?id=\(id)"
        if let section, valid(section) { path += "#section-\(section)" }
        return path
    }

    /// A path on this site only: starts with one slash, no scheme, no host.
    static func safePath(_ path: String?) -> String? {
        guard let path, path.hasPrefix("/"), !path.hasPrefix("//"), !path.contains("\\"),
              path.unicodeScalars.allSatisfy({ $0.value >= 0x20 && $0.value != 0x7f }) else { return nil }
        return path
    }

    /// Entity ids are nanoid-style: letters, digits, `-` and `_`.
    private static func valid(_ id: String) -> Bool {
        !id.isEmpty && id.count <= 128 && id.unicodeScalars.allSatisfy { CharacterSet.alphanumerics.contains($0) && $0.isASCII || $0 == "-" || $0 == "_" }
    }
}
