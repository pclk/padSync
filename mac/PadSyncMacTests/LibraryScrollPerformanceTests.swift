import AppKit
import CoreGraphics
import GRDB
import PadData
import PadModel
import SwiftUI
import UniformTypeIdentifiers
import XCTest
@testable import padSync

/// Benchmarks real AppKit/SwiftUI scrolling through "All notebooks" in `MacLibraryView`
/// (with courses, folders, and 120 notebooks backed by real cached JPEG thumbnails on disk).
@MainActor
final class LibraryScrollPerformanceTests: XCTestCase {
    private struct StubTransport: SyncTransport {
        func send(_ method: String, _ path: String, body: Data?) async throws -> (Data, Int) {
            (Data("{}".utf8), 200)
        }
    }

    private func findScrollView(in view: NSView) -> NSScrollView? {
        if let sv = view as? NSScrollView { return sv }
        for sub in view.subviews {
            if let found = findScrollView(in: sub) { return found }
        }
        return nil
    }

    /// Generates a realistic synthetic 640x480 JPEG thumbnail file in `MacThumbnails.cacheFolder`
    /// so scrolling exercises real thumbnail loading, decoding, and image compositing.
    private func writeCachedThumb(notebookId: String, stamp: Int64, seed: Int) throws -> URL {
        let w = 640, h = 480
        let space = CGColorSpace(name: CGColorSpace.sRGB)!
        let ctx = try XCTUnwrap(CGContext(
            data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
            space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ))
        ctx.setFillColor(CGColor(srgbRed: 0.99, green: 0.99, blue: 0.98, alpha: 1))
        ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
        let r = CGFloat((seed * 53) % 200) / 255.0
        let g = CGFloat((seed * 97) % 200) / 255.0
        let b = CGFloat((seed * 131) % 200) / 255.0
        ctx.setFillColor(CGColor(srgbRed: r, green: g, blue: b, alpha: 0.85))
        for row in 0..<8 {
            ctx.fill(CGRect(x: 24, y: CGFloat(24 + row * 44), width: CGFloat(300 + (seed * 17 + row * 31) % 280), height: 18))
        }
        let img = try XCTUnwrap(ctx.makeImage())
        let jpeg = try XCTUnwrap(QuartzRenderer.encodeImage(img, type: UTType.jpeg.identifier as CFString, quality: 0.86))
        let url = MacThumbnails.cacheURL(notebookId, stamp: stamp, kind: .card)
        try jpeg.write(to: url, options: .atomic)
        return url
    }

    private func makePopulatedApp(courses: Int = 6, folders: Int = 8, notebooks: Int = 120, blank: Bool) async throws -> (MacAppModel, [URL]) {
        let db = try AppDatabase.inMemory()
        let now = Int64(Date.now.timeIntervalSince1970 * 1000)
        var entities: [Entity] = []

        for i in 0..<courses {
            entities.append(Entity(
                id: "course-\(i)",
                kind: .folder,
                notebookId: "",
                parentId: "",
                data: .object([
                    "name": .string("CS\(1000 + i) Course Name \(i)"),
                    "createdAt": .int(now - Int64(i * 1000)),
                    "course": .object(["code": .string("CS\(1000 + i)")]),
                ]),
                hlc: "h-c-\(i)",
                deleted: false,
                dirty: false
            ))
        }
        for i in 0..<folders {
            entities.append(Entity(
                id: "folder-\(i)",
                kind: .folder,
                notebookId: "",
                parentId: "",
                data: .object([
                    "name": .string("Study Folder \(i)"),
                    "createdAt": .int(now - Int64(i * 1000)),
                ]),
                hlc: "h-f-\(i)",
                deleted: false,
                dirty: false
            ))
        }
        for i in 0..<notebooks {
            let nbId = "bench-nb-\(i)"
            entities.append(Entity(
                id: nbId,
                kind: .notebook,
                notebookId: nbId,
                parentId: "",
                data: .object([
                    "title": .string("Lecture \(i + 1) — Algorithms and Complexity Notes"),
                    "createdAt": .int(now - Int64(i * 60_000)),
                ]),
                hlc: "h-n-\(i)",
                deleted: false,
                dirty: false
            ))
            // Blank notebooks use generated artwork. Give the thumbnail fixture real page
            // content so it continues to exercise the JPEG path.
            var page: [String: JSONValue] = [
                "order": .int(1),
                "createdAt": .int(now - Int64(i * 60_000)),
                "template": .string("dots"),
                "minHeight": .int(1032),
                "blocks": .array([]),
            ]
            if !blank { page["title"] = .string("Lecture \(i + 1)") }
            entities.append(Entity(
                id: "bench-sec-\(i)",
                kind: .section,
                notebookId: nbId,
                parentId: "",
                data: .object(page),
                hlc: "h-s-\(i)",
                deleted: false,
                dirty: false
            ))
        }
        try db.save(entities)

        let store = MacStore(database: db, transport: StubTransport())
        let web = WebController()
        let app = MacAppModel(store: store, webController: web)

        for _ in 0..<200 {
            if app.library.snapshot.loaded && app.library.snapshot.notebooks.count == notebooks { break }
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertEqual(app.library.snapshot.notebooks.count, notebooks)

        XCTAssertEqual(app.library.snapshot.blankNotebooks.count, blank ? notebooks : 0)
        if blank { return (app, []) }
        var createdURLs: [URL] = []
        for nb in app.library.snapshot.notebooks {
            let stamp = app.library.snapshot.thumbStamps[nb.id] ?? nb.createdAt
            let url = try writeCachedThumb(notebookId: nb.id, stamp: stamp, seed: nb.id.hashValue & 0xFFFF)
            createdURLs.append(url)
        }
        return (app, createdURLs)
    }

    private func drainRunLoop() {
        var count = 0
        while count < 64 && CFRunLoopRunInMode(.defaultMode, 0, true) == .handledSource {
            count += 1
        }
    }

    private func measureScrollSweep(
        host: NSView,
        window: NSWindow,
        scrollView: NSScrollView,
        maxScrollY: CGFloat,
        steps: Int
    ) -> (totalMs: Double, tickMs: [Double]) {
        var tickMs: [Double] = []
        tickMs.reserveCapacity(steps)
        var sScroll = 0.0, sLayout = 0.0, sDisplay = 0.0, sDrain = 0.0, sPost = 0.0
        let totalStart = ContinuousClock().now
        for step in 0..<steps {
            let frac = step < steps / 2
                ? CGFloat(step) / CGFloat(steps / 2)
                : CGFloat(steps - 1 - step) / CGFloat(steps / 2)
            let y = (frac * maxScrollY).rounded()

            let t0 = ContinuousClock().now
            scrollView.contentView.scroll(to: NSPoint(x: 0, y: y))
            scrollView.reflectScrolledClipView(scrollView.contentView)
            let t1 = ContinuousClock().now
            host.layoutSubtreeIfNeeded()
            let t2 = ContinuousClock().now
            window.displayIfNeeded()
            let t3 = ContinuousClock().now
            drainRunLoop()
            let t4 = ContinuousClock().now
            host.layoutSubtreeIfNeeded()
            window.displayIfNeeded()
            let t5 = ContinuousClock().now

            sScroll += t0.duration(to: t1).asMs
            sLayout += t1.duration(to: t2).asMs
            sDisplay += t2.duration(to: t3).asMs
            sDrain += t3.duration(to: t4).asMs
            sPost += t4.duration(to: t5).asMs
            tickMs.append(t0.duration(to: t5).asMs)
        }
        let n = Double(steps)
        print(String(
            format: "LIBRARY_SCROLL_BREAKDOWN|scroll=%.3f|layout=%.3f|display=%.3f|drain=%.3f|post=%.3f",
            sScroll / n, sLayout / n, sDisplay / n, sDrain / n, sPost / n
        ))
        return (totalStart.duration(to: .now).asMs, tickMs)
    }

    func testAllNotebooksScrollBenchmark() async throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["PADSYNC_RUN_BENCHMARKS"] == "1", "Set PADSYNC_RUN_BENCHMARKS=1 to run library scroll benchmarks")
        try await benchmarkScroll(blank: false)
    }

    func testAutomaticCoverScrollBenchmark() async throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["PADSYNC_RUN_BENCHMARKS"] == "1", "Set PADSYNC_RUN_BENCHMARKS=1 to run library scroll benchmarks")
        try await benchmarkScroll(blank: true)
    }

    func testPreviewImageSurvivesGalleryCacheReset() async throws {
        let (app, urls) = try await makePopulatedApp(courses: 0, folders: 0, notebooks: 1, blank: false)
        defer { for url in urls { try? FileManager.default.removeItem(at: url) } }
        let notebook = try XCTUnwrap(app.library.snapshot.notebooks.first)
        let stamp = app.library.snapshot.thumbStamps[notebook.id] ?? notebook.createdAt
        app.thumbs.prefetch(notebook.id, stamp: stamp)
        for _ in 0..<200 {
            if app.thumbs.cachedLayerContents(notebook.id, stamp: stamp) != nil { break }
            try await Task.sleep(for: .milliseconds(10))
        }
        let image = try XCTUnwrap(app.thumbs.box(notebook.id, stamp: stamp).cgImage)
        app.thumbs.reset()
        XCTAssertNil(app.thumbs.cachedLayerContents(notebook.id, stamp: stamp))
        // The top-left pixel in the fixture is off-white. A SwiftUI preview can
        // still read its backing pixels after the gallery releases the surface.
        let bytes = try XCTUnwrap(image.dataProvider?.data)
        let pixel = try XCTUnwrap(CFDataGetBytePtr(bytes))
        XCTAssertTrue((0..<3).allSatisfy { pixel[$0] > 240 })
        XCTAssertEqual(pixel[3], 255)
    }

    private func benchmarkScroll(blank: Bool) async throws {
        let (app, thumbURLs) = try await makePopulatedApp(blank: blank)
        defer {
            for url in thumbURLs { try? FileManager.default.removeItem(at: url) }
        }

        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1280, height: 800),
            styleMask: [.titled, .resizable],
            backing: .buffered,
            defer: false
        )
        let host = NSHostingView(rootView: MacLibraryView(app: app, mode: .library).frame(width: 1280, height: 800))
        window.contentView = host
        window.orderBack(nil)

        // Initial layout pass so SwiftUI builds the ScrollView and initial viewport.
        host.layoutSubtreeIfNeeded()
        window.displayIfNeeded()
        try await Task.sleep(for: .milliseconds(50))
        host.layoutSubtreeIfNeeded()
        window.displayIfNeeded()

        let scrollView = try XCTUnwrap(findScrollView(in: host), "MacLibraryView must contain an NSScrollView")
        let docHeight = scrollView.documentView?.bounds.height ?? 0
        let clipHeight = scrollView.contentView.bounds.height
        let maxScrollY = max(2000, docHeight - clipHeight)

        // Drive 80 rapid scroll ticks down through the entire All Notebooks grid and back up (Cold RAM / Disk Cache).
        let steps = 80
        let (totalMs, tickMs) = measureScrollSweep(host: host, window: window, scrollView: scrollView, maxScrollY: maxScrollY, steps: steps)

        let sorted = tickMs.sorted()
        let avgMs = tickMs.reduce(0, +) / Double(tickMs.count)
        let p95Ms = sorted[min(sorted.count - 1, Int(Double(sorted.count) * 0.95))]
        let maxMs = sorted.last ?? 0

        print(String(
            format: "LIBRARY_SCROLL_BENCH_COLD|notebooks=120|docH=%.0f|steps=%d|totalMs=%.2f|avgMs=%.3f|p95Ms=%.3f|maxMs=%.3f",
            docHeight, steps, totalMs, avgMs, p95Ms, maxMs
        ))

        // A fixed sleep can mix late disk decodes into the warm measurement.
        // Require the cold sweep to have loaded every preview without priming the cache here.
        if !blank {
            let snapshot = app.library.snapshot
            let deadline = ContinuousClock.now + .seconds(2)
            while snapshot.notebooks.contains(where: { nb in
                app.thumbs.cachedLayerContents(nb.id, stamp: snapshot.thumbStamps[nb.id] ?? nb.createdAt) == nil
            }) {
                guard ContinuousClock.now < deadline else {
                    return XCTFail("Cold scroll did not populate all page previews")
                }
                try await Task.sleep(for: .milliseconds(10))
            }
        }
        try await Task.sleep(for: .milliseconds(80))
        let (warmTotalMs, warmTickMs) = measureScrollSweep(host: host, window: window, scrollView: scrollView, maxScrollY: maxScrollY, steps: steps)
        let wSorted = warmTickMs.sorted()
        let wAvgMs = warmTickMs.reduce(0, +) / Double(warmTickMs.count)
        let wP95Ms = wSorted[min(wSorted.count - 1, Int(Double(wSorted.count) * 0.95))]
        let wMaxMs = wSorted.last ?? 0

        print(String(
            format: "LIBRARY_SCROLL_BENCH_WARM|notebooks=120|docH=%.0f|steps=%d|totalMs=%.2f|avgMs=%.3f|p95Ms=%.3f|maxMs=%.3f",
            docHeight, steps, warmTotalMs, wAvgMs, wP95Ms, wMaxMs
        ))

        XCTAssertLessThan(avgMs, 2.0, "Cold-RAM All Notebooks scroll avg must stay well under 120 Hz (8.33 ms)")
        XCTAssertLessThan(wAvgMs, 1.0, "Warm-RAM All Notebooks scroll avg must be < 1.0 ms (10x+ headroom for 120 Hz)")
        XCTAssertLessThan(wP95Ms, 4.0, "Warm-RAM All Notebooks scroll p95 must stay well under 120 Hz (8.33 ms)")

        // Cleanup window
        window.orderOut(nil)
    }
}

private extension Duration {
    var asMs: Double {
        Double(components.seconds) * 1000.0 + Double(components.attoseconds) / 1e15
    }
}
