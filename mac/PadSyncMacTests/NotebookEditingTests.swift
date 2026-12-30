import AppKit
import GRDB
import PadData
import PadModel
import XCTest
@testable import padSync

@MainActor
final class NotebookEditingTests: XCTestCase {
    private struct StubTransport: SyncTransport {
        func send(_ method: String, _ path: String, body: Data?) async throws -> (Data, Int) {
            (Data("{}".utf8), 200)
        }
    }

    /// Use a private pasteboard and an offscreen window. Never touch the user's clipboard.
    private func canvas() throws -> (MacNotebookEditor, NotebookColumnView, AppDatabase, NSWindow) {
        let db = try AppDatabase.inMemory()
        let rows = [
            Entity(id: "book", kind: .notebook, notebookId: "book", parentId: "", data: .object([:]),
                   hlc: "", deleted: false, dirty: true),
            Entity(id: "page", kind: .section, notebookId: "book", parentId: "", data: .object(["minHeight": .int(1000)]),
                   hlc: "", deleted: false, dirty: true)
        ]
        let page = try db.save(rows)[1]
        let editor = MacNotebookEditor(book: "book", store: MacStore(database: db, transport: StubTransport()))
        let rect = CGRect(x: 0, y: 0, width: 900, height: 600)
        let window = NSWindow(contentRect: rect, styleMask: [.titled], backing: .buffered, defer: false)
        let scroll = NSScrollView(frame: rect)
        let column = NotebookColumnView(frame: rect)
        window.contentView = scroll
        scroll.documentView = column
        editor.column = column
        column.editor = editor
        column.update(sections: [MacNotebookModel.makeBundle(page, index: 0, strokes: [], texts: [], images: [])],
                      pdfDocuments: [:], artifactDocuments: [:], liveStrokesBySection: [:], visibleRect: rect)
        scroll.contentView.scroll(to: .zero)
        editor.mouseDown(CGPoint(x: 432, y: 328), double: false)
        return (editor, column, db, window)
    }

    func testPasteMoveResizeAndUndoKeepThePageAndText() throws {
        let (editor, column, db, window) = try canvas()
        defer { window.orderOut(nil) }
        XCTAssertTrue(window.firstResponder === column)
        XCTAssertTrue(column.responds(to: #selector(NSText.paste(_:))))
        XCTAssertTrue(column.undoManager === editor.history)
        let board = NSPasteboard.withUniqueName()
        defer { board.releaseGlobally() }
        let text = "Lecture 4\n" + String(repeating: "λ → x + y\n", count: 45)
        board.setString(text, forType: .string)
        editor.history.groupsByEvent = false
        editor.history.beginUndoGrouping()
        editor.paste(board)
        editor.history.endUndoGrouping()
        let pasted = try XCTUnwrap(editor.selection)
        XCTAssertEqual(pasted.row.parentId, "page")
        XCTAssertEqual(pasted.text?.text, text)
        XCTAssertEqual(pasted.frame.midX, 400)
        XCTAssertEqual(pasted.frame.minY, 282)
        XCTAssertTrue(pasted.row.dirty)
        XCTAssertFalse(pasted.row.hlc.isEmpty)
        let bundle = try db.writer.read { try MacNotebookModel.readNotebook($0, notebookId: "book").1[0] }
        XCTAssertGreaterThanOrEqual(bundle.height, pasted.frame.maxY)
        XCTAssertEqual(bundle.objects.first?.row.id, pasted.row.id)
        editor.history.beginUndoGrouping()
        editor.move(pasted, to: CGRect(x: 100, y: 30, width: 250, height: 20))
        editor.history.endUndoGrouping()
        XCTAssertEqual(editor.selection?.text?.w, 250)
        XCTAssertEqual(editor.selection?.text?.text, text)
        editor.history.undo()
        XCTAssertEqual(editor.selection?.frame, pasted.frame)
        editor.history.undo()
        XCTAssertNil(editor.selection)
        let id = pasted.row.id
        let tombstone = try db.writer.read { try Entity.fetchOne($0, key: id) }
        XCTAssertEqual(tombstone?.deleted, true)
        editor.history.redo()
        XCTAssertEqual(editor.selection?.row.id, id)
        editor.history.redo()
        XCTAssertEqual(editor.selection?.text?.w, 250)
    }

    func testPictureClipboardCropCancelAndApply() async throws {
        let (editor, column, _, window) = try canvas()
        defer { window.orderOut(nil) }
        let board = NSPasteboard.withUniqueName()
        defer { board.releaseGlobally() }
        let page = QuartzRenderer.PageSpec(width: 640, height: 480, template: "dots", pdf: nil, strokes: [], texts: [], images: [])
        let data = try XCTUnwrap(QuartzRenderer.renderPNG(page: page, scale: 1) { _ in nil })
        board.setString("fallback", forType: .string)
        board.setData(data, forType: .png)
        // This offscreen test has no user events to separate paste and crop.
        editor.history.groupsByEvent = false
        editor.history.beginUndoGrouping()
        editor.paste(board)
        for _ in 0..<200 where editor.processing { try await Task.sleep(for: .milliseconds(10)) }
        editor.history.endUndoGrouping()
        let item = try XCTUnwrap(editor.selection)
        XCTAssertEqual(item.frame, CGRect(x: 240, y: 180, width: 320, height: 240))
        XCTAssertTrue(editor.handles.superview === column.mountedPageViews["page"])
        let space = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: window.windowNumber,
                                                   context: nil, characters: " ", charactersIgnoringModifiers: " ", isARepeat: false, keyCode: 49))
        column.keyDown(with: space)
        let shown = try XCTUnwrap(editor.preview, "Space shows the selected picture larger")
        XCTAssertNotNil(ShownPicture.image(shown.data, width: 1720))
        XCTAssertNotNil(editor.selection, "looking changes nothing")
        editor.preview = nil
        editor.beginCrop()
        let keep = CGRect(x: 320, y: 240, width: 160, height: 120)
        editor.setCrop(keep)
        editor.escape()
        XCTAssertNil(editor.crop)
        XCTAssertEqual(editor.selection?.row.hlc, item.row.hlc)
        editor.beginCrop()
        editor.setCrop(keep)
        editor.history.beginUndoGrouping()
        editor.applyCrop()
        for _ in 0..<200 where editor.processing { try await Task.sleep(for: .milliseconds(10)) }
        editor.history.endUndoGrouping()
        XCTAssertEqual(editor.selection?.frame, keep)
        XCTAssertEqual(editor.selection?.row.id, item.row.id)
        let src = try XCTUnwrap(editor.selection?.image?.src)
        XCTAssertLessThanOrEqual(src.utf8.count, 1_100_000)
        let decoded = try XCTUnwrap(QuartzRenderer.decodeDataURIImage(src))
        XCTAssertEqual(decoded.width, 320)
        XCTAssertEqual(decoded.height, 240)
        editor.history.undo()
        XCTAssertEqual(editor.selection?.image?.src, item.image?.src)
        XCTAssertEqual(editor.selection?.frame, item.frame)
    }

    func testDraftPreservesUnknownFieldsAndRefusesNewerRemoteEdit() throws {
        let (editor, _, db, window) = try canvas()
        defer { window.orderOut(nil) }
        let row = Entity(id: "voice", kind: .textbox, notebookId: "book", parentId: "page",
                         data: .object(["text": .string("Original"), "audio": .string("recording")]),
                         hlc: "", deleted: false, dirty: true)
        let saved = try db.save([row])[0]
        editor.select(NotebookObject(saved))
        editor.editText()
        editor.finishText(saved, text: "Revised", size: 22)
        let revised = try XCTUnwrap(editor.selection?.row)
        XCTAssertEqual(revised.data["audio"]?.string, "recording")
        XCTAssertEqual(revised.data["text"]?.string, "Revised")
        editor.editText()
        var newer = revised
        newer.data["text"] = .string("From iPad")
        try db.save([newer])
        editor.finishText(revised, text: "Stale draft", size: 24)
        XCTAssertNotNil(editor.draft)
        XCTAssertNotNil(editor.error)
        let stored = try db.writer.read { try Entity.fetchOne($0, key: "voice") }
        XCTAssertEqual(stored?.data["text"]?.string, "From iPad")
    }

    func testResizeAndCropConstraints() {
        let image = CGRect(x: 80, y: 100, width: 400, height: 200)
        let scaled = NotebookGeometry.transform(image, grip: .topLeft, delta: CGPoint(x: -200, y: -100), pageWidth: 1376, text: false)
        XCTAssertEqual(scaled, CGRect(x: 0, y: 60, width: 480, height: 240))
        let text = NotebookGeometry.transform(image, grip: .left, delta: CGPoint(x: 900, y: 0), pageWidth: 1376, text: true)
        XCTAssertEqual(text.width, 80)
        XCTAssertEqual(text.maxX, image.maxX)
        let crop = NotebookGeometry.crop(image, grip: .topLeft, delta: CGPoint(x: 50, y: 75), inside: image)
        XCTAssertEqual(NotebookGeometry.pixels(for: crop, in: image, size: CGSize(width: 800, height: 400)),
                       CGRect(x: 100, y: 150, width: 700, height: 250))
        for grip in NotebookGeometry.Grip.allCases {
            let rect = NotebookGeometry.crop(crop, grip: grip, delta: CGPoint(x: -9000, y: 9000), inside: image)
            XCTAssertTrue(image.contains(rect))
            XCTAssertGreaterThanOrEqual(min(rect.width, rect.height), 12)
        }
    }
}
