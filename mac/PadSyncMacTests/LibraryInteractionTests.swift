import AppKit
import PadData
import PadModel
import SwiftUI
import XCTest
@testable import padSync

/// Stands in for the key window of the active app, off screen, without taking either from the owner's.
private final class StandInWindow: NSWindow {
    var key = true
    override var isKeyWindow: Bool { key }
    override var canBecomeKey: Bool { true }
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }
}

/// A drag over the grid. A real session would take the owner's pointer.
private final class DragStandIn: NSObject, NSDraggingInfo {
    let draggingPasteboard = NSPasteboard.withUniqueName()
    let draggingLocation: NSPoint
    @MainActor init(at p: NSPoint, _ text: String) {
        draggingLocation = p
        super.init()
        draggingPasteboard.setString(text, forType: .string)
    }
    var draggingDestinationWindow: NSWindow? { nil }
    var draggingSourceOperationMask: NSDragOperation { .move }
    var draggedImageLocation: NSPoint { draggingLocation }
    var draggedImage: NSImage? { nil }
    var draggingSource: Any? { nil }
    var draggingSequenceNumber: Int { 1 }
    var draggingFormation: NSDraggingFormation = .none
    var animatesToDestination = false
    var numberOfValidItemsForDrop = 1
    var springLoadingHighlight: NSSpringLoadingHighlight { .none }
    func slideDraggedImage(to screenPoint: NSPoint) {}
    func resetSpringLoading() {}
    func enumerateDraggingItems(options: NSDraggingItemEnumerationOptions, for view: NSView?, classes: [AnyClass], searchOptions: [NSPasteboard.ReadingOptionKey: Any], using block: (NSDraggingItem, Int, UnsafeMutablePointer<ObjCBool>) -> Void) {}
}

@MainActor private var appCountsAsActive = true
@MainActor private weak var standIn: StandInWindow?
extension NSApplication {
    @objc fileprivate var standInIsActive: Bool { appCountsAsActive }
    @objc fileprivate var standInKeyWindow: NSWindow? { standIn?.key == true ? standIn : nil }
    fileprivate static func swapIsActive() {
        for (real, stand) in [(#selector(getter: NSApplication.isActive), #selector(getter: NSApplication.standInIsActive)),
                              (#selector(getter: NSApplication.keyWindow), #selector(getter: NSApplication.standInKeyWindow))] {
            method_exchangeImplementations(class_getInstanceMethod(NSApplication.self, real)!, class_getInstanceMethod(NSApplication.self, stand)!)
        }
    }
}

/// Every way to act on the Library, as real events through a real window: each kind of item, in each view,
/// with nothing, itself, another or several selected, at the top and at the bottom edge.
/// `TEST_RUNNER_PADSYNC_SHELL_SHOTS=<dir>` also saves pictures.
@MainActor
final class LibraryInteractionTests: XCTestCase {
    private struct StubTransport: SyncTransport {
        func send(_ method: String, _ path: String, body: Data?) async throws -> (Data, Int) { (Data("{}".utf8), 200) }
    }
    private var window: StandInWindow!
    private var app: MacAppModel!
    private var defaults: UserDefaults!
    private let suite = "LibraryInteractionTests"
    private let notebooks = (0..<24).map { String(format: "n%02d", $0) }
    /// The folder's items in the order it shows them.
    private var order: [String] { ["c0", "c1", "p0", "p1", "p2"] + notebooks }

    override func setUp() async throws {
        appCountsAsActive = true
        NSApplication.swapIsActive()
        // SwiftUI describes its views only while something listens.
        _ = NSApp.perform(NSSelectorFromString("accessibilitySetValue:forAttribute:"), with: true, with: "AXEnhancedUserInterface")
        let db = try AppDatabase.inMemory()
        func folder(_ id: String, _ name: String, _ parent: String?, code: String? = nil) -> Entity {
            var d: [String: JSONValue] = ["name": .string(name)]
            if let parent { d["folderId"] = .string(parent) }
            if let code { d["course"] = .object(["code": .string(code)]) }
            return Entity(id: id, kind: .folder, notebookId: "", parentId: "", data: .object(d), hlc: "", deleted: false, dirty: false)
        }
        try db.save(notebooks.map { id in
            Entity(id: id, kind: .notebook, notebookId: id, parentId: "",
                   data: .object(["title": .string("Notebook \(id)"), "folderId": .string("f")]), hlc: "", deleted: false, dirty: false)
        } + [Entity(id: "book", kind: .notebook, notebookId: "book", parentId: "",
                    data: .object(["title": .string("Novel"), "reading": .object(["shelf": .bool(true)])]), hlc: "", deleted: false, dirty: false),
             folder("f", "Folder", nil), folder("c0", "Course 0", "f", code: "CS0"), folder("c1", "Course 1", "f", code: "CS1"),
             folder("p0", "Plain 0", "f"), folder("p1", "Plain 1", "f"), folder("p2", "Plain 2", "f")])
        app = MacAppModel(store: MacStore(database: db, transport: StubTransport()), webController: WebController())
        for _ in 0..<300 where app.library.snapshot.notebooks.count < 25 { try await Task.sleep(for: .milliseconds(10)) }
        app.currentFolderId = "f"
        app.library.presentation.layouts["f"] = "grid"
        defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defaults.removePersistentDomain(forName: suite)
        window = StandInWindow(contentRect: NSRect(x: -10_000, y: -10_000, width: 1100, height: 700),
                               styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        standIn = window
        window.isReleasedWhenClosed = false
        window.alphaValue = 0
        window.ignoresMouseEvents = true
        open(.library)
        window.orderFrontRegardless()
        window.makeKey()
        await pump(300)
    }

    private func open(_ mode: MacLibraryView.Mode) {
        let host = NSHostingView(rootView: MacLibraryView(app: app, mode: mode).defaultAppStorage(defaults))
        host.sizingOptions = []
        window.contentView = host
    }

    override func tearDown() async throws {
        for w in menus { w.close() }
        window.close()
        await pump(50)
        NSApplication.swapIsActive()
        defaults.removePersistentDomain(forName: suite)
        app.library.presentation.layouts["f"] = nil
        window = nil; app = nil; defaults = nil
    }

    // MARK: The ⋯ button

    /// It used to open for notebooks in Gallery only: never for a folder, a course or a List row.
    func testMoreOpensOnceAndClosesOnTheSecondPress() async throws {
        for view in ["grid", "list"] {
            try await show(view)
            for selection in ["nothing", "itself", "another", "itself and another"] {
                for id in ["c0", "p1", "n00", "n23"] {
                    app.librarySelection = Set((selection.contains("itself") ? [id] : []) + (selection.contains("another") ? ["n05"] : []))
                    let before = app.librarySelection
                    await bring(id)
                    let label = "\(view) \(id), \(selection) selected"
                    let more = try XCTUnwrap(at(id, .more), label)
                    XCTAssertTrue(reachesGrid(more), "\(label): something covers its ⋯")
                    await click(more)
                    XCTAssertEqual(menus.count, 1, "\(label): opens")
                    XCTAssertEqual(app.librarySelection, before, "\(label): the selection stays")
                    let many = selection == "itself and another"
                    XCTAssertEqual(labels(in: menus.first).contains(many ? "Delete 2 Items" : "Delete"), true, "\(label): acts on the right items, not \(labels(in: menus.first))")
                    await click(more)
                    await pump(250)
                    XCTAssertEqual(menus.count, 0, "\(label): closes")
                }
            }
        }
    }

    /// A menu moves with a press on another ⋯, and works in a window behind another app.
    func testMoreMovesBetweenItemsAndWorksInTheBackground() async throws {
        await click(try XCTUnwrap(at("c0", .more)))
        await click(try XCTUnwrap(at("p2", .more)))
        await pump(250)
        XCTAssertEqual(menus.count, 1, "another item's ⋯ takes the menu over")
        for w in menus { w.close() }
        await pump(100)

        window.key = false
        appCountsAsActive = false
        for id in ["c1", "p0", "n01"] {
            await bring(id)
            await click(try XCTUnwrap(at(id, .more)))
            XCTAssertEqual(menus.count, 1, "\(id): the first click in a window behind acts")
            for w in menus { w.close() }
            await pump(250)
            await click(try XCTUnwrap(at(id, .card)))
            XCTAssertEqual(app.librarySelection, [id])
        }
    }

    /// The bar with the selection's actions, the Undo message and a pending move used to float over the last row.
    func testNothingCoversTheLastRow() async throws {
        for view in ["grid", "list"] {
            try await show(view)
            for state in ["selection", "cut", "undo"] {
                app.librarySelection = ["n02"]
                await pump(100)
                if state == "cut" { await key("x", 7, .command) }
                if state == "undo" { app.tell("Moved", undo: {}) }
                await scroll(to: 99_999)
                for id in ["n22", "n23"] {
                    for part in [LibraryDocumentView.Part.more, .check, .card] {
                        let p = try XCTUnwrap(at(id, part))
                        XCTAssertTrue(grid.visibleRect.contains(grid.convert(p, from: nil)) && reachesGrid(p), "\(view), \(state): \(id) \(part)")
                    }
                }
                await pump(250)
                shoot("library-\(view)-\(state)")
                if let receipt = app.receipt { app.dismiss(receipt) }
                await key("\u{1b}", 53)
                await key("\u{1b}", 53)
            }
        }
    }

    // MARK: Selecting and opening

    func testClicksCheckboxesAndRanges() async throws {
        for view in ["grid", "list"] {
            try await show(view)
            func on(_ id: String, _ part: LibraryDocumentView.Part = .card, _ flags: NSEvent.ModifierFlags = []) async throws -> Set<String> {
                await bring(id)
                await click(try XCTUnwrap(at(id, part)), flags)
                return app.librarySelection
            }
            for id in ["c1", "p1", "n01"] {
                try await expect(on(id), [id], "\(view): a click selects one")
                try await expect(on(id, .check), [], "\(view): its checkbox takes it out")
                try await expect(on(id, .check), [id], "\(view): and puts it back")
                try await expect(on("p0", .check), [id, "p0"], "\(view): another's adds to it")
                try await expect(on("p0", .card, .command), [id], "\(view): ⌘-click is the same")
                try await expect(on("p0", .card, .command), [id, "p0"], "\(view): both ways")
                try await expect(on(id), [id], "\(view): a plain click on a selected item leaves only it")
            }
            _ = try await on("c1")
            try await expect(on("p1", .card, .shift), ["c1", "p0", "p1"], "\(view): ⇧-click takes the range")
            try await expect(on("p0", .card, .shift), ["c1", "p0"], "\(view): and shortens it from the same start")
            try await expect(on("c0", .card, .shift), ["c0", "c1"], "\(view): and turns round")
            try await expect(on("p1", .check, .shift), ["c0", "c1", "p0", "p1"], "\(view): ⇧ on a checkbox adds the range")
            // Beside the cards.
            await click(NSPoint(x: 8, y: 300))
            XCTAssertEqual(app.librarySelection, [], "\(view): a click beside the items clears the selection")
        }
    }

    func testDoubleClickOpens() async throws {
        for view in ["grid", "list"] {
            for id in ["c0", "p0", "n00"] {
                // Selected already, or among others: all the same.
                for selection in [[], [id], [id, "c1"], ["c1"]] {
                    app.route = .library
                    app.currentFolderId = "f"
                    try await show(view)
                    app.librarySelection = Set(selection)
                    await bring(id)
                    let p = try XCTUnwrap(at(id, .card))
                    await doubleClick(p, .command)
                    XCTAssertEqual(app.currentFolderId, "f", "\(view) \(id): ⌘-clicks only select")
                    XCTAssertEqual(app.route, .library)
                    await doubleClick(p)
                    if id == "n00" { XCTAssertEqual(app.route, .notebook(id: id, sectionId: nil), "\(view), \(selection)") }
                    else { XCTAssertEqual(app.currentFolderId, id, "\(view), \(selection)") }
                }
            }
        }
    }

    func testRightClickKeepsTheSelection() async throws {
        for view in ["grid", "list"] {
            try await show(view)
            for id in ["c0", "p1", "n01"] {
                for (selection, many) in [([], false), ([id], false), (["c1"], false), ([id, "c1"], true)] as [([String], Bool)] {
                    await bring(id)
                    app.librarySelection = Set(selection)
                    await pump(60)
                    await rightClick(try XCTUnwrap(at(id, .card)))
                    XCTAssertEqual(menus.count, 1, "\(view) \(id) \(selection)")
                    XCTAssertTrue(labels(in: menus.first).contains(many ? "Delete 2 Items" : "Delete"), "\(view) \(id) \(selection)")
                    XCTAssertEqual(app.librarySelection, Set(selection))
                    for w in menus { w.close() }
                    await pump(60)
                }
            }
            await rightClick(NSPoint(x: 8, y: 300))
            XCTAssertTrue(labels(in: menus.first).contains("Select All"), "\(view): the page has its own menu")
            for w in menus { w.close() }
            await pump(60)
        }
    }

    // MARK: Keys

    private static let left = ("\u{F702}", UInt16(123)), right = ("\u{F703}", UInt16(124)), down = ("\u{F701}", UInt16(125)), up = ("\u{F700}", UInt16(126))
    private func arrow(_ a: (String, UInt16), _ flags: NSEvent.ModifierFlags = []) async -> Set<String> {
        await key(a.0, a.1, flags.union([.numericPad, .function]))
        return app.librarySelection
    }

    func testArrowKeysFollowTheLayout() async throws {
        app.librarySelection = []
        try await expect(await arrow(Self.right), ["c0"], "starts at the first")
        try await expect(await arrow(Self.right), ["c1"], "")
        try await expect(await arrow(Self.down), ["p1"], "down goes to the folder below, not along the notebooks' columns")
        try await expect(await arrow(Self.up), ["c1"], "and back")
        try await expect(await arrow(Self.left), ["c0"], "")
        try await expect(await arrow(Self.down), ["p0"], "")
        try await expect(await arrow(Self.down), ["n00"], "")
        try await expect(await arrow(Self.right, .shift), ["n00", "n01"], "⇧ extends")
        try await expect(await arrow(Self.right, .shift), ["n00", "n01", "n02"], "")
        try await expect(await arrow(Self.left, .shift), ["n00", "n01"], "and shrinks")
        try await expect(await arrow(Self.left, .shift), ["n00"], "")
        try await expect(await arrow(Self.left, .shift), ["n00", "p2"], "and goes past the start")
        _ = await arrow(Self.right)
        for _ in 0..<12 { _ = await arrow(Self.down) }
        let last = try XCTUnwrap(app.librarySelection.first)
        await pump(200)
        XCTAssertGreaterThan(last, "n20")
        XCTAssertTrue(grid.visibleRect.contains(try XCTUnwrap(grid.rect(of: last, .card))), "the page follows the keyboard")

        try await show("list")
        await click(try XCTUnwrap(at("p2", .card)))
        try await expect(await arrow(Self.down), ["n00"], "one column in the List")
        try await expect(await arrow(Self.up), ["p2"], "")
    }

    func testKeysActOnTheSelection() async throws {
        for view in ["grid", "list"] {
            try await show(view)
            await click(try XCTUnwrap(at("p0", .card)))
            await key("a", 0, .command)
            XCTAssertEqual(app.librarySelection, Set(order), "\(view): ⌘A")
            await key("\u{1b}", 53)
            XCTAssertEqual(app.librarySelection, [], "\(view): Esc")
            await click(try XCTUnwrap(at("p0", .card)))
            await key(" ", 49)
            XCTAssertEqual(app.librarySelection, [], "\(view): Space takes it out")
            await key(" ", 49)
            XCTAssertEqual(app.librarySelection, ["p0"], "\(view): and back in")

            _ = await arrow(Self.up, .command)
            XCTAssertEqual(app.currentFolderId, "", "\(view): ⌘↑ goes up")
            XCTAssertEqual(app.library.snapshot.folderMap["p0"]?.folderId, "f", "\(view): and moves nothing")
            app.currentFolderId = "f"
            await pump(150)
            await click(try XCTUnwrap(at("p0", .card)))
            await key("\r", 36)
            XCTAssertEqual(app.currentFolderId, "p0", "\(view): Return opens")
            app.currentFolderId = "f"
            await pump(150)
            await click(try XCTUnwrap(at("p0", .card)))
            _ = await arrow(Self.down, .command)
            XCTAssertEqual(app.currentFolderId, "p0", "\(view): ⌘↓ opens")
            app.currentFolderId = "f"
            await pump(150)

            await click(try XCTUnwrap(at("p0", .card)))
            await key("\u{F705}", 120, .function)
            XCTAssertEqual(app.libraryDialog, .rename("p0"), "\(view): F2 renames")
            app.libraryDialog = nil
            await pump(200)

            // The keyboard is back with the items after a dialog.
            await key("\u{7f}", 51)
            XCTAssertEqual(app.receipt?.message, "Deleted “Plain 0”", "\(view): Delete")
            await settle { self.app.library.snapshot.folderMap["p0"] == nil }
            await key("z", 6, .command)
            await settle { self.app.library.snapshot.folderMap["p0"] != nil }
            XCTAssertNotNil(app.library.snapshot.folderMap["p0"], "\(view): ⌘Z")
            XCTAssertNil(app.receipt)
            await pump(150)

            // Cut in one folder, paste in another.
            await click(try XCTUnwrap(at("p2", .card)))
            await key("x", 7, .command)
            await doubleClick(try XCTUnwrap(at("p0", .card)))
            await pump(200)
            await key("v", 9, .command)
            await settle { self.app.library.snapshot.folderMap["p2"]?.folderId == "p0" }
            XCTAssertEqual(app.library.snapshot.folderMap["p2"]?.folderId, "p0", "\(view): ⌘X, ⌘V")
            if let receipt = app.receipt { app.answer(receipt) }
            app.currentFolderId = "f"
            await settle { self.app.library.snapshot.folderMap["p2"]?.folderId == "f" }
            await pump(150)
        }
    }

    // MARK: Preview, search and home

    func testPreviewRows() async throws {
        try await show("preview", grid: false)
        for id in ["Course 1", "Plain 1", "Notebook n01"] {
            let short = ["Course 1": "c1", "Plain 1": "p1", "Notebook n01": "n01"][id]!
            await click(try row(id))
            XCTAssertEqual(app.librarySelection, [short], "a click selects one")
            await click(try row("Plain 2"), .command)
            XCTAssertEqual(app.librarySelection, [short, "p2"], "⌘ adds")
            await rightClick(try row(id))
            XCTAssertEqual(menus.count, 1)
            XCTAssertTrue(labels(in: menus.first).contains("Delete 2 Items"), "the menu acts on both")
            await closeMenus()
            await click(try row("Plain 2"), .command)
            XCTAssertEqual(app.librarySelection, [short], "and takes out")
        }
        await click(try row("Plain 1"))
        await click(try row("Notebook n00"), .shift)
        XCTAssertEqual(app.librarySelection, ["p1", "p2", "n00"])
        try await expect(await arrow(Self.down), ["n01"], "the keyboard goes on from the last one")
        try await expect(await arrow(Self.up), ["n00"], "")
        await key("\r", 36)
        XCTAssertEqual(app.route, .notebook(id: "n00", sectionId: nil), "Return opens")
        app.route = .library
        await pump(100)
        await doubleClick(try row("Plain 0"))
        XCTAssertEqual(app.currentFolderId, "p0", "a double-click opens")
    }

    func testSearchFromTheKeyboard() async throws {
        try await show("grid")
        await key("f", 3, .command)
        for c in "n1" { await key(String(c), 0) }
        await pump(300)
        XCTAssertEqual(spots { $0.label == "Search results" }.count, 1)
        await key("\u{F701}", 125, [.numericPad, .function])
        await pump(100)
        XCTAssertEqual(app.librarySelection.count, 1, "↓ goes into the results")
        let first = app.librarySelection
        let next = await arrow(Self.down)
        XCTAssertNotEqual(next, first, "and on through them")
        await key("\u{1b}", 53)
        await key("\u{1b}", 53)
        await pump(200)
        XCTAssertEqual(app.librarySelection, [])
        XCTAssertEqual(spots { $0.label == "Search results" }.count, 0, "Esc leaves the search")
        XCTAssertEqual(app.currentFolderId, "f")

        await key("f", 3, .command)
        for c in "n17" { await key(String(c), 0) }
        await pump(300)
        await key("\r", 36)
        await pump(100)
        XCTAssertEqual(app.route, .notebook(id: "n17", sectionId: nil), "Return opens what it found")
    }

    func testFooterButtons() async throws {
        func press(_ button: String, _ line: UInt = #line) async throws {
            await click(try XCTUnwrap(spots { $0.label == button || $0.help == button }.max { $0.point.y > $1.point.y }, "\(button) in the footer", line: line).point)
            await pump(150)
        }
        for view in ["grid", "list", "preview"] {
            try await show(view, grid: view != "preview")
            func select(_ ids: Set<String>) async { app.librarySelection = ids; await pump(200) }
            await select(["p1"])
            try await press("Move to another folder")
            XCTAssertEqual(app.libraryDialog, .move(["p1"]))
            app.libraryDialog = nil
            await pump(200)
            try await press("Put the selection in a new folder")
            XCTAssertEqual(app.libraryDialog, .folderName(under: "f", group: ["p1"]))
            app.libraryDialog = nil
            await pump(200)

            for (button, message, gone) in [("Move to the parent folder", "Moved “Plain 1” up to the top level", { (f: LibraryFolder?) in f?.folderId ?? "" == "" }),
                                            ("Hide from the Library, ⌘K, search and Today", "Archived “Plain 1”", { $0?.archivedAt != nil }),
                                            ("Move to Recently Deleted", "Deleted “Plain 1”", { $0 == nil })] as [(String, String, (LibraryFolder?) -> Bool)] {
                await select(["p1"])
                try await press(button)
                XCTAssertEqual(app.receipt?.message, message, view)
                await settle { gone(self.app.library.snapshot.folderMap["p1"]) }
                XCTAssertTrue(gone(app.library.snapshot.folderMap["p1"]), "\(view): \(button)")
                XCTAssertEqual(app.librarySelection, [], "\(view): \(button): what went away isn't selected")
                try await press("Undo")
                await settle { !gone(self.app.library.snapshot.folderMap["p1"]) }
                XCTAssertFalse(gone(app.library.snapshot.folderMap["p1"]), "\(view): \(button): Undo")
                XCTAssertNil(app.receipt)
            }
            await select(["p1", "n00"])
            XCTAssertEqual(spots { $0.help == "Export the selected notebooks as one PDF" }.count, 1)
            XCTAssertEqual(spots { $0.help == "Hide from the Library, ⌘K, search and Today" }.count, 0, "nothing that can't be done with a notebook")
            try await press("Clear selection (Esc)")
            XCTAssertEqual(app.librarySelection, [], view)
        }
    }

    /// Dragging beside the items selects with a rectangle, and the page's own buttons work.
    func testPageButtonsAndDragSelection() async throws {
        for view in ["grid", "list"] {
            try await show(view)
            let a = try XCTUnwrap(grid.rect(of: "c0", .card)), b = try XCTUnwrap(grid.rect(of: "c1", .card))
            await drag(from: grid.convert(NSPoint(x: 6, y: a.minY - 4), to: nil), to: grid.convert(NSPoint(x: b.midX, y: b.midY), to: nil))
            XCTAssertEqual(app.librarySelection, ["c0", "c1"], view)
            await click(NSPoint(x: 8, y: 300))
            XCTAssertEqual(app.librarySelection, [], view)
        }
        let all = try XCTUnwrap(spots { $0.label == "Select all" }.first).point
        await click(all)
        XCTAssertEqual(app.librarySelection, Set(order))
        await click(all)
        XCTAssertEqual(app.librarySelection, [])

        try await show("grid")
        app.currentFolderId = "p0"
        await pump(300)
        XCTAssertEqual(spots { $0.label == "New notebook" }.isEmpty, false)
        await click(try XCTUnwrap(spots { $0.label == "New notebook" }.first).point)
        XCTAssertEqual(app.libraryDialog, .newNotebook(under: "p0"), "an empty folder's button")
    }

    /// A notebook's ⋯, a book's and an open notebook's each send it to the iPad, like ⌘K.
    func testOpenOnTheIPadFromEveryMenu() async throws {
        let database = app.store.database
        func sent(_ notebook: String, _ page: String?, _ place: String, line: UInt = #line) throws {
            let row = try XCTUnwrap(database.writer.read { try Entity.fetchOne($0, key: OpenRequest.prefix + database.device) }, place, line: line)
            let found = OpenRequest.pending([row], me: "the iPad", handled: 0, now: Int64(Date.now.timeIntervalSince1970 * 1000))
            XCTAssertEqual(found?.notebookId, notebook, place, line: line)
            XCTAssertEqual(found?.sectionId, page, place, line: line)
        }
        for view in ["grid", "list"] {
            try await show(view)
            let id = view == "grid" ? "n00" : "n01"
            await bring(id)
            try await pick("Open on the iPad", from: XCTUnwrap(at(id, .more)))
            try sent(id, nil, view)
        }
        open(.books)
        await pump(300)
        try await pick("Open on the iPad", from: XCTUnwrap(spots { $0.help == "More actions" }.first).point)
        try sent("book", nil, "books")

        // An open notebook sends the page on screen.
        try database.save([Entity(id: "page", kind: .section, notebookId: "n02", parentId: "",
                                  data: .object(["title": .string("Page"), "order": .string("a0"), "width": .number(1000), "height": .number(1400)]),
                                  hlc: "", deleted: false, dirty: false)])
        app.openNotebook("n02")
        let host = NSHostingView(rootView: MacShellView(app: app, onSignIn: {}).defaultAppStorage(defaults))
        host.sizingOptions = []
        window.contentView = host
        app.showSetup = false
        await pump(800)
        let more = try XCTUnwrap(spots { $0.label == "More" }.first, "\(spots { !$0.label.isEmpty }.map(\.label))").point
        try await pick("Open This Page on the iPad", from: more)
        try sent("n02", "page", "notebook")
    }

    func testBooksArchiveAndDeleted() async throws {
        func press(_ what: String, line: UInt = #line) async throws {
            await click(try XCTUnwrap(spots { $0.label == what || $0.help == what }.max { $0.point.x < $1.point.x }, "\(what), not \(spots { !$0.label.isEmpty }.map(\.label))", line: line).point)
            await pump(200)
        }
        // A book: its ⋯, its details, and back to the notebooks with Undo.
        open(.books)
        await pump(300)
        let more = try XCTUnwrap(spots { $0.help == "More actions" }.first).point
        await click(more)
        XCTAssertEqual(menus.count, 1)
        XCTAssertTrue(labels(in: menus.first).contains("Move to Notebooks"), "\(labels(in: menus.first))")
        await click(more)
        await pump(300)
        XCTAssertEqual(menus.count, 0)
        try await pick("Book details", from: more)
        XCTAssertEqual(spots { $0.label == "Back to Books" }.count, 1)
        try await press("Back to Books")
        try await pick("Rename…", from: more)
        XCTAssertEqual(app.libraryDialog, .rename("book"))
        app.libraryDialog = nil
        await pump(200)
        try await pick("Move to Notebooks", from: more)
        await settle { self.app.library.snapshot.books.isEmpty }
        XCTAssertEqual(app.receipt?.message, "Moved “Novel” to notebooks")
        try await press("Undo")
        await settle { self.app.library.snapshot.books.count == 1 }
        XCTAssertEqual(app.library.snapshot.books.count, 1)

        // Archived folders open, and come back.
        app.archive(app.library.items(["p1"]), true)
        if let receipt = app.receipt { app.dismiss(receipt) }
        await settle { !self.app.library.snapshot.archived.isEmpty }
        open(.archive)
        await pump(300)
        try await press("Unarchive")
        await settle { self.app.library.snapshot.archived.isEmpty }
        XCTAssertEqual(app.receipt?.message, "Unarchived “Plain 1”")
        try await press("Undo")
        await settle { !self.app.library.snapshot.archived.isEmpty }
        app.route = .archive
        await click(try XCTUnwrap(spots { $0.label.contains("Plain 1") }.first).point)
        XCTAssertEqual(app.route, .library)
        XCTAssertEqual(app.currentFolderId, "p1")
        app.archive(app.library.items(["p1"]), false)
        if let receipt = app.receipt { app.dismiss(receipt) }

        // Deleted: a row selects, the button restores, and Undo returns it.
        app.deleteItems(["n01"]); app.deleteItems(["n02"])
        if let receipt = app.receipt { app.dismiss(receipt) }
        await settle { self.app.library.snapshot.deleted.count == 2 }
        open(.deleted)
        await pump(300)
        for id in ["n01", "n02"] {
            let row = try XCTUnwrap(spots { $0.label.contains("Notebook \(id)") }.min { $0.point.x < $1.point.x }, id).point
            await click(row)
            try await press("Restore")
            await settle { self.app.library.snapshot.notebookMap[id] != nil }
            XCTAssertEqual(app.receipt?.message, "Restored “Notebook \(id)”")
        }
        try await press("Undo")
        await settle { self.app.library.snapshot.deleted.count == 1 }
        XCTAssertEqual(app.library.snapshot.deleted.map(\.id), ["n02"])
    }

    /// Every ⋯ and other menu button that SwiftUI draws opens on the first press and closes on the second.
    func testMenuButtonsToggle() async throws {
        app.library.presentation.pins = ["n04"]
        defer { app.library.presentation.pins = [] }
        for (place, folder, layout, selection) in [("home", "", "", nil), ("preview, nothing", "f", "preview", nil), ("preview, a folder", "f", "preview", "p1"),
                                                   ("preview, a notebook", "f", "preview", "n02"), ("grid", "f", "grid", "n02")] as [(String, String, String, String?)] {
            app.currentFolderId = folder
            if !folder.isEmpty { app.library.presentation.layouts[folder] = layout }
            app.librarySelection = Set(selection.map { [$0] } ?? [])
            await pump(300)
            let buttons = spots { $0.help == "More actions" || $0.label == "New" || $0.help == "Sort notebooks" || $0.help == "Sort by" }
            XCTAssertGreaterThan(buttons.count, layout == "grid" ? 0 : 1, place)
            for button in buttons {
                await click(button.point)
                await pump(200)
                XCTAssertEqual(menus.count, 1, "\(place): \(button.name) opens")
                await click(button.point)
                await pump(400)
                XCTAssertEqual(menus.count, 0, "\(place): \(button.name) closes")
                await closeMenus()
            }
        }
        // The cards at the top of the Library open with one click.
        for title in ["Continue", "Pinned"] {
            app.route = .library
            app.currentFolderId = ""
            app.librarySelection = []
            await pump(300)
            let more = spots { $0.help == "More actions" }.map(\.point).sorted { $0.y > $1.y }
            let beside = try XCTUnwrap(title == "Pinned" ? more.last : more.first)
            await click(NSPoint(x: beside.x - 120, y: beside.y))
            guard case .notebook = app.route else { XCTFail("\(title): the card opens its notebook"); continue }
        }
    }

    /// Items land in a folder that can take them, and nowhere else; files also land on the page.
    func testDropsOnFolders() async throws {
        for view in ["grid", "list"] {
            try await show(view)
            func over(_ id: String, _ ids: [String]) throws -> (DragStandIn, NSDragOperation) {
                let d = DragStandIn(at: try XCTUnwrap(at(id, .card)), "padsync-items:" + ids.joined(separator: ","))
                return (d, grid.draggingEntered(d))
            }
            for (id, ids) in [("p1", ["p1"]), ("n00", ["p1"]), ("n00", ["n01"])] {
                let (d, op) = try over(id, ids)
                XCTAssertEqual(op, [], "\(view): \(ids) on \(id)")
                grid.draggingExited(d)
            }
            for (id, ids) in [("p1", ["n00"]), ("c0", ["p2", "n01"])] {
                let (d, op) = try over(id, ids)
                XCTAssertEqual(op, .move, "\(view): \(ids) on \(id)")
                await pump(60)
                XCTAssertEqual(grid.draggingUpdated(d), .move, "and stays so once it is lit")
                XCTAssertTrue(grid.performDragOperation(d))
                func home(_ i: String) -> String? { app.library.snapshot.folderMap[i]?.folderId ?? app.library.snapshot.notebookMap[i]?.folderId }
                await settle { ids.allSatisfy { home($0) == id } }
                XCTAssertTrue(ids.allSatisfy { home($0) == id }, "\(view): \(ids) in \(id)")
                if let receipt = app.receipt { app.answer(receipt) }
                await settle { ids.allSatisfy { home($0) == "f" } }
                XCTAssertTrue(ids.allSatisfy { home($0) == "f" }, "\(view): Undo")
                await pump(100)
            }
        }
    }

    // MARK: Helpers

    private struct Spot { let label: String, help: String, point: NSPoint; var name: String { help.isEmpty ? label : help } }

    /// What the window shows, as VoiceOver finds it.
    private func spots(_ matching: (Spot) -> Bool) -> [Spot] {
        var out: [Spot] = []
        func text(_ e: NSObject, _ key: String) -> String { e.responds(to: NSSelectorFromString(key)) ? e.value(forKey: key) as? String ?? "" : "" }
        func walk(_ e: NSObject, _ depth: Int) {
            guard depth < 60 else { return }
            // SwiftUI's elements answer these without declaring the protocol.
            if e.responds(to: NSSelectorFromString("accessibilityFrame")), let frame = (e.value(forKey: "accessibilityFrame") as? NSValue)?.rectValue {
                let f = window.convertFromScreen(frame)
                let label = [text(e, "accessibilityLabel"), text(e, "accessibilityTitle"), text(e, "accessibilityValue")].first { !$0.isEmpty } ?? ""
                let s = Spot(label: label, help: text(e, "accessibilityHelp"), point: NSPoint(x: f.midX, y: f.midY))
                if !f.isEmpty, matching(s) { out.append(s) }
            }
            guard e.responds(to: NSSelectorFromString("accessibilityChildren")) else { return }
            for c in e.value(forKey: "accessibilityChildren") as? [NSObject] ?? [] { walk(c, depth + 1) }
        }
        walk(window.contentView!, 0)
        return out
    }
    private func row(_ title: String) throws -> NSPoint {
        // The first is in the list; the preview beside it can repeat the title.
        try XCTUnwrap(spots { $0.label == title }.min { $0.point.x < $1.point.x }, title).point
    }
    /// Opens a ⋯ and chooses from its menu.
    private func pick(_ title: String, from more: NSPoint) async throws {
        await click(more)
        await pump(200)
        let menu = try XCTUnwrap(menus.first, title)
        var found: NSObject?
        func walk(_ e: NSObject, _ depth: Int) {
            guard found == nil, depth < 40 else { return }
            if ["accessibilityLabel", "accessibilityTitle"].contains(where: { e.responds(to: NSSelectorFromString($0)) && e.value(forKey: $0) as? String == title }) { found = e; return }
            guard e.responds(to: NSSelectorFromString("accessibilityChildren")) else { return }
            for c in e.value(forKey: "accessibilityChildren") as? [NSObject] ?? [] { walk(c, depth + 1) }
        }
        walk(menu.contentView!, 0)
        let frame = try XCTUnwrap((found?.value(forKey: "accessibilityFrame") as? NSValue)?.rectValue, "\(title) in \(labels(in: menu))")
        let p = menu.convertPoint(fromScreen: NSPoint(x: frame.midX, y: frame.midY))
        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
            NSApp.postEvent(NSEvent.mouseEvent(with: type, location: p, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                               windowNumber: menu.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1)!, atStart: false)
            await pump(50)
        }
        await pump(300)
        XCTAssertEqual(menus.count, 0, "\(title): choosing closes the menu")
    }
    private func closeMenus() async {
        for w in menus { w.close() }
        await pump(100)
    }

    private func expect(_ got: Set<String>, _ want: Set<String>, _ message: String, line: UInt = #line) async throws {
        XCTAssertEqual(got.sorted(), want.sorted(), message, line: line)
    }
    private func settle(_ done: () -> Bool) async {
        for _ in 0..<60 where !done() { await pump(30) }
    }

    private func show(_ view: String, grid: Bool = true) async throws {
        app.library.presentation.layouts["f"] = view
        app.librarySelection = []
        await pump(200)
        if grid { await scroll(to: 0) }
    }

    private func scroll(to y: CGFloat) async {
        let clip = grid.enclosingScrollView!.contentView
        clip.scroll(to: NSPoint(x: 0, y: max(0, min(y, grid.frame.height - clip.bounds.height))))
        grid.enclosingScrollView!.reflectScrolledClipView(clip)
        await pump(100)
    }

    /// Scrolls until an item is whole in view.
    private func bring(_ id: String) async {
        for y in stride(from: 0, through: grid.frame.height, by: 150) {
            if let r = grid.rect(of: id, .card), grid.visibleRect.contains(r) { return }
            await scroll(to: y)
        }
    }

    /// Delivers events and lets SwiftUI and Core Animation run.
    private func pump(_ ms: Int) async {
        let end = Date.now.addingTimeInterval(Double(ms) / 1000)
        repeat {
            while let e = NSApp.nextEvent(matching: .any, until: .distantPast, inMode: .default, dequeue: true) { NSApp.sendEvent(e) }
            window?.contentView?.layoutSubtreeIfNeeded()
            for w in window?.childWindows ?? [] { w.alphaValue = 0 }
            try? await Task.sleep(for: .milliseconds(5))
        } while Date.now < end
    }

    private var grid: LibraryDocumentView { all(LibraryDocumentView.self, in: window.contentView!).first! }
    private func all<V: NSView>(_ type: V.Type, in view: NSView) -> [V] {
        ((view as? V).map { [$0] } ?? []) + view.subviews.flatMap { all(type, in: $0) }
    }
    private func at(_ id: String, _ part: LibraryDocumentView.Part) -> NSPoint? {
        grid.rect(of: id, part).map { r in grid.convert(NSPoint(x: r.midX, y: part == .card ? r.minY + r.height * 0.45 : r.midY), to: nil) }
    }
    private func reachesGrid(_ p: NSPoint) -> Bool { window.contentView!.hitTest(p)?.isDescendant(of: grid) == true }

    private func post(_ type: NSEvent.EventType, _ p: NSPoint, _ flags: NSEvent.ModifierFlags = [], count: Int = 1) {
        NSApp.postEvent(NSEvent.mouseEvent(with: type, location: p, modifierFlags: flags, timestamp: ProcessInfo.processInfo.systemUptime,
                                           windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: count, pressure: 1)!, atStart: false)
    }
    private func click(_ p: NSPoint, _ flags: NSEvent.ModifierFlags = [], count: Int = 1) async {
        post(.leftMouseDown, p, flags, count: count)
        await pump(30)
        post(.leftMouseUp, p, flags, count: count)
        await pump(90)
    }
    private func drag(from a: NSPoint, to b: NSPoint) async {
        post(.leftMouseDown, a)
        for i in 1...6 {
            post(.leftMouseDragged, NSPoint(x: a.x + (b.x - a.x) * CGFloat(i) / 6, y: a.y + (b.y - a.y) * CGFloat(i) / 6))
            await pump(20)
        }
        post(.leftMouseUp, b)
        await pump(100)
    }
    private func doubleClick(_ p: NSPoint, _ flags: NSEvent.ModifierFlags = []) async {
        await click(p, flags)
        await click(p, flags, count: 2)
    }
    private func rightClick(_ p: NSPoint) async {
        post(.rightMouseDown, p)
        post(.rightMouseUp, p)
        await pump(120)
    }
    /// A posted key goes nowhere while another app is in front, so this hands it over in `NSApplication`'s order:
    /// the window's shortcuts, the menu bar's, then whatever has the keyboard.
    private func key(_ characters: String, _ code: UInt16, _ flags: NSEvent.ModifierFlags = []) async {
        for type in [NSEvent.EventType.keyDown, .keyUp] {
            let e = NSEvent.keyEvent(with: type, location: .zero, modifierFlags: flags, timestamp: ProcessInfo.processInfo.systemUptime,
                                     windowNumber: window.windowNumber, context: nil, characters: characters, charactersIgnoringModifiers: characters,
                                     isARepeat: false, keyCode: code)!
            if type == .keyDown, flags.contains(.command), window.performKeyEquivalent(with: e) || NSApp.mainMenu?.performKeyEquivalent(with: e) == true { continue }
            window.sendEvent(e)
        }
        await pump(60)
    }

    private var menus: [NSWindow] { NSApp.windows.filter { String(describing: Swift.type(of: $0)).contains("Popover") && $0.isVisible } }

    /// What a window says, read as VoiceOver would.
    private func labels(in window: NSWindow?) -> [String] {
        var out: [String] = []
        func walk(_ e: NSObject, _ depth: Int) {
            guard depth < 40 else { return }
            for key in ["accessibilityLabel", "accessibilityTitle"] where e.responds(to: NSSelectorFromString(key)) {
                if let s = e.value(forKey: key) as? String, !s.isEmpty { out.append(s) }
            }
            guard e.responds(to: NSSelectorFromString("accessibilityChildren")) else { return }
            for c in e.value(forKey: "accessibilityChildren") as? [NSObject] ?? [] { walk(c, depth + 1) }
        }
        if let view = window?.contentView { walk(view, 0) }
        return out
    }

    private func shoot(_ name: String) {
        guard let dir = ProcessInfo.processInfo.environment["PADSYNC_SHELL_SHOTS"], let view = window.contentView,
              let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { return }
        view.cacheDisplay(in: view.bounds, to: rep)
        try? rep.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name).png"))
    }
}
