import Foundation
import Testing
@testable import padSync

/// PS-111, PS-112, PS-060, PS-061: which notebook an editor writes to, where Library goes, deleted
/// notebooks, and orphaned pages.
@MainActor
struct NotebookIdentityTests {
    private func row(_ id: String, _ kind: Entity.Kind, notebook: String, data: [String: JSONValue] = [:], deleted: Bool = false) -> Entity {
        Entity(id: id, kind: kind, notebookId: notebook, parentId: "", data: .object(data), hlc: "1000000000001-0000-mac", deleted: deleted, dirty: false)
    }

    @Test func eachEditorIsBoundToItsOwnNotebook() throws {
        let db = try AppDatabase.inMemory()
        let sync = SyncEngine(db: db)
        let alpha = EditorBox(notebookId: "alpha", database: db, sync: sync)
        let beta = EditorBox(notebookId: "beta", database: db, sync: sync)
        #expect(alpha.controller.context.notebookId == "alpha")
        #expect(beta.controller.context.notebookId == "beta")
        #expect(alpha.controller !== beta.controller)
        alpha.controller.stop()
        beta.controller.stop()
    }

    @Test func libraryLoadsTheRootOnlyWhenTheWebViewIsElsewhere() {
        let library = WebRoute(path: "/", reloadIfCurrent: false)
        #expect(library.needsLoad(from: Server.url("/cards?notebook=abc")))
        #expect(library.needsLoad(from: Server.url("/settings")))
        #expect(library.needsLoad(from: Server.url("/?q=old")))
        #expect(!library.needsLoad(from: Server.url("/")))
        #expect(library.needsLoad(from: nil))
        // An explicit route (Cards from a notebook, a reminder) always loads, even on the same page.
        #expect(WebRoute(path: "/cards").needsLoad(from: Server.url("/cards")))
    }

    @Test func summaryTellsMissingFromDeleted() throws {
        let db = try AppDatabase.inMemory()
        _ = try db.applySync(sent: .init(since: 0, entities: [], events: []), changes: [
            row("live", .notebook, notebook: "live"),
            row("gone", .notebook, notebook: "gone", deleted: true),
            row("gone-s1", .section, notebook: "gone", data: ["order": .double(1)]),
        ], cursor: 1)
        let missing = try db.writer.read { try AppDatabase.notebookSummary($0, id: "never-synced") }
        #expect(missing.notebook == nil && !missing.deleted)
        let live = try db.writer.read { try AppDatabase.notebookSummary($0, id: "live") }
        #expect(live.notebook != nil && !live.deleted)
        let gone = try db.writer.read { try AppDatabase.notebookSummary($0, id: "gone") }
        #expect(gone.notebook == nil && gone.deleted)
    }

    @Test func orphanedSectionsLeaveTheEditorAndComeBackInOrder() throws {
        let db = try AppDatabase.inMemory()
        let mark: JSONValue = .object(["sourceId": .string("src"), "sourceName": .string("Week 1"), "at": .int(1)])
        _ = try db.applySync(sent: .init(since: 0, entities: [], events: []), changes: [
            row("n", .notebook, notebook: "n"),
            row("s1", .section, notebook: "n", data: ["order": .double(1)]),
            row("s2", .section, notebook: "n", data: ["order": .double(2), "orphaned": mark]),
            row("s3", .section, notebook: "n", data: ["order": .double(3)]),
        ], cursor: 1)
        #expect(try db.writer.read { try AppDatabase.liveSections($0, notebookId: "n") }.map(\.id) == ["s1", "s3"])
        #expect(try db.writer.read { try AppDatabase.notebookSummary($0, id: "n") }.sections.map(\.id) == ["s1", "s3"])
        // Restored: the mark cleared to null, or removed.
        for cleared in [["order": JSONValue.double(2), "orphaned": .null], ["order": .double(2)]] {
            _ = try db.applySync(sent: .init(since: 0, entities: [], events: []), changes: [
                Entity(id: "s2", kind: .section, notebookId: "n", parentId: "", data: .object(cleared), hlc: HLC.encode(wall: 2_000_000_000_000 + Int64(cleared.count), counter: 0, device: "mac"), deleted: false, dirty: false),
            ], cursor: 2)
            #expect(try db.writer.read { try AppDatabase.liveSections($0, notebookId: "n") }.map(\.id) == ["s1", "s2", "s3"])
        }
    }

    @Test func orphanMarksAreTruthyAsInJavaScript() {
        func orphaned(_ v: JSONValue?) -> Bool {
            var data: [String: JSONValue] = [:]
            if let v { data["orphaned"] = v }
            return row("s", .section, notebook: "n", data: data).isOrphaned
        }
        #expect(!orphaned(nil) && !orphaned(.null) && !orphaned(.bool(false)) && !orphaned(.int(0)) && !orphaned(.double(0)) && !orphaned(.string("")))
        #expect(orphaned(.bool(true)) && orphaned(.int(1_700_000_000_000)) && orphaned(.string("x")) && orphaned(.object([:])))
    }
}
