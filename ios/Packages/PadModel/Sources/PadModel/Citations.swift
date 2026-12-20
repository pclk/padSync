import Foundation

// Citations that open at their source (FT-017), ported from src/lib/citations.ts: anchors from
// untrusted JSON, a reply's ```padsync-citations block, how an anchor opens on this device, and the
// recording clock. Anchors stay JSON, normalised as the web normalises them. Goldens:
// tests/golden/citations.golden.ts.

public enum Citations {
    public static let fence = "padsync-citations"
    public static let tokenPattern = "\\[cite:([A-Za-z0-9_-]{1,32})\\]"

    /// `str`: a non-empty trimmed string, cut to `max` UTF-16 units.
    static func str(_ v: JSONValue?, _ max: Int = 400) -> String? {
        guard let s = v?.string?.jsTrim, !s.isEmpty else { return nil }
        let u = Array(s.utf16)
        return u.count <= max ? s : String(decoding: u.prefix(max), as: UTF16.self)
    }

    /// `num`: a finite number, or a string holding one.
    static func num(_ v: JSONValue?) -> Double? {
        if let d = v?.jsNumber, d.isFinite { return d }
        if let s = v?.string?.jsTrim, !s.isEmpty, let d = Double(s), d.isFinite { return d }
        return nil
    }

    static func clamp01(_ n: Double) -> Double { min(1, max(0, n)) }

    /// `parseAnchor`: the anchor, normalised, or nil when it can't be one.
    public static func parseAnchor(_ v: JSONValue?) -> JSONValue? {
        guard let v, case .object = v, let label = str(v["label"], 200) else { return nil }
        var common: [String: JSONValue] = ["label": .string(label)]
        if let q = str(v["quote"], 1200) { common["quote"] = .string(q) }
        var place: [String: JSONValue] = [:]
        if let s = str(v["sourceId"], 120) { place["sourceId"] = .string(s) }
        if let s = str(v["documentId"], 120) { place["documentId"] = .string(s) }
        if let s = str(v["course"], 80) { place["course"] = .string(s) }
        if let s = str(v["path"], 500) { place["path"] = .string(s) }
        func merged(_ parts: [String: JSONValue]...) -> JSONValue { .object(parts.reduce(into: [:]) { $0.merge($1) { _, b in b } }) }
        let excerpt: JSONValue? = common["quote"].map { _ in merged(["kind": .string("excerpt")], common) }
        switch v["kind"]?.string {
        case "excerpt": return excerpt
        case "pdf":
            guard let page = num(v["page"]), page >= 1 else { return nil }
            var o: [String: JSONValue] = ["kind": .string("pdf"), "page": .number(page.rounded(.down))]
            let g = v["region"]
            if let x = num(g?["x"]), let y = num(g?["y"]), let w = num(g?["w"]), let h = num(g?["h"]), w > 0, h > 0 {
                o["region"] = .object(["x": .number(clamp01(x)), "y": .number(clamp01(y)), "w": .number(clamp01(w)), "h": .number(clamp01(h))])
            }
            return merged(o, place, common)
        case "slide":
            guard let slide = num(v["slide"]), slide >= 1 else { return nil }
            return merged(["kind": .string("slide"), "slide": .number(slide.rounded(.down))], place, common)
        case "recording":
            guard let t = num(v["t"]), t >= 0, let module = str(v["module"], 80), let rec = str(v["recordingId"], 120) else { return nil }
            var o: [String: JSONValue] = ["kind": .string("recording"), "module": .string(module), "recordingId": .string(rec), "t": .number(t)]
            if let s = place["sourceId"] { o["sourceId"] = s }
            if let end = num(v["end"]), end > t { o["end"] = .number(end) }
            return merged(o, common)
        case "section":
            guard let nb = str(v["notebookId"], 120), let s = str(v["sectionId"], 120) else { return excerpt }
            var o: [String: JSONValue] = ["kind": .string("section"), "notebookId": .string(nb), "sectionId": .string(s)]
            if let c = str(v["concept"], 80) { o["concept"] = .string(c) }
            return merged(o, common)
        default:
            return nil
        }
    }

    /// `splitCitations`: the reply without its block, and its anchors by id.
    public static func split(_ output: String) -> (text: String, anchors: [String: JSONValue]) {
        let ns = output as NSString
        let re = JSRegex.re("\\n?```" + fence + "[^\\n]*\\n([\\s\\S]*?)(?:\\n```[ \\t]*(?:\\n|$)|$)")
        guard let m = re.firstMatch(in: output, range: NSRange(location: 0, length: ns.length)) else { return (output, [:]) }
        let text = (ns.substring(to: m.range.location) + ns.substring(from: m.range.location + m.range.length)).jsTrimEnd
        guard let raw = try? JSONValue.parse(Data(ns.substring(with: m.range(at: 1)).utf8)) else { return (text, [:]) }
        var entries: [(String, JSONValue)] = []
        switch raw {
        case .array(let a): entries = a.enumerated().map { i, x in (x["id"].map { JSRegex.interp($0) } ?? "c\(i + 1)", x) }
        case .object(let o): entries = o.map { ($0.key, $0.value) }
        default: break
        }
        var anchors: [String: JSONValue] = [:]
        for (id, v) in entries.prefix(50) {
            if let a = parseAnchor(v), JSRegex.test(id, "^[A-Za-z0-9_-]{1,32}$") { anchors[id] = a }
        }
        return (text, anchors)
    }

    /// `clock`: m:ss, or h:mm:ss.
    public static func clock(_ s: Double) -> String {
        let t = max(0, Int(jsRound(s))), h = t / 3600, m = (t % 3600) / 60, sec = t % 60
        return h > 0 ? "\(h):\(String(format: "%02d", m)):\(String(format: "%02d", sec))" : "\(m):\(String(format: "%02d", sec))"
    }

    public struct Env {
        public var sourceState: (String) -> String?
        public var pdfCached: (String) -> Bool
        public var bridge: Bool
        public var sectionExists: (String, String) -> Bool
        public init(sourceState: @escaping (String) -> String?, pdfCached: @escaping (String) -> Bool, bridge: Bool, sectionExists: @escaping (String, String) -> Bool) {
            (self.sourceState, self.pdfCached, self.bridge, self.sectionExists) = (sourceState, pdfCached, bridge, sectionExists)
        }
    }

    public enum Resolution: Equatable, Sendable {
        case ready(String)
        case unavailable(String)
        public var json: JSONValue {
            switch self {
            case .ready(let via): .object(["status": .string("ready"), "via": .string(via)])
            case .unavailable(let reason): .object(["status": .string("unavailable"), "reason": .string(reason)])
            }
        }
    }

    /// `resolveAnchor`: how the anchor opens here, or why it can't.
    public static func resolve(_ a: JSONValue, _ env: Env) -> Resolution {
        let kind = a["kind"]?.string
        if kind == "excerpt" { return .ready("excerpt") }
        if kind == "section" {
            return env.sectionExists(a["notebookId"]?.string ?? "", a["sectionId"]?.string ?? "") ? .ready("section") : .unavailable("That page isn't in this notebook any more.")
        }
        if let s = a["sourceId"]?.string, env.sourceState(s) == "deleted" { return .unavailable("The source was removed from the course.") }
        if kind == "recording" { return env.bridge ? .ready("recording") : .unavailable("The recording is on your Mac: start padSync's bridge there to play it.") }
        if let d = a["documentId"]?.string, env.pdfCached(d) { return .ready("cached-pdf") }
        if a["course"]?.string != nil, a["path"]?.string != nil {
            return env.bridge ? .ready("bridge-file") : .unavailable("The file is on your Mac: start padSync's bridge there, or download the course for offline study.")
        }
        if a["documentId"]?.string != nil { return .unavailable("The PDF isn't on this device yet: open its notebook once online, or download the course for offline study.") }
        return .unavailable("This citation doesn't say where its source is.")
    }

    /// `anchorPage`.
    public static func page(_ a: JSONValue) -> Int {
        switch a["kind"]?.string {
        case "pdf": Int(a["page"]?.jsNumber ?? 1)
        case "slide": Int(a["slide"]?.jsNumber ?? 1)
        default: 1
        }
    }
}

extension JSRegex {
    /// A value in a template literal: `${v}` (String(v)).
    public static func interp(_ v: JSONValue?) -> String { AskBundles.interp(v) }
}
