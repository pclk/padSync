import Foundation
import GRDB
import PencilKit
import Testing
import UIKit
@testable import padSync

private final class BundleToken {}

/// FT-005: each native Pencil outcome fixture (tests/fixtures/pencil/native/*.native-outcome.json,
/// bundled as "native") replayed through the real editor — SectionView's canvas delegate, the
/// eraser's provisional saves and their reconcile, the Pencil's squeeze action — and checked against
/// its expected outcome, including after a cold reopen of the editor on the same store. Native
/// PencilKit only: web pointer recordings are checked by tests/pencil-outcomes.test.ts.
/// Fixtures captured on a device (PencilOutcomeRecorder) carry no replayable steps; they are
/// checked for shape and consistency.
@MainActor
@Suite(.serialized)
struct PencilOutcomeReplayTests {
    nonisolated static let files: [String] = {
        guard let dir = Bundle(for: BundleToken.self).url(forResource: "native", withExtension: nil),
              let names = try? FileManager.default.contentsOfDirectory(atPath: dir.path) else { return [] }
        return names.filter { $0.hasSuffix(".native-outcome.json") }.sorted()
    }()

    private func load(_ name: String) throws -> [String: Any] {
        let url = try #require(Bundle(for: BundleToken.self).url(forResource: "native", withExtension: nil)).appendingPathComponent(name)
        return try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    }

    private func host(_ db: AppDatabase) throws -> (NotebookViewController, UIWindow) {
        let context = EditorContext(notebookId: "n", database: db, sync: SyncEngine(db: db))
        let vc = NotebookViewController(context: context)
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 1376, height: 1032))
        window.rootViewController = vc
        window.isHidden = false
        vc.view.layoutIfNeeded()
        return (vc, window)
    }

    private func sectionView(_ vc: NotebookViewController) async throws -> SectionView {
        for _ in 0..<150 where vc.views["s0"]?.strokesLoaded != true { try await Task.sleep(for: .milliseconds(20)) }
        return try #require(vc.views["s0"])
    }

    private func stroke(_ points: [[Double]], width: Double) -> PKStroke {
        let pts = points.enumerated().map { i, p in
            PKStrokePoint(location: CGPoint(x: p[0], y: p[1]), timeOffset: Double(i) * 0.01, size: CGSize(width: width, height: width),
                          opacity: 1, force: 1, azimuth: 0, altitude: .pi / 2)
        }
        return PKStroke(ink: PKInk(.pen, color: .black), path: PKStrokePath(controlPoints: pts, creationDate: Date(timeIntervalSinceReferenceDate: 1000)))
    }

    private func rows(_ db: AppDatabase) throws -> [Entity] {
        try db.writer.read { try Entity.filter(sql: "kind = 'stroke'").fetchAll($0) }
    }

    @Test func thereAreFixturesForEveryNativeGesture() throws {
        let kinds = Set(try Self.files.map { try load($0)["gestureKind"] as? String ?? "" })
        for k in ["writing", "eraser-near-miss", "eraser-hit", "cancelled", "squeeze"] { #expect(kinds.contains(k), "\(k)") }
    }

    @Test(arguments: PencilOutcomeReplayTests.files)
    func replaysToItsExpectedOutcome(_ name: String) async throws {
        let f = try load(name)
        #expect(f["format"] as? String == "padsync.native-pencil-outcome", "\(name)")
        #expect(f["inputPath"] as? String == "native-pencilkit", "\(name): native outcomes only")
        let expected = try #require(f["expected"] as? [String: Any])
        guard let steps = f["steps"] as? [[String: Any]] else {
            // A device capture: what the hardware did, checked for shape.
            #expect(f["source"] as? String == "device", "\(name): a fixture without steps must be a device capture")
            #expect(expected["live"] is [String] && expected["deleted"] is [String], "\(name)")
            return
        }

        SectionView.eraseReconcileDelay = .milliseconds(25)
        defer { SectionView.eraseReconcileDelay = .milliseconds(80) }
        let db = try AppDatabase.inMemory()
        let section = Entity(id: "s0", kind: .section, notebookId: "n", parentId: "",
                             data: .object(["order": .double(0), "template": .string("lines"), "minHeight": .double(1032)]),
                             hlc: "", deleted: false, dirty: false)
        _ = try db.save([section])
        let (vc, window) = try host(db)
        let sv = try await sectionView(vc)

        // Labels ↔ stored ids.
        var ids: [String: String] = [:]
        var keys: [String: StrokeCodec.Key] = [:]
        let initial = f["initialStrokes"] as? [[String: Any]] ?? []
        if !initial.isEmpty {
            sv.canvas.drawing = PKDrawing(strokes: initial.map { stroke($0["points"] as! [[Double]], width: $0["width"] as? Double ?? 3) })
            sv.canvasViewDrawingDidChange(sv.canvas)
            for (label, (id, st)) in zip(initial.map { $0["label"] as! String }, zip(sv.strokeIds(sv.canvas.drawing), sv.canvas.drawing.strokes)) {
                ids[label] = id
                keys[label] = StrokeCodec.key(st)
            }
        }
        let label = { (id: String) in ids.first { $0.value == id }?.key ?? id }

        var drawingDidChange = false
        var provisional = Set<String>()
        for step in steps {
            switch step["op"] as? String {
            case "tool":
                vc.context.tool.kind = ToolKind(rawValue: step["kind"] as! String)!
            case "eraserBegan":
                sv.canvasViewDidBeginUsingTool(sv.canvas)
            case "eraserMoved":
                sv.eraserMoved((step["points"] as! [[Double]]).map { CGPoint(x: $0[0], y: $0[1]) })
                for r in try rows(db) where r.deleted { provisional.insert(label(r.id)) }
            case "pencilKitErased":
                // By key: a stroke erased provisionally has no stored id on the canvas until reconciled.
                let gone = Set((step["labels"] as! [String]).compactMap { keys[$0] })
                let keep = sv.canvas.drawing.strokes.filter { !gone.contains(StrokeCodec.key($0)) }
                sv.canvas.drawing = PKDrawing(strokes: keep)
                sv.canvasViewDrawingDidChange(sv.canvas)
                drawingDidChange = true
            case "eraserLifted", "cancelled":
                // The Pencil lifted, or the system cancelled the touch: both end the eraser here.
                sv.eraserMoved(nil)
                sv.canvasViewDidEndUsingTool(sv.canvas)
                try await Task.sleep(for: .milliseconds(60))
                if SectionView.eraseReconcileDelay > .milliseconds(25) {
                    try await Task.sleep(for: .milliseconds(60))
                }
            case "draw":
                let before = Set(sv.strokeIds(sv.canvas.drawing).compactMap { $0 })
                sv.canvas.drawing = PKDrawing(strokes: sv.canvas.drawing.strokes + [stroke(step["points"] as! [[Double]], width: step["width"] as? Double ?? 3)])
                sv.canvasViewDrawingDidChange(sv.canvas)
                drawingDidChange = true
                if let id = sv.strokeIds(sv.canvas.drawing).compactMap({ $0 }).first(where: { !before.contains($0) }) { ids[step["label"] as! String] = id }
            case "squeeze":
                let action: UIPencilPreferredAction = step["action"] as? String == "switchPrevious" ? .switchPrevious : .switchEraser
                vc.pencilAction(action, at: nil)
            case "expectTool":
                #expect(vc.context.tool.kind.rawValue == step["kind"] as? String, "\(name): tool after \(step)")
            default:
                Issue.record("\(name): unknown step \(step)")
            }
        }

        let after = try rows(db)
        let live = after.filter { !$0.deleted }.map { label($0.id) }.sorted()
        let deleted = after.filter(\.deleted).map { label($0.id) }.sorted()
        #expect(drawingDidChange == (expected["drawingDidChange"] as? Bool), "\(name): drawingDidChange")
        #expect(provisional.sorted() == ((expected["provisionallyErased"] as? [String]) ?? []).sorted(), "\(name): provisionally erased")
        #expect(live == ((expected["live"] as? [String]) ?? []).sorted(), "\(name): live")
        #expect(deleted == ((expected["deleted"] as? [String]) ?? []).sorted(), "\(name): deleted")
        if let tool = expected["toolAfter"] as? String { #expect(vc.context.tool.kind.rawValue == tool, "\(name): tool after") }
        #expect(sv.canvas.drawing.strokes.count == live.count, "\(name): the canvas shows what the store keeps")
        vc.stop()
        window.isHidden = true

        // Cold reopen: a new editor on the same store.
        let (again, window2) = try host(db)
        defer { again.stop(); window2.isHidden = true }
        let sv2 = try await sectionView(again)
        let reopened = sv2.strokeIds(sv2.canvas.drawing).compactMap { $0 }.map(label).sorted()
        #expect(reopened == ((expected["liveAfterReopen"] as? [String]) ?? []).sorted(), "\(name): live after reopen")
    }
}
