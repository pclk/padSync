import CryptoKit
import Foundation

// A section's layout revision (native app plan §6.2, step 4.2): the hash of everything that
// decides where its printed content sits under ink. Port of src/lib/layout-revision.ts, held to it
// by Golden/layout.json: both runtimes must name the same canonical artifact, byte for byte.

public enum LayoutRevision {
    /// Bumped only when the inputs change meaning (never for a renderer update).
    public static let version = 1
    /// `PAGE_WIDTH` in src/lib/types.ts: the page's width in section units.
    public static let pageWidth = 1376

    /// JSON with every object's keys sorted in UTF-16 order (`Array.prototype.sort`).
    public static func canonicalJSON(_ v: JSONValue) -> String {
        switch v {
        case .null: return "null"
        case .bool(let b): return b ? "true" : "false"
        case .int(let i): return String(i)
        case .double(let d): return JSJSON.number(d)
        case .string(let s): return JSJSON.quote(s)
        case .array(let a): return "[" + a.map(canonicalJSON).joined(separator: ",") + "]"
        case .object(let o):
            let keys = o.keys.sorted { $0.utf16.lexicographicallyPrecedes($1.utf16) }
            return "{" + keys.map { JSJSON.quote($0) + ":" + canonicalJSON(o[$0]!) }.joined(separator: ",") + "}"
        }
    }

    private static func present(_ v: JSONValue?) -> Bool { v != nil && v != .null }
    private static func nonEmpty(_ v: JSONValue?) -> Bool { !(v?.array?.isEmpty ?? true) }
    private static func truthy(_ v: JSONValue?) -> Bool {
        switch v {
        case nil, .null?: return false
        case .bool(let b)?: return b
        case .string(let s)?: return !s.isEmpty
        case .int(let i)?: return i != 0
        case .double(let d)?: return d != 0 && !d.isNaN
        default: return true
        }
    }

    /// The fields SectionContent.tsx draws, as `layoutInputs` lists them.
    public static func inputs(_ data: JSONValue, index: Int) -> JSONValue {
        let header = !truthy(data["pdf"]) && (truthy(data["title"]) || present(data["marks"]) || present(data["timeLimitMinutes"])
            || truthy(data["kind"]) || nonEmpty(data["objectives"]) || nonEmpty(data["sources"]))
        func pick(_ k: String) -> JSONValue { data[k] ?? .null }
        let sources: JSONValue = header
            ? .array((data["sources"]?.array ?? []).map { s in .object(["name": s["name"] ?? .null, "pages": s["pages"] ?? .null]) })
            : .null
        var inputs: [String: JSONValue] = [
            "v": .int(Int64(version)),
            "width": .int(Int64(pageWidth)),
            "pdf": .bool(truthy(data["pdf"])),
            "index": header && !truthy(data["title"]) ? .int(Int64(index)) : .null,
            "title": header ? pick("title") : .null,
            "kind": header ? pick("kind") : .null,
            "marks": header ? pick("marks") : .null,
            "timeLimitMinutes": header ? pick("timeLimitMinutes") : .null,
            "tags": header ? pick("tags") : .null,
            "sources": sources,
            "objectives": header ? pick("objectives") : .null,
            "blocks": pick("blocks"),
            "margin": pick("margin"),
            "html": pick("html"),
            "book": .bool(truthy(data["chapter"])),
        ]
        if MatrixRows.hasFraction(data["html"]?["body"]) || MatrixRows.hasFraction(data["blocks"]) { inputs["rows"] = .int(2) }
        if data["compactRows"]?.bool != true, hasDropDowns(data) { inputs["folds"] = .int(2) }
        return .object(inputs)
    }

    /// Whether a page of HTML has a drop-down. Bytes: a lesson's pictures are in its text, megabytes of them.
    public static func hasDropDowns(_ data: JSONValue) -> Bool {
        guard var body = data["html"]?["body"]?.string else { return false }
        return body.withUTF8 { b in b.baseAddress.map { memmem($0, b.count, "<summary", 8) != nil } ?? false }
    }

    /// SHA-256 of the canonical inputs, hex, first 32 characters.
    public static func revision(_ data: JSONValue, index: Int) -> String {
        let digest = SHA256.hash(data: Data(canonicalJSON(inputs(data, index: index)).utf8))
        return digest.prefix(16).map { String(format: "%02x", $0) }.joined()
    }

    /// Whether a section has printed content to lay out at all (a PDF page alone is drawn from the PDF).
    public static func hasPrintedContent(_ data: JSONValue) -> Bool {
        if truthy(data["html"]) || truthy(data["margin"]) || nonEmpty(data["blocks"]) { return true }
        if truthy(data["pdf"]) { return false }
        return truthy(data["title"]) || present(data["marks"]) || present(data["timeLimitMinutes"]) || truthy(data["kind"])
            || nonEmpty(data["objectives"]) || nonEmpty(data["sources"])
    }
}
