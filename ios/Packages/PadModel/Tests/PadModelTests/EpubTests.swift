import Foundation
import Testing
@testable import PadModel

struct EpubTests {
    static func fingerprint(_ b: Data, _ mime: String) -> String {
        var s: UInt32 = 0
        for x in b { s = s &* 31 &+ UInt32(x) }
        return "data:\(mime);n=\(b.count);h=\(s)"
    }

    static func piece(_ p: Epub.Piece) -> JSONValue {
        switch p {
        case .md(let md): .object(["md": .string(md)])
        case .image(let src, let alt): .object(["image": .string(src), "alt": .string(alt)])
        case .svg(let svg, let alt): .object(["svg": .string(svg), "alt": .string(alt)])
        }
    }

    @Test func matchesTheTypeScript() async throws {
        for c in try GoldenFamily.load("epub").cases {
            let input = c.input
            switch input["op"]?.string {
            case "book":
                let bytes = try #require(Data(base64Encoded: input["epub"]!.string!))
                do {
                    let book = try await Epub.parse(bytes) { data, mime, _ in Self.fingerprint(data, mime) }
                    #expect(c.output["error"] == nil, "\(c.name): expected \(c.output["error"]?.string ?? "")")
                    #expect(book.title == c.output["title"]?.string, "\(c.name) title")
                    #expect(book.author == c.output["author"]?.string, "\(c.name) author")
                    let chapters: JSONValue = .array(book.chapters.map { .object(["title": .string($0.title), "blocks": .array($0.blocks)]) })
                    let d1 = jsonDifference(chapters, c.output["chapters"]!)
                    #expect(d1 == nil, "\(c.name) chapters: \(d1 ?? "")")
                    let cover: JSONValue = book.cover.map { .object(["mime": .string($0.mime), "n": .int(Int64($0.bytes.count))]) } ?? .null
                    #expect(cover == c.output["cover"], "\(c.name) cover")
                    #expect(book.warnings == (c.output["warnings"]?.array ?? []).compactMap(\.string), "\(c.name) warnings")
                    let d2 = jsonDifference(.array(book.diagnostics), c.output["diagnostics"]!)
                    #expect(d2 == nil, "\(c.name) diagnostics: \(d2 ?? "")")
                    let sections = try Epub.sections(book)
                    let d3 = jsonDifference(.array(sections), c.output["sections"]!)
                    #expect(d3 == nil, "\(c.name) sections: \(d3 ?? "")")
                } catch {
                    #expect(error.localizedDescription == c.output["error"]?.string, "\(c.name)")
                }
            case "pieces":
                let r = Epub.pieces(input["xhtml"]!.string!)
                let got: JSONValue = .object(["pieces": .array(r.pieces.map(Self.piece)), "heading": r.heading.map(JSONValue.string) ?? .null, "mathFallbacks": .int(Int64(r.mathFallbacks))])
                let d = jsonDifference(got, c.output)
                #expect(d == nil, "\(c.name): \(d ?? "")")
            case "svg":
                #expect(Epub.sanitizeSvg(input["svg"]!.string!) == c.output.string, "\(c.name)")
            case "path":
                #expect(Epub.resolvePath(input["base"]!.string!, input["href"]!.string!) == c.output.string, "\(c.name)")
            case "escape":
                #expect(Epub.escapeMd(input["text"]!.string!) == c.output.string)
            default:
                Issue.record("unknown op \(c.name)")
            }
        }
    }
}
