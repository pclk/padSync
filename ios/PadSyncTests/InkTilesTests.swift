import Foundation
import GRDB
import PencilKit
import Testing
import UIKit
@testable import padSync

/// A page's ink is all there when it opens: PencilKit loses 512 pt tiles of a canvas that changes
/// while it builds them (InkTiles), which left blank squares in the handwriting. PencilKit never
/// loses one in this test host, so the race itself is checked in the native harness
/// (`ink-repro.mjs native blank-tiles --scenario open`); here, the order and the repair.
@MainActor
@Suite(.serialized)
struct InkTilesTests {
    private func stroke(_ points: [CGPoint]) -> PKStroke {
        let pts = points.enumerated().map { i, p in
            PKStrokePoint(location: p, timeOffset: Double(i) * 0.008, size: CGSize(width: 2.6, height: 2.6), opacity: 1, force: 1, azimuth: 0, altitude: .pi / 2)
        }
        return PKStroke(ink: PKInk(.pen, color: .black), path: PKStrokePath(controlPoints: pts, creationDate: Date(timeIntervalSinceReferenceDate: 1000)))
    }

    /// Rows of handwriting down the first two rows of tiles, right across the page.
    private func words() -> [PKStroke] {
        (0..<120).map { i in
            let x = 80 + CGFloat(i % 10) * 125, y = 80 + CGFloat(i / 10) * 75
            return stroke((0..<60).map { CGPoint(x: x + CGFloat($0) * 1.7, y: y + sin(CGFloat($0) / 2.2) * 13) })
        }
    }

    private func section(_ id: String) -> Entity {
        Entity(id: id, kind: .section, notebookId: "n", parentId: "",
               data: .object(["order": .double(0), "template": .string("lines"), "minHeight": .double(1032)]), hlc: "", deleted: false, dirty: false)
    }

    private func database(pages: Int) throws -> AppDatabase {
        let db = try AppDatabase.inMemory()
        let ink = words().map { StrokeCodec.data(for: $0, device: "mac", layerId: nil) }
        for p in 0..<pages {
            _ = try db.save([section("s\(p)")] + ink.enumerated().map { i, data in
                Entity(id: "s\(p)-\(i)", kind: .stroke, notebookId: "n", parentId: "s\(p)", data: data, hlc: "", deleted: false, dirty: false)
            })
        }
        return db
    }

    /// Pages in a window, shown as the notebook shows them: the canvas is asked for at once, and the
    /// ink comes from the store in its own time.
    private func open(_ db: AppDatabase, pages: Int, in window: UIWindow) -> [SectionView] {
        let context = EditorContext(notebookId: "n", database: db, sync: SyncEngine(db: db))
        return (0..<pages).map { p in
            let v = SectionView(section: section("s\(p)"), index: p, context: context)
            window.rootViewController!.view.addSubview(v)
            v.showCanvas(top: 0, bottom: 1032, pixelsPerUnit: 2)
            return v
        }
    }

    private func window() throws -> UIWindow {
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let w = UIWindow(windowScene: scene)
        w.rootViewController = UIViewController()
        w.windowLevel = .alert
        w.isHidden = false
        w.layoutIfNeeded()
        return w
    }

    private func lost(_ v: SectionView) -> [CGRect] { InkTiles.lost(InkTiles.empty(in: v.canvas), drawing: v.canvas.drawing) }

    private func until(_ seconds: Double = 5, _ done: () -> Bool) async throws {
        let end = Date.now.addingTimeInterval(seconds)
        while !done(), Date.now < end { try await Task.sleep(for: .milliseconds(20)) }
    }

    /// The order that keeps every tile: the canvas gets its size once its ink is on it.
    @Test func theCanvasIsPlacedWithItsInkAlreadyOnIt() async throws {
        let w = try window()
        defer { w.isHidden = true }
        let v = open(try database(pages: 1), pages: 1, in: w)[0]
        defer { v.teardown() }
        #expect(v.canvas.frame.height == 0)
        try await until { v.canvas.frame.height > 0 }
        #expect(v.canvas.frame.height >= 1032)
        #expect(v.canvas.drawing.strokes.count == 120)
    }

    /// Whatever loses a tile later (ink from another device, a zoom), it is drawn again.
    @Test func aLostTileIsDrawnAgain() async throws {
        let w = try window()
        defer { w.isHidden = true }
        let v = open(try database(pages: 1), pages: 1, in: w)[0]
        defer { v.teardown() }
        try await until(10) { v.strokesLoaded && InkTiles.layers(in: v.canvas).contains { $0.contents != nil } }
        let tile = try #require(InkTiles.layers(in: v.canvas).first { $0.contents != nil })
        tile.contents = nil
        #expect(!lost(v).isEmpty)
        let ink = v.canvas.drawing.strokes.count
        try await until(10) { lost(v).isEmpty }
        #expect(lost(v).isEmpty)
        #expect(v.canvas.drawing.strokes.count == ink)
        #expect(!v.unsavedInk)
    }

    /// Highlighter, alone or with pen over it, draws no tile that looks lost: a page is never drawn
    /// again for nothing.
    @Test func aHighlightedPageIsLeftAlone() async throws {
        let db = try AppDatabase.inMemory()
        _ = try db.save([section("s0"), section("s1")])
        for (i, s) in words().enumerated() {
            guard case .object(var data) = StrokeCodec.data(for: s, device: "mac", layerId: nil) else { continue }
            data["pk"] = nil
            data["tool"] = .string("highlighter")
            data["color"] = .string("#facc15")
            data["size"] = .double(22)
            // The first page is only highlighter; the second has pen in between.
            for (page, tool) in [("s0", "highlighter"), ("s1", i % 2 == 0 ? "highlighter" : "pen")] {
                data["tool"] = .string(tool)
                _ = try db.save([Entity(id: "\(page)-\(i)", kind: .stroke, notebookId: "n", parentId: page, data: .object(data), hlc: "", deleted: false, dirty: false)])
            }
        }
        let w = try window()
        defer { w.isHidden = true }
        let pages = open(db, pages: 2, in: w)
        try await until(10) {
            pages.allSatisfy {
                $0.strokesLoaded && $0.tileWatchDone && $0.canvas.frame.height > 0
                    && InkTiles.layers(in: $0.canvas).contains { $0.contents != nil }
            }
        }
        for v in pages {
            #expect(v.canvas.drawing.strokes.count == 120)
            #expect(lost(v).isEmpty)
            #expect(v.mended == 0)
            v.teardown()
        }
    }

    /// Room inside a big loop is empty because nothing is written there, not because it was lost.
    @Test func anEmptyTileInsideALoopIsntLost() {
        let loop = stroke((0...200).map { i in
            let a = CGFloat(i) / 200 * 2 * .pi
            return CGPoint(x: 768 + 700 * cos(a), y: 768 + 700 * sin(a))
        })
        let middle = CGRect(x: 512, y: 512, width: 512, height: 512), edge = CGRect(x: 1024, y: 512, width: 512, height: 512)
        #expect(InkTiles.lost([middle, edge], drawing: PKDrawing(strokes: [loop])) == [edge])
        #expect(InkTiles.lost([], drawing: PKDrawing(strokes: [loop])).isEmpty)
        #expect(InkTiles.lost([edge], drawing: PKDrawing()).isEmpty)
    }

    /// A page without ink, and one whose ink can't be read, still get a canvas to write on.
    @Test func aPageWithNothingToLoadCanBeWrittenOn() async throws {
        let w = try window()
        defer { w.isHidden = true }
        let empty = try AppDatabase.inMemory()
        _ = try empty.save([section("s0")])
        let broken = try AppDatabase.inMemory()
        try await broken.writer.write { try $0.execute(sql: "ALTER TABLE entity RENAME TO gone") }
        for db in [empty, broken] {
            let v = open(db, pages: 1, in: w)[0]
            try await until { v.canvas.frame.height > 0 }
            #expect(v.canvas.frame.height >= 1032)
            v.teardown()
        }
    }
}
