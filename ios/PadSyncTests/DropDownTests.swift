import Foundation
import GRDB
import PencilKit
import Testing
import UIKit
@testable import padSync

/// A page's drop-downs open in the page: writing below moves with the text, writing on what opened stays
/// with it, and the store never changes for either.
@MainActor
struct DropDownTests {
    private static let action = { (y: Double, h: Double, data: [String: JSONValue]) in ArtifactGeometry.Action(kind: "fold", x: 64, y: y, w: 629, h: h, data: .object(data)) }

    /// Two lines, at 200 (what it holds is 400 tall) and at 500 (300 tall), and a page of words.
    private func pages() -> (closed: ArtifactGeometry, sheet: ArtifactGeometry) {
        let keys = PageOpening.keys(["Slide", "Answer"])
        let one: [String: JSONValue] = ["text": .string("Slide")], two: [String: JSONValue] = ["text": .string("Answer")]
        let closed = ArtifactGeometry(producer: "t", width: 1376, contentHeight: 900, snapshotHeight: 900, actions: [Self.action(200, 30, one), Self.action(500, 30, two)],
                                      text: [.init(x: 80, y: 204, w: 60, h: 20, t: "Slide"), .init(x: 80, y: 504, w: 70, h: 20, t: "Answer")])
        let sheet = ArtifactGeometry(producer: "t", width: 1376, contentHeight: 1600, snapshotHeight: 1600, actions: [
            Self.action(200, 30, one.merging(["fold": SheetFold(key: keys[0], y: 230, h: 400).json]) { _, b in b }),
            Self.action(900, 30, two.merging(["fold": SheetFold(key: keys[1], y: 930, h: 300).json]) { _, b in b }),
        ], text: [.init(x: 80, y: 204, w: 60, h: 20, t: "Slide"), .init(x: 80, y: 904, w: 70, h: 20, t: "Answer")])
        return (closed, sheet)
    }

    private func pdf(_ height: Double) -> Data {
        UIGraphicsPDFRenderer(bounds: CGRect(x: 0, y: 0, width: 1376, height: height)).pdfData { ctx in
            ctx.beginPage()
            UIColor.red.setFill()
            ctx.fill(CGRect(x: 64, y: 0, width: 200, height: height))
        }
    }

    private func line(x: CGFloat, y: CGFloat, created: TimeInterval) -> PKStroke {
        let pts = (0..<8).map { i in
            PKStrokePoint(location: CGPoint(x: x + CGFloat(i) * 15, y: y), timeOffset: Double(i) * 0.01, size: CGSize(width: 3, height: 3), opacity: 1, force: 1, azimuth: 0, altitude: .pi / 2)
        }
        return PKStroke(ink: PKInk(.pen, color: .black), path: PKStrokePath(controlPoints: pts, creationDate: Date(timeIntervalSinceReferenceDate: created)))
    }

    private func draw(_ stroke: PKStroke, on v: SectionView) -> String? {
        v.canvas.drawing = PKDrawing(strokes: v.canvas.drawing.strokes + [stroke])
        v.canvasViewDrawingDidChange(v.canvas)
        return v.strokeIds(v.canvas.drawing).last ?? nil
    }

    private func y(_ row: Entity?) -> Double? { row?.data["pts"]?.array?[1].double }

    private func toggled(_ v: SectionView, _ n: Int, open: Bool) async throws {
        #expect(v.toggle(n))
        for _ in 0..<150 where v.lines.first(where: { $0.n == n })?.open != open { try await Task.sleep(for: .milliseconds(20)) }
        #expect(v.lines.first { $0.n == n }?.open == open)
    }

    @Test func aLineOpensInThePageAndInkStaysWithItsWords() async throws {
        let id = "drop-\(UUID().uuidString.prefix(6))"
        let section = Entity(id: id, kind: .section, notebookId: "n", parentId: "", data: .object(["order": .double(1), "title": .string(id), "html": .object(["body": .string("<p>\(id)</p>"), "width": .double(0.55)])]), hlc: "", deleted: false, dirty: false)
        let rev = LayoutRevision.revision(section.data, index: 0), (closed, sheet) = pages()
        try LayoutArtifacts.store(rev, pdf: pdf(900), geometry: closed)
        try LayoutArtifacts.store(FoldSheet.revision(of: rev), pdf: pdf(1600), geometry: sheet)
        defer { for r in [rev, FoldSheet.revision(of: rev)] { LayoutArtifacts.removeAll(r) } }
        let db = try AppDatabase.inMemory()
        _ = try db.save([section])
        let vc = NotebookViewController(context: EditorContext(notebookId: "n", database: db, sync: SyncEngine(db: db)))
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 1376, height: 1032))
        window.rootViewController = vc
        window.isHidden = false
        window.makeKeyAndVisible()
        vc.view.layoutIfNeeded()
        defer { vc.stop(); window.isHidden = true }
        for _ in 0..<150 where vc.views[id]?.strokesLoaded != true { try await Task.sleep(for: .milliseconds(20)) }
        let v = try #require(vc.views[id])
        let row = { (id: String) in try db.writer.read { try Entity.fetchOne($0, key: id) } }
        #expect(v.lines.map(\.title) == ["Slide", "Answer"])
        #expect(v.lines.allSatisfy { !$0.open })
        #expect(v.action(at: CGPoint(x: 300, y: 215))?.kind == "fold")
        let height = v.height

        let above = try #require(draw(line(x: 800, y: 100, created: 1000), on: v)), below = try #require(draw(line(x: 800, y: 400, created: 2000), on: v))
        try await toggled(v, 0, open: true)
        #expect(v.height == height + 400)
        #expect(v.artifact?.geometry.contentHeight == 1300)
        #expect(v.canvas.drawing.strokes.map { $0.renderBounds.midY.rounded() } == [100, 800])
        #expect(y(try row(below)) == 400)

        // Written beside what it opened: kept with the line. Written below: where the closed page has it.
        let on = try #require(draw(line(x: 800, y: 330, created: 3000), on: v)), under = try #require(draw(line(x: 800, y: 1000, created: 4000), on: v))
        let fold = FoldRow.id(section: id, key: PageOpening.keys(["Slide", "Answer"])[0])
        #expect(try row(on)?.parentId == fold)
        #expect(abs((y(try row(on)) ?? 0) - 100) < 0.02)
        #expect(try row(under)?.parentId == id)
        #expect(abs((y(try row(under)) ?? 0) - 600) < 0.02)

        // Moved with the lasso from under it onto it, and undone after it closed.
        let start = v.canvas.drawing, moving = try #require(zip(v.strokeIds(start), start.strokes).first { $0.0 == below }?.1)
        vc.context.selection = InkSelection(sectionId: id, keys: [StrokeCodec.key(moving)], box: moving.renderBounds)
        vc.context.onSelectionDrag(v, .zero, .began)
        vc.context.onSelectionDrag(v, CGPoint(x: 0, y: -400), .ended)
        #expect(try row(below)?.parentId == fold)
        #expect(abs((y(try row(below)) ?? 0) - 170) < 0.02)

        try await toggled(v, 0, open: false)
        #expect(v.height == height)
        #expect(Set(v.strokeIds(v.canvas.drawing).compactMap { $0 }) == [above, under])
        #expect(v.hiding == [0])
        vc.undoTap()
        #expect(try row(below)?.parentId == id)
        #expect(y(try row(below)) == 400)
        for _ in 0..<100 where v.canvas.drawing.strokes.count != 3 { try await Task.sleep(for: .milliseconds(20)) }
        #expect(v.canvas.drawing.strokes.count == 3)

        // Opened on another device, with the next line too.
        let both = PageOpening.keys(["Slide", "Answer"]).enumerated().map { i, key in
            Entity(id: FoldRow.id(section: id, key: key), kind: .fold, notebookId: "n", parentId: id, data: FoldRow(id: "", key: key, open: true, at: i == 0 ? 230 : 530).data, hlc: "2900000000000-000\(i)-mac", deleted: false, dirty: false)
        }
        _ = try db.applySync(sent: .init(since: 0, entities: [], events: []), changes: both, cursor: 9)
        for _ in 0..<150 where v.lines.filter(\.open).count != 2 { try await Task.sleep(for: .milliseconds(20)) }
        #expect(v.height == height + 700)
        let shown = Dictionary(uniqueKeysWithValues: zip(v.strokeIds(v.canvas.drawing).map { $0 ?? "" }, v.canvas.drawing.strokes.map { $0.renderBounds.midY.rounded() }))
        #expect(shown == [above: 100, on: 330, below: 800, under: 1300])
    }
}
