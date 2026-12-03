import Foundation
import Testing
@testable import padSync

/// What the iPad reopens on launch: the notebook last open here, not the one edited last anywhere.
struct ResumeTests {
    private func notebook(_ id: String, deleted: Bool = false) -> Entity {
        Entity(id: id, kind: .notebook, notebookId: id, parentId: "", data: .object(["title": .string(id)]), hlc: "", deleted: deleted, dirty: false)
    }

    private func setLastOpen(_ db: AppDatabase, _ id: String) throws {
        try db.writer.write { try AppDatabase.setMeta($0, AppDatabase.lastOpenKey, .string(id)) }
    }

    @Test func reopensTheNotebookLastOpenHereEvenIfAnotherWasEditedSince() throws {
        let db = try AppDatabase.inMemory()
        try db.save([notebook("here")])
        try db.save([notebook("mac")]) // newer stamp: edited last, on another device
        try setLastOpen(db, "here")
        #expect(try db.writer.read { try AppDatabase.lastOpenNotebookId($0) } == "here")
        #expect(try db.writer.read { try AppDatabase.latestNotebookId($0) } == "mac")
    }

    @Test func nothingOpenedHereYetLeavesItToTheLatest() throws {
        let db = try AppDatabase.inMemory()
        try db.save([notebook("a")])
        #expect(try db.writer.read { try AppDatabase.lastOpenNotebookId($0) } == nil)
    }

    @Test func aDeletedOrMissingNotebookIsNotReopened() throws {
        let db = try AppDatabase.inMemory()
        try db.save([notebook("gone", deleted: true)])
        try setLastOpen(db, "gone")
        #expect(try db.writer.read { try AppDatabase.lastOpenNotebookId($0) } == nil)
        try setLastOpen(db, "never-synced")
        #expect(try db.writer.read { try AppDatabase.lastOpenNotebookId($0) } == nil)
    }
}
