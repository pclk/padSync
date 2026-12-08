import Foundation
import GRDB
import Testing
import PadModel
@testable import PadData

/// PS-011, PS-042, PS-040 on the native store: malformed stamps, a clash on one stamp, and a room
/// restored behind this store's cursor.
struct SyncRecoveryTests {
    private func stroke(_ id: String, hlc: String, v: String = "x", dirty: Bool = false) -> Entity {
        Entity(id: id, kind: .stroke, notebookId: "nb", parentId: "s1", data: .object(["v": .string(v)]), hlc: hlc, deleted: false, dirty: dirty)
    }
    private let none = AppDatabase.Batch(since: 0, entities: [], events: [])

    @Test func validatesStampsLikeTheServer() {
        #expect(HLC.isValid("1700000000000-0000-ipad1"))
        #expect(HLC.isValid("1700000000000-0003-dev.ab12"))
        for bad in ["zzzz-corrupt", "123-0-dev", "", "1700000000000-0000-", "1700000000000-0000-a/b", "1700000000000-0000-" + String(repeating: "d", count: 81)] {
            #expect(!HLC.isValid(bad), "\(bad)")
        }
        #expect(HLC.supersedes("1700000000000-0000-a", "zzzz-corrupt"))
        #expect(!HLC.supersedes("zzzz-corrupt", "1700000000000-0000-a"))
        #expect(!HLC.supersedes("1700000000000-0000-a", "1700000000000-0001-a"))
    }

    @Test func aValidRemoteEditReplacesAMalformedLocalStamp() throws {
        let db = try AppDatabase.inMemory()
        try db.writer.write { try stroke("a", hlc: "zzzz-corrupt", v: "stuck").save($0) }
        _ = try db.applySync(sent: none, changes: [stroke("a", hlc: "1700000000000-0000-mac", v: "fixed")], cursor: 1)
        #expect(try db.writer.read { try Entity.fetchOne($0, key: "a") }?.data["v"] == .string("fixed"))
        guard case .applied(let rows) = try db.applyRows(from: 1, to: 2, changes: [stroke("a", hlc: "1700000000001-0000-mac", v: "again")]) else {
            Issue.record("expected applied"); return
        }
        #expect(rows.count == 1)
    }

    @Test func theClockIsSeededFromTheNewestValidStamp() throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("padsync-clock-\(UUID().uuidString).sqlite").path
        let first = try AppDatabase(DatabasePool(path: file))
        try first.writer.write { db in
            try stroke("bad", hlc: "zzzz-corrupt").save(db)
            try stroke("good", hlc: "1900000000000-0007-mac").save(db)
        }
        let reopened = try AppDatabase(DatabasePool(path: file))
        let next = try reopened.save([stroke("new", hlc: "")])[0]
        #expect(HLC.isNewer(next.hlc, than: "1900000000000-0007-mac"))
        #expect(HLC.isValid(next.hlc))
    }

    @Test func theRoomsCopyWinsWhenItKeptAnotherWriteWithOurStamp() throws {
        let db = try AppDatabase.inMemory()
        let clash = "1700000000005-0000-dev"
        try db.writer.write { try stroke("a", hlc: clash, v: "ours", dirty: true).save($0) }
        let sent = try db.pendingBatch(entityLimit: 10, eventLimit: 10)
        _ = try db.applySync(sent: sent, changes: [stroke("a", hlc: clash, v: "theirs")], cursor: 1)
        let local = try #require(try db.writer.read { try Entity.fetchOne($0, key: "a") })
        #expect(local.data["v"] == .string("theirs"))
        #expect(!local.dirty)
        // A row with our stamp that we didn't just send stays ours.
        try db.writer.write { try stroke("b", hlc: clash, v: "ours").save($0) }
        _ = try db.applySync(sent: none, changes: [stroke("b", hlc: clash, v: "theirs")], cursor: 2)
        #expect(try db.writer.read { try Entity.fetchOne($0, key: "b") }?.data["v"] == .string("ours"))
    }

    @Test func aRestoredRoomResetsTheCursorAndKeepsUnsentEdits() throws {
        let db = try AppDatabase.inMemory()
        _ = try db.applySync(sent: none, changes: [], cursor: 100, generation: "gen-old")
        try db.writer.write { try stroke("mine", hlc: "1700000000050-0000-ipad", dirty: true).save($0) }
        try db.writer.write { try AppDatabase.setMeta($0, "snapshot", AppDatabase.SnapshotProgress(after: 90, upto: 100, fresh: false).json) }

        // Not acknowledged in this round (it wasn't sent), the edit stays dirty for the next push.
        _ = try db.applySync(sent: none, changes: [stroke("a", hlc: "1700000000001-0000-mac")], cursor: 3, reset: true, generation: "gen-new")
        #expect(try db.cursor() == 3)
        #expect(try db.roomGeneration() == "gen-new")
        #expect(try db.writer.read { try Entity.fetchOne($0, key: "mine") }?.dirty == true)
        #expect(try db.writer.read { try AppDatabase.meta($0, "snapshot") } == nil)

        // A different generation alone (an older server without `reset`) resets too.
        _ = try db.applySync(sent: none, changes: [], cursor: 2, generation: "gen-newer")
        #expect(try db.cursor() == 2)
        // The same generation keeps the larger cursor.
        _ = try db.applySync(sent: none, changes: [], cursor: 1, generation: "gen-newer")
        #expect(try db.cursor() == 2)
    }

    @Test func aRestoredRoomGetsEverySyncedRowAgain() throws {
        // Rows this device had acknowledged before the room was restored from an earlier copy may be
        // gone from the room: after the reset every row is sent again (presence, each device's own
        // place, isn't). The room treats one it still has as a no-op.
        let db = try AppDatabase.inMemory()
        _ = try db.applySync(sent: none, changes: [], cursor: 9, generation: "gen")
        try db.writer.write { d in
            try stroke("later", hlc: "1700000000005-0000-ipad").save(d)
            try stroke("theirs", hlc: "1700000000006-0000-mac").save(d)
            try Entity(id: "presence-ipad", kind: .presence, notebookId: "nb", parentId: "", data: .object([:]),
                       hlc: "1700000000007-0000-ipad", deleted: false, dirty: false).save(d)
        }
        _ = try db.applySync(sent: none, changes: [stroke("a", hlc: "1700000000001-0000-mac")], cursor: 1, reset: true, generation: "gen")
        let dirty = try db.writer.read { try Entity.filter(Column("dirty") == true).fetchAll($0) }.map(\.id).sorted()
        #expect(dirty == ["a", "later", "theirs"])
    }

    @Test func theRoomsMarkTravelsWithTheCursorItWasGivenFor() throws {
        let db = try AppDatabase.inMemory()
        let mark = CursorMark(id: "a", hlc: "1700000000001-0000-mac")
        _ = try db.applySync(sent: none, changes: [stroke("a", hlc: mark.hlc)], cursor: 1, generation: "gen", mark: mark)
        #expect(try db.pendingBatch(entityLimit: 10, eventLimit: 10).mark == mark)
        // Socket rows move the cursor on, with their own mark.
        let next = CursorMark(id: "b", hlc: "1700000000002-0000-mac")
        _ = try db.applyRows(from: 1, to: 2, changes: [stroke("b", hlc: next.hlc)], generation: "gen", mark: next)
        #expect(try db.pendingBatch(entityLimit: 10, eventLimit: 10).mark == next)
        // …and without one (an older room) the cursor goes on but no mark is sent for it.
        _ = try db.applyRows(from: 2, to: 3, changes: [stroke("c", hlc: "1700000000003-0000-mac")], generation: "gen")
        let batch = try db.pendingBatch(entityLimit: 10, eventLimit: 10)
        #expect(batch.since == 3 && batch.mark == nil)
        // A reply behind a cursor socket rows already moved keeps the cursor and sends no stale mark.
        _ = try db.applySync(sent: none, changes: [], cursor: 2, generation: "gen", mark: next)
        #expect(try db.pendingBatch(entityLimit: 10, eventLimit: 10).mark == nil)
        // A finished snapshot gives the cursor at its head, and the mark for it.
        let head = CursorMark(id: "z", hlc: "1700000000009-0000-mac")
        _ = try db.applySnapshot([], upto: 9, after: 9, done: true, fresh: false, generation: "gen", mark: head)
        #expect(try db.pendingBatch(entityLimit: 10, eventLimit: 10).mark == head)
        let prepared = try SyncEngine.preparePush(db)
        let body = try JSONSerialization.jsonObject(with: prepared.body) as? [String: Any]
        #expect((body?["mark"] as? [String: String]) == ["id": "z", "hlc": head.hlc])
    }

    @Test func socketRowsFromAnotherGenerationAreAGap() throws {
        let db = try AppDatabase.inMemory()
        _ = try db.applySync(sent: none, changes: [], cursor: 10, generation: "gen-a")
        guard case .gap = try db.applyRows(from: 10, to: 11, changes: [stroke("z", hlc: "1700000000001-0000-mac")], generation: "gen-b") else {
            Issue.record("expected a gap"); return
        }
        #expect(try db.cursor() == 10)
        guard case .applied = try db.applyRows(from: 10, to: 11, changes: [stroke("z", hlc: "1700000000001-0000-mac")], generation: "gen-a") else {
            Issue.record("expected applied"); return
        }
    }

    @Test func aSnapshotFromAnotherGenerationStartsOver() throws {
        let db = try AppDatabase.inMemory()
        _ = try db.applySync(sent: none, changes: [], cursor: 50, generation: "gen-a")
        let applied = try db.applySnapshot([stroke("q", hlc: "1700000000001-0000-mac")], upto: 9, after: 9, done: true, fresh: false, generation: "gen-b")
        #expect(applied.isEmpty)
        #expect(try db.cursor() == 0)
        #expect(try db.snapshotProgress() == AppDatabase.SnapshotProgress(after: 0, upto: nil, fresh: false))
    }
}

/// PS-007, PS-038, PS-046 on the native side: push bytes, rows too large to sync, deferred winners.
@MainActor
struct SyncBudgetTests {
    private func stroke(_ id: String, _ text: String = "x", dirty: Bool = true) -> Entity {
        Entity(id: id, kind: .stroke, notebookId: "nb", parentId: "s1", data: .object(["t": .string(text)]), hlc: "", deleted: false, dirty: dirty)
    }

    /// Answers each push as the room would, here with a fixed reply.
    final class Room: SyncTransport, @unchecked Sendable {
        var reply: [String: Any] = ["changes": [], "cursor": 1, "more": false]
        var pushed: [[String: Any]] = []
        func send(_ method: String, _ path: String, body: Data?) async throws -> (Data, Int) {
            if let body, let json = try JSONSerialization.jsonObject(with: body) as? [String: Any] { pushed.append(json) }
            return (try JSONSerialization.data(withJSONObject: reply), 200)
        }
    }

    @Test func countsTheEnvelopeAndUTF8() {
        let cjk = stroke("a", String(repeating: "漢", count: 1000))
        #expect(SyncEngine.wireBytes(cjk) >= 3000 + "a".utf8.count + "stroke".utf8.count + 80)
    }

    @Test func setsAsideARowTooLargeToSyncAndSendsTheRest() async throws {
        let db = try AppDatabase.inMemory()
        let room = Room()
        let sync = SyncEngine(db: db, transport: room)
        _ = try db.save([stroke("huge", String(repeating: "漢", count: 2_100_000)), stroke("fine")])
        _ = try await sync.syncOnce()
        let sent = (room.pushed.last?["changes"] as? [[String: Any]])?.compactMap { $0["id"] as? String }
        #expect(sent == ["fine"])
        #expect(sync.heldRows == 1)
        #expect(try db.pendingBatch(entityLimit: 10, eventLimit: 10).entities.isEmpty)
        // Edited smaller, it goes.
        let stored = try await db.writer.read { try Entity.fetchOne($0, key: "huge") }
        var huge = try #require(stored)
        huge.data = .object(["t": .string("short")])
        _ = try db.save([huge])
        #expect(try db.pendingBatch(entityLimit: 10, eventLimit: 10).entities.map(\.id) == ["huge"])
    }

    @Test func keepsDeferredAndRejectedRowsUnacknowledged() async throws {
        let db = try AppDatabase.inMemory()
        let room = Room()
        room.reply = ["changes": [], "cursor": 3, "more": true, "deferred": ["a"], "rejected": ["b"]]
        let sync = SyncEngine(db: db, transport: room)
        _ = try db.save([stroke("a"), stroke("b"), stroke("c")])
        #expect(try await sync.syncOnce())
        let dirty = try await db.writer.read { try Entity.filter(sql: "dirty = 1").fetchAll($0) }.map(\.id).sorted()
        #expect(dirty == ["a", "b"])
        // The refused one is set aside; the deferred one goes again.
        #expect(try db.pendingBatch(entityLimit: 10, eventLimit: 10).entities.map(\.id) == ["a"])
    }
}
