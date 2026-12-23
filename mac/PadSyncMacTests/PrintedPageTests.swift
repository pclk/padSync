import AppKit
import PadData
import PadModel
import WebKit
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

    func testAClosedDropDownIsFoundOnThePageAndOpensWithItsPictures() async throws {
        let body = "<p>A vector has length and direction.</p><details><summary>Slide · Week 1, p. 5</summary><img src=\"\(try picture(.red))\" alt=\"Slide 5\"><details><summary>Inside</summary><p>x</p></details></details><details><summary>Answers</summary><p>Forty-two, as \\(6\\times7\\)</p></details>"
        let made = try await ArtifactMaker().make(sectionJSON: try XCTUnwrap(String(data: section(body).serialized(), encoding: .utf8)), index: 0)
        let geometry = try XCTUnwrap(ArtifactGeometry(json: try JSONValue.parse(Data(made.geometry.utf8))))
        // The one inside a closed drop-down keeps its place in the count and has none on the page.
        XCTAssertEqual(geometry.folds.map(\.n), [0, 2])
        XCTAssertEqual(geometry.folds.map(\.title), ["Slide · Week 1, p. 5", "Answers"])

        let window = NSWindow(contentRect: NSRect(x: -10_000, y: -10_000, width: 900, height: 700), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        let view = try XCTUnwrap(window.contentView)
        window.alphaValue = 0
        window.orderFrontRegardless()
        defer { window.orderOut(nil) }
        let page = Entity(id: "s", kind: .section, notebookId: "n", parentId: "n", data: try XCTUnwrap(section(body)["data"]), hlc: "1", deleted: false, dirty: false)
        NotebookFold.toggle(page: page, fold: geometry.folds[1], from: view, at: NSRect(x: 20, y: 20, width: 100, height: 20))
        XCTAssertTrue(NotebookFold.isOpen)
        let words = try await text()
        XCTAssertTrue(words.contains("Forty-two"), words)
        XCTAssertFalse(words.contains("Answers"), "the summary is the page's: \(words)")
        // The same one again closes it; another one takes its place.
        NotebookFold.toggle(page: page, fold: geometry.folds[1], from: view, at: NSRect(x: 20, y: 20, width: 100, height: 20))
        XCTAssertFalse(NotebookFold.isOpen)
        NotebookFold.toggle(page: page, fold: geometry.folds[0], from: view, at: NSRect(x: 20, y: 20, width: 100, height: 20))
        let shown = try await text("[...document.images].map((i) => `${i.alt} ${i.naturalWidth}`).join()")
        XCTAssertEqual(shown, "Slide 5 40")
        NotebookFold.close()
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

    /// What the open card says, once it has drawn.
    private func text(_ js: String = "document.getElementById('root').innerText") async throws -> String {
        for _ in 0..<100 {
            if let web = NotebookFold.shown, let s = try? await web.evaluateJavaScript(js) as? String, !s.isEmpty { return s }
            try await Task.sleep(for: .milliseconds(50))
        }
        return ""
    }
}
