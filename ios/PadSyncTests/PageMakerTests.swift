import Foundation
import PencilKit
import Testing
import UIKit
@testable import padSync

/// A lesson no other device has laid out: this one does, with the Mac's renderer, and its lines open.
@MainActor
@Suite(.serialized)
struct PageMakerTests {
    private func lesson(_ id: String) -> Entity {
        let body = """
        <h2>\(id)</h2><p>Some words, and \\(x^2\\).</p>
        <details><summary>Slide 3</summary><p>What the slide says.</p><details><summary>More</summary><p>Deeper.</p></details></details>
        <p>After it.</p>
        """
        return Entity(id: id, kind: .section, notebookId: "n", parentId: "", data: .object(["order": .double(1), "title": .string(id), "html": .object(["css": .string(""), "body": .string(body), "width": .double(0.55)])]), hlc: "", deleted: false, dirty: false)
    }

    private func open(_ rows: [Entity]) throws -> (vc: NotebookViewController, window: UIWindow, db: AppDatabase) {
        let db = try AppDatabase.inMemory()
        _ = try db.save(rows)
        let vc = NotebookViewController(context: EditorContext(notebookId: "n", database: db, sync: SyncEngine(db: db)))
        let window = UIWindow(windowScene: try #require(UIApplication.shared.connectedScenes.lazy.compactMap { $0 as? UIWindowScene }.first))
        window.frame = CGRect(x: 0, y: 0, width: 1376, height: 1032)
        window.rootViewController = vc
        window.makeKeyAndVisible()
        vc.view.layoutIfNeeded()
        return (vc, window, db)
    }

    @Test func aLessonOpensItsLinesWithNoMac() async throws {
        let section = lesson("made-\(UUID().uuidString.prefix(6))"), rev = LayoutRevision.revision(section.data, index: 0)
        let on = FoldRow.id(section: section.id, key: PageOpening.keys(["Slide 3", "More"])[1])
        let written = Entity(id: "w-\(section.id)", kind: .textbox, notebookId: "n", parentId: on, data: .object(["x": .double(900), "y": .double(10), "w": .double(200), "text": .string("mine")]), hlc: "", deleted: false, dirty: false)
        defer { for r in [rev, FoldSheet.revision(of: rev)] { LayoutArtifacts.removeAll(r) } }
        let (vc, window, _) = try open([section, written])
        defer { vc.stop(); window.isHidden = true }
        // Its skeleton meanwhile, in the page's own column: its words at another width would move.
        for _ in 0..<150 where vc.views[section.id] == nil { try await Task.sleep(for: .milliseconds(20)) }
        let v = try #require(vc.views[section.id]), guess = v.height
        #expect(v.showsSkeleton && v.artifact == nil)
        var words = false
        for _ in 0..<1000 where v.artifact == nil { words = words || v.drawsOwnLayout; try await Task.sleep(for: .milliseconds(20)) }
        let art = try #require(v.artifact)
        #expect(!words && !v.drawsOwnLayout && !v.showsSkeleton)
        #expect(abs(v.height - guess) < 60)
        #expect(art.geometry.producer.hasPrefix("webkit-ios:"))
        #expect(LayoutArtifacts.isPending(rev))
        #expect(v.lines.map(\.title) == ["Slide 3"])
        #expect(art.geometry.text.contains { $0.t.contains("After it") })
        let height = v.height

        // Tapped at once, before its sheet was made ahead: it opens all the same, with the shape of what it holds.
        #expect(v.toggle(0))
        var waited: (room: Double, shapes: Int, settled: Bool)?
        for _ in 0..<1000 where v.lines.count != 2 {
            if waited == nil, let line = v.lines.first, line.open { waited = (line.height, v.lineSkeletons.count, v.isSettled) }
            try await Task.sleep(for: .milliseconds(5))
        }
        let early = try #require(waited), line = try #require(v.lines.first)
        #expect(early.shapes == 1 && !early.settled)
        #expect(abs(early.room - line.height) < 40)
        #expect(v.lines.map(\.title) == ["Slide 3", "More"])
        #expect(v.lineSkeletons.isEmpty)
        #expect(v.height > height)
        #expect(v.toggle(0))
        for _ in 0..<150 where v.lines.count != 1 { try await Task.sleep(for: .milliseconds(20)) }
        #expect(v.height == height)

        // Restored from the page's history onto a line inside a closed one: both open to show it.
        #expect(v.opening?.title(of: on) == "More")
        v.open(row: on)
        for _ in 0..<300 where v.lines.filter(\.open).count != 2 { try await Task.sleep(for: .milliseconds(20)) }
        #expect(v.lines.filter(\.open).map(\.title) == ["Slide 3", "More"])
    }

    /// Which 500-unit bands of a page, from the top, have nothing drawn in them.
    private func blankBands(_ pdf: Data, height: Double) throws -> [Int] {
        let bytes = try #require(CGDataProvider(data: pdf as CFData)), doc = try #require(CGPDFDocument(bytes)), page = try #require(doc.page(at: 1))
        #expect(doc.numberOfPages == 1)
        let scale = 0.1, w = 138, h = Int(height * scale), bands = Int(height / 500)
        var px = [UInt8](repeating: 255, count: w * h)
        let ctx = try #require(CGContext(data: &px, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue))
        ctx.scaleBy(x: scale, y: scale)
        ctx.drawPDFPage(page)
        return (0..<bands).filter { b in !px[(b * 50 * w)..<((b + 1) * 50 * w)].contains { $0 < 200 } }
    }

    /// A lesson with every drop-down open can be taller than a PDF page, which WebKit gives in strips. Each has the
    /// column's white backdrop at its full height, uncut when something goes on into the pad (a book's pages): one
    /// strip's once covered all those above it.
    @Test(arguments: [5_000, 9_500, 14_000, 15_000, 18_000]) func aTallPageIsDrawnWhole(_ tall: Int) async throws {
        var section = lesson("tall-\(tall)")
        let rows = (0..<(tall / 100)).map { "<p style=\"height:80px;margin:0 0 20px\">Paragraph \($0) has some words in it, enough of them to see.</p>" }.joined()
        section.data = .object(["order": .double(1), "title": .string("Tall"), "html": .object(["css": .string(""), "body": .string("<details><summary>All of it</summary>\(rows)</details><details class=\"book-pages\"><summary>Book pages</summary><figure><figcaption>A spread</figcaption></figure></details>"), "width": .double(0.55)])])
        // Each test's window goes, and the web view in it no longer paints.
        PageMaker.shared.release()
        defer { PageMaker.shared.release() }
        let (vc, window, _) = try open([Entity(id: "plain", kind: .section, notebookId: "n", parentId: "", data: .object(["order": .double(1)]), hlc: "", deleted: false, dirty: false)])
        defer { vc.stop(); window.isHidden = true }
        let made = try #require(await PageMaker.shared.make(section, index: 0, rev: "tall-\(tall)", sheet: true))
        #expect(made.geometry.contentHeight > Double(tall))
        #expect(try blankBands(made.pdf, height: made.geometry.snapshotHeight) == [])
    }
}
