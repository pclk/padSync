import Foundation
import GRDB
import Testing
@testable import padSync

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
        let sync = SyncEngine(db: db)
        let old = sync.epoch
        sync.newEpoch()
        let row = Entity(id: "late", kind: .notebook, notebookId: "late", parentId: "", data: .object(["title": "x"]), hlc: "0001766000000000:0000:x", deleted: false, dirty: false)
        await sync.applyRows(RoomRows(from: 0, to: 1, changes: [row], epoch: old))
        #expect(try await db.writer.read { try Entity.filter(key: "late").fetchOne($0) } == nil)
    }
}
