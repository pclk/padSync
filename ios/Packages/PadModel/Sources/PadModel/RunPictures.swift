import Foundation

/// The pictures of a course run's pages, which travel apart from them: a page names each as
/// `src="#picture-<name>"` and the server keeps them by name. src/lib/run-pictures.ts does the same on
/// the web. A published notebook has its pictures in it; only a run's drafts name them.
public enum RunPictures {
    /// What one request may ask for (worker/src/api/jobs.ts).
    public static let batch = 100
    private static let blank = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"
    private static let ref = JSRegex.re("src=\"#picture-([0-9a-f]{32})\"")

    /// The server's answer: as many of the pictures asked for as fit.
    public struct Answer: Decodable, Sendable {
        public struct Picture: Decodable, Sendable {
            public let mime: String
            public let data: String
            public var url: String { "data:\(mime);base64,\(data)" }
        }
        public let pictures: [String: Picture]
    }

    /// The pictures a page names, each once, in page order.
    public static func names(in html: String) -> [String] {
        let ns = html as NSString
        var seen = Set<String>()
        return ref.matches(in: html, range: NSRange(location: 0, length: ns.length))
            .map { ns.substring(with: $0.range(at: 1)) }.filter { seen.insert($0).inserted }
    }

    /// The page with its pictures (name to URL) in it, and an empty space for any not there yet.
    public static func page(_ html: String, with pictures: [String: String]) -> String {
        let ns = html as NSString
        var out = "", from = 0
        for m in ref.matches(in: html, range: NSRange(location: 0, length: ns.length)) {
            out += ns.substring(with: NSRange(location: from, length: m.range.location - from))
            out += "src=\"\(pictures[ns.substring(with: m.range(at: 1))] ?? blank)\""
            from = m.range.upperBound
        }
        return from == 0 ? html : out + ns.substring(from: from)
    }
}
