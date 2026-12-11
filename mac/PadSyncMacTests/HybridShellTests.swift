import GRDB
import PadData
import PadModel
import XCTest
@testable import padSync

@MainActor
final class HybridShellTests: XCTestCase {
    private struct StubTransport: SyncTransport {
        func send(_ method: String, _ path: String, body: Data?) async throws -> (Data, Int) {
            (Data("{}".utf8), 200)
        }
    }

    func testHybridRoutingAndShellModeSelection() {
        XCTAssertEqual(MacRoute.from(path: "/"), .library)
        XCTAssertEqual(MacRoute.from(path: "/cards"), .cards(.review))
        XCTAssertEqual(MacRoute.from(path: "/cards?tab=approve"), .cards(.approve))
        XCTAssertEqual(MacRoute.from(path: "/notebook?id=nb1#section-s4"), .notebook(id: "nb1", sectionId: "s4"))
        XCTAssertEqual(MacRoute.from(path: "/sources?course=c1"), .sources(courseId: "c1"))
        XCTAssertEqual(MacRoute.from(path: "/settings"), .settings)
        XCTAssertEqual(MacRoute.from(path: "/doc"), .web(path: "/doc", title: "Developer Guide"))
        XCTAssertEqual(MacRoute.notebook(id: "nb1", sectionId: "s4").webPath, "/notebook?id=nb1#section-s4")
        XCTAssertEqual(MacRoute.sources(courseId: "c1").webPath, "/sources?course=c1")
        XCTAssertEqual(MacRoute.settings.webPath, "/settings")

        XCTAssertEqual(AppDelegate.initialShellMode(arguments: ["padSync"]), .native)
        XCTAssertEqual(AppDelegate.initialShellMode(arguments: ["padSync", "-webShell"]), .web)
        XCTAssertEqual(AppDelegate.initialShellMode(arguments: ["padSync", "-testControlPort", "47811"]), .web)
        XCTAssertEqual(AppDelegate.initialShellMode(arguments: ["padSync", "-testControlPort", "47811", "-nativeShell"]), .native)
    }

    func testNativeLibraryCRUDAndSearch() async throws {
        let db = try AppDatabase.inMemory()
        let sync = SyncEngine(db: db, transport: StubTransport())
        let lib = MacLibraryModel(database: db, sync: sync)

        let folderId = try lib.createFolder(name: "CS3230")
        let nbId = try lib.createNotebook(title: "Dynamic Programming", folderId: folderId)
        try lib.renameNotebook(id: nbId, title: "DP & Graphs")

        let snap = try await db.writer.read { try MacLibraryModel.read($0) }
        XCTAssertEqual(snap.folders.count, 1)
        XCTAssertEqual(snap.notebooks.count, 1)
        XCTAssertEqual(snap.notebooks.first?.title, "DP & Graphs")
        XCTAssertEqual(snap.notebooks.first?.folderId, folderId)
        XCTAssertEqual(snap.pages[nbId], 1)

        try lib.setDeleted(id: nbId, deleted: true)
        let afterDelete = try await db.writer.read { try MacLibraryModel.read($0) }
        XCTAssertEqual(afterDelete.notebooks.count, 0)
        XCTAssertEqual(afterDelete.deleted.count, 1)

        try lib.setDeleted(id: nbId, deleted: false)
        let afterRestore = try await db.writer.read { try MacLibraryModel.read($0) }
        XCTAssertEqual(afterRestore.notebooks.count, 1)
    }

    func testNativeCardsReviewFSRSAndApprovalQueue() throws {
        let db = try AppDatabase.inMemory()
        let sync = SyncEngine(db: db, transport: StubTransport())
        let cards = MacCardsModel(database: db, sync: sync)

        let approvedId = try cards.createCard(notebookId: "nb-1", front: "State Parseval's identity", back: "Energy in time equals frequency")
        let pending = Entity(
            id: "card-pending",
            kind: .card,
            notebookId: "nb-1",
            parentId: "",
            data: .object([
                "type": .string("basic"),
                "front": .string("Pending Q"),
                "back": .string("Pending A"),
                "status": .string("pending"),
                "createdAt": .int(1_700_000_000_000),
            ]),
            hlc: "",
            deleted: false,
            dirty: true
        )
        try db.save([pending])

        let snap = try db.writer.read { try MacCardsModel.read($0) }
        XCTAssertEqual(snap.reviewCards.count, 2)
        let queue = Cards.queue(snap.reviewCards, states: snap.schedules, now: MacCardsModel.clock(), newPerDay: 20).queue
        XCTAssertEqual(queue.count, 1)
        XCTAssertEqual(queue.first?.card.id, approvedId)

        // Answer & undo
        try cards.answer(try XCTUnwrap(queue.first), grade: .good)
        XCTAssertEqual(cards.reviewedInSession, 1)
        let savedStateCount = try db.writer.read { try Entity.filter(sql: "kind = 'cardstate' AND deleted = 0").fetchCount($0) }
        XCTAssertEqual(savedStateCount, 1)

        try cards.undoLastAnswer()
        XCTAssertEqual(cards.reviewedInSession, 0)

        // Approve pending card
        try cards.setStatus(cardId: "card-pending", status: "approved")
        let updatedPending = try db.writer.read { try Entity.fetchOne($0, key: "card-pending") }
        XCTAssertEqual(updatedPending?.data["status"]?.string, "approved")
    }

    func testNativeNotebookReadAndQuartzExport() async throws {
        let db = try AppDatabase.inMemory()
        let store = MacStore(database: db, transport: StubTransport())
        let lib = MacLibraryModel(database: db, sync: store.sync)
        let nbId = try lib.createNotebook(title: "Vector Calc")

        let rawSecId = try await db.writer.read {
            try Entity.fetchOne($0, sql: "SELECT * FROM entity WHERE notebookId = ? AND kind = 'section'", arguments: [nbId])?.id
        }
        let secId = try XCTUnwrap(rawSecId)
        let stroke = Entity(
            id: "st-1",
            kind: .stroke,
            notebookId: nbId,
            parentId: secId,
            data: .object([
                "tool": .string("pen"),
                "color": .string("#111827"),
                "size": .double(3.5),
                "pts": .array([.double(50), .double(50), .double(0.5), .double(0), .double(0), .double(0),
                               .double(250), .double(120), .double(0.7), .double(0), .double(0), .double(12)]),
            ]),
            hlc: "",
            deleted: false,
            dirty: true
        )
        try db.save([stroke])

        let (title, bundles) = try await db.writer.read { try MacNotebookModel.readNotebook($0, notebookId: nbId) }
        XCTAssertEqual(title, "Vector Calc")
        XCTAssertEqual(bundles.count, 1)
        XCTAssertEqual(bundles[0].strokes.count, 1)

        let model = MacNotebookModel(notebookId: nbId, store: store, artifactMaker: ArtifactMaker())
        // Wait briefly for ValueObservation to fire.
        for _ in 0..<20 where !model.loaded {
            try await Task.sleep(for: .milliseconds(15))
        }
        XCTAssertTrue(model.loaded)
        let pdfData = await model.buildVectorPDFData()
        let pdf = try XCTUnwrap(pdfData)
        XCTAssertTrue(pdf.starts(with: Data("%PDF-".utf8)))
    }

    func testMacStoreLiveInkAndRemoteViewFollow() throws {
        let db = try AppDatabase.inMemory()
        let store = MacStore(database: db, transport: StubTransport())

        store.socket.onInk([
            "t": "ink",
            "id": "live-1",
            "notebookId": "nb-1",
            "sectionId": "sec-1",
            "tool": "pen",
            "color": "#2563eb",
            "size": 3.0,
            "pts": [10, 20, 0.5, 0, 0, 0, 40, 50, 0.6, 0, 0, 8],
        ])
        XCTAssertEqual(store.liveStrokes.count, 1)
        XCTAssertEqual(store.liveStrokes["live-1"]?.sectionId, "sec-1")

        store.socket.onInk(["t": "ink", "id": "live-1", "done": true])
        XCTAssertEqual(store.liveStrokes.count, 0)

        // Desktop frames are ignored; iPad frames update latestRemoteView.
        store.socket.onView(["t": "view", "notebookId": "nb-1", "sectionId": "sec-2", "deviceKind": "desktop", "offsetY": 100])
        XCTAssertNil(store.latestRemoteView)

        store.socket.onView(["t": "view", "notebookId": "nb-1", "sectionId": "sec-2", "deviceKind": "ipad", "offsetY": 240, "at": 1234])
        XCTAssertEqual(store.latestRemoteView?.sectionId, "sec-2")
        XCTAssertEqual(store.latestRemoteView?.offsetY, 240)
    }
}
