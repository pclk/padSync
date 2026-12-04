import Foundation
import PDFKit
import Testing
import UIKit
@testable import padSync

/// PS-012, PS-053, PS-057, PS-058, PS-059: the native renderer's cache key, huge PDF pages, PDF
/// sections reapplied, a renderer that dies while starting, and pages without ink.
@MainActor
struct RenderingRecoveryTests {
    private func section(_ data: [String: JSONValue], id: String = "s0", hlc: String = UUID().uuidString) -> Entity {
        var d: [String: JSONValue] = ["template": .string("plain"), "minHeight": .int(400), "blocks": .array([]), "order": .double(1)]
        d.merge(data) { $1 }
        return Entity(id: id, kind: .section, notebookId: "n", parentId: "", data: .object(d), hlc: hlc, deleted: false, dirty: false)
    }

    @Test func theRendererDigestNoticesAnyChangedFile() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("renderer-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir.appendingPathComponent("fonts"), withIntermediateDirectories: true)
        try Data("<html></html>".utf8).write(to: dir.appendingPathComponent("index.html"))
        try Data("console.log(1)".utf8).write(to: dir.appendingPathComponent("renderer.js"))
        try Data("body{}".utf8).write(to: dir.appendingPathComponent("renderer.css"))
        try Data([1, 2, 3]).write(to: dir.appendingPathComponent("fonts/a.woff2"))
        let first = BlockRenderer.resourceDigest(in: dir)
        #expect(BlockRenderer.resourceDigest(in: dir) == first)
        try Data("console.log(2)".utf8).write(to: dir.appendingPathComponent("renderer.js")) // same length
        let second = BlockRenderer.resourceDigest(in: dir)
        #expect(second != first)
        try Data("body{x}".utf8).write(to: dir.appendingPathComponent("renderer.css"))
        #expect(BlockRenderer.resourceDigest(in: dir) != second)
    }

    @Test func aHugePdfPageStaysWithinItsPixelBudgetAndOrdinaryOnesKeepTheirScale() async throws {
        let tall = CGSize(width: 1376, height: 11008)
        let s = PDFStore.boundedScale(size: tall, requestedScale: 4)
        #expect(tall.width * s * tall.height * s <= PDFStore.maxRasterPixels + 1)
        #expect(max(tall.width, tall.height) * s <= PDFStore.maxRasterDimension + 0.01)
        for scale in [2.0, 3.0] as [CGFloat] { #expect(PDFStore.boundedScale(size: CGSize(width: 792, height: 1024), requestedScale: scale) == scale) }

        // A real one-page PDF that tall, rendered at 4×.
        let id = "test-tall-\(UUID().uuidString.prefix(8))"
        let file = try #require(PDFStore.fileURL(for: id))
        let data = NSMutableData()
        UIGraphicsBeginPDFContextToData(data, CGRect(origin: .zero, size: tall), nil)
        UIGraphicsBeginPDFPage()
        UIGraphicsEndPDFContext()
        try (data as Data).write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        let image = try await PDFStore.shared.image(documentId: id, page: 1, size: tall, scale: 4)
        let cg = try #require(image.cgImage)
        #expect(CGFloat(cg.width * cg.height) <= PDFStore.maxRasterPixels * 1.01)
        #expect(image.size == tall)
    }

    @Test func aRendererThatDiesWhileStartingFailsItsJobAndTheNextOneStartsAfresh() async throws {
        let renderer = BlockRenderer()
        let page = section(["title": .string("Hi")])
        let first = Task { try await renderer.render(page, index: 0) }
        for _ in 0..<200 where renderer.currentWebView == nil { try await Task.sleep(for: .milliseconds(5)) }
        let dying = try #require(renderer.currentWebView)
        renderer.webViewWebContentProcessDidTerminate(dying)
        await #expect(throws: (any Error).self) { _ = try await first.value }
        #expect(renderer.currentWebView == nil)

        let second = try await renderer.render(section(["title": .string("Again")]), index: 0)
        #expect(second.contentHeight > 0)
        // A stale web view's death says nothing about the one now in use.
        let current = try #require(renderer.currentWebView)
        renderer.webViewWebContentProcessDidTerminate(dying)
        #expect(renderer.currentWebView === current)
    }

    private func host(_ sections: [Entity], strokes: [Entity] = []) throws -> (AppDatabase, NotebookViewController, UIWindow) {
        let db = try AppDatabase.inMemory()
        _ = try db.applySync(sent: .init(since: 0, entities: [], events: []), changes: sections + strokes, cursor: 1)
        let vc = NotebookViewController(context: EditorContext(notebookId: "n", database: db, sync: SyncEngine(db: db)))
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 1376, height: 1032))
        window.rootViewController = vc
        window.isHidden = false
        vc.view.layoutIfNeeded()
        return (db, vc, window)
    }

    @Test func aPageWithoutInkSettlesAtOnceAndOneWithInkHasItWhenItDoes() async throws {
        let blank = section([:], id: "blank", hlc: "1700000000000-0000-mac")
        let (_, vc, window) = try host([blank])
        defer { vc.stop(); window.isHidden = true }
        for _ in 0..<100 where vc.views["blank"] == nil { try await Task.sleep(for: .milliseconds(10)) }
        let v = try #require(vc.views["blank"])
        let t = Date.now
        await v.settle(timeout: 5)
        #expect(v.strokesLoaded)
        #expect(Date.now.timeIntervalSince(t) < 0.5)

        let inked = section([:], id: "inked", hlc: "1700000000000-0001-mac")
        let stroke: (String) -> Entity = { id in
            Entity(id: id, kind: .stroke, notebookId: "n", parentId: "inked",
                   data: .object(["tool": .string("pen"), "color": .string("#000000"), "size": .double(3), "input": .string("pen"), "t0": .int(1),
                                  "pts": .array([10, 20, 0.5, 1.2, 0.5, 0, 60, 80, 0.5, 1.2, 0.5, 8].map(JSONValue.double))]),
                   hlc: "1700000000000-0002-mac", deleted: false, dirty: false)
        }
        let (_, vc2, window2) = try host([inked], strokes: [stroke("a"), stroke("b")])
        defer { vc2.stop(); window2.isHidden = true }
        for _ in 0..<100 where vc2.views["inked"] == nil { try await Task.sleep(for: .milliseconds(10)) }
        let w = try #require(vc2.views["inked"])
        await w.settle(timeout: 5)
        #expect(w.strokesLoaded)
        #expect(w.canvas.drawing.strokes.count == 2)
    }

    @Test func reapplyingTheSamePdfPageKeepsItsImageAndAnotherPageRendersAgain() async throws {
        let id = "test-page-\(UUID().uuidString.prefix(8))"
        let file = try #require(PDFStore.fileURL(for: id))
        let data = NSMutableData()
        UIGraphicsBeginPDFContextToData(data, CGRect(x: 0, y: 0, width: 600, height: 800), nil)
        for _ in 0..<2 { UIGraphicsBeginPDFPage() }
        UIGraphicsEndPDFContext()
        try (data as Data).write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        let pdf = { (page: Int) -> JSONValue in .object(["documentId": .string(id), "page": .int(Int64(page)), "width": .double(1376), "height": .double(1834)]) }
        let page1 = section(["pdf": pdf(1)], id: "p", hlc: "1700000000000-0000-mac")
        let (db, vc, window) = try host([page1])
        defer { vc.stop(); window.isHidden = true }
        for _ in 0..<100 where vc.views["p"] == nil { try await Task.sleep(for: .milliseconds(10)) }
        let v = try #require(vc.views["p"])
        v.renderPDF(zoom: 1, displayScale: 2)
        for _ in 0..<200 where v.displayedPDF == nil { try await Task.sleep(for: .milliseconds(10)) }
        #expect(v.pdfImage != nil && v.pdfStatusText == nil)
        let shown = v.displayedPDF

        // A reorder: same page, new clock.
        var moved = page1
        moved.data = section(["pdf": pdf(1), "order": .double(5)], id: "p").data
        moved.hlc = "1700000000001-0000-mac"
        v.apply(section: moved)
        v.renderPDF(zoom: 1, displayScale: 2)
        #expect(v.pdfStatusText == nil)
        #expect(v.pdfImage != nil)
        #expect(v.displayedPDF == shown)

        // Another page at the same zoom renders again and clears its loading line.
        var other = moved
        other.data = section(["pdf": pdf(2)], id: "p").data
        v.apply(section: other)
        v.renderPDF(zoom: 1, displayScale: 2)
        for _ in 0..<200 where v.displayedPDF?.page != 2 { try await Task.sleep(for: .milliseconds(10)) }
        #expect(v.displayedPDF?.page == 2)
        #expect(v.pdfStatusText == nil)
        _ = db
    }
}
