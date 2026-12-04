import Foundation
import GRDB
import Testing
import UIKit
@testable import padSync

/// FT-018 on the iPad: Make card on a lassoed mistake sends the crop and the page's text as an ask
/// job and saves one pending card that carries the picture, the strokes and the job, as the web does.
@MainActor
struct MistakeCardTests {
    @Test func cropFitsTheCard() {
        let big = UIGraphicsImageRenderer(size: CGSize(width: 2400, height: 1800)).image { ctx in
            for i in 0..<400 { UIColor(hue: CGFloat(i % 50) / 50, saturation: 1, brightness: 1, alpha: 1).setFill(); ctx.fill(CGRect(x: i * 6 % 2400, y: i * 37 % 1800, width: 90, height: 60)) }
        }
        let jpeg = MistakeCard.jpeg(big)
        #expect(jpeg != nil)
        #expect(MistakeCard.dataURL(jpeg!).count <= MistakeCard.maxSrc)
    }

    @Test func savesOnePendingDraftWithItsJob() async throws {
        let db = try AppDatabase.inMemory()
        final class Box: @unchecked Sendable { var sent: JSONValue? }
        let box = Box()
        var c = ChatClient()
        c.transport = { req in
            if req.url!.path == "/api/prefs" { return (Data(#"{"prefs":{"model":{"agent":"claude","options":{"model":"m"}}}}"#.utf8), 200) }
            box.sent = try JSONValue.parse(req.httpBody ?? Data())
            return (Data(#"{"job":{"id":"job-1"}}"#.utf8), 201)
        }
        let section = Entity(id: "s1", kind: .section, notebookId: "nb", parentId: "", data: .object(["title": .string("Q1"), "kind": .string("problem"), "blocks": .array([.object(["type": .string("markdown"), "text": .string("Prove that 3 divides n^3 - n.")])])]), hlc: "", deleted: false, dirty: false)
        let jpeg = MistakeCard.jpeg(UIGraphicsImageRenderer(size: CGSize(width: 200, height: 80)).image { _ in })!
        let id = try await MistakeCard.start(database: db, client: c, section: section, strokeIds: ["k1", "k2"], box: CGRect(x: 10, y: 20, width: 100, height: 40), jpeg: jpeg)

        let sent = box.sent
        #expect(sent?["kind"]?.string == "ask")
        #expect(sent?["question"]?.string == MistakeCard.question)
        #expect(sent?["files"]?.array?.compactMap { $0["path"]?.string } == ["mistake.jpg", "page.txt"])
        #expect(sent?["files"]?.array?.last?["text"]?.string?.contains("3 divides n^3 - n") == true)
        let row = try await db.writer.read { try Entity.fetchOne($0, key: id) }
        #expect(row?.kind == .card && row?.dirty == true)
        #expect(row?.data["status"]?.string == "pending")
        #expect(row?.data["drafting"]?["jobId"]?.string == "job-1")
        #expect(row?.data["mistakeRef"]?["strokeIds"]?.array?.count == 2)
        #expect(row?.data["mistakeRef"]?["cropSrc"]?.string?.hasPrefix("data:image/jpeg;base64,") == true)

        await #expect(throws: MistakeCard.Failure.self) {
            try await MistakeCard.start(database: db, client: c, section: section, strokeIds: [], box: .zero, jpeg: jpeg)
        }
    }
}
