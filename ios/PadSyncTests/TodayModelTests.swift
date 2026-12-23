import Foundation
import GRDB
import Testing
@testable import padSync

/// Today on the iPad (Today/TodayModel.swift): the plan is worked out from the store as
/// daily-session.ts gathers it (course notebooks at any depth, books aside, concept pages), kept
/// for the day, and an activity's place opens on this iPad when it can.
@MainActor
struct TodayModelTests {
    private func row(_ id: String, _ kind: Entity.Kind, _ data: [String: JSONValue]) -> Entity { row(id, kind, id, data) }

    private func row(_ id: String, _ kind: Entity.Kind, _ notebookId: String, _ data: [String: JSONValue]) -> Entity {
        Entity(id: id, kind: kind, notebookId: notebookId, parentId: "", data: .object(data), hlc: "", deleted: false, dirty: true)
    }

    private func seed() throws -> AppDatabase {
        let db = try AppDatabase.inMemory()
        let now = Int64(Date.now.timeIntervalSince1970 * 1000)
        try db.save([
            row("course", .folder, ["name": "Algebra", "course": .object(["code": "MA201"])]),
            row("week1", .folder, ["name": "Week 1", "folderId": "course"]),
            row("nb1", .notebook, ["title": "Groups", "folderId": "week1", "createdAt": 1]),
            row("book", .notebook, ["title": "A book", "folderId": "course", "createdAt": 1, "reading": .object(["format": "epub"])]),
            row("s1", .section, "nb1", ["order": 1, "html": .object(["concept": "cosets"])]),
            row("st", .study, "course", ["concept": "cosets", "gaps": .array([.object(["id": "g", "text": "x", "at": .int(now)])]), "questions": .array([]), "conversations": .array([]), "recorded": .array([])]),
            row("k1", .card, "nb1", ["type": "basic", "front": "Q", "back": "A", "createdAt": 1]),
            row("kb", .card, "book", ["type": "basic", "front": "Q", "back": "A", "createdAt": 1]),
        ])
        return db
    }

    @Test func thePlanComesFromTheCourseAndItsNotebooks() async throws {
        let db = try seed()
        let input = try await db.writer.read { try TodayModel.inputs($0) }
        #expect(input.notebooks["course"] == ["nb1"], "the book is on the shelf, not a course notebook")
        let today = TodayModel(database: db, sync: SyncEngine(db: db))
        await today.refresh(newPerDay: 20)
        let kinds = today.activities.map(\.kind)
        #expect(kinds == ["cards", "recite-gap"])
        let gap = try #require(today.activities.last)
        #expect(gap.notebookId == "nb1" && gap.sectionId == "s1" && gap.reason == "1 open gap")
        #expect(today.activities.first?.reason == "0 due, 1 new", "the book's card isn't the course's")
    }

    @Test func anArchivedCourseIsNotSuggestedListedOrFound() async throws {
        let db = try seed()
        try db.save([row("sem", .folder, ["name": "Semester 1"]), row("course", .folder, ["name": "Algebra", "folderId": "sem", "course": .object(["code": "MA201"])])])
        let library = LibraryModel(database: db, sync: SyncEngine(db: db))
        while !library.snapshot.loaded { try await Task.sleep(for: .milliseconds(20)) }
        #expect(library.folders(in: "").map(\.id) == ["sem"] && library.recent().map(\.id) == ["nb1"])

        try library.setArchived("sem", true)
        while library.snapshot.archived.isEmpty { try await Task.sleep(for: .milliseconds(20)) }
        #expect(library.snapshot.archived.map(\.id) == ["sem"] && library.snapshot.archivedIds == ["sem", "course", "week1"])
        #expect(library.folders(in: "").isEmpty && library.recent().isEmpty && library.notebooks(in: "", query: "groups").isEmpty)
        #expect(library.folders(in: "sem").map(\.id) == ["course"] && library.notebooks(in: "course", query: "groups").map(\.id) == ["nb1"])
        #expect(library.books.map(\.id) == ["book"], "a book is on the shelf, not in the folder")
        #expect(try await db.writer.read { try TodayModel.inputs($0) }.courses.isEmpty)

        try library.setArchived("sem", false)
        while !library.snapshot.archived.isEmpty { try await Task.sleep(for: .milliseconds(20)) }
        #expect(library.folders(in: "").map(\.id) == ["sem"])
        #expect(try await db.writer.read { try TodayModel.inputs($0) }.courses.map(\.id) == ["course"])
    }

    @Test func doneIsKeptForTheDayAndLogged() async throws {
        let db = try seed()
        let today = TodayModel(database: db, sync: SyncEngine(db: db))
        await today.refresh(newPerDay: 20)
        let first = try #require(today.activities.first)
        today.mark(first, "done")
        let again = TodayModel(database: db, sync: SyncEngine(db: db))
        await again.refresh(newPerDay: 20)
        #expect(again.activities.first?.status == "done")
        let events = try await db.writer.read { try PadEvent.fetchAll($0) }
        #expect(events.contains { $0.type == "daily_activity_completed" && $0.data["id"]?.string == first.id })
    }

    @Test func anotherDevicesPlaceIsOffered() async throws {
        let db = try seed()
        let now = Int64(Date.now.timeIntervalSince1970 * 1000)
        try db.save([row("presence-mac", .presence, "nb1", ["device": "mac", "deviceKind": "desktop", "sectionId": "s1", "offsetY": .int(200), "at": .int(now - 60_000)])])
        let today = TodayModel(database: db, sync: SyncEngine(db: db))
        await today.refresh(newPerDay: 20)
        #expect(today.remote?["notebookId"]?.string == "nb1")
        let library = LibraryModel(database: db, sync: SyncEngine(db: db))
        while !library.snapshot.loaded { try await Task.sleep(for: .milliseconds(20)) }
        let r = try #require(await today.resolveRemote(library: library))
        #expect(r.notebookId == "nb1" && r.target?.sectionId == "s1" && r.target?.offsetY == 200 && r.notice == nil)
    }
}
