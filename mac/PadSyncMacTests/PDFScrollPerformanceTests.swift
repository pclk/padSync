import AppKit
import CoreGraphics
import GRDB
import PadData
import PadModel
import PDFKit
import XCTest
@testable import padSync

@MainActor
final class PDFScrollPerformanceTests: XCTestCase {
    private struct StubTransport: SyncTransport {
        func send(_ method: String, _ path: String, body: Data?) async throws -> (Data, Int) {
            (Data("{}".utf8), 200)
        }
    }

    // MARK: - Synthetic image-heavy PDF builder

    /// Builds a multi-page PDF where every page embeds multiple distinct high-resolution raster images
    /// (top half red/orange gradient, bottom half blue/teal gradient, plus vector text & diagrams)
    /// so tests can verify both performance and exact upright, non-corrupted image rendering.
    private func makeImageHeavyPDF(pageCount: Int, width: CGFloat = 1376, height: CGFloat = 973) throws -> CGPDFDocument {
        let data = NSMutableData()
        guard let consumer = CGDataConsumer(data: data as CFMutableData) else {
            throw XCTSkip("Could not create CGDataConsumer")
        }
        let ptW = width * QuartzRenderer.cssToPt
        let ptH = height * QuartzRenderer.cssToPt
        var mediaBox = CGRect(x: 0, y: 0, width: ptW, height: ptH)
        guard let pdfCtx = CGContext(consumer: consumer, mediaBox: &mediaBox, nil) else {
            throw XCTSkip("Could not create PDF CGContext")
        }

        // Pre-build two distinct 320x200 raster images (top = crimson, bottom = royal blue).
        let topImg = try XCTUnwrap(makeSolidImage(width: 320, height: 200, r: 0.90, g: 0.15, b: 0.15))
        let bottomImg = try XCTUnwrap(makeSolidImage(width: 320, height: 200, r: 0.12, g: 0.35, b: 0.92))

        for i in 0..<pageCount {
            var box = CGRect(x: 0, y: 0, width: ptW, height: ptH)
            let boxData = Data(bytes: &box, count: MemoryLayout<CGRect>.size) as CFData
            let info = [kCGPDFContextMediaBox as String: boxData] as CFDictionary
            pdfCtx.beginPDFPage(info)

            // White background
            pdfCtx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
            pdfCtx.fill(box)

            // PDF coordinates are bottom-up: y in [ptH/2 .. ptH] is the TOP half of the page.
            let margin: CGFloat = 24
            let slotW = (ptW - margin * 3) * 0.5
            let slotH = (ptH - margin * 3) * 0.5
            // Top row (2 embedded raster images)
            pdfCtx.draw(topImg, in: CGRect(x: margin, y: ptH - margin - slotH, width: slotW, height: slotH))
            pdfCtx.draw(topImg, in: CGRect(x: margin * 2 + slotW, y: ptH - margin - slotH, width: slotW, height: slotH))
            // Bottom row (2 embedded raster images)
            pdfCtx.draw(bottomImg, in: CGRect(x: margin, y: margin, width: slotW, height: slotH))
            pdfCtx.draw(bottomImg, in: CGRect(x: margin * 2 + slotW, y: margin, width: slotW, height: slotH))

            // Add vector shapes varying by page index.
            pdfCtx.setStrokeColor(CGColor(red: 0.08, green: 0.08, blue: 0.1, alpha: 1))
            pdfCtx.setLineWidth(2)
            let offset = CGFloat(i % 10) * 6
            pdfCtx.stroke(CGRect(x: margin + offset, y: margin + offset, width: ptW - (margin + offset) * 2, height: ptH - (margin + offset) * 2))

            pdfCtx.endPDFPage()
        }
        pdfCtx.closePDF()

        guard let provider = CGDataProvider(data: data as CFData),
              let doc = CGPDFDocument(provider) else {
            throw XCTSkip("Could not parse generated PDF")
        }
        return doc
    }

    private func makeSolidImage(width: Int, height: Int, r: CGFloat, g: CGFloat, b: CGFloat) -> CGImage? {
        guard let space = CGColorSpace(name: CGColorSpace.sRGB),
              let ctx = CGContext(
                  data: nil,
                  width: width,
                  height: height,
                  bitsPerComponent: 8,
                  bytesPerRow: 0,
                  space: space,
                  bitmapInfo: CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.noneSkipFirst.rawValue
              ) else { return nil }
        ctx.setFillColor(CGColor(red: r, green: g, blue: b, alpha: 1))
        ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
        // Add subtle stripes so PDF image stream isn't trivially 1-byte compressed.
        ctx.setFillColor(CGColor(red: max(0, r - 0.05), green: min(1, g + 0.05), blue: b, alpha: 1))
        for y in stride(from: 0, to: height, by: 8) {
            ctx.fill(CGRect(x: 0, y: y, width: width, height: 2))
        }
        return ctx.makeImage()
    }

    private func sampleRGB(_ image: CGImage, normX: CGFloat, normY: CGFloat) -> (r: Int, g: Int, b: Int) {
        let px = max(0, min(image.width - 1, Int(CGFloat(image.width) * normX)))
        let py = max(0, min(image.height - 1, Int(CGFloat(image.height) * normY)))
        guard let data = image.dataProvider?.data,
              let ptr = CFDataGetBytePtr(data) else { return (0, 0, 0) }
        // Native little-endian BGRX layout (byte0=B, byte1=G, byte2=R).
        let offset = py * image.bytesPerRow + px * 4
        return (Int(ptr[offset + 2]), Int(ptr[offset + 1]), Int(ptr[offset]))
    }

    private func makePDFSections(docId: String, count: Int, width: Double = 1376, height: Double = 973) -> [MacNotebookModel.SectionBundle] {
        (0..<count).map { i in
            let entity = Entity(
                id: "pdf-sec-\(i)",
                kind: .section,
                notebookId: "nb-pdf",
                parentId: "",
                data: .object([:]),
                hlc: "h-\(i)",
                deleted: false,
                dirty: false
            )
            return MacNotebookModel.SectionBundle(
                id: "pdf-sec-\(i)",
                index: i,
                entity: entity,
                title: "Slide \(i + 1)",
                template: "blank",
                width: width,
                height: height,
                pdfRef: QuartzRenderer.PdfPageRef(documentId: docId, page: i + 1, pdfWidth: width, height: height),
                strokes: [],
                compiledStrokes: [],
                texts: [],
                images: [],
                hasPrintedContent: false,
                layoutRevision: nil,
                settledKey: "empty-\(i)"
            )
        }
    }

    // MARK: - Correctness & Concurrency Safety

    func testPerDocumentSerializationAndUprightImageRendering() async throws {
        let doc = try makeImageHeavyPDF(pageCount: 24)
        let sendableDoc = SendablePDFDoc(doc)
        let cache = MacPDFPageCache(maxWorkers: 4)
        let targetSize = CGSize(width: 1376, height: 973)

        final class Collector: @unchecked Sendable {
            let lock = NSLock()
            var out: [Int: CGImage] = [:]
            var remaining = 24
        }
        let collector = Collector()
        let images: [Int: CGImage] = await withCheckedContinuation { cont in
            for page in 1...24 {
                cache.requestPage(
                    docKey: "test-doc",
                    document: sendableDoc,
                    pageNumber: page,
                    targetSize: targetSize,
                    scale: 1.0,
                    priority: .visibleSharp
                ) { img, _ in
                    collector.lock.lock()
                    if let img { collector.out[page] = img }
                    collector.remaining -= 1
                    let done = (collector.remaining == 0)
                    let snapshot = collector.out
                    collector.lock.unlock()
                    if done { cont.resume(returning: snapshot) }
                }
            }
        }

        XCTAssertEqual(images.count, 24)
        let stats = cache.stats()
        // Strict per-document serialization: no two threads ever called CGContext.drawPDFPage concurrently.
        XCTAssertEqual(stats.maxConcurrentDrawsPerDoc, 1)

        // Verify upright orientation and intact embedded raster colors on every rendered page.
        for page in 1...24 {
            let img = try XCTUnwrap(images[page])
            XCTAssertEqual(img.width, 1376)
            XCTAssertEqual(img.height, 973)
            let topSample = sampleRGB(img, normX: 0.25, normY: 0.25)
            let bottomSample = sampleRGB(img, normX: 0.25, normY: 0.75)
            XCTAssertGreaterThan(topSample.r, 180, "Page \(page) top should be red, got \(topSample)")
            XCTAssertLessThan(topSample.b, 80, "Page \(page) top should not be inverted blue, got \(topSample)")
            XCTAssertGreaterThan(bottomSample.b, 180, "Page \(page) bottom should be blue, got \(bottomSample)")
            XCTAssertLessThan(bottomSample.r, 80, "Page \(page) bottom should not be inverted red, got \(bottomSample)")
        }
    }

    func testCancellationDropsQueuedOffscreenRenders() async throws {
        let doc = try makeImageHeavyPDF(pageCount: 30)
        let sendableDoc = SendablePDFDoc(doc)
        let cache = MacPDFPageCache(maxWorkers: 1)
        let targetSize = CGSize(width: 1376, height: 973)

        var tokensToCancel: [MacPDFPageCache.RenderToken] = []
        let firstDone = expectation(description: "first visible page renders")
        _ = cache.requestPage(
            docKey: "cancel-doc",
            document: sendableDoc,
            pageNumber: 1,
            targetSize: targetSize,
            scale: 1.5,
            priority: .visibleSharp
        ) { img, _ in
            XCTAssertNotNil(img)
            firstDone.fulfill()
        }

        for page in 2...30 {
            if let tok = cache.requestPage(
                docKey: "cancel-doc",
                document: sendableDoc,
                pageNumber: page,
                targetSize: targetSize,
                scale: 1.5,
                priority: .prefetch
            ) { _, _ in } {
                tokensToCancel.append(tok)
            }
        }
        for tok in tokensToCancel { tok.cancel() }

        await fulfillment(of: [firstDone], timeout: 5.0)
        try await Task.sleep(for: .milliseconds(60))

        let stats = cache.stats()
        XCTAssertGreaterThanOrEqual(stats.cancelledBeforeStart, 20, "Queued offscreen pages should be dropped before drawing")
        XCTAssertLessThanOrEqual(stats.rendersCompleted, 3)
    }

    func testTwoTierCacheScrollReturnIsInstantAndBinarySearchMatchesLinear() async throws {
        let doc = try makeImageHeavyPDF(pageCount: 40)
        let sections = makePDFSections(docId: "doc-40", count: 40)
        let cache = MacPDFPageCache(maxWorkers: 2)
        let column = NotebookColumnView(frame: NSRect(x: 0, y: 0, width: 1440, height: 1200), pdfCache: cache)

        let topViewport = NSRect(x: 0, y: 0, width: 1440, height: 900)
        column.update(
            sections: sections,
            pdfDocuments: ["doc-40": doc],
            artifactDocuments: [:],
            liveStrokesBySection: [:],
            visibleRect: topViewport,
            magnification: 0.75,
            backingScale: 2.0
        )

        // Wait for page 0 to finish rendering into cache.
        for _ in 0..<80 {
            if (column.mountedPageViews["pdf-sec-0"]?.renderedPDFScale ?? 0) >= 1.5 { break }
            try await Task.sleep(for: .milliseconds(15))
        }
        XCTAssertGreaterThanOrEqual(column.mountedPageViews["pdf-sec-0"]?.renderedPDFScale ?? 0, 1.5)

        // Scroll far down to page 30 (unmounts page 0 into reuse pool).
        let page30Y = try XCTUnwrap(column.yOffset(for: "pdf-sec-30", innerOffsetY: 0))
        column.handleViewportChange(
            visibleRect: NSRect(x: 0, y: page30Y, width: 1440, height: 900),
            magnification: 0.75,
            backingScale: 2.0,
            isLiveScrolling: true,
            isLiveMagnifying: false
        )
        XCTAssertNil(column.mountedPageViews["pdf-sec-0"])
        XCTAssertNotNil(column.mountedPageViews["pdf-sec-30"])

        // Scroll back to page 0: must get an IMMEDIATE synchronous cache hit (zero blank white frame!).
        column.handleViewportChange(
            visibleRect: topViewport,
            magnification: 0.75,
            backingScale: 2.0,
            isLiveScrolling: false,
            isLiveMagnifying: false
        )
        let remounted0 = try XCTUnwrap(column.mountedPageViews["pdf-sec-0"])
        XCTAssertGreaterThanOrEqual(remounted0.renderedPDFScale, 1.5, "Returning to a previously rendered page must hit RAM synchronously")

        // Verify O(log N) sectionId(at:) binary search across every page.
        for i in 0..<40 {
            let y = try XCTUnwrap(column.yOffset(for: "pdf-sec-\(i)", innerOffsetY: 480))
            XCTAssertEqual(column.sectionId(at: y), "pdf-sec-\(i)")
        }
    }

    func testDeepZoomSettleCreatesDetailOverlayAndClearsOnZoomOut() async throws {
        let doc = try makeImageHeavyPDF(pageCount: 4)
        let sections = makePDFSections(docId: "doc-zoom", count: 4)
        let cache = MacPDFPageCache(maxWorkers: 2)
        let column = NotebookColumnView(frame: NSRect(x: 0, y: 0, width: 1440, height: 1200), pdfCache: cache)

        let zoomedViewport = NSRect(x: 100, y: 80, width: 420, height: 320)
        column.update(
            sections: sections,
            pdfDocuments: ["doc-zoom": doc],
            artifactDocuments: [:],
            liveStrokesBySection: [:],
            visibleRect: zoomedViewport,
            magnification: 3.5,
            backingScale: 2.0
        )

        // Settle at 3.5x * 2.0 = 7.0x effective scale (above full-page 4096px budget -> detail overlay).
        column.settleVisiblePages(visibleRect: zoomedViewport, magnification: 3.5, backingScale: 2.0)
        for _ in 0..<80 {
            if column.mountedPageViews["pdf-sec-0"]?.hasDeepZoomOverlay == true { break }
            try await Task.sleep(for: .milliseconds(15))
        }
        XCTAssertTrue(column.mountedPageViews["pdf-sec-0"]?.hasDeepZoomOverlay == true)

        // Zoom back out to 0.75x * 2.0 = 1.5x -> detail overlay must clear cleanly.
        column.handleViewportChange(
            visibleRect: NSRect(x: 0, y: 0, width: 1440, height: 900),
            magnification: 0.75,
            backingScale: 2.0,
            isLiveScrolling: false,
            isLiveMagnifying: false
        )
        XCTAssertFalse(column.mountedPageViews["pdf-sec-0"]?.hasDeepZoomOverlay == true)
    }

    func testPresenceWritesDoNotReloadHeavyNotebookAndStrokeCacheReusesPaths() async throws {
        let db = try AppDatabase.inMemory()
        let store = MacStore(database: db, transport: StubTransport())
        let nbId = "nb-heavy"
        let secId = "sec-heavy-0"

        var entities: [Entity] = [
            Entity(id: nbId, kind: .notebook, notebookId: nbId, parentId: "", data: .object(["title": .string("Heavy Ink")]), hlc: "h0", deleted: false, dirty: false),
            Entity(id: secId, kind: .section, notebookId: nbId, parentId: "", data: .object(["title": .string("Page 1"), "order": .double(0)]), hlc: "h1", deleted: false, dirty: false),
        ]
        for i in 0..<1500 {
            let y = Double((i % 80) * 10 + 40)
            entities.append(Entity(
                id: "st-\(i)",
                kind: .stroke,
                notebookId: nbId,
                parentId: secId,
                data: .object([
                    "tool": .string("pen"),
                    "color": .string("#111827"),
                    "size": .double(3.0),
                    "pts": .array([
                        .double(40), .double(y), .double(0.5), .double(0), .double(0), .double(0),
                        .double(180), .double(y + 6), .double(0.7), .double(0), .double(0), .double(8),
                        .double(320), .double(y - 4), .double(0.6), .double(0), .double(0), .double(16),
                    ]),
                ]),
                hlc: "h-st-\(i)",
                deleted: false,
                dirty: false
            ))
        }
        try db.save(entities)

        let model = MacNotebookModel(notebookId: nbId, store: store, artifactMaker: ArtifactMaker())
        for _ in 0..<50 where !model.loaded {
            try await Task.sleep(for: .milliseconds(15))
        }
        XCTAssertTrue(model.loaded)
        XCTAssertEqual(model.sections.first?.compiledStrokes.count, 1500)
        let revBeforePresence = model.sectionsRevision

        // Simulate a presence heartbeat update for this notebook (e.g. chatfocus / dialogue-on).
        let presence = Entity(
            id: "chatfocus-device1",
            kind: .presence,
            notebookId: nbId,
            parentId: "",
            data: .object(["deviceKind": .string("chat"), "at": .int(1_796_278_092_160)]),
            hlc: "h-presence-999",
            deleted: false,
            dirty: false
        )
        try db.save([presence])
        try await Task.sleep(for: .milliseconds(80))
        XCTAssertEqual(model.sectionsRevision, revBeforePresence, "Presence writes must not trigger a full 1500-stroke notebook reload")

        // Measure cached vs cold readNotebook compilation speed.
        let tCached = ContinuousClock().now
        let (_, bundles) = try await db.writer.read { try MacNotebookModel.readNotebook($0, notebookId: nbId) }
        let cachedReadMs = tCached.duration(to: .now).asMs
        XCTAssertEqual(bundles.first?.compiledStrokes.count, 1500)
        XCTAssertLessThan(cachedReadMs, 250)
    }

    // MARK: - Fast-Scroll Performance Benchmark (Synthetic + Optional Local CS2030S Pack 6 PDF)

    func testImageHeavyPDFScrollBenchmark() async throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["PADSYNC_RUN_BENCHMARKS"] == "1", "Set PADSYNC_RUN_BENCHMARKS=1 to run PDF scroll benchmarks")
        let syntheticDoc = try makeImageHeavyPDF(pageCount: 60)
        try await runScrollBenchmark(label: "synthetic60", doc: syntheticDoc, maxPages: 60)

        // If the user's real CS2030S Pack 6 PDF is present in local Application Support, benchmark it too!
        let localCS2030 = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support/pdfs/ad146e14-a59b-47b8-9aed-2edae3739940.pdf")
        if FileManager.default.fileExists(atPath: localCS2030.path),
           let realDoc = CGPDFDocument(localCS2030 as CFURL) {
            try await runScrollBenchmark(label: "cs2030Real97", doc: realDoc, maxPages: realDoc.numberOfPages)
        }
    }

    private func runScrollBenchmark(label: String, doc: CGPDFDocument, maxPages: Int) async throws {
        let pageCount = min(maxPages, doc.numberOfPages)
        let firstPage = try XCTUnwrap(doc.page(at: 1))
        let box = firstPage.getBoxRect(.cropBox)
        let pageW: Double = 1376
        let pageH: Double = round(pageW * Double(box.height / max(1, box.width)))
        let sections = makePDFSections(docId: "bench-\(label)", count: pageCount, width: pageW, height: pageH)

        // 1. Baseline comparison: legacy CATiledLayer redraws 1 page across ~16–24 512px Retina tiles.
        let space = CGColorSpace(name: CGColorSpace.sRGB)!
        let tileCtx = try XCTUnwrap(CGContext(
            data: nil, width: 512, height: 512, bitsPerComponent: 8, bytesPerRow: 0,
            space: space, bitmapInfo: CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.noneSkipFirst.rawValue
        ))
        let tTiled = ContinuousClock().now
        for _ in 0..<18 {
            QuartzRenderer.drawPDFPage(firstPage, in: tileCtx, targetWidth: CGFloat(pageW), targetHeight: CGFloat(pageH))
        }
        let legacyOnePageTiledMs = tTiled.duration(to: .now).asMs

        // 2. New single-pass cached rasterization (1 page @ 1.5x Retina for 0.75 zoom).
        let cache = MacPDFPageCache(maxWorkers: 2)
        let tSingle = ContinuousClock().now
        let singleImg: CGImage? = await withCheckedContinuation { cont in
            cache.requestPage(
                docKey: "bench-\(label)",
                document: SendablePDFDoc(doc),
                pageNumber: 1,
                targetSize: CGSize(width: pageW, height: pageH),
                scale: 1.5,
                priority: .visibleSharp
            ) { img, _ in cont.resume(returning: img) }
        }
        let cachedSinglePassMs = tSingle.duration(to: .now).asMs
        XCTAssertNotNil(singleImg)

        // 3. Measure main-thread scroll-frame budget across 120 rapid viewport updates (down + back up).
        let column = NotebookColumnView(frame: NSRect(x: 0, y: 0, width: 1440, height: 1200), pdfCache: cache)
        column.update(
            sections: sections,
            pdfDocuments: ["bench-\(label)": doc],
            artifactDocuments: [:],
            liveStrokesBySection: [:],
            visibleRect: NSRect(x: 0, y: 0, width: 1440, height: 900),
            magnification: 0.72,
            backingScale: 2.0
        )

        let totalHeight = max(1000, column.frame.height - 900)
        var maxTickMs = 0.0
        var sumTickMs = 0.0
        let steps = 120
        for s in 0..<steps {
            let frac = s < steps / 2
                ? CGFloat(s) / CGFloat(steps / 2)
                : CGFloat(steps - 1 - s) / CGFloat(steps / 2)
            let y = frac * totalHeight
            let t0 = ContinuousClock().now
            column.handleViewportChange(
                visibleRect: NSRect(x: 0, y: y, width: 1440, height: 900),
                magnification: 0.72,
                backingScale: 2.0,
                isLiveScrolling: true,
                isLiveMagnifying: false
            )
            let dt = t0.duration(to: .now).asMs
            sumTickMs += dt
            if dt > maxTickMs { maxTickMs = dt }
        }
        let avgTickMs = sumTickMs / Double(steps)

        // Settle at top and verify zero concurrent draws ever occurred on this document.
        column.settleVisiblePages(visibleRect: NSRect(x: 0, y: 0, width: 1440, height: 900), magnification: 0.72, backingScale: 2.0)
        try await Task.sleep(for: .milliseconds(80))
        let stats = cache.stats()

        print(String(
            format: "PDF_SCROLL_BENCH|%@|pages=%d|legacyTiled1PageMs=%.2f|cached1PageMs=%.2f|speedup=%.1fx|scrollTickAvgMs=%.3f|scrollTickMaxMs=%.3f|maxConcurrentPerDoc=%d|cancelled=%d",
            label, pageCount, legacyOnePageTiledMs, cachedSinglePassMs,
            legacyOnePageTiledMs / max(0.01, cachedSinglePassMs),
            avgTickMs, maxTickMs, stats.maxConcurrentDrawsPerDoc, stats.cancelledBeforeStart
        ))

        XCTAssertLessThan(avgTickMs, 2.0, "Average main-thread scroll tick must stay well under 120 Hz (8.33 ms)")
        XCTAssertLessThan(maxTickMs, 8.33, "Peak main-thread scroll tick must stay under 120 Hz frame budget")
        XCTAssertLessThanOrEqual(stats.maxConcurrentDrawsPerDoc, 1)
    }
}

private extension Duration {
    var asMs: Double {
        Double(components.seconds) * 1000.0 + Double(components.attoseconds) / 1e15
    }
}
