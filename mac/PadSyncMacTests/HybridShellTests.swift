import AppKit
import GRDB
import os
import PadData
import PDFKit
import PadModel
import SwiftUI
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
        XCTAssertEqual(MacRoute.from(path: "/doc"), .guide(""))
        XCTAssertEqual(MacRoute.notebook(id: "nb1", sectionId: "s4").webPath, "/notebook?id=nb1#section-s4")
        XCTAssertEqual(MacRoute.sources(courseId: "c1").webPath, "/sources?course=c1")
        XCTAssertEqual(MacRoute.settings.webPath, "/settings")

        XCTAssertEqual(AppDelegate.initialShellMode(arguments: ["padSync"]), .native)
        XCTAssertEqual(AppDelegate.initialShellMode(arguments: ["padSync", "-webShell"]), .web)
        XCTAssertEqual(AppDelegate.initialShellMode(arguments: ["padSync", "-testControlPort", "47811"]), .web)
        XCTAssertEqual(AppDelegate.initialShellMode(arguments: ["padSync", "-testControlPort", "47811", "-nativeShell"]), .native)
    }

    /// The sidebar has no Sources row: a course's row opens its Sources from its right-click menu. Every folder's renames, moves, archives or deletes it.
    func testSidebarCourseMenuOpensItsSources() async throws {
        let db = try AppDatabase.inMemory()
        func folder(_ id: String, _ data: [String: JSONValue]) -> Entity {
            Entity(id: id, kind: .folder, notebookId: "", parentId: "", data: .object(data), hlc: "", deleted: false, dirty: false)
        }
        try db.save([folder("course", ["name": .string("CS1231S Discrete"), "course": .object(["code": .string("CS1231S")])]),
                     folder("plain", ["name": .string("Admin")])])
        let app = MacAppModel(store: MacStore(database: db, transport: StubTransport()), webController: WebController())
        for _ in 0..<200 where app.library.snapshot.folders.count < 2 { try await Task.sleep(for: .milliseconds(10)) }

        let size = NSSize(width: 254, height: 700)
        let host = NSHostingView(rootView: MacSidebar(app: app, onSignIn: {}, onNewCourse: {}, onNewFolder: {}).frame(width: size.width, height: size.height))
        let window = NSWindow(contentRect: NSRect(origin: NSPoint(x: -10_000, y: -10_000), size: size), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderFrontRegardless()
        defer { window.close() }
        host.layoutSubtreeIfNeeded()
        try await Task.sleep(for: .milliseconds(200))

        // Right-click down the middle of the sidebar: only the folders' rows answer with a menu, courses first.
        var menus: [(y: CGFloat, menu: NSMenu)] = []
        for y in stride(from: CGFloat(4), to: size.height, by: 8) {
            let at = NSPoint(x: 120, y: y)
            let event = try XCTUnwrap(NSEvent.mouseEvent(with: .rightMouseDown, location: at, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                                         windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
            if let menu = host.menu(for: event), !menu.items.isEmpty { menus.append((y, menu)) }
        }
        XCTAssertFalse(menus.isEmpty)
        let titles = menus.map { $0.menu.items.map(\.title) }
        let every = ["Rename…", "Move to…", "Archive", "", "Delete"]
        XCTAssertEqual(Set(titles), [["Open Sources"] + every, every])
        XCTAssertLessThan((menus.last?.y ?? 0) - (menus.first?.y ?? 0), 82, "two rows")
        try XCTUnwrap(menus.first { $0.menu.items.count == every.count + 1 }).menu.performActionForItem(at: 0)
        XCTAssertEqual(app.route, .sources(courseId: "course"))
        XCTAssertEqual(app.sources.selectedCourseId, "course")
    }

    func testCourseDestinationsAndBackNavigation() throws {
        let app = MacAppModel(store: MacStore(database: try AppDatabase.inMemory(), transport: StubTransport()), webController: WebController())
        app.showCourse("logic", panel: "Overview")
        app.showCourse("logic", panel: "Pipeline")
        app.showCourse("logic", panel: "Activity")
        app.showCourse("logic", panel: "Study")
        app.goBack()
        XCTAssertEqual(app.sources.workspaceTab, "Activity")
        app.goBack()
        XCTAssertEqual(app.sources.workspaceTab, "Pipeline")
        app.goBack()
        XCTAssertEqual(app.route, .library)
        XCTAssertEqual(app.currentFolderId, "logic")
        app.goForward()
        XCTAssertEqual(app.route, .sources(courseId: "logic"))
        XCTAssertEqual(app.sources.workspaceTab, "Pipeline")
    }

    /// A course page without its course used to be a dead end ("Prepare your first course").
    func testMissingCourseOpensTheLibrary() async throws {
        let db = try AppDatabase.inMemory()
        var course = Entity(id: "logic", kind: .folder, notebookId: "", parentId: "",
                            data: .object(["name": .string("Logic"), "course": .object(["code": .string("CS1231S")])]),
                            hlc: "", deleted: false, dirty: false)
        try db.save([course])
        let app = MacAppModel(store: MacStore(database: db, transport: StubTransport()), webController: WebController())
        for _ in 0..<200 where app.library.snapshot.courses.isEmpty { try await Task.sleep(for: .milliseconds(10)) }

        // Launch: a last place that's gone is the Library, with nothing to go Back to.
        MacAppModel.places.set("/sources?course=gone", forKey: MacAppModel.lastRouteKey)
        app.restoreLastRoute()
        XCTAssertEqual(app.route, .library)
        XCTAssertFalse(app.canGoBack)
        MacAppModel.places.set("/sources?course=logic", forKey: MacAppModel.lastRouteKey)
        app.restoreLastRoute()
        XCTAssertEqual(app.route, .sources(courseId: "logic"))

        // A stale link returns Back to where it was opened.
        app.route = .chats
        app.navigate(to: "/sources?course=gone")
        XCTAssertEqual(app.route, .library)
        app.goBack()
        XCTAssertEqual(app.route, .chats)
        // Sources without a course named is the first one.
        app.openSources()
        XCTAssertEqual(app.route, .sources(courseId: nil))
        XCTAssertEqual(app.sources.selectedCourseId, "logic")

        // The open course is deleted on another device, which leaves none.
        app.openSources(courseId: "logic")
        course.deleted = true
        try db.save([course])
        for _ in 0..<200 where !app.library.snapshot.courses.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
        app.settleCourse()
        XCTAssertEqual(app.route, .library)
        app.openSources()
        XCTAssertEqual(app.route, .library)
    }

    /// The tests run as the installed app's bundle id; its next launch must not open where they stopped.
    func testTestsKeepTheirPlaceApartFromTheInstalledApp() throws {
        let installed = UserDefaults.standard.string(forKey: MacAppModel.lastRouteKey)
        let app = MacAppModel(store: MacStore(database: try AppDatabase.inMemory(), transport: StubTransport()), webController: WebController())
        app.showCourse("only-in-this-test", panel: "Pipeline")
        app.library.markOpened("only-in-this-test")
        XCTAssertEqual(MacAppModel.places.string(forKey: MacAppModel.lastRouteKey), "/sources?course=only-in-this-test")
        XCTAssertEqual(UserDefaults.standard.string(forKey: MacAppModel.lastRouteKey), installed)
        XCTAssertNil(UserDefaults.standard.dictionary(forKey: MacLibraryModel.openedKey)?["only-in-this-test"])
        MacAppModel.places.removeObject(forKey: MacLibraryModel.openedKey)
    }

    func testFittedScaleIncludesMarginsAndScroller() {
        for width: CGFloat in [320, 360, 530, 760, 940, 1280, 1512] {
            for page: CGFloat in [1376, 1600] {
                let scale = MacNotebookView.fittedScale(pane: width, page: page)
                XCTAssertLessThanOrEqual((page + 64) * scale + 18, width + 0.01)
                XCTAssertGreaterThanOrEqual(scale, 0.15)
            }
        }
    }

    func testMacRoutesPreserveDeckAndReturnThroughTemporaryTools() throws {
        let db = try AppDatabase.inMemory()
        let app = MacAppModel(store: MacStore(database: db, transport: StubTransport()), webController: WebController())
        let url = try XCTUnwrap(URL(string: "padsync://cards?tab=cards&notebook=math&card=two"))
        app.navigate(to: try XCTUnwrap(Links.path(from: url)))
        XCTAssertEqual(app.cardsTab, .browse)
        XCTAssertEqual(app.cards.deckNotebookId, "math")
        XCTAssertEqual(app.cards.selectedID, "two")
        XCTAssertEqual(MacRoute.from(path: "/cards?tab=browse"), app.route)
        app.cardsTab = .approve
        XCTAssertEqual(app.route, .cards(.approve))
        app.cardsTab = .browse
        app.setCardChat(true)
        XCTAssertEqual(app.route, .cards(.browse))
        XCTAssertEqual(app.webPath, "/cards?tab=cards&notebook=math&card=two&chat=1")
        XCTAssertFalse(app.webController.hasStarted)
        app.goBack()
        XCTAssertEqual(app.route, .cards(.browse))
        XCTAssertEqual(app.cards.selectedID, "two")
        app.route = .chats
        app.openNotebook("math", sectionId: "one")
        let book = app.notebookModel(for: "math")
        let original = book.jump
        app.navigate(to: "/notebook?id=math#section-four")
        XCTAssertEqual(book.contextFocus, "four")
        XCTAssertNotEqual(original, book.jump)
        app.route = .settings
        app.settingsSection = "writing"
        app.navigate(to: "/settings#lasso")
        XCTAssertEqual(app.tool?.title, "Lasso")
        XCTAssertEqual(app.route, .settings)
        app.tool = nil
        XCTAssertEqual(app.settingsSection, "writing")
        app.leaveSettings()
        XCTAssertEqual(app.route, .notebook(id: "math", sectionId: "four"))
        app.goBack()
        XCTAssertEqual(app.route, .chats)
        app.goForward()
        XCTAssertEqual(app.route, .notebook(id: "math", sectionId: "four"))
    }

    func testReplySeparatesCitationsAndEvidenceEvenWhenIncomplete() {
        let output = """
        See [cite:c1] and [cite:gone].
        ```padsync-citations
        {"c1":{"kind":"section","sectionId":"s1","notebookId":"nb","label":"Convergence"}}
        ```
        ```padsync-differences
        [{"claim":"Boundary","positions":[{"who":"lead","says":"Open"}],"decided":"Use the strict bound"}]
        ```
        """
        let reply = MacReply(output)
        XCTAssertEqual(reply.text, "See (Convergence) and (Source unavailable).")
        XCTAssertEqual(reply.sources.first?.anchor?["sectionId"]?.string, "s1")
        XCTAssertNil(reply.sources.last?.anchor)
        XCTAssertTrue(reply.evidence.joined().contains("strict bound"))
        XCTAssertEqual(MacReply("Page [cite:c1]\n```padsync-citations\n[{\"id\":\"c1\"").text, "Page (Source unavailable)")
        XCTAssertEqual(MacReply("```swift\nprint(1)\n```").text, "```swift\nprint(1)\n```")
    }

    func testStudyReferencesOpenAsSavedExcerpts() {
        let reply = MacReply("""
        See [cite:src1].
        ```padsync-citations
        {"src1":{"kind":"excerpt","label":"notes.md","quote":"A forest has n-c edges."}}
        ```
        """)
        let anchor = Citations.parseAnchor(reply.sources.first?.anchor)
        XCTAssertEqual(anchor?["kind"]?.string, "excerpt")
        XCTAssertEqual(anchor?["quote"]?.string, "A forest has n-c edges.")
    }

    func testDecisionsRejectStaleVersionsAndUndoRestoresDeletedRow() async throws {
        let db = try AppDatabase.inMemory()
        let cards = MacCardsModel(database: db, sync: SyncEngine(db: db, transport: StubTransport()))
        var original = Entity(id: "pending", kind: .card, notebookId: "math", parentId: "",
                              data: .object(["status": "pending", "type": "basic", "front": "Question", "back": "Answer",
                                             "source": .object(["quote": "The ratio"]), "warnings": .array(["Missing absolute value"])]),
                              hlc: "", deleted: false, dirty: true)
        var request = original
        request.id = "request"
        request.data["feedback"] = "Rewrite"
        var draft = original
        draft.id = "draft"
        draft.data["drafting"] = .object(["jobId": "job"])
        try db.save([original, request, draft])
        for _ in 0..<100 where cards.snapshot.reviewCards.count != 3 { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertEqual(cards.pendingCards.map(\.id), ["pending"])
        let card = try XCTUnwrap(cards.pendingCards.first)
        XCTAssertEqual(card.sourceQuote, "The ratio")
        XCTAssertTrue(card.issues.contains("Missing absolute value"))
        try cards.change(card) { $0.deleted = true }
        XCTAssertEqual(try cards.undoDecision(), "pending")
        let restored = try await db.writer.read { try Entity.fetchOne($0, key: "pending") }
        XCTAssertEqual(restored?.deleted, false)
        XCTAssertEqual(restored?.data, original.data)
        original.data["back"] = "Updated elsewhere"
        try db.save([original])
        XCTAssertThrowsError(try cards.decide(card, status: "approved"))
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

    /// The card being read stays when an earlier one comes due, and Undo shows the one it takes back.
    func testACardComingDueWaitsBehindTheOneOnScreen() async throws {
        let db = try AppDatabase.inMemory()
        try db.save((1...3).map { i in
            Entity(id: "c\(i)", kind: .card, notebookId: "nb", parentId: "",
                   data: .object(["type": "basic", "front": .string("Q\(i)"), "back": "A", "createdAt": .int(Int64(i))]), hlc: "", deleted: false, dirty: true)
        })
        let cards = MacCardsModel(database: db, sync: SyncEngine(db: db, transport: StubTransport()))
        var order: [String] { cards.queueResult.queue.map(\.stateId) }
        func until(_ want: [String], line: UInt = #line) async throws {
            for _ in 0..<500 where order != want { try await Task.sleep(for: .milliseconds(10)); cards.tick() }
            XCTAssertEqual(order, want, line: line)
        }
        try await until(["c1:0", "c2:0", "c3:0"])
        cards.hold("c1:0")
        try cards.answer(try XCTUnwrap(cards.queueResult.queue.first), grade: .again)
        try await until(["c2:0", "c3:0"])
        cards.hold("c2:0")
        try cards.answer(try XCTUnwrap(cards.queueResult.queue.first), grade: .good)
        try await until(["c3:0"])
        cards.hold("c3:0")

        // The first card's learning step comes due, as a minute later.
        let stored = try await db.writer.read { try Entity.fetchOne($0, key: "c1:0") }
        var row = try XCTUnwrap(stored)
        var schedule = try XCTUnwrap(CardSchedule(json: row.data))
        schedule.due = MacCardsModel.clock() - 1
        row.data = schedule.json
        try db.save([row])
        try await until(["c3:0", "c1:0"])

        try cards.undoLastAnswer()
        try await until(["c2:0", "c3:0", "c1:0"])
    }

    func testColdPrintedExportWaitsForEveryPage() async throws {
        let db = try AppDatabase.inMemory()
        let store = MacStore(database: db, transport: StubTransport())
        let book = UUID().uuidString
        let titles = ["Convergence", "Remainder", "Comparison", "Boundary"]
        let pages = titles.enumerated().map { i, title in
            Entity(id: "p\(i)", kind: .section, notebookId: book, parentId: "",
                   data: .object(["order": .int(Int64(i)), "title": .string(title + " " + book),
                                  "blocks": .array([]), "template": .string("plain")]),
                   hlc: "", deleted: false, dirty: true)
        }
        try db.save(pages)
        let model = MacNotebookModel(notebookId: book, store: store, artifactMaker: ArtifactMaker())
        let bytes = await model.buildVectorPDFData()
        let doc = try XCTUnwrap(PDFDocument(data: try XCTUnwrap(bytes)))
        XCTAssertEqual(doc.pageCount, titles.count)
        for (index, title) in titles.enumerated() {
            XCTAssertTrue(doc.page(at: index)?.string?.contains(title) == true, "Missing printed content on page \(index + 1)")
        }
        XCTAssertTrue(model.pendingPages.isEmpty)
    }

    func testUnavailablePDFBlocksExport() async throws {
        let db = try AppDatabase.inMemory()
        let store = MacStore(database: db, transport: StubTransport())
        let missing = Entity(id: "missing", kind: .section, notebookId: "book", parentId: "",
                             data: .object(["pdf": .object(["documentId": .string(UUID().uuidString), "page": 1])]),
                             hlc: "", deleted: false, dirty: true)
        try db.save([missing])
        let model = MacNotebookModel(notebookId: "book", store: store, artifactMaker: ArtifactMaker())
        let bytes = await model.buildVectorPDFData()
        XCTAssertNil(bytes)
        XCTAssertEqual(model.pendingPages.map(\.id), ["missing"])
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

    func testDisplayPlaybackAcrossPageBoundaryAndReversal() throws {
        var follow = NotebookFollow()
        var positions: [CGFloat] = []
        // The iPad changes its probe page while the top edge is still on page one.
        for frame in 0..<124 {
            let now = Double(frame) / 120
            if frame % 4 == 0, frame < 120 {
                let y = 900 + CGFloat(frame + 4) * 2
                let pageTop: CGFloat = y < 960 ? 28 : 1152
                let signedOffset = y - pageTop
                follow.receive(y: pageTop + signedOffset, stamp: Int64((now * 1000).rounded()),
                               now: now, current: positions.last ?? 900, screen: 720,
                               viewport: CGRect(x: 32, y: y + 24, width: 900, height: 720))
            }
            if let y = follow.position(at: now) {
                positions.append(y)
                let border = try XCTUnwrap(follow.viewport)
                XCTAssertEqual(border.minY - y, 24, accuracy: 0.001)
                XCTAssertEqual(border.height, 720)
            }
        }
        XCTAssertGreaterThanOrEqual(positions.count, 121)
        for (a, b) in zip(positions, positions.dropFirst()) {
            XCTAssertGreaterThan(b, a)
            XCTAssertLessThan(b - a, 3)
        }
        XCTAssertEqual(positions.last, 1140)
        XCTAssertTrue(follow.finished)
        follow.receive(y: 1100, stamp: 1050, now: 1.05, current: 1140, screen: 720)
        follow.receive(y: 1150, stamp: 1083, now: 1.083, current: 1110, screen: 720)
        follow.receive(y: 900, stamp: 1070, now: 1.084, current: 1110, screen: 720)
        XCTAssertEqual(try XCTUnwrap(follow.position(at: 1.095)), 1100, accuracy: 0.01)
        XCTAssertEqual(follow.position(at: 1.15), 1150)
        XCTAssertTrue(follow.finished)
        follow.receive(y: 9000, stamp: 3000, now: 3, current: 1150, screen: 720)
        XCTAssertEqual(follow.position(at: 3), 9000)
    }

    func testFollowBorderWhenScrollIsClampedAndIPadZooms() throws {
        var follow = NotebookFollow()
        let first = CGRect(x: 32, y: 10, width: 900, height: 720)
        let next = CGRect(x: 72, y: 24, width: 800, height: 640)
        follow.receive(y: -14, stamp: 1000, now: 1, current: 0, screen: 720, viewport: first)
        _ = follow.position(at: 1.05)
        XCTAssertEqual(follow.viewport, first)
        follow.receive(y: 0, stamp: 1100, now: 1.1, current: 0, screen: 720, viewport: next)
        XCTAssertEqual(follow.position(at: 1.1225), 0)
        let halfway = try XCTUnwrap(follow.viewport)
        XCTAssertEqual(halfway.minY, 17, accuracy: 0.001)
        XCTAssertEqual(halfway.minX, 52, accuracy: 0.001)
        XCTAssertEqual(halfway.width, 850, accuracy: 0.001)
        XCTAssertEqual(halfway.height, 680, accuracy: 0.001)
        _ = follow.position(at: 1.15)
        XCTAssertEqual(follow.viewport, next)
    }

    func testContextPageOrderAndBounds() {
        var options = NotebookContextOptions()
        options.picked = ["2", "9", "1", "deleted"]
        let ids = (1...12).map(String.init)
        var view = NotebookViewport()
        view.regions["2"] = CGRect(x: 2, y: 4, width: 40, height: 20)
        view.regions["3"] = CGRect(x: 2, y: 0, width: 40, height: 16)
        func pages(_ scope: MacChatModel.ContextScope, _ focus: String) -> [String] {
            options.pageIDs(ids, focus: focus, scope: scope, view: view)
        }
        XCTAssertEqual(pages(.above, "1"), ["1"])
        XCTAssertEqual(pages(.above, "3"), ["2", "3"])
        XCTAssertEqual(pages(.below, "3"), ["3", "4"])
        XCTAssertEqual(pages(.below, "12"), ["12"])
        XCTAssertEqual(pages(.screen, "3"), ["2", "3"])
        XCTAssertEqual(pages(.picked, "4"), ["1", "2", "9"])
        XCTAssertEqual(pages(.activePage, "missing"), [])
        XCTAssertEqual(pages(.wholeNotebook, "1"), ids)
        XCTAssertEqual(pages(.none, "3"), [])
    }

    func testNativeScreenAndSelectionAreRestrictedToChosenContent() async throws {
        let db = try AppDatabase.inMemory()
        let store = MacStore(database: db, transport: StubTransport())
        let lib = MacLibraryModel(database: db, sync: store.sync)
        let id = try lib.createNotebook(title: "Context")
        let model = MacNotebookModel(notebookId: id, store: store, artifactMaker: ArtifactMaker())
        for _ in 0..<100 where !model.loaded { try await Task.sleep(for: .milliseconds(10)) }
        let page = try XCTUnwrap(model.sections.first)
        store.socket.onView(["t": "view", "notebookId": id, "sectionId": page.id, "deviceKind": "ipad",
                             "view": ["x0": 101.0, "x1": 301.0, "slices": [
                                ["sectionId": page.id, "y0": 30.0, "y1": 110.0]
                             ]] as [String: Any]])
        let screen = try await model.buildChatContext(scope: .screen)
        XCTAssertEqual(screen.files.count, 1)
        let file = try XCTUnwrap(screen.files.first)
        XCTAssertEqual(file["mime"]?.string, "image/png")
        let png = try XCTUnwrap(Data(base64Encoded: file["base64"]?.string ?? ""))
        let bitmap = try XCTUnwrap(NSBitmapImageRep(data: png))
        XCTAssertEqual(bitmap.pixelsWide, 200)
        XCTAssertEqual(bitmap.pixelsHigh, 80)
        let meta = try screen.metadata()
        XCTAssertEqual(meta["scope"]?.string, "section")
        XCTAssertEqual(meta["sectionIds"]?.array?.first?.string, page.id)
        XCTAssertEqual(meta["bytes"]?.int, Int64(screen.bytes))
        model.contextOptions.selectionPage = page.id
        model.contextOptions.highlighted = "only these words"
        let selection = try await model.buildChatContext(scope: .selection)
        XCTAssertTrue(selection.files.contains { $0["text"]?.string?.contains("only these words") == true })
        XCTAssertFalse(selection.files.contains { $0["path"]?.string == "notebook.json" })
        model.contextOptions.highlighted = ""
        do {
            _ = try await model.buildChatContext(scope: .selection)
            XCTFail("Empty selection should never fall back to full pages")
        } catch { XCTAssertTrue(error.localizedDescription.contains("Highlight")) }
        let none = try await model.buildChatContext(scope: .none)
        XCTAssertTrue(none.files.isEmpty)
        let full = try await model.buildChatContext(scope: .wholeNotebook)
        XCTAssertTrue(full.files.contains { $0["mime"]?.string == "image/png" })
        XCTAssertTrue(full.files.contains { $0["path"]?.string == "notebook.json" })
    }

    func testMultiPageContextAndHiddenSolutions() async throws {
        let db = try AppDatabase.inMemory()
        let store = MacStore(database: db, transport: StubTransport())
        let pages = (0..<10).map { index in
            Entity(id: "p-\(index)", kind: .section, notebookId: "book", parentId: "",
                   data: .object(["order": .int(Int64(index)), "solution": .string("private answer"),
                                  "blocks": .array([]), "template": .string("plain")]),
                   hlc: "", deleted: false, dirty: true)
        }
        try db.save(pages)
        let model = MacNotebookModel(notebookId: "book", store: store, artifactMaker: ArtifactMaker())
        for _ in 0..<100 where !model.loaded { try await Task.sleep(for: .milliseconds(10)) }
        let full = try await model.buildChatContext(scope: .wholeNotebook)
        XCTAssertEqual(full.ids, pages.map(\.id))
        XCTAssertFalse(full.files.contains { $0["text"]?.string?.contains("private answer") == true })
        let pdf = try XCTUnwrap(full.files.first { $0["mime"]?.string == "application/pdf" })
        let bytes = try XCTUnwrap(Data(base64Encoded: pdf["base64"]?.string ?? ""))
        let provider = try XCTUnwrap(CGDataProvider(data: bytes as CFData))
        XCTAssertEqual(CGPDFDocument(provider)?.numberOfPages, 10)
        model.contextOptions.solutions = true
        model.contextOptions.picked = ["p-9", "p-0"]
        let picked = try await model.buildChatContext(scope: .picked)
        XCTAssertEqual(picked.ids, ["p-0", "p-9"])
        XCTAssertTrue(picked.files.contains { $0["text"]?.string?.contains("private answer") == true })
    }

    func testLassoExcludesUnselectedInkAndBackground() throws {
        var options = NotebookContextOptions()
        options.lasso = [CGPoint(x: 0, y: 0), CGPoint(x: 50, y: 0), CGPoint(x: 50, y: 50), CGPoint(x: 0, y: 50)]
        let inside = QuartzRenderer.StrokeSpec(tool: "pen", color: "#000000", size: 2, pts: [20, 20, 1, 0, 30, 30, 1, 0], stride: 4)
        let outside = QuartzRenderer.StrokeSpec(tool: "pen", color: "#000000", size: 2, pts: [80, 80, 1, 0, 90, 90, 1, 0], stride: 4)
        let (spec, crop) = try XCTUnwrap(options.inkSelection([inside, outside]))
        XCTAssertEqual(spec.strokes, [inside])
        XCTAssertTrue(spec.images.isEmpty && spec.texts.isEmpty && spec.pdf == nil)
        XCTAssertLessThan(crop.maxY, 80)
        XCTAssertNil(options.inkSelection([outside]))
    }

    func testNotebookChatStartsWithTheIPadsScreen() async throws {
        let db = try AppDatabase.inMemory()
        let store = MacStore(database: db, transport: StubTransport())
        try db.save(["a", "b"].map { id in
            Entity(id: id, kind: .section, notebookId: "book", parentId: "", data: .object([:]),
                   hlc: "", deleted: false, dirty: true)
        })
        let model = MacNotebookModel(notebookId: "book", store: store, artifactMaker: ArtifactMaker())
        for _ in 0..<50 where !model.loaded { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertEqual(model.chat.contextScope, .screen)
        XCTAssertNil(model.iPadScreen, "no iPad yet: this window's page goes instead")

        store.socket.onView(["notebookId": "book", "sectionId": "b", "deviceKind": "ipad", "at": 10,
                             "view": ["x0": 0.0, "x1": 800.0, "slices": [["sectionId": "b", "y0": 30.0, "y1": 110.0]]] as [String: Any]])
        XCTAssertEqual(model.iPadScreen?.sectionId, "b")
        model.followIPad = false
        XCTAssertEqual(model.iPadScreen?.sectionId, "b", "reading ahead on the Mac doesn't change what goes")

        store.socket.onView(["notebookId": "other", "sectionId": "z", "deviceKind": "ipad", "at": 20])
        XCTAssertNil(model.iPadScreen)
    }

    /// Prompts sent from the iPad went unseen: the reply was in a chat the Mac never opened.
    func testAPromptFromTheIPadOpensItsChat() async throws {
        let db = try AppDatabase.inMemory()
        let store = MacStore(database: db, transport: StubTransport())
        let listed = #"{"threads":[{"id":"chat_new","notebookId":"book","title":"Check my working"}]}"#
        let model = MacNotebookModel(notebookId: "book", store: store, artifactMaker: ArtifactMaker(), chatClient: MacChatClient(transport: { request in
            (Data((request.url?.path == "/api/chat/threads" ? listed : "{}").utf8), 200)
        }))
        model.showChatPanel = false
        func ping(_ chat: String, book: String = "book", device: String = "ipad", ago: Double = 0) throws {
            try db.save([Entity(id: "chatping-\(device)", kind: .presence, notebookId: book, parentId: "",
                                data: .object(["device": .string(device), "deviceKind": .string("chat"), "chatThreadId": .string(chat),
                                               "at": .int(Int64((Date.now.timeIntervalSince1970 - ago) * 1000))]),
                                hlc: "", deleted: false, dirty: true)])
        }
        try ping("chat_yesterday", ago: 86_400)
        let watching = Task { await model.observePrompts() }
        defer { watching.cancel() }
        try ping("chat_elsewhere", book: "other", device: "ipad-2")
        try ping("chat_mine", device: db.device)
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertNil(model.chat.selectedThreadId, "an old ping, another notebook's and this Mac's own change nothing")
        XCTAssertFalse(model.showChatPanel)

        model.chat.draft = "Half a question"
        try ping("chat_new")
        for _ in 0..<100 where model.chat.selectedThread == nil { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertEqual(model.chat.selectedThreadId, "chat_new")
        XCTAssertEqual(model.chat.selectedThread?.title, "Check my working")
        XCTAssertTrue(model.showChatPanel)
        XCTAssertEqual(model.chat.draft, "Half a question")
    }

    /// What the AI got shows under the question, and stays once the room has let it go.
    func testAQuestionShowsThePicturesItWasSentWith() async throws {
        let context = try XCTUnwrap(CGContext(data: nil, width: 2752, height: 11386, bitsPerComponent: 8, bytesPerRow: 0,
                                              space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        context.setFillColor(.white)
        context.fill(CGRect(x: 0, y: 0, width: 2752, height: 11386))
        let page = try XCTUnwrap(NSBitmapImageRep(cgImage: XCTUnwrap(context.makeImage())).representation(using: .png, properties: [:]))
        let kept = OSAllocatedUnfairLock(initialState: true)
        let model = MacChatModel(scopeId: "book", client: MacChatClient(transport: { request in
            let asked = request.url.map { "\($0.path)?\($0.query(percentEncoded: false) ?? "")" }
            guard kept.withLock({ $0 }), asked == "/api/chat/turns/job/file?path=renders/03-vectors.png" else {
                return (Data(#"{"error":"This picture is no longer kept."}"#.utf8), 404)
            }
            return (page, 200)
        }))
        let turn = try JSONValue.parse(Data(#"""
        {"jobId":"job","attachments":[{"path":"notebook.md","mime":"text/markdown"},{"path":"renders/03-vectors.png","mime":"image/png"},
          {"path":"assets/s-1.png","mime":"image/png"},{"path":"pages.pdf","mime":"application/pdf"}]}
        """#.utf8))
        XCTAssertEqual(MacChatModel.sentPictures(turn), ["renders/03-vectors.png", "pages.pdf"])
        let missing = await model.sentPicture("pages.pdf", jobId: "job")
        XCTAssertNil(missing)
        let first = await model.sentPicture("renders/03-vectors.png", jobId: "job")
        XCTAssertEqual(first, page)
        kept.withLock { $0 = false }
        let again = await model.sentPicture("renders/03-vectors.png", jobId: "job")
        XCTAssertEqual(again, page)

        // A long page at the sheet's width, never enlarged, and one placed on a page.
        let shown = try XCTUnwrap(ShownPicture.image(page, width: 1720))
        XCTAssertEqual(shown.width, 1720, accuracy: 2)
        XCTAssertEqual(shown.height, 7116, accuracy: 2)
        XCTAssertEqual(ShownPicture.image(page, width: 9000)?.width, 2752)
        XCTAssertEqual(ShownPicture(id: "i", title: "Picture", src: "data:image/png;base64," + page.base64EncodedString())?.data, page)
        XCTAssertNil(ShownPicture(id: "i", title: "Picture", src: "https://example.com/a.png"))
    }

    func testAPromptFromTheIPadWaitsForAQuestionBeingSentHere() async throws {
        let chat = MacChatModel(scopeId: "book", client: MacChatClient(transport: { request in
            if request.url?.path == "/api/prefs" { return (Data(#"{"prefs":{}}"#.utf8), 200) }
            let post = request.httpMethod == "POST"
            let reply = post && request.url?.path == "/api/chat/threads" ? #"{"thread":{"id":"chat_mac"}}"#
                : post ? #"{"turn":{"turn":1,"jobId":"job","status":"done"}}"# : "{}"
            return (Data(reply.utf8), 200)
        }))
        chat.contextProvider = { _ in
            try await Task.sleep(for: .milliseconds(300))
            return .init()
        }
        chat.draft = "Why does it converge?"
        let sending = Task { await chat.send() }
        for _ in 0..<100 where chat.outgoing == nil { try await Task.sleep(for: .milliseconds(5)) }
        XCTAssertNotNil(chat.outgoing)
        let shown = await chat.showAsked(in: "chat_ipad")
        await sending.value
        XCTAssertTrue(shown)
        XCTAssertEqual(chat.selectedThreadId, "chat_ipad")
        XCTAssertEqual(chat.draft, "", "the question went; it isn't back in the box")
        XCTAssertNil(chat.error)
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
        let context = try await model.buildChatContext(scope: .activePage)
        XCTAssertEqual(context.ids, ["b"])
        XCTAssertTrue(context.files.contains { $0["path"]?.string?.hasPrefix("renders/02-") == true })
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

    func testDirectFollowUsesNewestSampleOnNextTick() {
        var playback = NotebookFollow()
        playback.receive(y: 100, stamp: 10, now: 0, current: 0, screen: 720)
        for tick in 1...120 {
            let now = Double(tick) / 120
            let target = CGFloat(100 + tick)
            playback.receive(y: target, stamp: 10 + Int64((now * 1000).rounded()), now: now,
                             current: target - 1, screen: 720, direct: true)
            XCTAssertEqual(playback.position(at: now), target)
        }
    }

    func testSavedStrokeReplacesItsPreviewAndLateCopiesStayGone() throws {
        let store = MacStore(database: try AppDatabase.inMemory(), transport: StubTransport())
        let first: [String: Any] = ["id": "live", "notebookId": "nb", "sectionId": "s",
                                    "from": 0, "pts": [1, 2, 0.5, 0, 0, 0]]
        store.socket.onInk(first)
        store.socket.onInk(["id": "live", "notebookId": "nb", "sectionId": "s", "from": 6, "pts": [],
                            "end": "kept", "strokeId": "saved"])
        store.retireSavedInk(in: "nb") { _, _ in false }
        XCTAssertEqual(store.liveStrokes["live"]?.pts.count, 6)
        store.retireSavedInk(in: "nb") { $0 == "s" && $1 == "saved" }
        store.socket.onInk(first)
        XCTAssertTrue(store.liveStrokes.isEmpty)
    }

    func testLivePencilDeltasKeepStyleAndSurviveOverlappingPaths() throws {
        let store = MacStore(database: try AppDatabase.inMemory(), transport: StubTransport())
        func send(_ from: Int, _ points: [Double], _ end: String? = nil) {
            var frame: [String: Any] = ["t": "ink", "id": "live", "notebookId": "nb", "sectionId": "s",
                                        "from": from, "pts": points]
            if from == 0 { frame["style"] = ["tool": "highlighter", "color": "#ffcc00", "size": 12] }
            if let end { frame["end"] = end }
            store.socket.onInk(frame)
        }
        let a: [Double] = [10, 20, 0.5, 0, 0, 0]
        let b: [Double] = [40, 50, 0.6, 0, 0, 8]
        send(0, a)
        send(6, b)
        XCTAssertEqual(store.liveStrokes["live"]?.pts, a + b)
        XCTAssertEqual(store.liveStrokes["live"]?.tool, "highlighter")
        XCTAssertEqual(store.liveStrokes["live"]?.color, "#ffcc00")
        XCTAssertEqual(store.liveStrokes["live"]?.size, 12)
        send(0, a) // late copy from the room
        send(18, b) // cannot append across a gap
        XCTAssertEqual(store.liveStrokes["live"]?.pts, a + b)
        send(12, [], "dropped")
        XCTAssertNil(store.liveStrokes["live"])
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
