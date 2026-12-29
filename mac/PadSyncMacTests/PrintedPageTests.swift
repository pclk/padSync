import AppKit
import PadData
import PadModel
import XCTest
@testable import padSync

/// A course page as the Mac prints it and opens it: a week's slides on one tall section, and what's
/// behind its drop-downs.
@MainActor
final class PrintedPageTests: XCTestCase {
    /// A solid picture, 40 × 30, as a page carries one.
    private func picture(_ color: NSColor) throws -> String {
        let rep = try XCTUnwrap(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 40, pixelsHigh: 30, bitsPerSample: 8, samplesPerPixel: 4,
                                                 hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0))
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
        color.setFill()
        NSRect(x: 0, y: 0, width: 40, height: 30).fill()
        NSGraphicsContext.restoreGraphicsState()
        return "data:image/png;base64,\(try XCTUnwrap(rep.representation(using: .png, properties: [:])).base64EncodedString())"
    }

    private func section(_ body: String) -> JSONValue {
        .object(["id": .string("s"), "kind": .string("section"), "hlc": .string("1"),
                 "data": .object(["title": .string("Vectors"), "template": .string("plain"), "minHeight": .int(400), "blocks": .array([]),
                                  "html": .object(["body": .string(body), "css": .string("img { display: block; width: 600px; height: 3000px; }")])])])
    }

    private func pixel(_ page: CGPDFPage, x: CGFloat, y: CGFloat) throws -> [UInt8] {
        let box = page.getBoxRect(.mediaBox)
        var bytes = [UInt8](repeating: 0, count: 4)
        let ctx = try XCTUnwrap(CGContext(data: &bytes, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4, space: CGColorSpaceCreateDeviceRGB(),
                                          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        ctx.translateBy(x: -x, y: -(box.height - y))
        ctx.drawPDFPage(page)
        return bytes
    }

    func testAPageTallerThanAPDFPageKeepsAllOfItOnOne() async throws {
        let red = try picture(.red), blue = try picture(.blue)
        // Six pictures of 3,000 units: the fifth crosses 14,400, where WebKit starts a second page.
        let body = (0..<6).map { "<img src=\"\($0 % 2 == 0 ? red : blue)\" alt=\"\($0)\">" }.joined()
        let made = try await ArtifactMaker().make(sectionJSON: try XCTUnwrap(String(data: section(body).serialized(), encoding: .utf8)), index: 0)
        let geometry = try XCTUnwrap(ArtifactGeometry(json: try JSONValue.parse(Data(made.geometry.utf8))))
        XCTAssertGreaterThan(geometry.snapshotHeight, 18_000)
        let pdf = try XCTUnwrap(CGDataProvider(data: made.pdfData as CFData).flatMap(CGPDFDocument.init))
        XCTAssertEqual(pdf.numberOfPages, 1)
        let page = try XCTUnwrap(pdf.page(at: 1))
        XCTAssertEqual(page.getBoxRect(.mediaBox).height, geometry.snapshotHeight, accuracy: 1)
        // Each picture is there from top to bottom, across the strips and past the old end.
        let top = geometry.contentHeight - 18_000 - 24
        for i in 0..<6 {
            for at in [100.0, 1500, 2900] {
                let p = try pixel(page, x: 300, y: top + Double(i) * 3000 + at)
                XCTAssertGreaterThan(p[i % 2 == 0 ? 0 : 2], 200, "picture \(i) at \(at): \(p)")
                XCTAssertLessThan(p[i % 2 == 0 ? 2 : 0], 60, "picture \(i) at \(at): \(p)")
            }
        }
    }

    /// A page's own layout and its fold sheet, kept as this Mac keeps them.
    private func made(_ body: String) async throws -> (page: Entity, own: LayoutArtifact, sheet: LayoutArtifact) {
        let wire = section(body), text = try XCTUnwrap(String(data: wire.serialized(), encoding: .utf8))
        let page = Entity(id: "s", kind: .section, notebookId: "n", parentId: "", data: try XCTUnwrap(wire["data"]), hlc: "1", deleted: false, dirty: false)
        let rev = LayoutRevision.revision(page.data, index: 0), maker = ArtifactMaker()
        func keep(_ rev: String, sheet: Bool) async throws -> LayoutArtifact {
            let made = try await maker.make(sectionJSON: text, index: 0, sheet: sheet)
            return try LayoutArtifacts.store(rev, pdf: made.pdfData, geometry: try XCTUnwrap(ArtifactGeometry(json: try JSONValue.parse(Data(made.geometry.utf8)))))
        }
        let own = try await keep(rev, sheet: false), sheet = try await keep(FoldSheet.revision(of: rev), sheet: true)
        addTeardownBlock { for r in [rev, FoldSheet.revision(of: rev)] { LayoutArtifacts.removeAll(r) } }
        return (page, own, sheet)
    }

    func testAnImportedPageIsNamedByItsPlace() {
        func title(_ data: [String: JSONValue], at index: Int) -> String {
            MacNotebookModel.makeBundle(Entity(id: "s", kind: .section, notebookId: "n", parentId: "", data: .object(data), hlc: "1", deleted: false, dirty: false),
                                        index: index, strokes: [], texts: [], images: []).title
        }
        let pdf = JSONValue.object(["documentId": .string("d"), "page": .int(1), "name": .string("seed.pdf")])
        XCTAssertEqual(title(["title": .string("1"), "pdf": pdf], at: 0), "Page 1")
        XCTAssertEqual(title(["title": .string("1"), "pdf": pdf], at: 4), "Page 5")
        XCTAssertEqual(title(["title": .string("Seven bridges"), "pdf": pdf], at: 0), "Seven bridges")
        XCTAssertEqual(title(["title": .string("1984")], at: 0), "1984")
    }

    func testADropDownOpensInThePageAndWritingBelowMovesWithIt() async throws {
        let body = "<p>A vector has length and direction.</p><details><summary>Slide · Week 1, p. 5</summary><img src=\"\(try picture(.red))\" alt=\"Slide 5\"><details><summary>Inside</summary><p>x</p></details></details><p>After</p><details class=\"book-pages\"><summary>Book pages</summary><figure><img src=\"\(try picture(.blue))\" alt=\"\"><figcaption>§1.2, p. 23</figcaption></figure><figure><img src=\"\(try picture(.blue))\" alt=\"\"><figcaption>§1.2, p. 24</figcaption></figure></details>"
        let (page, own, sheet) = try await made(body)
        func stroke(_ id: String, _ parent: String, _ y: Double) -> Entity {
            Entity(id: id, kind: .stroke, notebookId: "n", parentId: parent, data: .object(["tool": .string("pen"), "color": .string("#111827"), "size": .double(2),
                   "pts": .array([800, y, 0.5, 1, 1, 0, 840, y + 4, 0.5, 1, 1, 8].map { .double($0) })]), hlc: "1", deleted: false, dirty: false)
        }
        let closed = MacNotebookModel.makeBundle(page, index: 0, strokes: [stroke("below", "s", 300)], texts: [], images: [])
        XCTAssertEqual(closed.lines.map(\.title), ["Slide · Week 1, p. 5", "Book pages"])
        XCTAssertTrue(closed.lines.allSatisfy { !$0.open && !$0.bare })
        let opening = try XCTUnwrap(closed.opening)
        XCTAssertEqual(closed.artifactKey, own.revision)

        // Open: what it holds is in the page, and the ink under the line is under that.
        let row = try XCTUnwrap(opening.toggled(0, section: "s", ink: [], column: 688))
        let fold = Entity(id: row.id, kind: .fold, notebookId: "n", parentId: "s", data: row.data, hlc: "2", deleted: false, dirty: false)
        let open = MacNotebookModel.makeBundle(page, index: 0, strokes: [stroke("below", "s", 300), stroke("on", row.id, 40)], texts: [], images: [], folds: [fold])
        let line = try XCTUnwrap(open.lines.first)
        XCTAssertGreaterThan(line.height, 3000)
        XCTAssertEqual(open.lines.map(\.title), ["Slide · Week 1, p. 5", "Inside", "Book pages"])
        XCTAssertEqual(open.strokes[0].pts[1], 300 + line.height, accuracy: 0.02)
        XCTAssertEqual(open.strokes[1].pts[1], line.top + 40, accuracy: 0.02)
        XCTAssertEqual(open.height, closed.height + line.height, accuracy: 2)
        let shown = try XCTUnwrap(open.opening), drawn = try XCTUnwrap(OpenedPage.artifact(own, sheet: sheet, opening: shown))
        XCTAssertEqual(drawn.revision, open.artifactKey)
        let pdf = try XCTUnwrap(CGPDFDocument(drawn.pdf as CFURL)?.page(at: 1))
        XCTAssertEqual(pdf.getBoxRect(.mediaBox).height, try XCTUnwrap(open.artifactHeight), accuracy: 1)
        for at in [60.0, 1500, 2900] {
            let p = try pixel(pdf, x: 300, y: line.top + at)
            XCTAssertGreaterThan(p[0], 200, "slide at \(at): \(p)")
            XCTAssertLessThan(p[2], 60, "slide at \(at): \(p)")
        }

        // Closed again its ink is folded away with it, and the line says so.
        var shut = fold
        shut.data = try XCTUnwrap(shown.toggled(0, section: "s", ink: [], column: 688)).data
        let again = MacNotebookModel.makeBundle(page, index: 0, strokes: [stroke("below", "s", 300), stroke("on", row.id, 40)], texts: [], images: [], folds: [shut])
        XCTAssertEqual(again.strokeIDs, ["below"])
        XCTAssertEqual(again.foldedIDs, ["on"])
        XCTAssertEqual(again.hiding, [0])
        XCTAssertEqual(again.strokes[0].pts[1], 300)

        // A book's pages go two across the whole page, over the pad.
        let book = try XCTUnwrap(opening.toggled(2, section: "s", ink: [], column: 688))
        let wide = MacNotebookModel.makeBundle(page, index: 0, strokes: [], texts: [], images: [],
                                               folds: [Entity(id: book.id, kind: .fold, notebookId: "n", parentId: "s", data: book.data, hlc: "2", deleted: false, dirty: false)])
        let pages = try XCTUnwrap(wide.lines.last)
        XCTAssertEqual(pages.pages.map(\.p), ["23", "24"])
        XCTAssertEqual(pages.pages[0].y, pages.pages[1].y)
        let spread = try XCTUnwrap(OpenedPage.artifact(own, sheet: sheet, opening: try XCTUnwrap(wide.opening)))
        let right = try pixel(try XCTUnwrap(CGPDFDocument(spread.pdf as CFURL)?.page(at: 1)), x: 1200, y: pages.top + 200)
        XCTAssertGreaterThan(right[2], 200, "\(right)")
    }

    func testAnExportedPageIsFollowedByWhatItsDropDownsHold() async throws {
        func entity(_ body: String) throws -> Entity {
            Entity(id: "s", kind: .section, notebookId: "n", parentId: "n", data: try XCTUnwrap(section(body)["data"]), hlc: "1", deleted: false, dirty: false)
        }
        let red = try picture(.red)
        let nothing = try await ArtifactMaker().opened(try entity("<p>All of it is here.</p><details class=\"made\"><summary>How this section was made</summary><p>x</p></details>"), index: 0)
        XCTAssertNil(nothing)
        let made = try await ArtifactMaker().opened(try entity("<p>Line</p><details><summary>Slide</summary><img src=\"\(red)\" alt=\"\"></details>"), index: 0)
        let opened = try XCTUnwrap(made)
        XCTAssertGreaterThan(opened.height, 3000)
        let page = try XCTUnwrap(CGDataProvider(data: opened.pdf as CFData).flatMap(CGPDFDocument.init)?.page(at: 1))
        let p = try pixel(page, x: 300, y: opened.height - 1500)
        XCTAssertGreaterThan(p[0], 200, "\(p)")
    }
}
