import Foundation
import GRDB
import Testing
import UIKit
@testable import padSync

/// iPhone capture (Capture/CaptureModel.swift), as src/lib/phone-capture.ts: the page another
/// device is on, a capture written once under its own id below what's on the page, voice notes
/// as notes carrying their recording.
struct CaptureTests {
    private func store() throws -> AppDatabase {
        let db = try AppDatabase.inMemory()
        func e(_ id: String, _ kind: Entity.Kind, _ nb: String, _ parent: String, _ data: [String: JSONValue]) -> Entity {
            Entity(id: id, kind: kind, notebookId: nb, parentId: parent, data: .object(data), hlc: "", deleted: false, dirty: false)
        }
        try db.save([
            e("nb", .notebook, "nb", "", ["title": .string("Lectures")]),
            e("s1", .section, "nb", "", ["order": .int(1)]),
            e("s2", .section, "nb", "", ["order": .int(2), "title": .string("Week 2")]),
            e("img", .image, "nb", "s2", ["x": .int(0), "y": .int(100), "w": .int(200), "h": .int(300)]),
            e("tb", .textbox, "nb", "s2", ["x": .int(0), "y": .int(500), "w": .int(200)]),
            e("presence-old", .presence, "nb", "", ["device": .string("mac"), "deviceKind": .string("desktop"), "sectionId": .string("s1"), "at": .int(1)]),
            e("presence-new", .presence, "nb", "", ["device": .string("pad"), "deviceKind": .string("ipad"), "sectionId": .string("s2"), "at": .int(2)]),
            e("presence-me", .presence, "nb", "", ["device": .string(db.device), "deviceKind": .string("ipad"), "sectionId": .string("s1"), "at": .int(3)]),
        ])
        return db
    }

    #if targetEnvironment(simulator)
    /// iOS put its camera question over the whole screen, though a simulator has no camera to use.
    @Test(.timeLimit(.minutes(1))) @MainActor func whereThereIsNoCameraNothingIsAsked() async {
        let camera = CameraController()
        await camera.start()
        #expect(!camera.available && !camera.denied)
    }
    #endif

    @Test func suggestsThePageAnotherDeviceIsOn() throws {
        let db = try store()
        let t = try #require(try db.writer.read { try Capture.activeTarget($0, me: db.device) })
        #expect(t.sectionId == "s2" && t.from == .ipad && t.notebookTitle == "Lectures" && t.sectionTitle == "Week 2" && t.seenAt == 2)
        let first = try #require(try db.writer.read { try Capture.describe($0, notebookId: "nb", sectionId: "s1") })
        #expect(first.sectionTitle == "Page 1" && first.from == .picked)
        #expect(try db.writer.read { try Capture.freeY($0, sectionId: "s2") } == 660)
    }

    @Test func aPhotoLandsOnceBelowWhatsThere() throws {
        let db = try store()
        let t = try #require(try db.writer.read { try Capture.describe($0, notebookId: "nb", sectionId: "s2") })
        let image = UIGraphicsImageRenderer(size: CGSize(width: 400, height: 300), format: { let f = UIGraphicsImageRendererFormat(); f.scale = 1; return f }()).image { ctx in
            UIColor.white.setFill(); ctx.fill(CGRect(x: 0, y: 0, width: 400, height: 300))
        }
        let row = try Capture.photo(image, to: t, capture: "abc", database: db)
        #expect(row.id == "capture-img-abc" && row.parentId == "s2" && row.dirty)
        #expect(row.data["y"]?.jsNumber == 660 && row.data["w"]?.jsNumber == 200 && row.data["h"]?.jsNumber == 150)
        #expect(row.data["x"]?.jsNumber == (1376 * 0.66 - 100).rounded())
        #expect(row.data["src"]?.string?.hasPrefix("data:image/png;base64,") == true)
        let again = try Capture.photo(image, to: t, capture: "abc", database: db)
        #expect(again.hlc == row.hlc, "the same capture writes nothing twice")
        #expect(try db.writer.read { try Capture.pending($0) } == 1)
    }

    @Test func aVoiceNoteIsANoteWithItsRecording() throws {
        let db = try store()
        let t = try #require(try db.writer.read { try Capture.describe($0, notebookId: "nb", sectionId: "s1") })
        let row = try Capture.voice(Data([1, 2, 3]), to: t, durationMs: 65_400, capture: "v1", database: db)
        #expect(row.id == "capture-voice-v1" && row.kind == .textbox)
        #expect(row.data["text"]?.string?.hasPrefix("Voice note · 1:05 · ") == true)
        #expect(row.data["audio"]?.string == "data:audio/mp4;base64,AQID" && row.data["x"]?.jsNumber == 757 && row.data["w"]?.int == 360)
        #expect(throws: Capture.TooLarge.self) { try Capture.voice(Data(count: 900_000), to: t, durationMs: 1, capture: "v2", database: db) }
    }
}

/// A voice note on the page (TextBoxes.swift): its player is there, takes a finger's tap with the
/// text tool off, and the note's own editing gestures don't start from it.
@MainActor
struct VoiceNotePlayerTests {
    @Test func aVoiceNoteHasAPlayerThatAFingerReaches() throws {
        let box = Entity(id: "capture-voice-x", kind: .textbox, notebookId: "nb", parentId: "s",
                         data: .object(["x": .int(100), "y": .int(200), "w": .int(360), "text": .string("Voice note · 0:03"), "fontSize": .int(16), "audio": .string("data:audio/mp4;base64,AQID")]),
                         hlc: "", deleted: false, dirty: false)
        let view = TextBoxView(box: box)
        view.interactive = false
        #expect(view.isUserInteractionEnabled)
        let player = try #require(view.subviews.first { $0 is VoiceNotePlayer })
        #expect(player.frame.minY == 16 * 1.6 + 8 && player.frame.width == 360)
        #expect(view.hitTest(CGPoint(x: 50, y: player.frame.midY), with: nil) === player)
        #expect(view.hitTest(CGPoint(x: 50, y: 5), with: nil) == nil, "the rest of the note leaves the page to the Pencil")
        var plain = box
        plain.data = .object(["x": .int(0), "y": .int(0), "w": .int(200), "text": .string("note")])
        view.update(plain)
        #expect(!view.subviews.contains { $0 is VoiceNotePlayer } && !view.isUserInteractionEnabled)
    }
}
