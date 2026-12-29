import Foundation
import PencilKit
import Testing
import UIKit
@testable import padSync

/// The pictures of a page that go to the AI and the clipboard. A long lesson at 2× is over 11,000
/// pixels tall, more than PencilKit draws at once: the iPad sent the AI a solid black page.
@MainActor
struct PagePictureTests {
    /// The lesson page the AI got as a black picture: 1,376 × 5,693 at 2×.
    private static let tall = CGSize(width: 1376, height: 5693)

    private func line(x: CGFloat, y: CGFloat, dx: CGFloat = 15, dy: CGFloat = 0) -> PKStroke {
        let pts = (0..<8).map { i in
            PKStrokePoint(location: CGPoint(x: x + CGFloat(i) * dx, y: y + CGFloat(i) * dy), timeOffset: Double(i) * 0.01,
                          size: CGSize(width: 6, height: 6), opacity: 1, force: 1, azimuth: 0, altitude: .pi / 2)
        }
        return PKStroke(ink: PKInk(.pen, color: .black), path: PKStrokePath(controlPoints: pts, creationDate: Date(timeIntervalSinceReferenceDate: 1000)))
    }

    /// The brightness, 0–255, of one pixel over white.
    private func gray(_ image: CGImage, x: Int, y: Int) throws -> UInt8 {
        let pixel = try #require(image.cropping(to: CGRect(x: x, y: y, width: 1, height: 1)))
        var out: [UInt8] = [255]
        out.withUnsafeMutableBytes { buf in
            let ctx = CGContext(data: buf.baseAddress, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 1,
                                space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue)
            ctx?.setFillColor(gray: 1, alpha: 1)
            ctx?.fill(CGRect(x: 0, y: 0, width: 1, height: 1))
            ctx?.draw(pixel, in: CGRect(x: 0, y: 0, width: 1, height: 1))
        }
        return out[0]
    }

    /// Every pixel once, in pieces no larger than PencilKit draws.
    @Test(arguments: [0.25, 1, 1.4388, 2, 4])
    func thePiecesCoverThePageOnce(scale: Double) {
        let area = CGRect(origin: CGPoint(x: 12, y: 30), size: Self.tall)
        let tiles = PKDrawing.pictureTiles(area, scale: scale)
        #expect(tiles.allSatisfy { $0.width * scale <= 4096.01 && $0.height * scale <= 2048.01 })
        #expect(abs(tiles.reduce(0) { $0 + $1.width * $1.height } - area.width * area.height) < 1)
        #expect(tiles.reduce(CGRect.null) { $0.union($1) }.insetBy(dx: 0.01, dy: 0.01) == area.insetBy(dx: 0.01, dy: 0.01))
        #expect(PKDrawing.pictureTiles(CGRect(x: 0, y: 0, width: 0, height: 5), scale: scale).isEmpty)
    }

    /// A stroke down the page is whole where two pieces meet (1,024 at 2×), and the rest stays clear.
    @Test func aStrokeAcrossTwoPiecesIsWhole() throws {
        let drawing = PKDrawing(strokes: [line(x: 300, y: 1000, dx: 0, dy: 8), line(x: 300, y: 5600)])
        let image = try #require(drawing.picture(from: CGRect(origin: .zero, size: Self.tall), scale: 2).cgImage)
        #expect(image.width == 2752 && image.height == 11386)
        for y in 2030...2066 { #expect(try gray(image, x: 600, y: y) < 100, "at pixel \(y)") }
        #expect(try gray(image, x: 700, y: 11200) < 100)
        #expect(try gray(image, x: 1600, y: 6000) > 200)
    }

    @Test func aTallPageAtFullDetailShowsItsPaperAndInk() async throws {
        let db = try AppDatabase.inMemory()
        let page = Entity(id: "A", kind: .section, notebookId: "n", parentId: "",
                          data: .object(["order": .double(1), "template": .string("plain"), "minHeight": .double(Double(Self.tall.height))]),
                          hlc: "", deleted: false, dirty: false)
        _ = try db.save([page])
        let context = EditorContext(notebookId: "n", database: db, sync: SyncEngine(db: db))
        let v = SectionView(section: page, index: 0, context: context)
        defer { v.teardown() }
        await v.settle(timeout: 5)
        v.frame.size = Self.tall
        v.canvas.drawing = PKDrawing(strokes: [line(x: 300, y: 250), line(x: 300, y: 4090), line(x: 300, y: 5600)])
        let image = try #require(v.snapshot(scale: 2).cgImage)
        #expect(image.width == 2752 && image.height == 11386)
        for y in [250, 4090, 5600] {
            #expect(try gray(image, x: 700, y: y * 2) < 100, "ink at \(y)")
            #expect(try gray(image, x: 1600, y: y * 2) > 200, "paper beside \(y)")
        }
    }
}
