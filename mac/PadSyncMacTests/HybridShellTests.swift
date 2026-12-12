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

    func testContextFollowsIPadUntilPaused() async throws {
        let db = try AppDatabase.inMemory()
        let store = MacStore(database: db, transport: StubTransport())
        try db.save(["a", "b"].map { id in
            Entity(id: id, kind: .section, notebookId: "book", parentId: "", data: .object([:]),
                   hlc: "", deleted: false, dirty: true)
        })
        let model = MacNotebookModel(notebookId: "book", store: store, artifactMaker: ArtifactMaker())
        for _ in 0..<50 where !model.loaded { try await Task.sleep(for: .milliseconds(20)) }
        model.activeSectionId = "a"
        store.socket.onView(["notebookId": "book", "sectionId": "b", "deviceKind": "ipad"])
        let context = await model.buildChatContext(scope: .activePage)
        XCTAssertEqual(context.sectionIds, ["b"])
        XCTAssertEqual(context.files.last?["path"]?.string, "pages/page-2.png")
        model.followIPad = false
        XCTAssertEqual(model.contextSections(.activePage).first?.id, "a")
        XCTAssertTrue(model.contextSections(.none).isEmpty)
        XCTAssertEqual(model.contextSections(.wholeNotebook).count, 2)
    }

    func testNativeDialogueAcrossLocalWorker() async throws {
        guard Server.testBase?.host == "localhost", Server.testSession != nil else {
            throw XCTSkip("Requires a signed-in local two-device Worker")
        }
        let mac = MacStore(database: try .inMemory())
        let peer = MacStore(database: try .inMemory())
        let id = UUID().uuidString
        let notebook = MacNotebookModel(notebookId: id, store: mac, artifactMaker: ArtifactMaker())
        let remote = MacNotebookModel(notebookId: id, store: peer, artifactMaker: ArtifactMaker())
        // Simulate a denied request. A test should never open the user's microphone.
        notebook.chat.dialogue.microphoneAccess = { false }
        let listening = Task { await notebook.observeDialogue() }
        mac.start()
        peer.start()
        defer { listening.cancel(); mac.stop(); peer.stop() }
        for _ in 0..<100 where !mac.socket.isLive || !peer.socket.isLive {
            try await Task.sleep(for: .milliseconds(100))
        }
        XCTAssertTrue(mac.socket.isLive && peer.socket.isLive)
        notebook.publishFocus()
        remote.setDialogue(true)
        XCTAssertTrue(peer.socket.sendFrame(["t": "view", "device": peer.database.device, "deviceKind": "ipad",
            "notebookId": id, "sectionId": "page", "offsetY": 40, "at": Int64(Date.now.timeIntervalSince1970 * 1000),
            "view": ["x0": 0, "x1": 900, "slices": [["sectionId": "page", "y0": 40, "y1": 500, "h": 1100]]]]))
        for _ in 0..<100 where notebook.chat.dialogue.lastError == nil || notebook.remoteFollowTarget == nil {
            try await Task.sleep(for: .milliseconds(100))
        }
        XCTAssertEqual(notebook.remoteFollowTarget?.screen["page"], CGRect(x: 0, y: 40, width: 900, height: 460))
        XCTAssertNotNil(notebook.chat.dialogue.lastError)
        XCTAssertFalse(notebook.chat.dialogue.active)
        notebook.setDialogue(false)
        notebook.publishStatus()
        let device = mac.database.device
        for _ in 0..<100 {
            let received = try await peer.database.writer.read { db in
                try Entity.fetchOne(db, key: "dialogue-on-\(id)")?.data["on"]?.bool == false
                    && Entity.fetchOne(db, key: "chatfocus-\(device)")?.notebookId == id
                    && Entity.fetchOne(db, key: "dialogue-status-\(device)")?.data["phase"]?.string == "off"
            }
            if received { return }
            try await Task.sleep(for: .milliseconds(100))
        }
        XCTFail("Peer did not receive Mac focus and dialogue status")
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
        store.socket.onView(["notebookId": "nb-1", "sectionId": "sec-2", "deviceKind": "ipad", "at": 1240,
                             "view": ["x0": 75, "x1": 800, "slices": [
                                ["sectionId": "sec-2", "y0": 240, "y1": 1100],
                                ["sectionId": "sec-3", "y0": 0, "y1": 120]]]])
        XCTAssertEqual(store.latestRemoteView?.screen["sec-2"], CGRect(x: 75, y: 240, width: 725, height: 860))
        XCTAssertEqual(store.latestRemoteView?.screen["sec-3"], CGRect(x: 75, y: 0, width: 725, height: 120))
        store.socket.onView(["notebookId": "nb-1", "sectionId": "older", "deviceKind": "ipad", "at": 1230])
        XCTAssertEqual(store.latestRemoteView?.sectionId, "sec-2")
    }
}
