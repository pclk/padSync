import Foundation
import GRDB
import PencilKit
import Testing
import UIKit
@testable import padSync

/// Handwriting layers on the iPad (FT-037), as tests/ink-layers*.test.ts on the Mac: the canvas
/// holds only the active layer's ink, so PencilKit's eraser can't touch a hidden attempt or one
/// overlaid faintly; new ink is tagged with the active layer; the view is this iPad's and writes no
/// ink; deleting a layer erases only its strokes.
@MainActor
struct InkLayerTests {
    private func line(y: CGFloat) -> PKStroke {
        let pts = (0..<10).map { i in
            PKStrokePoint(location: CGPoint(x: 200 + CGFloat(i) * 20, y: y), timeOffset: Double(i) * 0.01,
                          size: CGSize(width: 3, height: 3), opacity: 1, force: 1, azimuth: 0, altitude: .pi / 2)
        }
        return PKStroke(ink: PKInk(.pen, color: .black), path: PKStrokePath(controlPoints: pts, creationDate: Date(timeIntervalSinceReferenceDate: 1000)))
    }

    private func row(_ id: String, layer: String?, y: CGFloat) -> Entity {
        Entity(id: id, kind: .stroke, notebookId: "n", parentId: "s0",
               data: StrokeCodec.data(for: line(y: y), device: "mac", layerId: layer), hlc: "", deleted: false, dirty: false)
    }

    /// A notebook with Attempt 1 (untagged) and Attempt 2 ink over the same spot, open in the editor.
    private func host() throws -> (AppDatabase, NotebookViewController, UIWindow) {
        let db = try AppDatabase.inMemory()
        let notebook = Entity(id: "n", kind: .notebook, notebookId: "n", parentId: "",
                              data: .object(["title": .string("Exam"), "createdAt": .int(0),
                                             "layers": .array([.object(["id": .string("a2"), "name": .string("Attempt 2"), "kind": .string("attempt"), "createdAt": .int(1)])])]),
                              hlc: "", deleted: false, dirty: false)
        let section = Entity(id: "s0", kind: .section, notebookId: "n", parentId: "",
                             data: .object(["order": .double(0), "template": .string("lines"), "minHeight": .double(1032)]),
                             hlc: "", deleted: false, dirty: false)
        _ = try db.save([notebook, section, row("first", layer: nil, y: 300), row("second", layer: "a2", y: 300)])
        let context = EditorContext(notebookId: "n", database: db, sync: SyncEngine(db: db))
        let vc = NotebookViewController(context: context)
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 1376, height: 1032))
        window.rootViewController = vc
        window.isHidden = false
        vc.view.layoutIfNeeded()
        return (db, vc, window)
    }

    private func loaded(_ vc: NotebookViewController, strokes n: Int) async throws -> SectionView {
        for _ in 0..<150 where vc.views["s0"]?.strokesLoaded != true || vc.views["s0"]?.canvas.drawing.strokes.count != n { try await Task.sleep(for: .milliseconds(20)) }
        return try #require(vc.views["s0"])
    }

    private func stored(_ db: AppDatabase) throws -> [String: Entity] {
        Dictionary(uniqueKeysWithValues: try db.writer.read { try Entity.filter(sql: "kind = 'stroke'").fetchAll($0) }.map { ($0.id, $0) })
    }

    @Test func tagsInkAndReadsLayers() {
        #expect(StrokeCodec.data(for: line(y: 10), device: "d", layerId: "a2")["layerId"]?.string == "a2")
        #expect(StrokeCodec.data(for: line(y: 10), device: "d", layerId: InkLayers.defaultLayer)["layerId"] == nil)
        #expect(InkLayers.layer(of: .object([:])) == InkLayers.defaultLayer)
        let layers = InkLayers.layers(notebook: .object(["layers": .array([.object(["id": .string("c1"), "name": .string("Corrections")])])]))
        #expect(layers.map(\.id) == ["default", "c1"])
        let v = InkLayers.normalize(.object(["activeLayerId": .string("c1"), "hiddenLayerIds": .array([.string("c1"), .string("default"), .string("gone")])]), layers: layers)
        #expect(v.activeLayerId == "c1")
        #expect(v.hiddenLayerIds == ["default"])
        #expect(InkLayers.role("default", in: v) == .hidden)
    }

    @Test func theCanvasHoldsOnlyTheActiveLayersInkAndErasesOnlyIt() async throws {
        let (db, vc, window) = try host()
        defer { vc.stop(); window.isHidden = true }
        // Default view: writing on Attempt 1, Attempt 2 shown under it.
        var sv = try await loaded(vc, strokes: 1)
        #expect(vc.context.layered)
        #expect(sv.visibleInk.isHidden == false)

        // Hide Attempt 1, write on Attempt 2.
        vc.setLayerView(InkLayers.View(activeLayerId: "a2", hiddenLayerIds: ["default"], overlayLayerIds: [], overlayOpacity: 0.3))
        for _ in 0..<100 where sv.visibleInk.isHidden == false { try await Task.sleep(for: .milliseconds(20)) }
        sv = try await loaded(vc, strokes: 1)
        #expect(sv.visibleInk.isHidden && sv.faintInk.isHidden)
        let before = try stored(db)

        // The eraser passes over the spot where both attempts are: only Attempt 2's is erased.
        vc.context.tool.kind = .eraser
        sv.canvasViewDidBeginUsingTool(sv.canvas)
        sv.eraserMoved([CGPoint(x: 190, y: 300), CGPoint(x: 420, y: 300)])
        sv.canvas.drawing = PKDrawing(strokes: [])
        sv.canvasViewDrawingDidChange(sv.canvas)
        sv.eraserMoved(nil)
        sv.canvasViewDidEndUsingTool(sv.canvas)
        for _ in 0..<50 where try stored(db)["second"]?.deleted != true { try await Task.sleep(for: .milliseconds(20)) }
        let after = try stored(db)
        #expect(after["second"]?.deleted == true)
        #expect(after["first"] == before["first"])

        // New ink on the canvas is Attempt 2's.
        vc.context.tool.kind = .pen
        sv.canvas.drawing = PKDrawing(strokes: [line(y: 600)])
        sv.canvasViewDrawingDidChange(sv.canvas)
        let new = try stored(db).values.first { $0.id != "first" && $0.id != "second" }
        #expect(new?.data["layerId"]?.string == "a2")

        // Overlay Attempt 1 faintly: drawn under, at the view's opacity, still not on the canvas.
        vc.setLayerView(InkLayers.View(activeLayerId: "a2", hiddenLayerIds: [], overlayLayerIds: ["default"], overlayOpacity: 0.25))
        for _ in 0..<100 where sv.faintInk.isHidden { try await Task.sleep(for: .milliseconds(20)) }
        #expect(sv.faintInk.isHidden == false)
        #expect(abs(sv.faintInk.alpha - 0.25) < 0.001)
        #expect(sv.canvas.drawing.strokes.count == 1)
        // Changing the view wrote no ink.
        #expect(try stored(db)["first"] == before["first"])
        // And it's kept for the next time the notebook opens.
        let nbData = try await db.writer.read { try Entity.fetchOne($0, key: "n") }?.data
        let kept = try db.layerView(notebookId: "n", layers: InkLayers.layers(notebook: nbData))
        #expect(kept.overlayLayerIds == ["default"])
    }

    @Test func addsAndDeletesLayers() throws {
        let db = try AppDatabase.inMemory()
        let nb = Entity(id: "n", kind: .notebook, notebookId: "n", parentId: "", data: .object(["title": .string("Exam")]), hlc: "", deleted: false, dirty: false)
        try db.save([nb, row("first", layer: nil, y: 1)])
        let a2 = try db.addLayer(notebookId: "n", kind: "attempt")
        let c1 = try db.addLayer(notebookId: "n", kind: "correction")
        #expect(InkLayers.layers(notebook: try db.writer.read { try Entity.fetchOne($0, key: "n") }?.data).map(\.name) == ["Attempt 1", "Attempt 2", "Corrections"])
        try db.save([row("x", layer: a2.id, y: 2), row("y", layer: a2.id, y: 3), row("z", layer: c1.id, y: 4)])
        #expect(try db.deleteLayer(notebookId: "n", layerId: a2.id) == 2)
        let rows = try stored(db)
        #expect(rows["x"]?.deleted == true && rows["y"]?.deleted == true)
        #expect(rows["z"]?.deleted == false && rows["first"]?.deleted == false)
        #expect(try db.deleteLayer(notebookId: "n", layerId: InkLayers.defaultLayer) == 0)
        #expect(InkLayers.layers(notebook: try db.writer.read { try Entity.fetchOne($0, key: "n") }?.data).map(\.id) == ["default", c1.id])
    }
}
