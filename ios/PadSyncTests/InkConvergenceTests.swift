import Foundation
import GRDB
import PencilKit
import Synchronization
import Testing
import UIKit
@testable import padSync

/// PS-052: an erase saved ahead of PencilKit is undone when PencilKit keeps the stroke.
/// PS-054: a stroke edited on the Mac shows the Mac's edit, not the kept PencilKit copy.
@MainActor
@Suite(.serialized)
struct InkConvergenceTests {
    private func host(_ database: AppDatabase? = nil, pages: Int = 1, template: String = "lines") throws -> (AppDatabase, NotebookViewController, UIWindow) {
        let db = try database ?? AppDatabase.inMemory()
        _ = try db.save((0..<pages).map { i in
            Entity(id: "s\(i)", kind: .section, notebookId: "n", parentId: "",
                   data: .object(["order": .double(Double(i)), "template": .string(template), "minHeight": .double(1032)]),
                   hlc: "", deleted: false, dirty: false)
        })
        let context = EditorContext(notebookId: "n", database: db, sync: SyncEngine(db: db))
        let vc = NotebookViewController(context: context)
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 1376, height: 1032))
        window.rootViewController = vc
        window.isHidden = false
        vc.view.layoutIfNeeded()
        return (db, vc, window)
    }

    private func line(y: CGFloat, created: TimeInterval = 1000) -> PKStroke {
        let pts = (0..<10).map { i in
            PKStrokePoint(location: CGPoint(x: 200 + CGFloat(i) * 20, y: y), timeOffset: Double(i) * 0.01,
                          size: CGSize(width: 3, height: 3), opacity: 1, force: 1, azimuth: 0, altitude: .pi / 2)
        }
        return PKStroke(ink: PKInk(.pen, color: .black), path: PKStrokePath(controlPoints: pts, creationDate: Date(timeIntervalSinceReferenceDate: created)))
    }

    private func deleted(_ db: AppDatabase) throws -> [Bool] {
        try db.writer.read { try Entity.filter(sql: "kind = 'stroke'").fetchAll($0) }.map(\.deleted)
    }

    private func stamp(_ db: AppDatabase) throws -> String? {
        try db.writer.read { db -> String? in try String.fetchOne(db, sql: "SELECT hlc FROM entity WHERE kind = 'stroke'") }
    }

    private func sectionView(_ vc: NotebookViewController) async throws -> SectionView {
        for _ in 0..<150 where vc.views["s0"]?.strokesLoaded != true { try await Task.sleep(for: .milliseconds(20)) }
        // The editor takes the saved tool as it loads; these tests erase.
        vc.context.tool.kind = .eraser
        return try #require(vc.views["s0"])
    }

    private func write(_ stroke: PKStroke, on page: SectionView) {
        page.context.tool.kind = .pen
        page.canvasViewDidBeginUsingTool(page.canvas)
        page.canvas.drawing = PKDrawing(strokes: page.canvas.drawing.strokes + [stroke])
        page.canvasViewDidEndUsingTool(page.canvas)
        page.canvasViewDrawingDidChange(page.canvas)
    }

    @Test func writingNearTheEdgeAddsSixLinesAtLiftAndKeepsTheStrokeStill() async throws {
        let (_, vc, window) = try host(pages: 3)
        defer { vc.stop(); window.isHidden = true }
        let page = try await sectionView(vc)
        let base = page.height
        // Most of the screen shows the next page. Hold the one being written on.
        vc.jump(toSection: "s0", offset: base - 140)
        write(line(y: base - 90), on: page)
        page.finishWriting()
        #expect(page.height == base)

        let point = CGPoint(x: 200, y: base - 12)
        let before = page.convert(point, to: window)
        // The change and even the save can arrive before lift.
        page.canvasViewDidBeginUsingTool(page.canvas)
        page.canvas.drawing = PKDrawing(strokes: page.canvas.drawing.strokes + [line(y: point.y, created: 1001)])
        page.canvasViewDrawingDidChange(page.canvas)
        page.finishWriting()
        #expect(page.height == base)
        page.canvasViewDidEndUsingTool(page.canvas)
        #expect(page.height == base + 216)
        #expect(page.convert(point, to: window) == before)
        write(line(y: base + 16, created: 1002), on: page)
        #expect(page.height == base + 216)
        // This time the drawing change follows the lift.
        write(line(y: base + 216 - 60, created: 1003), on: page)
        #expect(page.height == base + 432)
        #expect(page.convert(point, to: window) == before)
    }

    @Test func writingRoomSurvivesScrollingAndCompactsOnReopen() async throws {
        let (db, vc, window) = try host(pages: 8, template: "dots")
        defer { vc.stop(); window.isHidden = true }
        let page = try await sectionView(vc)
        let base = page.height
        write(line(y: base - 42), on: page)
        #expect(page.height == base + 6 * 28)
        let last = line(y: page.height - 40, created: 1001)
        write(last, on: page)
        #expect(page.height == base + 12 * 28)
        vc.jump(toSection: "s7")
        #expect(vc.views["s0"] == nil)
        vc.jump(toSection: "s0")
        let back = try await sectionView(vc)
        #expect(back !== page)
        #expect(back.height == base + 12 * 28)

        let context = EditorContext(notebookId: "n", database: db, sync: SyncEngine(db: db))
        let reopened = SectionView(section: back.section, index: 0, context: context)
        defer { reopened.teardown() }
        await reopened.reloadStrokes()
        let compact = CGFloat(ceil(StrokeCodec.bottom(StrokeCodec.data(for: last, device: db.device)) + 28))
        #expect(reopened.canvas.drawing.strokes.count == 2)
        #expect(reopened.height == compact)
        write(line(y: 120, created: 1002), on: reopened)
        reopened.finishWriting()
        #expect(reopened.height == compact)
        write(line(y: compact - 22, created: 1003), on: reopened)
        #expect(reopened.height == compact + 6 * 28)
    }

    // A word must be drawable even when the previous letter is waiting for the store.
    // Hold the actual SQLite writer until all the Pencil callbacks return. A timeout
    // breaks a deadlock on the old synchronous path, never a target for drawing speed.
    @Test func aBusyWriterDoesNotStopTheNextLetter() async throws {
        let (db, vc, window) = try host()
        defer { vc.stop(); window.isHidden = true }
        let page = try await sectionView(vc)
        let release = DispatchSemaphore(value: 0)
        let (started, ready) = AsyncStream<Void>.makeStream()
        let writer = Task.detached {
            try await db.writer.write { _ in
                ready.yield()
                return release.wait(timeout: .now() + 2) == .success
            }
        }
        for await _ in started { break }
        for i in 0..<8 {
            write(line(y: CGFloat(100 + i * 20), created: Double(i + 1)), on: page)
        }
        release.signal()
        #expect(try await writer.value)
        #expect(page.canvas.drawing.strokes.count == 8)
        // The edit immediately after the word must have all eight ids available.
        let ids = page.strokeIds(page.canvas.drawing).compactMap { $0 }
        #expect(Set(ids).count == 8)
        #expect(try deleted(db) == Array(repeating: false, count: 8))
        page.canvas.drawing = PKDrawing(strokes: page.canvas.drawing.strokes.dropLast())
        page.canvasViewDrawingDidChange(page.canvas)
        #expect(try deleted(db).filter { $0 }.count == 1)
    }

    @Test func localWritingDoesNotReadBackTheDrawingOrScanOtherNotebooks() async throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let reads = Mutex<[(writer: Bool, sql: String)]>([])
        var config = Configuration()
        config.prepareDatabase { db in
            let writer = !db.configuration.readonly
            db.trace { event in
                guard case .statement(let statement) = event else { return }
                let sql = statement.sql
                guard sql.hasPrefix("SELECT"), sql.contains("parentId"), sql.contains("'stroke'") else { return }
                reads.withLock { $0.append((writer, statement.expandedSQL)) }
            }
        }
        let store = try AppDatabase(DatabasePool(path: folder.appendingPathComponent("ink.sqlite").path, configuration: config))
        let (db, vc, window) = try host(store)
        defer { vc.stop(); window.isHidden = true }
        let page = try await sectionView(vc)
        reads.withLock { $0.removeAll() }
        for i in 0..<6 {
            write(line(y: CGFloat(100 + i * 20), created: Double(i + 1)), on: page)
        }
        for _ in 0..<100 where try deleted(db).count < 6 { try await Task.sleep(for: .milliseconds(10)) }
        #expect(try deleted(db).count == 6)
        // A separate image on the same page is a fence for the observation stream.
        let image = Entity(id: "photo", kind: .image, notebookId: "n", parentId: "s0",
                           data: .object([:]), hlc: "", deleted: false, dirty: true)
        try db.save([image])
        for _ in 0..<100 where page.images.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
        #expect(page.images.first?.id == image.id)
        let local = reads.withLock { $0 }
        #expect(!local.isEmpty)
        #expect(!local.contains { $0.writer })
        #expect(!local.contains { $0.sql.contains("SELECT *") })

        // A real store change still loads, and both the version and full reads stay page-local.
        let remote = Entity(id: "remote", kind: .stroke, notebookId: "n", parentId: "s0",
                            data: StrokeCodec.data(for: line(y: 400), device: "mac"), hlc: "", deleted: false, dirty: true)
        try db.save([remote])
        for _ in 0..<100 where page.canvas.drawing.strokes.count != 7 { try await Task.sleep(for: .milliseconds(10)) }
        #expect(page.strokeIds(page.canvas.drawing).compactMap { $0 }.contains(remote.id))
        let queries = reads.withLock { Set($0.map(\.sql)) }
        #expect(queries.contains { $0.contains("SELECT *") })
        for sql in queries {
            let plan = try await db.writer.read { db in
                try Row.fetchAll(db, sql: "EXPLAIN QUERY PLAN " + sql).map { $0["detail"] as String }
            }
            #expect(plan.contains { $0.contains("parentId=?") }, "\(plan)")
            #expect(plan.contains { $0.contains("parentId>?") }, "\(plan)")
        }
    }

    @Test func aFailedInsertKeepsItsIdAndDoesNotLoseTheNextStroke() async throws {
        let (db, vc, window) = try host()
        defer { vc.stop(); window.isHidden = true }
        let page = try await sectionView(vc)
        let attempts = Mutex<[String]>([])
        vc.context.save = { rows in
            let first = attempts.withLock { ids in
                ids.append(contentsOf: rows.map(\.id))
                return ids.count == 1
            }
            if first { throw CocoaError(.fileWriteOutOfSpace) }
            return try db.save(rows)
        }
        let height = page.height
        write(line(y: 100), on: page)
        write(line(y: height - 20, created: 1001), on: page)
        page.finishWriting()
        #expect(page.unsavedInk)
        #expect(page.height > height)
        page.retryUnsaved()
        let ids = page.strokeIds(page.canvas.drawing).compactMap { $0 }
        #expect(!page.unsavedInk)
        #expect(try deleted(db) == [false, false])
        #expect(attempts.withLock { $0 } == ids + ids.prefix(1))
    }

    @Test func closingWithThePencilJustLiftedKeepsEveryStrokeOnItsLayer() async throws {
        let (db, vc, window) = try host()
        defer { window.isHidden = true }
        let page = try await sectionView(vc)
        vc.context.layered = true
        vc.context.layers.activeLayerId = "original"
        write(line(y: 150), on: page)
        vc.context.layers.activeLayerId = "second"
        write(line(y: 300, created: 1001), on: page)
        vc.stop()
        let rows = try await db.writer.read {
            try Entity.fetchAll($0, sql: "SELECT * FROM entity WHERE kind = 'stroke' AND deleted = 0 ORDER BY hlc")
        }
        #expect(rows.map { InkLayers.layer(of: $0.data) } == ["original", "second"])
    }

    @Test func aNearMissRestoresTheStrokeThePencilKitKept() async throws {
        SectionView.eraseReconcileDelay = .milliseconds(50)
        defer { SectionView.eraseReconcileDelay = .milliseconds(80) }
        let (db, vc, window) = try host()
        defer { vc.stop(); window.isHidden = true }
        let sv = try await sectionView(vc)
        sv.canvas.drawing = PKDrawing(strokes: [line(y: 300)])
        sv.canvasViewDrawingDidChange(sv.canvas)
        #expect(try deleted(db) == [false])

        // The eraser passes over it (saved erased at once), then lifts with PencilKit changing nothing.
        sv.canvasViewDidBeginUsingTool(sv.canvas)
        sv.eraserMoved([CGPoint(x: 250, y: 300), CGPoint(x: 320, y: 300)])
        #expect(try deleted(db) == [true])
        #expect(sv.canvas.drawing.strokes.count == 1, "before the lift")
        sv.eraserMoved(nil)
        sv.canvasViewDidEndUsingTool(sv.canvas)
        #expect(sv.canvas.drawing.strokes.count == 1, "just after the lift")
        try await Task.sleep(for: .milliseconds(40))
        #expect(sv.canvas.drawing.strokes.count == 1, "40 ms after")
        for _ in 0..<50 where try deleted(db) != [false] { try await Task.sleep(for: .milliseconds(20)) }
        #expect(try deleted(db) == [false])
        #expect(sv.canvas.drawing.strokes.count == 1)
    }

    @Test func aRealEraseStaysErasedWithNoRestoreWrite() async throws {
        SectionView.eraseReconcileDelay = .milliseconds(25)
        defer { SectionView.eraseReconcileDelay = .milliseconds(80) }
        let (db, vc, window) = try host()
        defer { vc.stop(); window.isHidden = true }
        let sv = try await sectionView(vc)
        sv.canvas.drawing = PKDrawing(strokes: [line(y: 300)])
        sv.canvasViewDrawingDidChange(sv.canvas)
        sv.canvasViewDidBeginUsingTool(sv.canvas)
        sv.eraserMoved([CGPoint(x: 250, y: 300), CGPoint(x: 320, y: 300)])
        let hlc = try stamp(db)
        // PencilKit removes it and reports the change.
        sv.canvas.drawing = PKDrawing(strokes: [])
        sv.canvasViewDrawingDidChange(sv.canvas)
        sv.eraserMoved(nil)
        sv.canvasViewDidEndUsingTool(sv.canvas)
        try await Task.sleep(for: .milliseconds(60))
        #expect(try deleted(db) == [true])
        #expect(try stamp(db) == hlc)
    }
}

/// PS-054, on the codec.
struct KeptPencilKitCopyTests {
    private func drawn() -> (PKStroke, JSONValue) {
        let pts = (0..<12).map { i in
            PKStrokePoint(location: CGPoint(x: 100 + CGFloat(i) * 10, y: 100 + CGFloat(i % 3) * 4), timeOffset: Double(i) * 0.01,
                          size: CGSize(width: 3, height: 3), opacity: 1, force: 1, azimuth: 0, altitude: .pi / 2)
        }
        let stroke = PKStroke(ink: PKInk(.pen, color: UIColor(hex: "#1d4ed8")!), path: PKStrokePath(controlPoints: pts, creationDate: .now))
        return (stroke, StrokeCodec.data(for: stroke, device: "ipad1"))
    }

    private func with(_ data: JSONValue, _ change: (inout [String: JSONValue]) -> Void) -> JSONValue {
        guard case .object(var o) = data else { return data }
        change(&o)
        return .object(o)
    }

    private func mapPts(_ data: JSONValue, _ f: (Double, Double) -> (Double, Double)) -> JSONValue {
        let pts = data["pts"]!.array!.compactMap(\.double)
        var out = pts
        for i in stride(from: 0, to: pts.count, by: 6) { (out[i], out[i + 1]) = f(pts[i], pts[i + 1]) }
        return .array(out.map(JSONValue.double))
    }

    @Test func aRecolourOnTheMacShowsOnTheKeptCopy() throws {
        let (stroke, data) = drawn()
        let recoloured = with(data) { $0["color"] = .string("#dc2626") }
        let back = try #require(StrokeCodec.stroke(id: "s", data: recoloured))
        #expect(back.ink.color.hex.lowercased() == "#dc2626")
        #expect(StrokeCodec.key(back) == StrokeCodec.key(stroke)) // still the PencilKit original
    }

    @Test func aResizeRebuildsFromThePointsWithOrWithoutTheCopy() throws {
        let (stroke, data) = drawn()
        let width = stroke.renderBounds.width
        let size = data["size"]!.double!
        let x0 = data["pts"]!.array![0].double!, y0 = data["pts"]!.array![1].double!
        for keepCopy in [true, false] {
            let resized = with(data) { o in
                o["pts"] = mapPts(data) { x, y in (x0 + (x - x0) * 2, y0 + (y - y0) * 2) }
                o["size"] = .double(size * 2)
                if !keepCopy { o["pk"] = nil; o["pkAt"] = nil }
            }
            let back = try #require(StrokeCodec.stroke(id: "s", data: resized))
            #expect(back.renderBounds.width > width * 1.6, "copy kept: \(keepCopy)")
        }
    }

    @Test func aMoveStillUsesTheCopyTranslated() throws {
        let (stroke, data) = drawn()
        let moved = with(data) { o in
            o["pts"] = mapPts(data) { x, y in (x + 40, y + 60) }
        }
        let back = try #require(StrokeCodec.stroke(id: "s", data: moved))
        #expect(StrokeCodec.key(back) == StrokeCodec.key(stroke))
        #expect(abs(back.renderBounds.minX - stroke.renderBounds.minX - 40) < 1)
        #expect(abs(back.renderBounds.minY - stroke.renderBounds.minY - 60) < 1)
    }
}
