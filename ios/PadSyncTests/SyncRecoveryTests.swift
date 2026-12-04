import Foundation
import GRDB
import Testing
@testable import padSync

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
