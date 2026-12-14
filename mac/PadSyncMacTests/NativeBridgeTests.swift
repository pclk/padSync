import PDFKit
import XCTest
@testable import padSync

final class NativeBridgeTests: XCTestCase {
    private func makeSamplePages(count: Int) -> [QuartzRenderer.PageSpec] {
        (0..<count).map { i in
            let stroke = QuartzRenderer.StrokeSpec(
                tool: "pen",
                color: "#111827",
                size: 3.4,
                opacity: 1.0,
                pts: [
                    80, 120 + Double(i * 4), 0.5, 0, 0, 0,
                    160, 150 + Double(i * 4), 0.7, 0, 0, 10,
                    240, 130 + Double(i * 4), 0.6, 0, 0, 20,
                    320, 160 + Double(i * 4), 0.8, 0, 0, 30,
                ],
                stride: 6
            )
            let hl = QuartzRenderer.StrokeSpec(
                tool: "highlighter",
                color: "#facc15",
                size: 20,
                opacity: 1.0,
                pts: [80, 220, 0.5, 0, 0, 0, 360, 220, 0.5, 0, 0, 16],
                stride: 6
            )
            let text = QuartzRenderer.TextBoxSpec(
                x: 80, y: 60, w: 600,
                text: "Page \(i + 1) Spectral Analysis Notes",
                fontSize: 20,
                color: "#1e293b"
            )
            return QuartzRenderer.PageSpec(
                width: 1376,
                height: 1100,
                template: i % 2 == 0 ? "dots" : "ruled",
                pdf: nil,
                strokes: [hl, stroke],
                texts: [text],
                images: []
            )
        }
    }

    @MainActor
    func testLiveOriginalFollowsPageWithinSamePDF() throws {
        let data = try XCTUnwrap(QuartzRenderer.buildVectorPDF(pages: makeSamplePages(count: 4), pdfProvider: { _ in nil }))
        let document = try XCTUnwrap(PDFDocument(data: data))
        let view = PDFView(frame: NSRect(x: 0, y: 0, width: 540, height: 390))
        view.displayMode = .singlePageContinuous
        view.document = document
        view.autoScales = true
        view.layoutDocumentView()
        let coordinator = NativePDFFilePreview.Coordinator()
        var text: String?
        coordinator.onText = { text = $0 }
        for target in [2, 4, 1] {
            coordinator.page = target
            coordinator.showPage(in: view)
            XCTAssertEqual(view.currentPage, document.page(at: target - 1))
            XCTAssertTrue(text?.contains("Page \(target)") == true)
        }
    }

    func testBuildVectorPDFAndExtractWithPDFKit() throws {
        let pages = makeSamplePages(count: 20)
        let tExport = ContinuousClock().now
        let pdfData = try XCTUnwrap(QuartzRenderer.buildVectorPDF(pages: pages, pdfProvider: { _ in nil }))
        let exportMs = tExport.duration(to: .now).asMs
        XCTAssertTrue(pdfData.starts(with: Data("%PDF-".utf8)))

        let tExtract = ContinuousClock().now
        let extracted = try NativeBridge.extractPDF(data: pdfData, includePreview: true)
        let extractMs = tExtract.duration(to: .now).asMs

        XCTAssertEqual(extracted.pages.count, 20)
        XCTAssertEqual(extracted.sha256.count, 64)
        XCTAssertTrue(extracted.pages[0].text.contains("Page 1"))
        XCTAssertTrue(extracted.pages[19].text.contains("Page 20"))
        XCTAssertEqual(extracted.pages[0].width, 1376 * 0.75, accuracy: 1.0)
        XCTAssertEqual(extracted.pages[0].height, 1100 * 0.75, accuracy: 1.0)
        XCTAssertTrue(extracted.preview?.hasPrefix("data:image/jpeg;base64,") == true)

        print(String(format: "NativeBridgeTests: 20-page vector PDF export = %.1f ms, 20-page PDFKit extract = %.1f ms", exportMs, extractMs))
        XCTAssertLessThan(exportMs, 2000)
        XCTAssertLessThan(extractMs, 2000)
    }

    func testPDFPoolCacheEvictionAndPageRender() throws {
        let pdfData = try XCTUnwrap(QuartzRenderer.buildVectorPDF(pages: makeSamplePages(count: 2), pdfProvider: { _ in nil }))
        let pool = NativePDFPool(capacity: 2)
        XCTAssertTrue(pool.store(documentId: "d1", data: pdfData))
        XCTAssertTrue(pool.store(documentId: "d2", data: pdfData))
        XCTAssertNotNil(pool.get(documentId: "d1")) // touches d1 so d2 is LRU
        XCTAssertTrue(pool.store(documentId: "d3", data: pdfData))
        XCTAssertNotNil(pool.get(documentId: "d1"))
        XCTAssertNil(pool.get(documentId: "d2"))
        XCTAssertNotNil(pool.get(documentId: "d3"))

        let doc = try XCTUnwrap(pool.rawDocument(documentId: "d1"))
        let rendered = try XCTUnwrap(QuartzRenderer.renderPDFPage(doc, pageNumber: 1, width: 1376, height: 1100, scale: 1.0))
        XCTAssertTrue(rendered.data.starts(with: Data([0x89, 0x50, 0x4E, 0x47]))) // PNG header
        XCTAssertEqual(rendered.width, 1376)
        XCTAssertEqual(rendered.height, 1100)
    }

    func testRenderSectionPNGWithPDFBackdropAndInk() throws {
        let backdrop = try XCTUnwrap(QuartzRenderer.buildVectorPDF(pages: makeSamplePages(count: 1), pdfProvider: { _ in nil }))
        let pool = NativePDFPool(capacity: 2)
        XCTAssertTrue(pool.store(documentId: "doc-bg", data: backdrop))

        let spec = QuartzRenderer.PageSpec(
            width: 1376,
            height: 1100,
            template: "blank",
            pdf: QuartzRenderer.PdfPageRef(documentId: "doc-bg", page: 1, pdfWidth: 1376, height: 1100),
            strokes: makeSamplePages(count: 1)[0].strokes,
            texts: [],
            images: []
        )
        let png = try XCTUnwrap(QuartzRenderer.renderPNG(page: spec, scale: 1.5, pdfProvider: { pool.rawDocument(documentId: $0) }))
        XCTAssertTrue(png.starts(with: Data([0x89, 0x50, 0x4E, 0x47])))
        XCTAssertGreaterThan(png.count, 500)
    }

    func testParsePageSpecValidatesInput() {
        let parsed = NativeBridge.parsePageSpec([
            "width": 1376,
            "height": 1100,
            "template": "grid",
            "strokes": [["tool": "pen", "color": "#000000", "size": 3.0, "pts": [10, 20, 0.5, 0, 0, 0]]],
            "texts": [["x": 10, "y": 20, "w": 200, "text": "Hi", "fontSize": 18, "color": "#111827"]],
        ])
        XCTAssertEqual(parsed?.width, 1376)
        XCTAssertEqual(parsed?.template, "grid")
        XCTAssertEqual(parsed?.strokes.count, 1)
        XCTAssertEqual(parsed?.texts.count, 1)
        XCTAssertNil(NativeBridge.parsePageSpec(["width": "bad"]))
    }
}

private extension Duration {
    var asMs: Double {
        Double(components.seconds) * 1000.0 + Double(components.attoseconds) / 1e15
    }
}
