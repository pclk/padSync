import Foundation
import Testing
import PadModel
@testable import PadData

/// A slide's size changed on a page already written on (SlideStep), and taken back.
struct SlideStepTests {
    private let page = Entity(id: "s", kind: .section, notebookId: "n", parentId: "", data: .object([
        "order": .int(3), "template": .string("plain"), "minHeight": .int(774), "blocks": .array([]),
        "pdf": .object(["documentId": .string("d"), "name": .string("L.pdf"), "page": .int(1), "height": .int(774), "text": .string("")]),
    ]), hlc: "", deleted: false, dirty: true)

    private func stroke(_ id: String, _ x: Double, _ y: Double) -> Entity {
        Entity(id: id, kind: .stroke, notebookId: "n", parentId: "s", data: .object(["size": .int(3), "pts": .array([x, y, 0.5, 1, 0, 0, x + 100, y + 20, 0.5, 1, 0, 9].map(JSONValue.number))]), hlc: "", deleted: false, dirty: true)
    }
    private func start(_ db: AppDatabase, _ id: String) throws -> [Double]? {
        try db.writer.read { try Entity.fetchOne($0, key: id) }?.data["pts"]?.array?.prefix(2).compactMap(\.double)
    }

    @Test func thePageAndItsInkChangeTogetherAndGoBack() throws {
        let db = try AppDatabase.inMemory()
        let section = try db.save([page])[0]
        let ink = try db.save([stroke("on", 200, 300), stroke("under", 40, 800)])
        var lined = section.data
        lined["template"] = .string("lines")
        let (half, back) = try #require(try SlideStep(section, half: true, paper: lined).apply(in: db))
        #expect(half.data["pdf"]?["width"]?.int == 688 && half.data["pdf"]?["height"]?.int == 387 && half.data["template"]?.string == "lines")
        #expect(try start(db, "on") == [100, 150] && start(db, "under") == [728, 26])

        // Written, and moved in the notebook, before it's taken back: that stays.
        try db.save([stroke("since", 300, 100)])
        var elsewhere = half
        elsewhere.data["order"] = .int(9)
        try db.save([elsewhere])
        let (full, again) = try #require(try back.apply(in: db))
        #expect(full.data["pdf"] == section.data["pdf"] && full.data["template"]?.string == "plain" && full.data["order"]?.int == 9)
        for row in ink { #expect(try db.writer.read { try Entity.fetchOne($0, key: row.id) }?.data == row.data) }
        #expect(try start(db, "since") == [600, 200])

        // And done again.
        #expect(try again.apply(in: db)?.section.data["pdf"] == half.data["pdf"])
        #expect(try start(db, "on") == [100, 150] && start(db, "under") == [728, 26] && start(db, "since") == [300, 100])
    }

    @Test func aPageAlreadyThatSizeIsLeftAlone() throws {
        let db = try AppDatabase.inMemory()
        let section = try db.save([page])[0]
        #expect(try SlideStep(section, half: false, paper: section.data).apply(in: db) == nil)
        #expect(try db.writer.read { try Entity.fetchOne($0, key: "s") }?.hlc == section.hlc)
    }
}
