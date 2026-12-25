import Foundation
import GRDB
import Testing
@testable import padSync

/// The iPad's Library beside your other devices: where the Mac left off (Library/HandoffModel.swift),
/// what an archived course hides, and a course's notebooks for its exam papers.
@MainActor
struct HandoffModelTests {
    private func row(_ id: String, _ kind: Entity.Kind, _ data: [String: JSONValue]) -> Entity { row(id, kind, id, data) }

    private func row(_ id: String, _ kind: Entity.Kind, _ notebookId: String, _ data: [String: JSONValue]) -> Entity {
        Entity(id: id, kind: kind, notebookId: notebookId, parentId: "", data: .object(data), hlc: "", deleted: false, dirty: true)
    }

    private func seed() throws -> AppDatabase {
        let db = try AppDatabase.inMemory()
        try db.save([
            row("course", .folder, ["name": "Algebra", "course": .object(["code": "MA201"])]),
            row("week1", .folder, ["name": "Week 1", "folderId": "course"]),
            row("nb1", .notebook, ["title": "Groups", "folderId": "week1", "createdAt": 1]),
            row("book", .notebook, ["title": "A book", "folderId": "course", "createdAt": 1, "reading": .object(["format": "epub"])]),
            row("s1", .section, "nb1", ["order": 1, "html": .object(["concept": "cosets"])]),
        ])
        return db
    }

    @Test func aCoursesNotebooksAreFoundAtAnyDepthWithoutItsBooks() async throws {
        let db = try seed()
        #expect(try await db.writer.read { try ExamWrites.courseNotebooks($0, courseId: "course") } == ["nb1"])
        #expect(try await db.writer.read { try ExamWrites.courseNotebooks($0, courseId: "week1") }.isEmpty, "a folder that isn't a course")
    }

    @Test func anArchivedCourseIsNotListedOrFound() async throws {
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
        #expect(try await db.writer.read { try ExamWrites.courseNotebooks($0, courseId: "course") }.isEmpty)

        try library.setArchived("sem", false)
        while !library.snapshot.archived.isEmpty { try await Task.sleep(for: .milliseconds(20)) }
        #expect(library.folders(in: "").map(\.id) == ["sem"])
        #expect(try await db.writer.read { try ExamWrites.courseNotebooks($0, courseId: "course") } == ["nb1"])
    }

    @Test func anotherDevicesPlaceIsOffered() async throws {
        let db = try seed()
        let now = Int64(Date.now.timeIntervalSince1970 * 1000)
        try db.save([row("presence-mac", .presence, "nb1", ["device": "mac", "deviceKind": "desktop", "sectionId": "s1", "offsetY": .int(200), "at": .int(now - 60_000)])])
        let handoff = HandoffModel(database: db)
        await handoff.refresh()
        #expect(handoff.remote?["notebookId"]?.string == "nb1")
        let library = LibraryModel(database: db, sync: SyncEngine(db: db))
        while !library.snapshot.loaded { try await Task.sleep(for: .milliseconds(20)) }
        let place = try #require(await handoff.resolve(library: library))
        #expect(place.notebookId == "nb1" && place.target?.sectionId == "s1" && place.target?.offsetY == 200)
    }

    @Test func aClassicNovelIsImportedOnceFromTheApp() async throws {
        let db = try AppDatabase.inMemory()
        #expect(ClassicBook.all.count == 8 && ClassicBook.all.allSatisfy { $0.cover != nil })
        let classic = try #require(ClassicBook.all.min { size($0) < size($1) })
        let made = await Importer(database: db, sync: SyncEngine(db: db)).run([try #require(classic.file)], folder: nil, asBook: true)
        #expect(made.count == 1 && FileManager.default.fileExists(atPath: classic.file!.path))
        let library = LibraryModel(database: db, sync: SyncEngine(db: db))
        while !library.snapshot.loaded { try await Task.sleep(for: .milliseconds(20)) }
        #expect(library.books.map(\.title) == [classic.title])
        #expect(!ClassicBook.toAdd(library.books).contains { $0.id == classic.id })
    }

    private func size(_ book: ClassicBook) -> Int { book.file.flatMap { try? $0.resourceValues(forKeys: [.fileSizeKey]).fileSize } ?? .max }
}
