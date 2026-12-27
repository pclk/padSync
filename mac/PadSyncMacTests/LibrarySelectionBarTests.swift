import AppKit
import PadData
import PadModel
import SwiftUI
import XCTest
@testable import padSync

/// The Library's bottom actions with real clicks in a real window. Set
/// `TEST_RUNNER_PADSYNC_SHELL_SHOTS=<dir>` to also save a picture.
@MainActor
final class LibrarySelectionBarTests: XCTestCase {
    private struct StubTransport: SyncTransport {
        func send(_ method: String, _ path: String, body: Data?) async throws -> (Data, Int) { (Data("{}".utf8), 200) }
    }

    private var window: NSWindow!
    private var app: MacAppModel!
    private var defaults: UserDefaults!
    private let suite = "LibrarySelectionBarTests"
    /// Inside the bar, clear of its buttons: just right of its count.
    private var bar: NSPoint { NSPoint(x: 270, y: 24) }

    override func setUp() async throws {
        let db = try AppDatabase.inMemory()
        try db.save((0..<40).map { i in
            Entity(id: "n\(i)", kind: .notebook, notebookId: "n\(i)", parentId: "",
                   data: .object(["title": .string("Notebook \(i)"), "folderId": .string("f")]), hlc: "", deleted: false, dirty: false)
        } + [Entity(id: "f", kind: .folder, notebookId: "", parentId: "", data: .object(["name": .string("Folder")]), hlc: "", deleted: false, dirty: false)])
        app = MacAppModel(store: MacStore(database: db, transport: StubTransport()), webController: WebController())
        for _ in 0..<300 where app.library.snapshot.notebooks.count < 40 { try await Task.sleep(for: .milliseconds(10)) }
        app.currentFolderId = "f"

        defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defaults.removePersistentDomain(forName: suite)
        window = NSWindow(contentRect: NSRect(x: -10_000, y: -10_000, width: 1100, height: 700),
                          styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        let host = NSHostingView(rootView: MacLibraryView(app: app, mode: .library).defaultAppStorage(defaults))
        host.sizingOptions = []
        window.contentView = host
        window.orderFrontRegardless()
        try await settle(300)
    }

    override func tearDown() async throws {
        window.close()
        defaults.removePersistentDomain(forName: suite)
        window = nil; app = nil; defaults = nil
    }

    func testOneSelectedItemShowsTheActions() async throws {
        XCTAssertTrue(gridIsUnder(bar), "nothing over the grid before a selection")
        app.librarySelection = ["n0"]
        try await settle(Int(NSEvent.doubleClickInterval * 1000) + 300)
        XCTAssertFalse(gridIsUnder(bar), "one selected item shows the bar")
        try shoot("library-one-selected")

        app.librarySelection = ["elsewhere"]
        try await settle(300)
        XCTAssertTrue(gridIsUnder(bar), "an item that isn't in this folder shows no bar")
    }

    /// The bar takes the place of the notebook that was clicked, once a second click can no longer come.
    func testDoubleClickUnderTheBarOpensTheNotebook() async throws {
        click(bar, count: 1)
        let id = try XCTUnwrap(app.librarySelection.first, "every row in view can be clicked as soon as the window opens")
        try await settle(60)
        XCTAssertTrue(gridIsUnder(bar), "the second click reaches the grid")
        click(bar, count: 2)
        XCTAssertEqual(app.route, .notebook(id: id, sectionId: nil))
    }

    /// A short window trims the previews until the first row's titles show. The bar covers part of the gallery without
    /// changing its cards, which would otherwise shrink under the pointer that just selected one.
    func testAShortWindowShowsTitlesAndTheBarKeepsTheCardsSize() async throws {
        let grid = try XCTUnwrap(all(LibraryDocumentView.self, in: window.contentView!).first)
        func firstCard() throws -> CGRect {
            try XCTUnwrap((0..<40).compactMap { grid.rect(of: "n\($0)", .card) }.min { ($0.minY, $0.minX) < ($1.minY, $1.minX) })
        }
        let whole = try firstCard()
        window.setContentSize(NSSize(width: 1100, height: 400))
        try await settle(300)
        let trimmed = try firstCard()
        XCTAssertLessThan(trimmed.height, whole.height)
        XCTAssertTrue(grid.visibleRect.contains(trimmed), "the card and its title show without scrolling")
        try shoot("library-short-window")

        app.librarySelection = ["n0"]
        try await settle(Int(NSEvent.doubleClickInterval * 1000) + 300)
        XCTAssertFalse(gridIsUnder(bar), "the selection shows the bar")
        XCTAssertEqual(try firstCard(), trimmed)

        window.setContentSize(NSSize(width: 1100, height: 700))
        try await settle(300)
        XCTAssertEqual(try firstCard(), whole)
    }

    // MARK: Helpers

    private func settle(_ ms: Int) async throws {
        window.contentView?.layoutSubtreeIfNeeded()
        try await Task.sleep(for: .milliseconds(ms))
        window.contentView?.layoutSubtreeIfNeeded()
    }

    private func all<V: NSView>(_ type: V.Type, in view: NSView) -> [V] {
        ((view as? V).map { [$0] } ?? []) + view.subviews.flatMap { all(type, in: $0) }
    }

    private func gridIsUnder(_ point: NSPoint) -> Bool {
        guard let host = window.contentView, let grid = all(LibraryDocumentView.self, in: host).first else { return false }
        return host.hitTest(point)?.isDescendant(of: grid) == true
    }

    private func click(_ point: NSPoint, count: Int) {
        guard let target = window.contentView?.hitTest(point) else { return }
        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
            guard let event = NSEvent.mouseEvent(
                with: type, location: point, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: count, pressure: 1) else { return }
            if type == .leftMouseDown { target.mouseDown(with: event) } else { target.mouseUp(with: event) }
        }
    }

    private func shoot(_ name: String) throws {
        guard let dir = ProcessInfo.processInfo.environment["PADSYNC_SHELL_SHOTS"], let view = window.contentView,
              let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { return }
        view.cacheDisplay(in: view.bounds, to: rep)
        try rep.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name).png"))
    }
}
