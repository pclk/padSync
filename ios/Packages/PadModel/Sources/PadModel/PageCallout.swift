import Foundation

/// A card the Mac's AI puts over the open page (`page_callout` room frame, src/lib/page-callout.ts
/// parsePageCallout): checked fields only, text kept as text. Nil for anything else.
public struct PageCallout: Sendable, Equatable {
    public var id: String
    public var notebookId: String?
    public var sectionId: String
    public var conceptId: String
    public var anchor: String
    public var badgeText: String
    public var figure: (jobId: String, path: String)?

    public static func == (a: PageCallout, b: PageCallout) -> Bool {
        a.id == b.id && a.notebookId == b.notebookId && a.sectionId == b.sectionId && a.conceptId == b.conceptId && a.anchor == b.anchor
            && a.badgeText == b.badgeText && a.figure?.jobId == b.figure?.jobId && a.figure?.path == b.figure?.path
    }

    static let idPattern = try! NSRegularExpression(pattern: "^[A-Za-z0-9_.:-]{1,100}$")
    static let figurePattern = try! NSRegularExpression(pattern: "^visual/[0-9a-f]{64}\\.png$")
    static func matches(_ re: NSRegularExpression, _ s: String?) -> Bool {
        guard let s else { return false }
        return re.firstMatch(in: s, range: NSRange(s.startIndex..., in: s)) != nil
    }

    public static func parse(_ f: JSONValue) -> PageCallout? {
        guard f["t"]?.string == "page_callout" else { return nil }
        let ids = ["id", "sectionId", "conceptId", "anchor"].map { f[$0]?.string }
        guard ids.allSatisfy({ matches(idPattern, $0) }) else { return nil }
        let text = (f["badgeText"]?.string ?? "").unicodeScalars.map { $0.value < 0x20 || $0.value == 0x7f ? " " : String($0) }.joined()
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        var figure: (String, String)?
        if let j = f["figure"]?["jobId"]?.string, let p = f["figure"]?["path"]?.string, matches(idPattern, j), matches(figurePattern, p) { figure = (j, p) }
        let nb = f["notebookId"]?.string
        return PageCallout(id: ids[0]!, notebookId: matches(idPattern, nb) ? nb : nil, sectionId: ids[1]!, conceptId: ids[2]!, anchor: ids[3]!,
                           badgeText: (text as NSString).length > 140 ? (text as NSString).substring(to: 140) : text, figure: figure.map { (jobId: $0.0, path: $0.1) })
    }
}
