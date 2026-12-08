import Foundation
import Testing
import PadModel
@testable import PadData

/// PS-041: a sign-out closes the socket opened for that session; a new session gets a new socket.
@MainActor
struct SessionSocketTests {
    @Test func signingOutClosesTheSocketAndFailsWhatWasPending() async throws {
        var rooms: [FakeRoom] = []
        let socket = SyncSocket(makeConnection: { let r = FakeRoom(); rooms.append(r); return r },
                                makeRequest: { URLRequest(url: URL(string: "wss://sync.test/ws")!) })
        socket.active = true
        try await SyncSocketTests().waitUntil { rooms.first?.opened != nil }
        rooms[0].onText("pong")
        #expect(socket.isLive)
        let reply = Task { try await socket.request(["since": 0, "changes": [], "events": []]) }
        try await SyncSocketTests().waitUntil { rooms[0].lastSync != nil }

        socket.signOut()
        #expect(rooms[0].closed)
        #expect(!socket.isLive)
        await #expect(throws: SyncSocket.Dropped.self) { _ = try await reply.value }
        // Nothing reconnects while signed out, even when woken.
        socket.wake()
        try await Task.sleep(for: .milliseconds(100))
        #expect(rooms.count == 1)

        // Signing in (or another session) opens a new socket with a new ticket.
        socket.reauthenticate()
        try await SyncSocketTests().waitUntil { rooms.count == 2 && rooms[1].opened != nil }
        #expect(!rooms[1].closed)
    }

    @Test func aReplacedSessionNeverKeepsTheOldSocket() async throws {
        var rooms: [FakeRoom] = []
        let socket = SyncSocket(makeConnection: { let r = FakeRoom(); rooms.append(r); return r },
                                makeRequest: { URLRequest(url: URL(string: "wss://sync.test/ws")!) })
        socket.active = true
        try await SyncSocketTests().waitUntil { rooms.first?.opened != nil }
        rooms[0].onText("pong")
        socket.reauthenticate()
        #expect(rooms[0].closed)
        try await SyncSocketTests().waitUntil { rooms.count == 2 && rooms[1].opened != nil }
    }

    @Test func readsASyncReplysIdStatusAndTimeWithoutParsingIt() {
        let ok = SyncSocket.peekSync(#"{"t":"sync","id":"r12","changes":[{"id":"x","data":{"now":1}}],"cursor":3,"more":false,"now":1700000000123}"#)
        #expect(ok?.id == "r12")
        #expect(ok?.status == nil)
        #expect(ok?.now == 1_700_000_000_123)
        let refused = SyncSocket.peekSync(#"{"t":"sync","id":"r3","status":400,"error":[]}"#)
        #expect(refused?.id == "r3" && refused?.status == 400)
        #expect(SyncSocket.peekSync(#"{"id":"r1","t":"sync"}"#) == nil)
    }
}

/// PS-062 and PS-089: draining before suspension, and sync's heavy work off the main thread.
@MainActor
struct SyncLifecycleTests {
    /// Answers pushes like the room, slowly, recording how many were in flight at once.
    final class Room: SyncTransport, @unchecked Sendable {
        let lock = NSLock()
        var inFlight = 0, maxInFlight = 0, pushes: [Int] = []
        var offline = false
        var delay: Duration = .milliseconds(20)
        var onPush: (Int) -> Void = { _ in }

        func send(_ method: String, _ path: String, body: Data?) async throws -> (Data, Int) {
            guard path == "/api/sync" else { return (Data(), 404) }
            if offline { throw URLError(.notConnectedToInternet) }
            let json = try JSONSerialization.jsonObject(with: body!) as! [String: Any]
            let n = (json["changes"] as? [Any])?.count ?? 0
            lock.withLock { inFlight += 1; maxInFlight = max(maxInFlight, inFlight); pushes.append(n) }
            onPush(pushes.count)
            try? await Task.sleep(for: delay)
            lock.withLock { inFlight -= 1 }
            return (try JSONSerialization.data(withJSONObject: ["changes": [], "cursor": pushes.count, "more": false]), 200)
        }
    }

    private func seeded(_ n: Int) throws -> AppDatabase {
        let db = try AppDatabase.inMemory()
        try db.writer.write { db in try db.execute(sql: "INSERT INTO meta (key, value) VALUES ('cursor', ?)", arguments: [JSONValue.int(0).serialized()]) }
        _ = try db.save((0..<n).map { Entity(id: "e\($0)", kind: .stroke, notebookId: "nb", parentId: "s", data: .object(["v": .int(Int64($0))]), hlc: "", deleted: false, dirty: true) })
        return db
    }
    private func dirty(_ db: AppDatabase) throws -> Int { try db.writer.read { try Entity.filter(sql: "dirty = 1").fetchCount($0) } }

    @Test func drainsEveryBatchWithoutOverlappingARoundUnderWay() async throws {
        let db = try seeded(250)
        let room = Room()
        let sync = SyncEngine(db: db, transport: room)
        sync.start()
        await sync.flushForBackground()
        sync.stop()
        #expect(try dirty(db) == 0)
        #expect(room.maxInFlight == 1)
        #expect(room.pushes.filter { $0 > 0 }.reduce(0, +) == 250)
        #expect(Array(room.pushes.filter { $0 > 0 }.prefix(3)) == [100, 100, 50])
    }

    @Test func stopsBetweenBatchesWhenTheBackgroundTimeRunsOut() async throws {
        let db = try seeded(250)
        let room = Room()
        let sync = SyncEngine(db: db, transport: room)
        var flush: Task<Void, Never>?
        room.onPush = { n in if n == 1 { flush?.cancel() } }
        flush = Task { await sync.flushForBackground() }
        await flush?.value
        #expect(room.pushes == [100])
        #expect(try dirty(db) == 150)
    }

    @Test func givesUpAtOnceWhenOffline() async throws {
        let db = try seeded(250)
        let room = Room()
        room.offline = true
        let sync = SyncEngine(db: db, transport: room)
        await sync.flushForBackground()
        #expect(sync.status == .offline)
        #expect(try dirty(db) == 250)
    }

    @Test func encodesDecodesAndAppliesOffTheMainThread() async throws {
        let db = try seeded(100)
        let probes = Probes()
        SyncEngine.workProbe = { probes.add($0) }
        defer { SyncEngine.workProbe = nil }
        let sync = SyncEngine(db: db, transport: Room())
        _ = try await sync.syncOnce()
        let wire: (String, Int64) -> [String: Any] = { id, n in
            ["id": id, "kind": "stroke", "notebookId": "nb", "parentId": "s", "data": ["v": n], "hlc": "\(1_800_000_000_000 + n)-0000-mac", "deleted": 0]
        }
        // Socket frames, in order: the second continues from the first, so a reorder would be a gap.
        let cursor = try db.cursor()
        for (i, id) in ["r1", "r2", "r3"].enumerated() {
            let frame: [String: Any] = ["t": "rows", "from": cursor + Int64(i), "to": cursor + Int64(i) + 1, "changes": [wire(id, Int64(i))]]
            sync.enqueueRows(String(data: try JSONSerialization.data(withJSONObject: frame), encoding: .utf8)!)
        }
        for _ in 0..<200 where try db.cursor() != cursor + 3 { try await Task.sleep(for: .milliseconds(10)) }
        #expect(try db.cursor() == cursor + 3)
        let arrived = try await db.writer.read { try Entity.filter(keys: ["r1", "r2", "r3"]).fetchCount($0) }
        #expect(arrived == 3)
        #expect(!probes.values.isEmpty)
        #expect(!probes.values.contains(true))
    }

    final class Probes: @unchecked Sendable {
        let lock = NSLock()
        var values: [Bool] = []
        func add(_ v: Bool) { lock.withLock { values.append(v) } }
    }
}
