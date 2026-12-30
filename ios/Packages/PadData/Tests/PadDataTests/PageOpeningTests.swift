import Foundation
import Testing
import PadModel
@testable import PadData

/// A page's lines opened in the page, against the web's (src/lib/page-opening.ts writes the file):
/// ink written on what a line opened on one device shows on the same words on the others.
struct PageOpeningTests {
    static func corpus() throws -> [JSONValue] {
        let packages = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        let url = packages.appendingPathComponent("PadModel/Tests/PadModelTests/Golden/opening.json")
        return try #require(try JSONValue.parse(Data(contentsOf: url))["cases"]?.array)
    }

    private func rows(_ v: JSONValue?) -> [FoldRow] {
        (v?.array ?? []).compactMap { r in
            r["id"]?.string.flatMap { id in
                r["data"].flatMap { FoldRow(Entity(id: id, kind: .fold, notebookId: "n", parentId: "s", data: $0, hlc: "", deleted: false, dirty: false)) }
            }
        }
    }

    private func same(_ a: Double?, _ b: JSONValue?, _ what: String) {
        if let a, let want = b?.double { #expect(abs(a - want) < 0.011, "\(what): \(a) ≠ \(want)") } else { #expect(a == nil && (b == nil || b == .null), "\(what)") }
    }

    private func check(_ line: PageOpening.Line, _ v: JSONValue, _ name: String) {
        #expect(line.n == v["n"]?.int.map { Int($0) } && line.key == v["key"]?.string && line.title == v["title"]?.string, "\(name)")
        #expect(line.open == v["open"]?.bool && line.bare == v["bare"]?.bool && line.wide == v["wide"]?.bool && line.gold == v["gold"]?.bool && line.row == (v["row"]?.bool == true), "\(name) \(line.n)")
        #expect(line.color == v["color"]?.string && line.pages.count == v["pages"]?.array?.count)
        for (k, d) in ["x": line.x, "y": line.y, "w": line.w, "h": line.h, "end": line.end, "mid": line.mid, "mark": line.mark, "top": line.top, "height": line.height] {
            same(d, v[k], "\(name) line \(line.n) \(k)")
        }
    }

    @Test func pagesOpenAsOnTheWeb() throws {
        for c in try Self.corpus() {
            let name = c["name"]!.string!, input = c["input"]!, out = c["output"]!
            if name == "keys" { #expect(PageOpening.keys(input["titles"]!.array!.compactMap(\.string)) == out.array!.compactMap(\.string)); continue }
            if name == "revision" { #expect(FoldSheet.revision(of: input["page"]!.string!) == out.string); continue }
            let closed = try #require(ArtifactGeometry(json: input["closed"]!))
            if name == "closed-lines" {
                let lines = PageOpening.closedLines(closed)
                #expect(lines.count == out.array!.count)
                for (l, v) in zip(lines, out.array!) { check(l, v, name) }
                continue
            }
            let sheet = try #require(ArtifactGeometry(json: input["sheet"]!)), rows = rows(input["rows"])
            let o = PageOpening(closed: closed, sheet: sheet, rows: rows)
            same(o.grown, out["grown"], "\(name) grown")
            #expect(o.isOpen == out["isOpen"]?.bool)
            let slices = o.slices(), wanted = out["slices"]!.array!
            #expect(slices.count == wanted.count, "\(name) slices")
            for (s, v) in zip(slices, wanted) {
                #expect(s.sheet == v["sheet"]?.bool)
                same(s.from, v["from"], "\(name) from"); same(s.to, v["to"], "\(name) to"); same(s.top, v["top"], "\(name) top")
            }
            let lines = o.lines()
            #expect(lines.count == out["lines"]!.array!.count)
            for (l, v) in zip(lines, out["lines"]!.array!) { check(l, v, name) }
            let geometry = o.geometry(), want = try #require(ArtifactGeometry(json: out["geometry"]!))
            #expect(geometry.actions.map(\.kind) == want.actions.map(\.kind) && geometry.actions.map { $0.data["n"] } == want.actions.map { $0.data["n"] })
            #expect(geometry.text.map(\.t) == want.text.map(\.t) && geometry.snapshotHeight == want.snapshotHeight)
            for (a, b) in zip(geometry.actions, want.actions) { #expect(abs(a.y - b.y) < 0.011 && abs(a.h - b.h) < 0.021, "\(name) \(a.kind)") }
            for (a, b) in zip(geometry.text, want.text) { #expect(abs(a.y - b.y) < 0.011 && abs(a.h - b.h) < 0.021, "\(name) \(a.t)") }
            for (i, v) in input["ys"]!.array!.enumerated() {
                let y = v.double!
                for (id, located, placed) in [(nil, "located", "placed"), ("k", "keptLocated", "keptPlaced")] as [(String?, String, String)] {
                    let at = o.locate(y, id: id), to = out[located]!.array![i]
                    #expect(at.owner == to["owner"]?.string, "\(name) \(located) \(y)")
                    same(at.y, to["y"], "\(name) \(located) \(y)")
                    same(o.place("", y, id: id), out[placed]!.array![i], "\(name) \(placed) \(y)")
                }
            }
            for (i, r) in rows.enumerated() { same(o.place(r.id, 12.5), out["inside"]!.array![i], "\(name) inside \(i)") }
            let ink = input["ink"]!.array!.map { b in
                PageOpening.InkBox(id: b["id"]!.string!, x0: b["x0"]!.double!, y0: b["y0"]!.double!, x1: b["x1"]!.double!, y1: b["y1"]!.double!, start: b["start"]!.double!)
            }
            let written = Set(input["written"]!.array!.compactMap(\.string))
            for (n, key) in PageOpening.keys(sheet.actions.map { $0.data["text"]?.string ?? "" }).enumerated() {
                let id = FoldRow.id(section: "s", key: key), only = o.showing([id], section: "s"), want = out["showing"]!.array![n].array!
                #expect(o.nextToOpen(id).map(Int64.init) == out["next"]!.array![n].int, "\(name) next \(n)")
                #expect(o.title(of: id) == out["titles"]!.array![n].string, "\(name) title \(n)")
                same(only.grown, want[0], "\(name) showing \(n)"); same(only.place(id, 12.5), want[1], "\(name) shown \(n)")
                #expect(only.lines().filter(\.open).count == Int(want[2].int!))
            }
            for (n, v) in out["toggled"]!.array!.enumerated() {
                let row = try #require(o.toggled(n, section: "s", ink: ink, column: 757))
                #expect(row.key == v["key"]?.string && row.open == v["open"]?.bool, "\(name) toggled \(n)")
                #expect(row.keep == (v["keep"]?.array ?? []).compactMap(\.string), "\(name) toggled \(n)")
                same(row.at, v["at"], "\(name) at \(n)"); same(row.lead, v["lead"] ?? .int(0), "\(name) lead \(n)")
                #expect(o.hides(n, written: written) == out["hides"]!.array![n].bool, "\(name) hides \(n)")
            }
        }
    }

    @Test func practiceReplies() {
        #expect(PageOpening.isReply("AI solution"))
        #expect(PageOpening.isReply("AI solution for 20(a), 20(c)"))
        #expect(PageOpening.isReply("Printed answers for 19"))
    }

    /// The same page as tests/lesson-spacing.test.ts "rules off each question".
    @Test func rulesOffEachQuestion() throws {
        func at(_ kind: String, _ y: Double, _ h: Double = 16, _ text: String = "") -> JSONValue {
            .object(["kind": .string(kind), "x": .double(64), "y": .double(y), "w": .double(600), "h": .double(h), "data": .object(["text": .string(text)])])
        }
        let cuts = (1...6).map { (key: "k\($0)", at: Double($0) * 100) }
        let actions = [at("fold", 160, 16, "Hint"), at("fold", 180, 16, "Answer"), at("fold", 270, 16, "Answer"), at("fold", 380, 16, "Slide · p. 6"),
                       at("problem", 410, 80), at("fold", 0, 0, "Answer")]
        func rules(_ actions: [JSONValue]) throws -> [Double?] {
            let geometry = try #require(ArtifactGeometry(json: .object(["v": .int(1), "producer": .string("t"), "width": .int(1376), "contentHeight": .int(700),
                "snapshotHeight": .int(700), "blocks": .array([]), "actions": .array(actions), "text": .array([])])))
            return PageOpening.questionRules(geometry, cuts)
        }
        #expect(try rules(actions + [at("spacing", 100, 0)]) == [0, 0, 0, 0, 0, nil])
        #expect(try rules(actions) == [-4.5, 0, 4.5, 0, 0, nil])
    }
}
