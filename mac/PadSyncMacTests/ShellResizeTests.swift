import AppKit
import PadData
import PadModel
import SwiftUI
import XCTest
@testable import padSync

/// The shell in a real window at sizes a user can drag it to. Set
/// `TEST_RUNNER_PADSYNC_SHELL_SHOTS=<dir>` to also save a picture of each.
@MainActor
final class ShellResizeTests: XCTestCase {
    private struct StubTransport: SyncTransport {
        func send(_ method: String, _ path: String, body: Data?) async throws -> (Data, Int) { (Data("{}".utf8), 200) }
    }

    private var window: NSWindow!
    private var app: MacAppModel!
    private var defaults: UserDefaults!
    private let suite = "ShellResizeTests"

    override func setUp() async throws {
        let db = try AppDatabase.inMemory()
        var rows: [Entity] = []
        func add(_ id: String, _ kind: Entity.Kind, notebook: String = "", _ data: [String: JSONValue]) {
            rows.append(Entity(id: id, kind: kind, notebookId: notebook, parentId: "", data: .object(data), hlc: "", deleted: false, dirty: false))
        }
        for i in 0..<14 {
            add("c\(i)", .folder, ["name": .string("Course \(i)"), "course": .object(["code": .string("CS\(1000 + i)")])])
        }
        for i in 0..<8 {
            add("n\(i)", .notebook, notebook: "n\(i)", ["title": .string("Notebook \(i)"), "folderId": .string(i < 4 ? "c0" : "")])
        }
        add("pad", .presence, notebook: "n1", ["device": .string("pad"), "deviceKind": .string("ipad"), "at": .number(1)])
        try db.save(rows)
        app = MacAppModel(store: MacStore(database: db, transport: StubTransport()), webController: WebController())
        for _ in 0..<300 where app.library.snapshot.folders.count < 14 || app.library.ipadNotebookId == nil || !app.today.loaded {
            try await Task.sleep(for: .milliseconds(10))
        }

        // The sidebar's width and visibility are preferences: keep the test's out of the app's own.
        defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defaults.removePersistentDomain(forName: suite)
        window = NSWindow(contentRect: NSRect(x: -10_000, y: -10_000, width: 1400, height: 900),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        window.isReleasedWhenClosed = false
        let host = NSHostingView(rootView: MacShellView(app: app, onSignIn: {}).defaultAppStorage(defaults))
        host.sizingOptions = []
        window.contentView = host
        window.orderFrontRegardless()
        try await settle()
        app.showSetup = false
    }

    override func tearDown() async throws {
        window.close()
        defaults.removePersistentDomain(forName: suite)
        window = nil; app = nil; defaults = nil
    }

    /// However short the window, the sidebar fills it from top to bottom and its rows can be scrolled.
    func testSidebarKeepsToTheWindowAtEveryHeight() async throws {
        let screens: [(String, MacRoute)] = [("library", .library), ("cards", .cards(.review)), ("guide", .guide("")), ("course", .sources(courseId: "c0"))]
        for (name, route) in screens {
            app.route = route
            for height in [900, 656, 655, 560, 480] as [CGFloat] {
                window.setContentSize(NSSize(width: 1400, height: height))
                try await settle()
                try shoot("\(name)-\(Int(height))")
                let at = "\(name) at \(Int(height))"
                let bar = try XCTUnwrap(sidebarBar, at)
                XCTAssertEqual(height - bar.maxY, 8, accuracy: 0.5, "\(at): the sidebar's top")
                let list = try XCTUnwrap(sidebarList, at)
                let shown = list.convert(list.bounds, to: nil)
                XCTAssertGreaterThan(shown.height, 130, "\(at): room to scroll")
                XCTAssertGreaterThan(shown.minY, 130, "\(at): Settings and the footer stay below the list")
                XCTAssertLessThanOrEqual(shown.maxY, bar.minY, "\(at): the list starts below the header")
                XCTAssertGreaterThan(try XCTUnwrap(list.documentView).frame.height, shown.height, "\(at): the rest is reached by scrolling")
            }
        }
    }

    /// The gutter beside the sidebar drags on every screen, and the width carries between them.
    func testSidebarWidthDragsOnEveryScreen() async throws {
        window.setContentSize(NSSize(width: 1400, height: 600))
        var expected: CGFloat = 254
        for (name, route, by) in [("library", .library, 40), ("guide", .guide(""), -20), ("course", .sources(courseId: "c0"), 30)] as [(String, MacRoute, CGFloat)] {
            app.route = route
            try await settle()
            XCTAssertEqual(try sidebarWidth(), expected, accuracy: 0.5, "\(name) keeps the width")
            try await drag(from: expected - 4, by: by)
            try shoot("dragged-\(name)")
            expected += by
            XCTAssertEqual(try sidebarWidth(), expected, accuracy: 0.5, "\(name) resizes")
        }
        try await drag(from: expected - 4, by: 300)
        XCTAssertEqual(try sidebarWidth(), 340, accuracy: 0.5, "the widest")
        try await drag(from: 336, by: -300)
        XCTAssertEqual(try sidebarWidth(), 210, accuracy: 0.5, "the narrowest")
        try await drag(from: 206, by: 0, clicks: 2)
        XCTAssertEqual(try sidebarWidth(), 254, accuracy: 0.5, "double-click resets")
    }

    /// A course's tabs switch the page under one header: its path, tabs and title stay where they are.
    func testCourseHeaderStaysPutBetweenTabs() async throws {
        app.webController.onCourseJobs = { _ in } // the hidden page has no runs of its own to report
        app.sources.updateJobs([["id": "run", "courseId": "c0", "kind": "process", "status": "running"]])
        app.sources.setReviews(2, courseId: "c0")
        app.showCourse("c0", panel: "Overview")
        app.showCourse("c0", panel: "Pipeline") // so both have somewhere to go back to
        for width in [1800, 1512, 1100, 980, 760] as [CGFloat] {
            window.setContentSize(NSSize(width: width, height: 800))
            var headers: [String: [Data]] = [:]
            for panel in ["Overview", "Pipeline", "Study"] {
                app.showCourse("c0", panel: panel)
                try await settle()
                try await settle()
                try shoot("course-\(Int(width))-\(panel)")
                // Without room for the sidebar, a 36-point bar stands in for it.
                let left = sidebarBar == nil ? 0 : try sidebarWidth(), top: CGFloat = sidebarBar == nil ? 36 : 0
                headers[panel] = try pixels([
                    NSRect(x: left, y: top, width: 200, height: 72), // the path
                    NSRect(x: left + 520, y: top + 72, width: 100, height: 36), // Tools, after the tabs
                    NSRect(x: left, y: top + 108, width: 230, height: 46), // the title and course code
                ])
            }
            for (i, part) in ["path", "tabs", "title"].enumerated() {
                let overview = try XCTUnwrap(headers["Overview"]?[i])
                XCTAssertGreaterThan(Set(overview).count, 20, "the \(part) is in the picture at \(Int(width))")
                XCTAssertEqual(overview, headers["Pipeline"]?[i], "the \(part) moves on Sources at \(Int(width))")
                if part == "title" { XCTAssertEqual(overview, headers["Study"]?[i], "the title moves on Study at \(Int(width))") }
            }
        }
    }

    // MARK: Helpers

    private func settle() async throws {
        window.layoutIfNeeded()
        window.contentView?.layoutSubtreeIfNeeded()
        try await Task.sleep(for: .milliseconds(15))
        window.layoutIfNeeded()
        window.contentView?.layoutSubtreeIfNeeded()
    }

    private func all<V: NSView>(_ type: V.Type, in view: NSView) -> [V] {
        ((view as? V).map { [$0] } ?? []) + view.subviews.flatMap { all(type, in: $0) }
    }

    /// The sidebar's draggable top row, in the window's coordinates (y up).
    private var sidebarBar: NSRect? {
        all(WindowDragArea.DragView.self, in: window.contentView!).map { $0.convert($0.bounds, to: nil) }
            .first { abs($0.minX - 8) < 0.5 && $0.width < 340 }
    }

    private var sidebarList: NSScrollView? {
        guard let bar = sidebarBar else { return nil }
        return all(NSScrollView.self, in: window.contentView!).first {
            let frame = $0.convert($0.bounds, to: nil)
            return frame.minX >= bar.minX && frame.maxX <= bar.maxX && frame.width > 150
        }
    }

    private func sidebarWidth() throws -> CGFloat { try XCTUnwrap(sidebarBar).maxX + 8 }

    /// Whatever is under the pointer gets the drag, as from the window.
    private func drag(from x: CGFloat, by dx: CGFloat, clicks: Int = 1) async throws {
        let host = try XCTUnwrap(window.contentView)
        func event(_ type: NSEvent.EventType, _ x: CGFloat) throws -> NSEvent {
            try XCTUnwrap(NSEvent.mouseEvent(
                with: type, location: NSPoint(x: x, y: 300), modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: clicks, pressure: 1))
        }
        let target = try XCTUnwrap(host.hitTest(NSPoint(x: x, y: 300)))
        target.mouseDown(with: try event(.leftMouseDown, x))
        for step in 1...5 where dx != 0 {
            target.mouseDragged(with: try event(.leftMouseDragged, x + dx * CGFloat(step) / 5))
            try await Task.sleep(for: .milliseconds(5))
        }
        target.mouseUp(with: try event(.leftMouseUp, x + dx))
        try await settle()
    }

    private func picture() throws -> NSBitmapImageRep {
        let content = try XCTUnwrap(window.contentView)
        let view = content.superview ?? content
        let rep = try XCTUnwrap(view.bitmapImageRepForCachingDisplay(in: view.bounds))
        view.cacheDisplay(in: view.bounds, to: rep)
        return rep
    }

    /// What the window shows in each part, in points from its top left.
    private func pixels(_ parts: [NSRect]) throws -> [Data] {
        let rep = try picture()
        let bytes = try XCTUnwrap(rep.bitmapData)
        let scale = CGFloat(rep.pixelsWide) / rep.size.width, pixel = rep.bitsPerPixel / 8
        return parts.map { part in
            let rows = Int(part.minY * scale)..<min(rep.pixelsHigh, Int(part.maxY * scale))
            return rows.reduce(into: Data()) { data, y in
                data.append(bytes + y * rep.bytesPerRow + Int(part.minX * scale) * pixel, count: Int(part.width * scale) * pixel)
            }
        }
    }

    private func shoot(_ name: String) throws {
        guard let dir = ProcessInfo.processInfo.environment["PADSYNC_SHELL_SHOTS"] else { return }
        let rep = try picture()
        try rep.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name).png"))
    }
}
