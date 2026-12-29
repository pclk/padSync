import AppKit
import PadData
import PadModel
import SwiftUI
import XCTest
@testable import padSync

/// A course's Overview: its notebooks by teaching week, and a preview of each one's first page.
/// `TEST_RUNNER_PADSYNC_SHELL_SHOTS=<dir>` also saves pictures.
@MainActor
final class CourseWeeksTests: XCTestCase {
    /// A Worker with no layouts, as for pages no device has opened.
    private struct StubTransport: SyncTransport {
        func send(_ method: String, _ path: String, body: Data?) async throws -> (Data, Int) {
            path.hasPrefix("/api/artifacts") ? (Data("{}".utf8), 404) : (Data("{}".utf8), 200)
        }
    }

    private var window: NSWindow?
    private var defaults: UserDefaults?
    private var revisions: [String] = []

    override func tearDown() async throws {
        window?.close()
        window = nil
        defaults?.removePersistentDomain(forName: "CourseWeeksTests")
        for rev in revisions { LayoutArtifacts.removeAll(rev) }
        revisions = []
    }

    // MARK: Which week, in which order

    func testWeeksRunFromTheLatestAndOthersComeLast() throws {
        let db = try AppDatabase.inMemory()
        try db.save(course([
            ("mine", "Week 2 scratch work", nil), ("ov1", "LA · Week 1 Overview · Vectors", "la/w01/overview"),
            ("le10", "LA · Week 10 Reference · Eigenvalues", "la/w10/reference"), ("loose", "Formula ideas", nil),
            ("le2", "LA · Week 2 Lesson · Linear systems", "la/w02/reference"), ("ov2", "LA · Week 2 Overview · Linear systems", "la/w02/overview"),
            ("range", "Weeks 1-3 revision", nil), ("none", "LA · Unscheduled Lesson · Extras", "la/w00/reference"),
            ("own", "My week one", "la/w01/reference"),
        ]))
        let snapshot = try db.writer.read { try MacLibraryModel.read($0) }
        let listed = ["mine", "le10", "loose", "le2", "ov2", "ov1", "range", "none", "own"].compactMap { snapshot.notebookMap[$0] }
        let groups = LibraryWeek.groups(listed, weeks: snapshot.weeks, pages: snapshot.weekPages)
        XCTAssertEqual(groups.map(\.label), ["Week 10", "Week 2", "Week 1", "Other notebooks"])
        XCTAssertEqual(groups.map(\.topic), ["Eigenvalues", "Linear systems", "Vectors", ""])
        // Overview, Lesson, then your own. A range names no single week.
        XCTAssertEqual(groups.map { $0.notebooks.map(\.id) }, [["le10"], ["ov2", "le2", "mine"], ["ov1", "own"], ["loose", "range", "none"]])
        XCTAssertEqual(LibraryWeek.groups([listed[2], listed[6]], weeks: snapshot.weeks, pages: snapshot.weekPages), [], "nothing to separate")

        let page = try XCTUnwrap(MacWeekPage(doc: "la/w02/reference"))
        XCTAssertEqual(page.topic(in: "LA · Week 2 Lesson"), "")
        XCTAssertNil(page.topic(in: "My week two"), "a title you chose is shown whole")
    }

    func testArrowKeysCrossWeeksInTheSameColumn() {
        let grid = LibraryGridMetrics.sections(width: 1200, counts: [0, 0], weeks: [2, 2, 1], inset: 32)
        XCTAssertEqual(grid.map(\.columns).suffix(3), [2, 2, 2])
        XCTAssertEqual(LibraryGridMetrics.step(from: 1, .down, in: grid), 3)
        XCTAssertEqual(LibraryGridMetrics.step(from: 3, .down, in: grid), 4)
        XCTAssertEqual(LibraryGridMetrics.step(from: 2, .up, in: grid), 0)
    }

    func testPracticeFollowsThePublishedWeekAndCurrentVersion() throws {
        let db = try AppDatabase.inMemory()
        var removed = practice("e", week: 5, title: "Orphaned")
        removed.data["orphaned"] = .bool(true)
        try db.save(course([("le5", "Renamed", "la/w05/reference"), ("le4", "Week 4", nil)]) + [
            practice("a", week: 5, title: "Index a vector"), attempt("a", done: 3),
            practice("b", week: 5, title: "Select entries"), attempt("b", done: 1),
            practice("c", week: 5, title: "Scale a vector"), attempt("c", done: 0, updated: 20),
            practice("d", week: 4, title: "Find a mean"), attempt("d", done: 3, version: "a"), removed,
            practice("f", week: 6, title: "In another folder", notebook: "le5")
        ])
        let snapshot = try db.writer.read { try MacLibraryModel.read($0) }
        let weeks = LibraryWeek.groups(snapshot.notebooks, weeks: snapshot.weeks, pages: snapshot.weekPages)
        let result = try db.writer.read { try CoursePractice.read($0, course: "la") }
        let layout = result.layout(weeks: weeks, expanded: [4, 5])
        let five = try XCTUnwrap(layout.rows[5])
        XCTAssertTrue(five.expanded)
        XCTAssertEqual(five.sets.map(\.action), ["Review", "Resume", "Resume"])
        XCTAssertEqual(five.sets[1].progress, "1 of 3 steps")
        XCTAssertEqual(five.featured?.practice.concept, "c", "The latest draft resumes even with no correct answers")
        XCTAssertEqual(layout.rows[4]?.featured?.action, "Start", "A new version ignores the old attempt")
        XCTAssertEqual(layout.rows[4]?.expanded, false)
        XCTAssertEqual(layout.menu.map(\.week), [6])
        XCTAssertEqual(result.layout(weeks: [], expanded: []).menu.map(\.week), [4, 5, 5, 5, 6])
    }

    // MARK: On screen

    func testEachViewSeparatesTheWeeks() async throws {
        let titles: [(String, String, String?)] = [
            ("ov1", "LinAlg · Week 1 Overview · Vectors and Introduction to MATLAB (I)", "linalg/w01/overview"),
            ("le1", "LinAlg · Week 1 Lesson · Vectors and Introduction to MATLAB (I)", "linalg/w01/reference"),
            ("ov2", "LinAlg · Week 2 Overview · Systems of Linear Equations and Introduction to MATLAB (II)", "linalg/w02/overview"),
            ("le2", "LinAlg · Week 2 Lesson · Systems of Linear Equations and Introduction to MATLAB (II)", "linalg/w02/reference"),
            ("ov3", "LinAlg · Week 3 Overview", "linalg/w03/overview"), ("le3", "LinAlg · Week 3 Lesson", "linalg/w03/reference"),
            ("own", "Tutorial scratch", nil),
        ]
        let exercises = [
            practice("a", week: 3, title: "Index a vector"), attempt("a", done: 3),
            practice("b", week: 3, title: "Select positive entries"), attempt("b", done: 2),
            practice("c", week: 3, title: "Square each entry"),
            practice("d", week: 2, title: "Find the mean of a vector")
        ]
        let app = try await shell(course(titles) + titles.flatMap { [page(of: $0.0, $0.1), second(of: $0.0)] } + exercises)
        app.showCourse("la", panel: "Overview")
        let expected = ["ov3", "le3", "ov2", "le2", "ov1", "le1", "own"]
        for view in ["grid", "list", "preview"] {
            app.library.presentation.layouts["la"] = view
            try await settle(view == "grid" ? 6000 : 700)
            try shoot("weeks-\(view)")
            guard view != "preview" else { continue }
            let doc = try XCTUnwrap(find(LibraryDocumentView.self, in: window!.contentView!))
            XCTAssertEqual(Set(doc.practiceFrames.keys), [2, 3])
            let row = try XCTUnwrap(doc.practiceFrames[3])
            XCTAssertGreaterThan(row.minY, try XCTUnwrap(doc.rect(of: "le3", .card)).maxY)
            let next = try XCTUnwrap(doc.rect(of: "ov2", .card))
            XCTAssertLessThan(row.maxY, next.minY)
            if view == "grid" {
                let selection = app.librarySelection
                let at = doc.convert(CGPoint(x: row.minX + 90, y: row.midY), to: nil)
                try await click(at)
                let expanded = try XCTUnwrap(doc.practiceFrames[3])
                XCTAssertGreaterThan(expanded.height, row.height + 100)
                XCTAssertEqual(try XCTUnwrap(doc.rect(of: "ov2", .card)).minY - next.minY, expanded.height - row.height)
                XCTAssertEqual(app.librarySelection, selection)
                try shoot("weeks-expanded")
                try await click(at)
                XCTAssertEqual(doc.practiceFrames[3], row)
            }
            var last = CGPoint(x: -1, y: -1)
            for id in expected {
                doc.reveal(id)
                try await settle(30)
                let card = try XCTUnwrap(doc.rect(of: id, .card), "\(view) \(id)")
                XCTAssertTrue(card.minY > last.y || (card.minY == last.y && card.minX > last.x), "\(view): \(id) is in its place")
                last = card.origin
                // The place it is drawn is the place that answers.
                let at = doc.convert(CGPoint(x: card.midX, y: card.midY), to: nil)
                doc.mouseDown(with: try XCTUnwrap(NSEvent.mouseEvent(with: .leftMouseDown, location: at, modifierFlags: [], timestamp: 0,
                                                                     windowNumber: window!.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1)))
                XCTAssertEqual(app.librarySelection, [id], "\(view): a click selects \(id)")
            }
            app.librarySelection = []
        }
        app.library.presentation.layouts["la"] = nil
        app.sources.setReviews(1, courseId: "la")
        for panel in ["Pipeline", "Topics", "Settings"] {
            app.showCourse("la", panel: panel)
            try await settle(700)
            try shoot("tab-\(panel)")
        }
    }

    /// Every page has a tab that is lit and leads back from it.
    func testPagesWithoutATabBelongToOne() {
        let tabs = ["Overview", "Pipeline", "Activity", "Study"]
        for panel in tabs { XCTAssertEqual(CourseNavigation.tab(of: panel), panel) }
        for panel in ["Review", "Inspector", "Run log", "Topics"] { XCTAssertTrue(tabs.contains(CourseNavigation.tab(of: panel)), panel) }
    }

    // MARK: Previews

    /// It used to show, and keep, bare paper until someone opened the notebook on this Mac.
    func testAPrintedPageNobodyOpenedHasAPreview() async throws {
        let db = try AppDatabase.inMemory(), id = "never-opened-\(UUID().uuidString)"
        try db.save(course([(id, "LA · Week 3 Overview", "la/w03/overview")]) + [page(of: id, "Matrices \(id)"), second(of: id)])
        let store = MacStore(database: db, transport: StubTransport())

        let rendered = await MacThumbnails.renderFresh(notebookId: id, stamp: 7, kind: .card, database: db, store: store)
        let bare = try XCTUnwrap(rendered)
        XCTAssertFalse(bare.complete, "bare paper is not a finished preview")
        XCTAssertFalse(FileManager.default.fileExists(atPath: MacThumbnails.cacheURL(id, stamp: 7, kind: .card).path), "and isn't kept as one")

        let thumbs = MacThumbnails(store: store, maker: ArtifactMaker())
        let image = await withCheckedContinuation { done in thumbs.requestCGImage(id, stamp: 7) { done.resume(returning: $0) } }
        XCTAssertGreaterThan(try dark(image), try dark(bare.image) + 500, "the page's text is in the preview")
        let kept = MacThumbnails.cacheURL(id, stamp: 7, kind: .card)
        XCTAssertTrue(FileManager.default.fileExists(atPath: kept.path))
        try? FileManager.default.removeItem(at: kept)
    }

    // MARK: Helpers

    private func practice(_ concept: String, week: Int, title: String, notebook: String? = nil) -> Entity {
        let data: JSONValue = .object([
            "id": .string(String(repeating: concept, count: 32)), "concept": .string(concept),
            "title": .string(title), "week": .int(Int64(week)), "language": .string("matlab"),
            "sources": .array([]), "questions": .array(Array(repeating: .object([:]), count: 3))
        ])
        let tool = "<!--padsync-practice-v1:\(data.serialized().base64EncodedString())-->"
        return Entity(id: "set-" + concept, kind: .section, notebookId: notebook ?? "le\(week)", parentId: "",
                      data: .object(["order": .int(3), "html": .object(["concept": .string(concept), "tool": .string(tool)])]),
                      hlc: "", deleted: false, dirty: false)
    }

    private func attempt(_ concept: String, done: Int, updated: Int64 = 10, version: String? = nil) -> Entity {
        let state: JSONValue = .object([
            "id": .string(String(repeating: version ?? concept, count: 32)),
            "answers": .array((0..<3).map { .object(["done": .bool($0 < done)]) })
        ])
        return Entity(id: "study-la-" + concept, kind: .study, notebookId: "la", parentId: "",
                      data: .object(["concept": .string(concept), "updatedAt": .int(updated),
                                     "codePractice": .string(String(decoding: state.serialized(), as: UTF8.self))]),
                      hlc: "", deleted: false, dirty: false)
    }

    private func click(_ point: NSPoint) async throws {
        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
            let event = try XCTUnwrap(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window!.windowNumber,
                context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
            window?.sendEvent(event)
            try await settle(100)
        }
    }

    private func course(_ notebooks: [(String, String, String?)]) -> [Entity] {
        [Entity(id: "la", kind: .folder, notebookId: "", parentId: "",
                data: .object(["name": .string("Linear Algebra"), "course": .object(["code": .string("LinAlg")])]), hlc: "", deleted: false, dirty: false)]
            + notebooks.map { id, title, doc in
                var data: [String: JSONValue] = ["title": .string(title), "folderId": .string("la")]
                if let doc { data["doc"] = .string(doc) }
                return Entity(id: id, kind: .notebook, notebookId: id, parentId: "", data: .object(data), hlc: "", deleted: false, dirty: false)
            }
    }

    private func page(of notebook: String, _ title: String) -> Entity {
        let text = "A linear system is a set of linear equations that must hold together. In two unknowns the equations are lines and in three they are planes, so solutions can be studied by looking at intersections. "
        let data: JSONValue = .object([
            "title": .string(title), "template": .string("dots"), "minHeight": .int(1100), "order": .int(1), "blocks": .array([]),
            "html": .object(["body": .string("<h2>\(title)</h2>" + String(repeating: "<p>\(text)</p>", count: 6)), "css": .string("")]),
        ])
        revisions.append(LayoutRevision.revision(data, index: 0))
        return Entity(id: "s-" + notebook, kind: .section, notebookId: notebook, parentId: "", data: data, hlc: "", deleted: false, dirty: false)
    }

    /// A second page, which the preview must not mistake for the first.
    private func second(of notebook: String) -> Entity {
        Entity(id: "t-" + notebook, kind: .section, notebookId: notebook, parentId: "",
               data: .object(["title": .string("Second"), "template": .string("plain"), "minHeight": .int(400), "order": .int(2), "blocks": .array([])]), hlc: "", deleted: false, dirty: false)
    }

    private func shell(_ rows: [Entity]) async throws -> MacAppModel {
        let db = try AppDatabase.inMemory()
        try db.save(rows)
        let app = MacAppModel(store: MacStore(database: db, transport: StubTransport()), webController: WebController())
        for _ in 0..<300 where !app.library.snapshot.loaded || app.library.snapshot.folders.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
        let kept = try XCTUnwrap(UserDefaults(suiteName: "CourseWeeksTests"))
        kept.removePersistentDomain(forName: "CourseWeeksTests")
        defaults = kept
        let window = NSWindow(contentRect: NSRect(x: -10_000, y: -10_000, width: 1400, height: 1000),
                              styleMask: [.titled, .closable, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        window.isReleasedWhenClosed = false
        window.appearance = NSAppearance(named: .darkAqua)
        let host = NSHostingView(rootView: MacShellView(app: app, onSignIn: {}).defaultAppStorage(kept))
        host.sizingOptions = []
        window.contentView = host
        window.orderFrontRegardless()
        self.window = window
        try await settle(50)
        app.showSetup = false
        return app
    }

    private func settle(_ ms: Int) async throws {
        window?.contentView?.layoutSubtreeIfNeeded()
        try await Task.sleep(for: .milliseconds(ms))
        window?.contentView?.layoutSubtreeIfNeeded()
    }

    private func find<V: NSView>(_ type: V.Type, in view: NSView) -> V? {
        (view as? V) ?? view.subviews.lazy.compactMap { self.find(type, in: $0) }.first
    }

    private func dark(_ image: CGImage) throws -> Int {
        let rep = NSBitmapImageRep(cgImage: image)
        var count = 0
        for y in stride(from: 0, to: rep.pixelsHigh, by: 2) {
            for x in stride(from: 0, to: rep.pixelsWide, by: 2) where (rep.colorAt(x: x, y: y)?.brightnessComponent ?? 1) < 0.6 { count += 1 }
        }
        return count
    }

    private func shoot(_ name: String) throws {
        guard let dir = ProcessInfo.processInfo.environment["PADSYNC_SHELL_SHOTS"] else { return }
        let content = try XCTUnwrap(window?.contentView), view = content.superview ?? content
        let rep = try XCTUnwrap(view.bitmapImageRepForCachingDisplay(in: view.bounds))
        view.cacheDisplay(in: view.bounds, to: rep)
        try rep.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name).png"))
    }
}
