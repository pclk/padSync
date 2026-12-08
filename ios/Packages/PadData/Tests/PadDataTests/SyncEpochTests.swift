import Foundation
import GRDB
import Testing
import PadModel
@testable import PadData

/// The session/store epoch (plan 1.3): a reply that comes back after a sign-out (or a new sign-in)
/// is dropped, never applied, and its pushed rows stay dirty for the next session's round.
@MainActor
struct SyncEpochTests {
    final class SlowRoom: SyncTransport, @unchecked Sendable {
        var onRequest: () -> Void = {}
        func send(_ method: String, _ path: String, body: Data?) async throws -> (Data, Int) {
            await MainActor.run { onRequest() }
            try? await Task.sleep(for: .milliseconds(50))
            let row: [String: Any] = ["id": "theirs", "kind": "notebook", "notebookId": "theirs", "parentId": "", "data": ["title": "Someone else's"], "hlc": "0001766000000000:0000:x", "deleted": 0]
            return (try JSONSerialization.data(withJSONObject: ["changes": [row], "cursor": 9, "more": false, "acked": ["mine"]]), 200)
        }
    }

    @Test func aReplyAfterSignOutIsDropped() async throws {
        let db = try AppDatabase.inMemory()
        try await db.writer.write { try $0.execute(sql: "INSERT INTO meta (key, value) VALUES ('cursor', ?)", arguments: [JSONValue.int(0).serialized()]) }
        _ = try db.save([Entity(id: "mine", kind: .notebook, notebookId: "mine", parentId: "", data: .object(["title": "Mine"]), hlc: "", deleted: false, dirty: true)])
        let room = SlowRoom()
        let sync = SyncEngine(db: db, transport: room)
        room.onRequest = { sync.signedOut() }
        let more = try? await sync.syncOnce()
        #expect(more == nil, "the round ends without applying")
        let theirs = try await db.writer.read { try Entity.filter(key: "theirs").fetchOne($0) }
        #expect(theirs == nil)
        let mine = try await db.writer.read { try Entity.filter(key: "mine").fetchOne($0) }
        #expect(mine?.dirty == true, "still waiting to be sent")
        #expect(try db.cursor() == 0)
        #expect(sync.status == .needsLogin)
    }

    @Test func socketRowsQueuedUnderTheOldSessionAreNotApplied() async throws {
        let db = try AppDatabase.inMemory()
        let sync = SyncEngine(db: db, transport: NoServer())
        let old = sync.epoch
        sync.newEpoch()
        let row = Entity(id: "late", kind: .notebook, notebookId: "late", parentId: "", data: .object(["title": "x"]), hlc: "0001766000000000:0000:x", deleted: false, dirty: false)
        await sync.applyRows(RoomRows(from: 0, to: 1, changes: [row], epoch: old))
        #expect(try await db.writer.read { try Entity.filter(key: "late").fetchOne($0) } == nil)
    }

    /// Counts requests; answers an empty, finished round.
    final class CountingRoom: SyncTransport, @unchecked Sendable {
        var requests = 0
        func send(_ method: String, _ path: String, body: Data?) async throws -> (Data, Int) {
            await MainActor.run { requests += 1 }
            if path == "/api/sync-config" { return (Data("{}".utf8), 200) }
            return (try JSONSerialization.data(withJSONObject: ["changes": [], "cursor": 1, "more": false]), 200)
        }
    }

    /// FT-003 found a signed-out iPad still sending its edits: once signed out, no edit, poll or
    /// wake starts a round until a sign-in.
    @Test func nothingIsSentWhileSignedOut() async throws {
        let db = try AppDatabase.inMemory()
        try await db.writer.write { try $0.execute(sql: "INSERT INTO meta (key, value) VALUES ('cursor', ?)", arguments: [JSONValue.int(0).serialized()]) }
        let room = CountingRoom()
        let sync = SyncEngine(db: db, transport: room)
        sync.start()
        defer { sync.stop() }
        for _ in 0..<100 where sync.status != .synced { try await Task.sleep(for: .milliseconds(10)) }
        #expect(sync.status == .synced)
        sync.signedOut()
        let before = room.requests
        _ = try db.save([Entity(id: "late", kind: .notebook, notebookId: "late", parentId: "", data: .object(["title": "x"]), hlc: "", deleted: false, dirty: true)])
        sync.requestSync(after: 0)
        sync.wake(reason: "online")
        await sync.flushForBackground()
        try await Task.sleep(for: .milliseconds(200))
        #expect(room.requests == before, "no request while signed out")
        #expect(sync.status == .needsLogin)
        sync.signedIn()
        sync.wake(reason: "signed in")
        for _ in 0..<100 where room.requests == before { try await Task.sleep(for: .milliseconds(10)) }
        #expect(room.requests > before, "signed in, it syncs again")
    }
}
