import Foundation
import GRDB
import PencilKit
import Testing
import UIKit
@testable import padSync

/// PS-050: lasso steps write and undo stroke rows by id, so undo works with a section scrolled
/// away and never touches ink another device added meanwhile.
@MainActor
struct LassoUndoTests {
    private func section(_ id: String, order: Double) -> Entity {
        Entity(id: id, kind: .section, notebookId: "n", parentId: "",
               data: .object(["order": .double(order), "template": .string("lines"), "minHeight": .double(600)]),
               hlc: "", deleted: false, dirty: false)
    }

    private func line(x: CGFloat, y: CGFloat, created: TimeInterval) -> PKStroke {
        let pts = (0..<8).map { i in
            PKStrokePoint(location: CGPoint(x: x + CGFloat(i) * 15, y: y), timeOffset: Double(i) * 0.01,
                          size: CGSize(width: 3, height: 3), opacity: 1, force: 1, azimuth: 0, altitude: .pi / 2)
        }
        return PKStroke(ink: PKInk(.pen, color: .black), path: PKStrokePath(controlPoints: pts, creationDate: Date(timeIntervalSinceReferenceDate: created)))
    }

    private func remote(_ id: String, in sectionId: String, hlc: String) -> Entity {
        var data = StrokeCodec.data(for: line(x: 400, y: 100, created: 9000), device: "mac")
        if case .object(var o) = data { o["pk"] = nil; o["pkAt"] = nil; data = .object(o) }
        return Entity(id: id, kind: .stroke, notebookId: "n", parentId: sectionId, data: data, hlc: hlc, deleted: false, dirty: false)
    }

    private func row(_ db: AppDatabase, _ id: String) throws -> Entity? {
        try db.writer.read { try Entity.fetchOne($0, key: id) }
    }

    private func host() async throws -> (AppDatabase, NotebookViewController, UIWindow) {
        let db = try AppDatabase.inMemory()
        _ = try db.save([section("A", order: 1), section("B", order: 2)])
        let vc = NotebookViewController(context: EditorContext(notebookId: "n", database: db, sync: SyncEngine(db: db)))
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 1376, height: 1032))
        window.rootViewController = vc
        window.isHidden = false
        window.makeKeyAndVisible()
        vc.view.layoutIfNeeded()
        for _ in 0..<150 where vc.views["A"]?.strokesLoaded != true || vc.views["B"]?.strokesLoaded != true { try await Task.sleep(for: .milliseconds(20)) }
        return (db, vc, window)
    }

    @Test func undoingACrossSectionMoveWithTheSourceOffScreenKeepsOtherInk() async throws {
        let (db, vc, window) = try await host()
        defer { vc.stop(); window.isHidden = true }
        let a = try #require(vc.views["A"]), b = try #require(vc.views["B"])
        let s1 = line(x: 100, y: 100, created: 1000)
        a.canvas.drawing = PKDrawing(strokes: [s1])
        a.canvasViewDrawingDidChange(a.canvas)
        let id = try #require(a.strokeIds(a.canvas.drawing).first ?? nil)
        let original = try #require(try row(db, id))

        // Move s1 into B: the same row, now in B.
        vc.moveStrokes([StrokeCodec.key(s1)], from: a, start: a.canvas.drawing, to: b, shift: CGAffineTransform(translationX: 30, y: 40))
        #expect(try row(db, id)?.parentId == "B")
        #expect(try row(db, id)?.deleted == false)
        #expect(b.canvas.drawing.strokes.count == 1)

        // Another device adds ink to both, and A scrolls away.
        _ = try db.applySync(sent: .init(since: 0, entities: [], events: []),
                             changes: [remote("s2", in: "B", hlc: "1900000000000-0000-mac"), remote("s3", in: "A", hlc: "1900000000001-0000-mac")], cursor: 9)
        vc.unmount("A")
        #expect(vc.views["A"] == nil)

        vc.undoTap()
        let back = try #require(try row(db, id))
        #expect(back.parentId == "A")
        #expect(back.data == original.data)
        #expect(try row(db, "s2")?.deleted == false)
        #expect(try row(db, "s3")?.deleted == false)

        vc.redoTap()
        #expect(try row(db, id)?.parentId == "B")
        #expect(try row(db, "s2")?.deleted == false)
        #expect(try row(db, "s3")?.deleted == false)
    }

    @Test func pasteDeleteAndRecolourUndoOnlyTheirOwnStrokes() async throws {
        let (db, vc, window) = try await host()
        defer { vc.stop(); window.isHidden = true }
        let a = try #require(vc.views["A"])
        let s1 = line(x: 100, y: 100, created: 1000)
        a.canvas.drawing = PKDrawing(strokes: [s1])
        a.canvasViewDrawingDidChange(a.canvas)
        let id = try #require(a.strokeIds(a.canvas.drawing).first ?? nil)
        func live() throws -> Set<String> { Set(try db.writer.read { try Entity.filter(sql: "kind = 'stroke' AND deleted = 0").fetchAll($0) }.map(\.id)) }

        // A paste (a new stroke) while the Mac adds one: undo removes only the pasted one.
        let copy = line(x: 100, y: 300, created: 2000)
        let (before, after) = a.strokeChanges(from: a.canvas.drawing, to: PKDrawing(strokes: [s1, copy]))
        let saved = try #require(vc.commitStrokes(after.map(\.0), undoTo: before, name: "Paste"))
        let pasted = saved[0].id
        _ = try db.applySync(sent: .init(since: 0, entities: [], events: []), changes: [remote("mac1", in: "A", hlc: "1900000000000-0000-mac")], cursor: 3)
        vc.undoTap()
        #expect(try live() == [id, "mac1"])
        vc.redoTap()
        #expect(try live() == [id, "mac1", pasted])

        // A recolour, then the Mac recolours it again: undo leaves the Mac's newer edit.
        var red = s1
        red.ink = PKInk(.pen, color: .red)
        let recolour = a.strokeChanges(from: PKDrawing(strokes: [s1]), to: PKDrawing(strokes: [red]))
        #expect(recolour.after.map(\.0.id) == [id])
        _ = try #require(vc.commitStrokes(recolour.after.map(\.0), undoTo: recolour.before, name: "Colour"))
        var macEdit = try #require(try row(db, id))
        macEdit.data = .object(["tool": .string("pen"), "color": .string("#00ff00"), "size": .double(3), "pts": .array([1, 2, 0.5, 1, 0, 0].map(JSONValue.double))])
        macEdit.hlc = "1999999999999-0000-mac"
        _ = try db.applySync(sent: .init(since: 0, entities: [], events: []), changes: [macEdit], cursor: 4)
        vc.undoTap()
        #expect(try row(db, id)?.data["color"]?.string == "#00ff00")
    }

    /// Copy's picture for other apps: the rectangle drawn, a free loop with all it took, or just
    /// the selection, never past the page.
    @Test func copyTakesAPictureOfWhatWasSelected() {
        let page = CGRect(x: 0, y: 0, width: 800, height: 600)
        let box = CGRect(x: 100, y: 100, width: 200, height: 50)
        var sel = InkSelection(sectionId: "A", keys: [], box: box)
        #expect(sel.pictureArea(on: page) == box)
        sel.bounds = CGRect(x: 80, y: 90, width: 100, height: 100)
        #expect(sel.pictureArea(on: page) == CGRect(x: 80, y: 90, width: 220, height: 100))
        sel.area = CGRect(x: 700, y: 500, width: 200, height: 200)
        #expect(sel.pictureArea(on: page) == CGRect(x: 700, y: 500, width: 100, height: 100))
        sel.area = CGRect(x: 900, y: 700, width: 50, height: 50)
        #expect(sel.pictureArea(on: page) == nil)
    }

    /// A snapshot of part of a page is that part at its own size, with the ink where it was drawn.
    @Test func aSnapshotOfAnAreaHoldsTheInkThere() async throws {
        let (_, vc, window) = try await host()
        defer { vc.stop(); window.isHidden = true }
        let a = try #require(vc.views["A"])
        a.canvas.drawing = PKDrawing(strokes: [line(x: 300, y: 250, created: 1000)])
        let inked = try #require(a.snapshot(scale: 2, area: CGRect(x: 290, y: 240, width: 130, height: 20)).cgImage)
        #expect(inked.width == 260 && inked.height == 40)
        let empty = try #require(a.snapshot(scale: 2, area: CGRect(x: 290, y: 440, width: 130, height: 20)).cgImage)
        #expect(darkest(inked) < 80 && darkest(empty) > 120)
    }

    /// The darkest pixel's brightness, 0–255.
    private func darkest(_ image: CGImage) -> UInt8 {
        var px = [UInt8](repeating: 255, count: image.width * image.height)
        px.withUnsafeMutableBytes { buf in
            let ctx = CGContext(data: buf.baseAddress, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: image.width,
                                space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue)
            ctx?.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        }
        return px.min() ?? 255
    }
}
