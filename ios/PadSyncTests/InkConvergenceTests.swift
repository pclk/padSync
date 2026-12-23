import Foundation
import PencilKit
import Testing
import UIKit
@testable import padSync

/// PS-052: an erase saved ahead of PencilKit is undone when PencilKit keeps the stroke.
/// PS-054: a stroke edited on the Mac shows the Mac's edit, not the kept PencilKit copy.
@MainActor
@Suite(.serialized)
struct InkConvergenceTests {
    private func host() throws -> (AppDatabase, NotebookViewController, UIWindow) {
        let db = try AppDatabase.inMemory()
        let section = Entity(id: "s0", kind: .section, notebookId: "n", parentId: "",
                             data: .object(["order": .double(0), "template": .string("lines"), "minHeight": .double(1032)]),
                             hlc: "", deleted: false, dirty: false)
        _ = try db.save([section])
        let context = EditorContext(notebookId: "n", database: db, sync: SyncEngine(db: db))
        let vc = NotebookViewController(context: context)
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 1376, height: 1032))
        window.rootViewController = vc
        window.isHidden = false
        vc.view.layoutIfNeeded()
        return (db, vc, window)
    }

    private func line(y: CGFloat) -> PKStroke {
        let pts = (0..<10).map { i in
            PKStrokePoint(location: CGPoint(x: 200 + CGFloat(i) * 20, y: y), timeOffset: Double(i) * 0.01,
                          size: CGSize(width: 3, height: 3), opacity: 1, force: 1, azimuth: 0, altitude: .pi / 2)
        }
        return PKStroke(ink: PKInk(.pen, color: .black), path: PKStrokePath(controlPoints: pts, creationDate: Date(timeIntervalSinceReferenceDate: 1000)))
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
