import Foundation
import GRDB
import PencilKit
import Synchronization
import Testing
import UIKit
@testable import padSync

private struct DiskFull: Error {}

/// PS-051: a store that can't open is never used as if it were saved.
@MainActor
struct StorageRecoveryTests {
    @Test func theStandInRefusesEveryWrite() throws {
        let db = try AppDatabase.unavailable()
        let row = Entity(id: "a", kind: .notebook, notebookId: "a", parentId: "", data: .object([:]), hlc: "", deleted: false, dirty: true)
        #expect(throws: (any Error).self) { try db.save([row]) }
        #expect(try db.writer.read { try Entity.fetchCount($0) } == 0)
    }

    @Test func aFailedOpenTurnsEditingAndSyncOffUntilRetryOpensTheStore() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("padsync-storage-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        // Left for the system to clear: the model keeps its pool open to the end of the run.
        let path = folder.appendingPathComponent("padsync.sqlite").path
        var fail = true
        let model = AppModel(openDatabase: {
            if fail { throw DiskFull() }
            return try AppDatabase(DatabasePool(path: path))
        })
        #expect(!model.isStorageDurable)
        #expect(model.storageError != nil)
        #expect(!model.sync.started)
        #expect(throws: (any Error).self) { try model.database.save([Self.notebook]) }

        #expect(!model.retryOpenDatabase()) // still failing
        #expect(!model.isStorageDurable)

        fail = false
        #expect(model.retryOpenDatabase())
        #expect(model.isStorageDurable)
        #expect(model.storageError == nil)
        #expect(model.sync.started)
        _ = try model.database.save([Self.notebook])
        model.sync.stop()

        // The write is on disk: a fresh connection to the file finds it.
        let reopened = try AppDatabase(DatabasePool(path: path))
        #expect(try reopened.writer.read { try Entity.fetchOne($0, key: "nb") }?.kind == .notebook)
    }

    static let notebook = Entity(id: "nb", kind: .notebook, notebookId: "nb", parentId: "", data: .object(["title": .string("Kept")]), hlc: "", deleted: false, dirty: true)
}

/// PS-039 and PS-049: a failed write keeps the ink and the text, and a retry stores them.
@MainActor
struct SaveFailureTests {
    final class Gate: Sendable {
        private let state = Mutex((failing: false, attempts: [[Entity]]()))
        var failing: Bool {
            get { state.withLock { $0.failing } }
            set { state.withLock { $0.failing = newValue } }
        }
        var attempted: [[Entity]] { state.withLock { $0.attempts } }
        func attempt(_ writes: [Entity]) throws {
            try state.withLock {
                $0.attempts.append(writes)
                if $0.failing { throw DiskFull() }
            }
        }
    }

    private func host(_ rows: [Entity]) throws -> (AppDatabase, EditorContext, NotebookViewController, UIWindow, Gate) {
        let db = try AppDatabase.inMemory()
        let section = Entity(id: "s0", kind: .section, notebookId: "n", parentId: "",
                             data: .object(["order": .double(0), "template": .string("lines"), "minHeight": .double(1032)]),
                             hlc: "", deleted: false, dirty: false)
        _ = try db.save([section] + rows)
        let context = EditorContext(notebookId: "n", database: db, sync: SyncEngine(db: db))
        let gate = Gate()
        context.save = { [gate] writes in
            try gate.attempt(writes)
            return try db.save(writes)
        }
        let vc = NotebookViewController(context: context)
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 1376, height: 1032))
        window.rootViewController = vc
        window.isHidden = false
        vc.view.layoutIfNeeded()
        return (db, context, vc, window, gate)
    }

    private func section(_ vc: NotebookViewController) async throws -> SectionView {
        for _ in 0..<150 where vc.views["s0"]?.strokesLoaded != true { try await Task.sleep(for: .milliseconds(20)) }
        return try #require(vc.views["s0"])
    }

    private func stroke(_ x: CGFloat, created: TimeInterval) -> PKStroke {
        let pts: [PKStrokePoint] = (0..<6).map { (i: Int) -> PKStrokePoint in
            let location = CGPoint(x: x + CGFloat(i) * 12, y: 200 + CGFloat(i % 2) * 6)
            return PKStrokePoint(location: location, timeOffset: Double(i) * 0.01,
                                 size: CGSize(width: 3, height: 3), opacity: 1, force: 1, azimuth: 0, altitude: .pi / 2)
        }
        return PKStroke(ink: PKInk(.pen, color: .black), path: PKStrokePath(controlPoints: pts, creationDate: Date(timeIntervalSinceReferenceDate: created)))
    }

    private func liveStrokes(_ db: AppDatabase) throws -> [Entity] {
        try db.writer.read { try Entity.filter(sql: "kind = 'stroke' AND deleted = 0").fetchAll($0) }
    }

    private func draw(_ sv: SectionView, _ strokes: [PKStroke]) {
        sv.canvas.drawing = PKDrawing(strokes: strokes)
        sv.canvasViewDrawingDidChange(sv.canvas)
    }

    @Test func aStrokeWhoseSaveFailedIsStoredWithTheNextOneUnderItsOwnId() async throws {
        let (db, _, vc, window, gate) = try host([])
        defer { vc.stop(); window.isHidden = true }
        let sv = try await section(vc)
        let a = stroke(100, created: 1000), b = stroke(400, created: 2000)

        gate.failing = true
        draw(sv, [a])
        #expect(sv.unsavedInk)
        #expect(try liveStrokes(db).isEmpty)
        let aId = try #require(gate.attempted.last?.first?.id)
        draw(sv, [a]) // a second failed attempt keeps the id
        #expect(gate.attempted.last?.first?.id == aId)

        gate.failing = false
        draw(sv, [a, b])
        #expect(!sv.unsavedInk)
        let ids = Set(try liveStrokes(db).map(\.id))
        #expect(ids.count == 2)
        #expect(ids.contains(aId))
    }

    @Test func aFailedEraseMoveOrRecolourIsRetried() async throws {
        let (db, _, vc, window, gate) = try host([])
        defer { vc.stop(); window.isHidden = true }
        let sv = try await section(vc)
        let a = stroke(100, created: 1000), b = stroke(400, created: 2000)
        draw(sv, [a, b])
        #expect(try liveStrokes(db).count == 2)

        // Erase a: refused, then retried from the warning.
        gate.failing = true
        draw(sv, [b])
        #expect(try liveStrokes(db).count == 2)
        gate.failing = false
        sv.retryUnsaved()
        #expect(!sv.unsavedInk)
        #expect(try liveStrokes(db).count == 1)

        // Move b with the lasso: refused, then the next change stores it.
        let before = try #require(try liveStrokes(db).first).data
        var moved = b
        moved.transform = CGAffineTransform(translationX: 50, y: 80)
        gate.failing = true
        draw(sv, [moved])
        #expect(try liveStrokes(db).first?.data == before)
        gate.failing = false
        sv.canvasViewDrawingDidChange(sv.canvas)
        #expect(try liveStrokes(db).first?.data != before)

        // Recolour it: same.
        let movedData = try #require(try liveStrokes(db).first).data
        var red = moved
        red.ink = PKInk(.pen, color: .red)
        gate.failing = true
        draw(sv, [red])
        #expect(try liveStrokes(db).first?.data == movedData)
        gate.failing = false
        sv.retryUnsaved()
        #expect(try liveStrokes(db).first?.data != movedData)
    }

    @Test func aFailedTextSaveKeepsTheDraftAndRetryStoresItWithARemoteMove() async throws {
        let box = Entity(id: "t1", kind: .textbox, notebookId: "n", parentId: "s0",
                         data: TextBoxes.newData(x: 100, y: 100).merging(["text": .string("before")]), hlc: "", deleted: false, dirty: false)
        let (db, _, vc, window, gate) = try host([box])
        defer { vc.stop(); window.isHidden = true }
        let sv = try await section(vc)
        for _ in 0..<150 where sv.openEditor == nil {
            sv.editText("t1")
            if sv.openEditor == nil { try await Task.sleep(for: .milliseconds(20)) }
        }
        let editor = try #require(sv.openEditor)
        func edits() throws -> Int { try db.writer.read { try Int.fetchOne($0, sql: "SELECT count(*) FROM event WHERE type = 'text_edit'") ?? 0 } }
        func stored() throws -> Entity? { try db.writer.read { try Entity.fetchOne($0, key: "t1") } }

        gate.failing = true
        editor.text = "the draft"
        editor.finish()
        #expect(sv.openEditor === editor)
        #expect(editor.text == "the draft")
        #expect(try stored()?.data["text"]?.string == "before")
        #expect(try edits() == 0)

        // Another device moves the box meanwhile.
        var remote = try #require(try stored())
        remote.data = remote.data.merging(["x": .double(300)])
        _ = try db.save([remote])
        try await Task.sleep(for: .milliseconds(50))

        gate.failing = false
        sv.retryDraft()
        #expect(sv.openEditor == nil)
        #expect(try stored()?.data["text"]?.string == "the draft")
        #expect(try stored()?.data["x"]?.double == 300)
        #expect(try edits() == 1)
    }
}

private extension JSONValue {
    func merging(_ more: [String: JSONValue]) -> JSONValue {
        guard case .object(var o) = self else { return self }
        for (k, v) in more { o[k] = v }
        return .object(o)
    }
}
