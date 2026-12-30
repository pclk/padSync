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

    /// The failed screen prompt cropped 2,739 × 2,055 pixels from partway down a lesson.
    /// Check the actual attachment and the provider sent to an existing Claude thread.
    @Test func screenPromptKeepsTheLessonInkAndSavedModel() async throws {
        let db = try AppDatabase.inMemory()
        let id = UUID().uuidString
        let page = Entity(id: id, kind: .section, notebookId: "book", parentId: "",
                          data: .object(["title": .string(id), "html": .object(["body": .string("<p>Question</p>")])]),
                          hlc: "", deleted: false, dirty: false)
        let rev = LayoutRevision.revision(page.data, index: 0)
        let pdf = UIGraphicsPDFRenderer(bounds: CGRect(x: 0, y: 0, width: 1376, height: 8000)).pdfData { ctx in
            ctx.beginPage()
            UIColor.black.setFill()
            ctx.fill(CGRect(x: 120, y: 2480, width: 80, height: 20))
        }
        try LayoutArtifacts.store(rev, pdf: pdf, geometry: .init(producer: "test", width: 1376, contentHeight: 8000, snapshotHeight: 8000))
        defer { LayoutArtifacts.removeAll(rev) }
        _ = try db.save([page])
        let v = SectionView(section: page, index: 0, context: EditorContext(notebookId: "book", database: db, sync: SyncEngine(db: db)))
        defer { v.teardown() }
        await v.settle()
        v.purgeArtifactTiles()
        v.canvas.drawing = PKDrawing(strokes: [line(x: 800, y: 2800)])
        let screen = ScreenView(slices: [.init(sectionId: id, y0: 2400.1, y1: 3427.4, h: 8080)], x0: 3.25, x1: 1372.25)
        let fake = ChatClientTests.Fake()
        fake.routes = [
            "/api/prefs": (200, #"{"prefs":{"chat.defaultModel":{"agent":"codex","options":{"model":"gpt-6","account":"codex_work"}}}}"#),
            "/api/chat/threads": (200, #"{"threads":[{"id":"old","notebookId":"book","agent":"claude","options":{"account":"claude_work","model":"opus","effort":"max","webSearch":false}}]}"#),
            "/api/chat/threads/old/turns": (201, #"{"turn":{"turn":1}}"#)
        ]
        // A private Worker can supply the same fixture from a signed-in desktop.
        let live = Server.testBase != nil && ProcessInfo.processInfo.environment["PADSYNC_PROMPT_THREAD"] != nil
        var client = live ? ChatClient() : fake.client()
        let transport = client.transport
        var posted: JSONValue?
        client.transport = { req in
            if req.url?.path.hasSuffix("/turns") == true { posted = try JSONValue.parse(req.httpBody ?? Data()) }
            return try await transport(req)
        }
        let sender = PromptSender(notebookId: "book", title: "Maths", sections: [page], currentSectionId: id, database: db,
                                  render: { _, _, scale, area in try v.promptPicture(scale: scale, area: area) },
                                  span: .viewport, view: screen, client: client)
        let sent = try await sender.send(ChatPrompt.defaults[0])
        #expect(sent.threadId == (live ? ProcessInfo.processInfo.environment["PADSYNC_PROMPT_THREAD"] : "old"))
        let options = try #require(posted?["options"])
        #expect(options["pinnedAgent"] == .string("codex"))
        #expect(options["model"] == .string("gpt-6"))
        #expect(options["account"] == .string("codex_work"))
        #expect(options["effort"] == nil)
        #expect(options["webSearch"] == .bool(false))
        let file = try #require(posted?["files"]?.array?.first { $0["path"]?.string?.hasPrefix("renders/") == true })
        let png = try #require(Data(base64Encoded: file["base64"]?.string ?? ""))
        let image = try #require(UIImage(data: png)?.cgImage)
        #expect(image.width == 2739 && image.height == 2055)
        #expect(try gray(image, x: 294, y: 180) < 100, "printed lesson")
        #expect(try gray(image, x: 1694, y: 800) < 100, "handwriting")
        #expect(try gray(image, x: 2100, y: 800) > 200, "paper")

        let black = UIView(frame: v.bounds)
        black.backgroundColor = .black
        v.addSubview(black)
        posted = nil
        await #expect(throws: PromptSender.Failure.self) { try await sender.send(ChatPrompt.defaults[0]) }
        #expect(posted == nil)
    }
}
