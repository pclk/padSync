import Foundation
import GRDB
import Testing
import PadModel
@testable import PadData

/// Page history on the iPad (FT-014), as tests/notebook-history.test.ts on the Mac: versions kept
/// when rows are rewritten (bounded), and a selective restore that brings back exactly the chosen
/// rows — same id, data as then, live, a new stamp — leaving later, unrelated edits alone.
@MainActor
struct HistoryRestoreTests {
    private func store() throws -> AppDatabase { try AppDatabase(DatabaseQueue()) }

    private func stroke(_ id: String, _ x: Double) -> Entity {
        Entity(id: id, kind: .stroke, notebookId: "nb", parentId: "s1",
               data: .object(["tool": .string("pen"), "color": .string("#111"), "size": .int(2), "t0": .int(0), "input": .string("pen"),
                              "pts": .array([x, 10, 0.5, 1, 1, 0, x + 50, 60, 0.5, 1, 1, 8].map { .double($0) })]),
               hlc: "", deleted: false, dirty: true)
    }

    private func note(_ text: String) -> Entity {
        Entity(id: "c", kind: .textbox, notebookId: "nb", parentId: "s1",
               data: .object(["x": .int(100), "y": .int(200), "w": .int(300), "text": .string(text), "fontSize": .int(18), "color": .string("#111")]),
               hlc: "", deleted: false, dirty: true)
    }

    private func page() -> Entity {
        Entity(id: "s1", kind: .section, notebookId: "nb", parentId: "",
               data: .object(["order": .int(0), "blocks": .array([]), "template": .string("plain"), "createdAt": .int(0), "title": .string("Q1")]),
               hlc: "", deleted: false, dirty: true)
    }

    private func withText(_ data: JSONValue, _ text: String) -> JSONValue {
        guard case .object(var o) = data else { return data }
        o["text"] = .string(text)
        return .object(o)
    }

    private func row(_ db: AppDatabase, _ id: String) throws -> Entity? {
        try db.writer.read { try Entity.fetchOne($0, key: id) }
    }

    @Test func restoresAnErasedStrokeLeavingLaterEditsAlone() throws {
        let db = try store()
        try db.save([page(), stroke("a", 100), note("first")])
        let aBefore = try #require(try row(db, "a"))
        let start = aBefore.hlc
        // Erase A, then later add B and edit C.
        var erased = aBefore; erased.deleted = true
        Thread.sleep(forTimeInterval: 0.01)
        try db.save([erased])
        Thread.sleep(forTimeInterval: 0.01)
        try db.save([stroke("b", 400)])
        var c = try #require(try row(db, "c")); c.data = withText(c.data, "edited later")
        try db.save([c])
        let bBefore = try row(db, "b"), cBefore = try row(db, "c")

        let history = PageHistory(sectionId: "s1", versions: try db.localHistory(notebookId: "nb", sectionId: "s1"))
        // The last moment before A was erased (one save stamps each row in turn, so the page, A and
        // the note can be a millisecond apart).
        let erasedAt = try #require(history.versions.first { $0.id == "a" && $0.deleted }).wall
        let at = try #require(history.moments.last { $0 < erasedAt })
        #expect(Double(start.prefix(13))! <= at)
        let items = history.restorable(at: at)
        #expect(items.map(\.id).sorted() == ["a", "c"], "\(items.map { "\($0.id) \($0.change) \($0.version.hlc)" }) at \(at) versions \(history.versions.map { "\($0.id)@\($0.hlc) d=\($0.deleted)" })")
        #expect(items.first { $0.id == "a" }?.change == .deleted)
        #expect(history.live(at: at).filter { $0.kind == .stroke }.map(\.id) == ["a"])

        let (restored, before) = try db.restore([try #require(items.first { $0.id == "a" }).version])
        let a = try #require(try row(db, "a"))
        #expect(restored.map(\.id) == ["a"])
        #expect(a.deleted == false)
        #expect(a.data == aBefore.data)
        #expect(a.hlc > before[0].hlc)
        #expect(a.dirty)
        #expect(try row(db, "b") == bBefore)
        #expect(try row(db, "c") == cBefore)

        // Undo: erased again, nothing else touched.
        try db.unrestore(before: before, restoredIds: ["a"])
        #expect(try row(db, "a")?.deleted == true)
        #expect(try row(db, "b") == bBefore)
    }

    @Test func restoresARowOnlyTheRoomHad() throws {
        let db = try store()
        try db.save([page()])
        let old = HistoryVersion(id: "z", kind: .stroke, notebookId: "nb", parentId: "s1", data: stroke("z", 5).data, hlc: "9999999990000-0000-other", deleted: false)
        var gone = old; gone.hlc = "9999999991000-0000-other"; gone.deleted = true
        let history = PageHistory(sectionId: "s1", versions: try db.localHistory(notebookId: "nb", sectionId: "s1") + [old, gone])
        let items = history.restorable(at: old.wall)
        #expect(items.first?.version.hlc == gone.hlc)
        #expect(items.map(\.id) == ["z"])
        try db.restore([items[0].version])
        let z = try #require(try row(db, "z"))
        #expect(z.deleted == false)
        // Its new stamp passes the room's, or the room would ignore it.
        #expect(z.hlc > gone.hlc)
    }

    @Test func keepsBoundedVersions() throws {
        let db = try store()
        try db.save([note("v0")])
        // A burst: one earlier version kept.
        for i in 1...10 {
            var c = try #require(try row(db, "c")); c.data = withText(c.data, "v\(i)")
            try db.save([c])
        }
        let count = { try db.writer.read { try Int.fetchOne($0, sql: "SELECT COUNT(*) FROM revision") ?? 0 } }
        #expect(try count() == 1)
        // Far apart: each kept, up to the cap.
        try db.writer.write { try $0.execute(sql: "UPDATE revision SET savedAt = savedAt - 1000000") }
        for i in 0..<(AppDatabase.maxRevisionsPerEntity + 5) {
            var c = try #require(try row(db, "c")); c.data = withText(c.data, "w\(i)")
            try db.save([c])
            try db.writer.write { try $0.execute(sql: "UPDATE revision SET savedAt = savedAt - 10000") }
        }
        #expect(try count() == AppDatabase.maxRevisionsPerEntity)
        // New ink keeps nothing.
        try db.save([stroke("n", 1)])
        #expect(try count() == AppDatabase.maxRevisionsPerEntity)
        try db.pruneRevisions(now: Date().timeIntervalSince1970 * 1000 + AppDatabase.revisionRetentionMs + 86_400_000)
        #expect(try count() == 0)
    }

    @Test func restoresADeletedPageWithoutRevivingInkErasedBefore() throws {
        let db = try store()
        try db.save([page(), stroke("a", 1), stroke("e", 2)])
        var e = try #require(try row(db, "e")); e.deleted = true
        try db.save([e])
        var s = try #require(try row(db, "s1")); s.deleted = true
        try db.save([s])
        #expect(try db.deletedSections(notebookId: "nb").map(\.id) == ["s1"])
        var v = HistoryVersion(try #require(try row(db, "s1"))); v.deleted = false
        try db.restore([v])
        #expect(try row(db, "s1")?.deleted == false)
        #expect(try row(db, "e")?.deleted == true)
        #expect(try row(db, "a")?.deleted == false)
    }

    /// Writing on what a drop-down opened (its `fold` row is the parent) is in the page's history, and no other page's.
    @Test func listsWritingOnWhatALineOpened() throws {
        let db = try store(), key = "0123abcd-0"
        var on = stroke("on", 100), other = stroke("other", 100), erased = stroke("gone", 100)
        on.parentId = FoldRow.id(section: "s1", key: key)
        erased.parentId = on.parentId
        other.parentId = FoldRow.id(section: "s1-2", key: key)
        let saved = try db.save([page(), stroke("a", 100), on, other, erased])
        Thread.sleep(forTimeInterval: 0.01)
        var gone = try #require(saved.first { $0.id == "gone" })
        gone.deleted = true
        try db.save([gone])
        let history = PageHistory(sectionId: "s1", versions: try db.localHistory(notebookId: "nb", sectionId: "s1"))
        #expect(Set(history.current.keys) == ["s1", "a", "on", "gone"])
        #expect(history.restorable(at: history.moments[0]).map(\.id) == ["gone"])
        // Without the page's layout only what's on the page itself can be placed.
        #expect(Set(history.shown(at: history.moments[0], opening: nil).map(\.id)) == ["s1", "a"])
    }
}
