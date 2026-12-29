import Foundation
import Testing
import PadModel
@testable import PadData

/// Pages written on while drop-downs were small lines get full-height rows, their ink with the words beside it.
struct RowMoveTests {
    /// Two drop-downs and a place for writing between them. `line`: how tall each is; what's below moves down.
    static func layout(_ line: Double, titles: [String] = ["Slide", "Answer"]) -> RowMove.Layout {
        let more = line - 20, keys = PageOpening.keys(titles)
        func page(_ open: Bool) -> ArtifactGeometry {
            let held = open ? [300.0, 200.0] : [0, 0]
            func fold(_ i: Int, _ y: Double) -> ArtifactGeometry.Action {
                var data: [String: JSONValue] = ["text": .string(titles[i])]
                if open { data["fold"] = SheetFold(key: keys[i], y: y + line, h: held[i]).json }
                return .init(kind: "fold", x: 40, y: y, w: 600, h: line, data: .object(data))
            }
            let height = 900 + 2 * more + held[0] + held[1]
            return ArtifactGeometry(producer: "t", width: 1376, contentHeight: height, snapshotHeight: height, actions: [
                fold(0, 200), .init(kind: "spacing", x: 40, y: 350 + more + held[0], w: 600, h: 0, data: .object(["key": .string("abcd1234-0")])),
                fold(1, 500 + more + held[0]),
            ], text: [])
        }
        return .init(closed: page(false), sheet: page(true))
    }

    private let section = Entity(id: "s", kind: .section, notebookId: "n", parentId: "", data: .object([
        "html": .object(["body": .string("<details><summary>Slide</summary></details>"), "width": .double(0.5)]), "compactRows": .bool(true),
    ]), hlc: "1", deleted: false, dirty: false)

    private func stroke(_ id: String, _ x: Double, _ y0: Double, _ y1: Double, on parent: String = "s") -> Entity {
        Entity(id: id, kind: .stroke, notebookId: "n", parentId: parent, data: .object(["pts": .array([x, y0, 0.5, 0, x + 20, y1, 0.5, 9].map(JSONValue.double))]), hlc: "1", deleted: false, dirty: false)
    }
    private func fold(_ key: String, open: Bool, at: Double, space: Double? = nil) -> Entity {
        let id = FoldRow.id(section: "s", key: key)
        return Entity(id: id, kind: .fold, notebookId: "n", parentId: "s", data: FoldRow(id: id, key: key, open: open, at: at, space: space).data, hlc: "1", deleted: false, dirty: false)
    }
    private func tops(_ rows: [Entity]) -> [String: Double] {
        Dictionary(uniqueKeysWithValues: rows.filter { $0.kind == .stroke }.map { ($0.id, $0.data["pts"]!.array![1].double!) })
    }

    @Test func handwritingGoesLineByLineWithTheWordsBesideIt() throws {
        let space = FoldRow.id(section: "s", key: "abcd1234-0")
        let rows = [stroke("above", 900, 100, 130), stroke("a", 900, 260, 290), stroke("b", 930, 280, 300),
                    // One line of writing beside the second drop-down: its last stroke starts inside the row.
                    stroke("c", 900, 490, 515), stroke("d", 930, 508, 520), stroke("below", 900, 600, 620),
                    stroke("room", 900, 40, 60, on: space), fold("abcd1234-0", open: true, at: 350, space: 120)]
        let moved = try #require(RowMove.moved(section: section, rows: rows, from: Self.layout(20), to: Self.layout(44)))
        #expect(tops(moved.rows) == ["a": 284, "b": 304, "c": 514, "d": 532, "below": 648])
        let kept = try #require(moved.rows.first { $0.kind == .fold })
        #expect(kept.data["at"]?.double == 374 && kept.data["space"]?.double == 120 && kept.data["open"]?.bool == true)
        #expect(moved.rows.last?.id == "s" && moved.rows.last?.data["compactRows"]?.bool == false)
        // What shows under the writing space, for the reading position.
        #expect(moved.shift(100) == 0 && moved.shift(800) == 48)
    }

    @Test func anOpenDropDownIsClosedAndKeepsItsInk() throws {
        let key = PageOpening.keys(["Slide"])[0], on = FoldRow.id(section: "s", key: key)
        let rows = [fold(key, open: true, at: 220), stroke("on", 900, 50, 70, on: on), stroke("below", 900, 600, 620)]
        let moved = try #require(RowMove.moved(section: section, rows: rows, from: Self.layout(20), to: Self.layout(44)))
        #expect(tops(moved.rows) == ["below": 648])
        #expect(moved.rows.first { $0.id == on }?.data["open"]?.bool == false)
    }

    @Test func aPageLaidOutWithOtherWordsStaysAsItIs() {
        #expect(RowMove.moved(section: section, rows: [stroke("a", 900, 600, 620)], from: Self.layout(20), to: Self.layout(44, titles: ["Slide", "Solution"])) == nil)
    }

    @Test func aMoveIsStoredWholeOrNotAtAll() throws {
        let db = try AppDatabase.inMemory()
        let page = try db.save([section])[0]
        try db.save([stroke("a", 900, 600, 620)])
        let read = { try db.writer.read { try RowMove.rows($0, section: "s") } }
        let rows = try read(), moved = try #require(RowMove.moved(section: page, rows: rows, from: Self.layout(20), to: Self.layout(44)))
        try db.save([stroke("late", 900, 700, 720)])
        #expect(throws: RowMove.Changed.self) { try RowMove.save(moved, of: page, read: rows, in: db) }
        #expect(tops(try read()) == ["a": 600, "late": 700])

        let again = try read()
        let kept = try RowMove.save(try #require(RowMove.moved(section: page, rows: again, from: Self.layout(20), to: Self.layout(44))), of: page, read: again, in: db)
        #expect(tops(try read()) == ["a": 648, "late": 748])
        #expect(!RowMove.waits(kept) && LayoutRevision.revision(kept.data, index: 0) != LayoutRevision.revision(page.data, index: 0))
    }

    private static let drops = "<details><summary>Slide</summary></details>"
    private func page(_ id: String, _ body: String = drops, hlc: String = "1700000000000-0000-mac") -> Entity {
        var s = section
        s.id = id; s.hlc = hlc
        s.data = .object(["html": .object(["body": .string(body)])])
        return s
    }
    private func receive(_ db: AppDatabase, _ rows: [Entity]) throws -> [Entity] {
        try db.applySync(sent: .init(since: 0, entities: [], events: []), changes: rows, cursor: 1)
    }
    private func waits(_ db: AppDatabase) throws -> [String] {
        try db.writer.read { try Entity.fetchAll($0, sql: "SELECT * FROM entity WHERE kind = 'section' ORDER BY id") }.filter(RowMove.waits).map(\.id)
    }

    @Test func pagesWrittenOnBeforeRowsAreMarkedOnce() throws {
        let db = try AppDatabase.inMemory()
        var early = stroke("e", 900, 10, 20, on: "early"), late = stroke("l", 900, 10, 20, on: "late"), plain = stroke("p", 900, 10, 20, on: "plain")
        early.hlc = "1788000000000-0000-pad"; plain.hlc = early.hlc; late.hlc = "1798700000000-0000-pad"
        // Written here, after the day but before this iPad had rows.
        var here = stroke("h", 900, 10, 20, on: "here")
        here.hlc = "1798700000000-0000-\(db.device)"
        _ = try receive(db, [page("early"), page("late"), page("here"), page("bare"), page("plain", "<p>x</p>"), early, late, here, plain])
        #expect(try RowMove.markWritten(db) == 2)
        #expect(try waits(db) == ["early", "here"])
        #expect(try RowMove.markWritten(db) == 0)
    }

    @Test func aMarkNeverReplacesAnEditMadeElsewhere() throws {
        let db = try AppDatabase.inMemory()
        var ink = stroke("i", 900, 600, 620)
        ink.hlc = "1788000000000-0000-pad"
        _ = try receive(db, [page("s"), ink])
        #expect(try RowMove.markWritten(db) == 1)
        let stored = { try #require(try db.writer.read { try Entity.fetchOne($0, key: "s") }) }
        let marked = try stored()
        #expect(marked.dirty && marked.hlc == "1700000000000-0001-\(db.device)")

        // Edited on the Mac before the mark, arriving after it: the edit stays, marked, and is sent back.
        let edit = page("s", Self.drops + "<p>New</p>", hlc: "1700000000500-0000-mac")
        let shown = try receive(db, [edit]).first
        let kept = try stored()
        #expect(kept.data["html"]?["body"]?.string == Self.drops + "<p>New</p>" && RowMove.waits(kept) && kept.dirty)
        #expect(shown?.hlc == kept.hlc && shown.map(RowMove.waits) == true)

        // Once moved, an edit without the mark leaves the page as it is.
        let read = try db.writer.read { try RowMove.rows($0, section: "s") }
        let moved = try #require(RowMove.moved(section: kept, rows: read, from: Self.layout(20), to: Self.layout(44)))
        let done = try RowMove.save(moved, of: kept, read: read, in: db)
        _ = try receive(db, [page("s", hlc: HLC.encode(wall: HLC.wall(done.hlc)! + 5, counter: 0, device: "mac"))])
        #expect(try waits(db) == [])
    }
}
