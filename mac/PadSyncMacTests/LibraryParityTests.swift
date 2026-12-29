import CoreGraphics
import GRDB
import PadData
import PadModel
import XCTest
@testable import padSync

/// The native library's web-parity logic: moves, groups, deletes with Undo, courses, papers,
/// previews and the bookshelf's wording (src/components/Library.tsx, Bookshelf.tsx, paper.ts).
@MainActor
final class LibraryParityTests: XCTestCase {
    private struct StubTransport: SyncTransport {
        func send(_ method: String, _ path: String, body: Data?) async throws -> (Data, Int) {
            (Data("{}".utf8), 200)
        }
    }

    private func make() throws -> (AppDatabase, MacLibraryModel) {
        let db = try AppDatabase.inMemory()
        return (db, MacLibraryModel(database: db, sync: SyncEngine(db: db, transport: StubTransport())))
    }

    /// Waits for the library's observed snapshot to catch up with a write.
    private func settle(_ lib: MacLibraryModel, _ ok: @escaping (MacLibraryModel.Snapshot) -> Bool) async throws {
        for _ in 0..<200 {
            if ok(lib.snapshot) { return }
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTFail("snapshot never settled")
    }

    func testMoveGroupMoveUpAndUndo() async throws {
        let (_, lib) = try make()
        let a = try lib.createFolder(name: "A")
        let b = try lib.createFolder(name: "B", parentId: a)
        let nb = try lib.createNotebook(title: "Notes", folderId: a)
        try await settle(lib) { $0.folders.count == 2 && $0.notebooks.count == 1 }

        // A folder can't go inside itself or a folder within it.
        XCTAssertTrue(lib.movable(lib.items([a]), to: b).isEmpty)
        XCTAssertTrue(lib.movable(lib.items([nb]), to: a).isEmpty, "already there")

        let moved = try XCTUnwrap(lib.move([nb], to: b))
        try await settle(lib) { $0.notebooks.first?.folderId == b }
        XCTAssertEqual(lib.location(.notebook(lib.snapshot.notebooks[0])), "A › B")
        moved.undo()
        try await settle(lib) { $0.notebooks.first?.folderId == a }

        let up = try XCTUnwrap(lib.moveUp([nb]))
        XCTAssertEqual(up.target, "")
        try await settle(lib) { $0.notebooks.first?.folderId == nil }

        let grouped = try XCTUnwrap(lib.group([nb], name: "Week 5", under: ""))
        XCTAssertEqual(grouped.count, 1)
        try await settle(lib) { $0.notebooks.first?.folderId == grouped.folderId }
        grouped.undo()
        try await settle(lib) { $0.notebooks.first?.folderId == nil && $0.folders.count == 2 }
    }

    func testDeletingAFolderMovesItsContentsUpAndUndoPutsThemBack() async throws {
        let (_, lib) = try make()
        let outer = try lib.createFolder(name: "Outer")
        let inner = try lib.createFolder(name: "Inner", parentId: outer)
        let nb = try lib.createNotebook(title: "Kept", folderId: inner)
        try await settle(lib) { $0.folders.count == 2 && $0.notebooks.count == 1 }
        XCTAssertEqual(lib.inside(inner), 1)

        let undo = try XCTUnwrap(lib.delete([inner]))
        try await settle(lib) { $0.folders.count == 1 && $0.notebooks.first?.folderId == outer }
        XCTAssertEqual(lib.snapshot.deleted.map(\.id), [inner])

        undo()
        try await settle(lib) { $0.folders.count == 2 && $0.notebooks.first?.folderId == inner }
        XCTAssertEqual(lib.snapshot.notebooks.map(\.id), [nb])
    }

    /// Archiving a semester takes it, and everything inside, out of the library, search and ⌘K.
    func testArchivedFoldersLeaveTheLibrarySearchAndCommandPalette() async throws {
        let db = try AppDatabase.inMemory()
        let app = MacAppModel(store: MacStore(database: db, transport: StubTransport()), webController: WebController())
        let lib = app.library
        let year = try lib.createFolder(name: "Year 1")
        let old = try lib.createCourse(name: "Discrete Structures", code: "CS1231S", under: year)
        let live = try lib.createCourse(name: "Algorithms", code: "CS2040S", under: "")
        let proofs = try lib.createNotebook(title: "Lecture proofs", folderId: old)
        let graphs = try lib.createNotebook(title: "Lecture graphs", folderId: live)
        try await settle(lib) { $0.folders.count == 3 && $0.notebooks.count == 2 }
        func palette() -> Set<String> { Set(app.palette.rootItems().map(\.id)) }
        XCTAssertTrue(palette().isSuperset(of: ["f-\(year)", "f-\(old)", "f-\(live)", "n-\(proofs)", "n-\(graphs)"]))
        XCTAssertFalse(palette().contains("go-archive"))

        app.currentFolderId = old
        app.archive(lib.items([year]), true)
        XCTAssertEqual(app.receipt?.message, "Archived “Year 1”")
        XCTAssertEqual(app.currentFolderId, "", "an open folder that goes away gives way to the one above it")
        try await settle(lib) { $0.archivedIds == [year, old] }
        XCTAssertEqual(lib.snapshot.archived.map(\.id), [year])
        XCTAssertEqual(lib.folders(in: "").map(\.id), [live])
        XCTAssertEqual(lib.snapshot.courses.map(\.id), [live])
        XCTAssertEqual(lib.continueNotebooks().map(\.id), [graphs])
        XCTAssertTrue(palette().isDisjoint(with: ["f-\(year)", "f-\(old)", "n-\(proofs)"]))
        XCTAssertTrue(palette().isSuperset(of: ["f-\(live)", "n-\(graphs)", "go-archive"]))

        // Still whole inside.
        XCTAssertEqual(lib.folders(in: year).map(\.id), [old])
        XCTAssertEqual(lib.notebooks(in: old).map(\.id), [proofs])

        app.answer(try XCTUnwrap(app.receipt))
        try await settle(lib) { $0.archivedIds.isEmpty }
        XCTAssertTrue(palette().isSuperset(of: ["f-\(year)", "f-\(old)", "n-\(proofs)"]))
        XCTAssertNil(try lib.fetchEntity(year)?.data["archivedAt"])
    }

    func testNewCourseAndPaperNotebook() async throws {
        let (db, lib) = try make()
        let course = try lib.createCourse(name: "CS2040S Data Structures", code: "CS2040S", under: "")
        let paper = MacPaper.Choice(template: "college", color: "ivory", weight: "faint", size: "a4-portrait")
        let nb = try lib.createNotebook(title: "Lecture 1", paper: paper, pages: 3, folderId: course)
        try await settle(lib) { $0.courses.count == 1 && $0.pages[nb] == 3 }
        XCTAssertEqual(lib.snapshot.courses.first?.courseCode, "CS2040S")

        let sections = try await db.writer.read { db in try AppDatabase.liveSections(db, notebookId: nb) }
        XCTAssertEqual(sections.count, 3)
        let first = sections[0].data
        XCTAssertEqual(first["template"]?.string, "college")
        XCTAssertEqual(first["paperColor"]?.string, "ivory")
        XCTAssertEqual(first["lineWeight"]?.string, "faint")
        XCTAssertEqual(first["minHeight"]?.int, Int64((1376.0 * 297 / 210).rounded()))
        XCTAssertEqual(lib.lastPaper(), paper)
        XCTAssertTrue(lib.snapshot.blankNotebooks.contains(nb))
        var withContent = sections[0]
        withContent.data["title"] = .string("Lecture notes")
        try db.save([withContent])
        try await settle(lib) { !$0.blankNotebooks.contains(nb) }

        // White paper and normal lines are left out, as on the web.
        let plain = MacPaper.Choice().sectionFields
        XCTAssertNil(plain["paperColor"])
        XCTAssertNil(plain["lineWeight"])
        XCTAssertEqual(plain["minHeight"]?.int, 1032)
    }

    func testPreviewUsesOrderedSectionsAndRetainsThemForRecovery() async throws {
        let (db, lib) = try make()
        let id = try lib.createNotebook(title: "Pages", paper: MacPaper.Choice(), pages: 3, folderId: "")
        try await settle(lib) { $0.pages[id] == 3 }
        let ids = try await db.writer.read { db in try AppDatabase.liveSections(db, notebookId: id).map(\.id) }
        let second = try await db.writer.read { db in try MacThumbnails.page(db, notebookId: id, index: 1) }
        XCTAssertEqual(second?.id, ids[1])
        XCTAssertEqual(second?.index, 1)
        let pastEnd = try await db.writer.read { db in try MacThumbnails.page(db, notebookId: id, index: 3) }
        XCTAssertNil(pastEnd)
        let undo = try XCTUnwrap(lib.delete([id]))
        try await settle(lib) { $0.deleted.contains { $0.id == id } }
        XCTAssertEqual(lib.snapshot.pages[id], 3)
        let last = try await db.writer.read { db in try MacThumbnails.page(db, notebookId: id, index: 2) }
        XCTAssertEqual(last?.id, ids[2])
        undo()
        try await settle(lib) { $0.notebookMap[id] != nil }
        XCTAssertEqual(lib.snapshot.pages[id], 3)
    }

    func testCourseCodeSuggestionAndCheck() {
        XCTAssertEqual(NewCourseDialog.suggestCode("CS1231S Discrete Structures"), "CS1231S")
        XCTAssertEqual(NewCourseDialog.suggestCode("  !!!  "), "COURSE")
        XCTAssertTrue(NewCourseDialog.codeOK("MA1521"))
        XCTAssertTrue(NewCourseDialog.codeOK("GEA 1000.x"))
        XCTAssertFalse(NewCourseDialog.codeOK("../etc"))
        XCTAssertFalse(NewCourseDialog.codeOK(""))
    }

    func testContinueRanksOpenedAndEdited() async throws {
        let (_, lib) = try make()
        let old = try lib.createNotebook(title: "Old", folderId: nil)
        let newer = try lib.createNotebook(title: "New", folderId: nil)
        try await settle(lib) { $0.notebooks.count == 2 }
        lib.markOpened(old, at: Int64(Date.now.timeIntervalSince1970 * 1000) + 60_000)
        XCTAssertEqual(lib.continueNotebooks(limit: 1).first?.id, old)
        XCTAssertEqual(lib.continueNotebooks(limit: 1, excluding: [old]).map(\.id), [newer])
        XCTAssertTrue(lib.continueNotebooks(excluding: [old, newer]).isEmpty)
        MacAppModel.places.removeObject(forKey: MacLibraryModel.openedKey)
    }

    /// Two notebooks called "Logic" in Continue looked the same: each says its course, or else its folder.
    func testNotebooksThatShareANameSayWhereTheyAre() async throws {
        let (_, lib) = try make()
        let course = try lib.createCourse(name: "Discrete Structures", code: "CS1231S", under: "")
        let week = try lib.createFolder(name: "Week 1", parentId: course)
        let admin = try lib.createFolder(name: "Admin")
        for (title, folder) in [("Logic", week), ("Logic", admin), ("Logic", nil), ("Graphs", course)] {
            _ = try lib.createNotebook(title: title, folderId: folder)
        }
        try await settle(lib) { $0.notebooks.count == 4 && $0.folders.count == 3 }
        let shown = lib.snapshot.notebooks
        XCTAssertEqual(Set(shown.map { "\(lib.twinPlace(of: $0, among: shown) ?? "-") \($0.title)" }),
                       ["CS1231S Logic", "Admin Logic", "Library Logic", "- Graphs"])
        XCTAssertNil(lib.twinPlace(of: shown[0], among: [shown[0]]), "alone, it needs nothing added")
    }

    func testPaperPatternsAndPreviewDrawing() throws {
        XCTAssertEqual(MacPaper.patternLabels.count, MacPaper.templates.count)
        for id in MacPaper.templates where id != "plain" {
            XCTAssertNotNil(MacPaper.pattern(id).tile, id)
        }
        // The Mac's old "ruled" draws as the web's "lines".
        XCTAssertNotNil(MacPaper.pattern("ruled").tile)

        let empty = Entity(id: "s", kind: .section, notebookId: "n", parentId: "", data: .object(["order": .int(1), "template": .string("dots"), "minHeight": .int(1032), "blocks": .array([])]), hlc: "", deleted: false, dirty: false)
        let page = MacNotebookModel.makeBundle(empty, index: 0, strokes: [], texts: [], images: [])
        let card = try XCTUnwrap(MacThumbnails.draw(page, kind: .card, pdf: nil, printed: nil))
        XCTAssertEqual(card.width, 640)
        XCTAssertEqual(card.height, 480)
        let cover = try XCTUnwrap(MacThumbnails.draw(page, kind: .cover, pdf: nil, printed: nil))
        XCTAssertEqual(cover.height, 630)
        let preview = try XCTUnwrap(MacThumbnails.draw(page, kind: .card, pdf: nil, printed: nil, fullPage: true))
        XCTAssertEqual(preview.width, 1400)
        XCTAssertEqual(Double(preview.height), 1400 * page.height / page.width, accuracy: 1)
    }

    func testBookPlaces() {
        XCTAssertEqual(MacBookshelfView.placeOf(.object(["chapter": .string("Chapter 2")]), index: 4), "Chapter 2")
        XCTAssertEqual(MacBookshelfView.placeOf(.object(["chapter": .string("Chapter 2"), "part": .int(1)]), index: 4), "Chapter 2 (part 2)")
        XCTAssertEqual(MacBookshelfView.placeOf(.object(["pdf": .object(["page": .int(7)])]), index: 6), "PDF page 7")
        XCTAssertEqual(MacBookshelfView.placeOf(.object([:]), index: 2), "section 3")
    }
}
