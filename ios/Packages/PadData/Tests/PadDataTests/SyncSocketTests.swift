import Foundation
import Testing
import PadModel
@testable import PadData

/// Plays the sync room: records what the socket sends and replies on cue.
@MainActor
final class FakeRoom: RoomConnection {
    var onText: (String) -> Void = { _ in }
    var onClose: (String) -> Void = { _ in }
    var sent: [String] = []
    var opened: URLRequest?
    var closed = false

    func open(_ request: URLRequest) { opened = request }
    func send(_ text: String) { sent.append(text) }
    func close() { closed = true }

    /// The last sync request the socket sent, decoded.
    var lastSync: [String: Any]? {
        sent.reversed().lazy.compactMap { text -> [String: Any]? in
            guard let data = text.data(using: .utf8), let msg = try? JSONSerialization.jsonObject(with: data) as? [String: Any], msg["t"] as? String == "sync" else { return nil }
            return msg
        }.first
    }

    func reply(_ json: [String: Any]) {
        onText(String(data: try! JSONSerialization.data(withJSONObject: json), encoding: .utf8)!)
    }
}

@MainActor
struct SyncSocketTests {
    func live() async throws -> (SyncSocket, FakeRoom) {
        let room = FakeRoom()
        let socket = SyncSocket(makeConnection: { room }, makeRequest: { URLRequest(url: URL(string: "wss://sync.test/ws")!) })
        socket.active = true
        try await waitUntil { room.opened != nil }
        room.onText("pong")
        #expect(socket.isLive)
        return (socket, room)
    }

    func waitUntil(_ condition: () -> Bool) async throws {
        for _ in 0..<200 where !condition() { try await Task.sleep(for: .milliseconds(5)) }
        #expect(condition())
    }

    @Test func opensWithTheSessionAndGoesLiveOnTheFirstFrame() async throws {
        let (socket, room) = try await live()
        #expect(room.opened?.url?.absoluteString == "wss://sync.test/ws")
        #expect(socket.status == .live)
    }

    @Test func aRequestGetsItsReply() async throws {
        let (socket, room) = try await live()
        async let reply = socket.request(["since": 3, "changes": [], "events": []])
        try await waitUntil { room.lastSync != nil }
        let id = room.lastSync!["id"] as! String
        #expect((room.lastSync!["body"] as? [String: Any])?["since"] as? Int == 3)
        room.reply(["t": "sync", "id": id, "changes": [], "cursor": 9, "more": false])
        let data = try #require(try await reply)
        let json = try JSONSerialization.jsonObject(with: data) as! [String: Any]
        #expect(json["cursor"] as? Int == 9)
    }

    @Test func aRefusedBatchThrowsRefused() async throws {
        let (socket, room) = try await live()
        let reply = Task { try await socket.request(["since": 0, "changes": [], "events": []]) }
        try await waitUntil { room.lastSync != nil }
        // As the room writes it (worker/src/room.ts): status straight after id. A dictionary
        // serialised here would put the keys in any order, which the reply's fast path doesn't read.
        room.onText(#"{"t":"sync","id":"\#(room.lastSync!["id"] as! String)","status":400,"error":"bad"}"#)
        await #expect(throws: SyncSocket.Refused.self) { _ = try await reply.value }
    }

    @Test func aDroppedSocketFailsItsRequestAndFallsBack() async throws {
        let (socket, room) = try await live()
        let reply = Task { try await socket.request(["since": 0, "changes": [], "events": []]) }
        try await waitUntil { room.lastSync != nil }
        room.onClose("network lost")
        await #expect(throws: SyncSocket.Dropped.self) { _ = try await reply.value }
        #expect(socket.status == .fallback)
        #expect(try await socket.request(["since": 0]) == nil)
    }

    @Test func deliversOtherDevicesRows() async throws {
        let (socket, room) = try await live()
        var got: [RoomRows] = []
        socket.onRows = { got.append($0) }
        room.reply(["t": "rows", "from": 4, "to": 5, "changes": [["id": "a", "kind": "stroke", "notebookId": "nb", "parentId": "s",
                                                               "data": [:], "hlc": "0000000000001-0000-web", "deleted": 0]]])
        #expect(got.map(\.to) == [5])
        #expect(got.first?.changes.map(\.id) == ["a"])
    }

    @Test func goingToTheBackgroundClosesIt() async throws {
        let (socket, room) = try await live()
        socket.active = false
        #expect(room.closed)
        #expect(socket.status == .suspended)
    }
}

@MainActor
struct SyncEngineSocketTests {
    func stroke(_ id: String, hlc: String) -> Entity {
        Entity(id: id, kind: .stroke, notebookId: "nb", parentId: "s1", data: .object([:]), hlc: hlc, deleted: false, dirty: false)
    }

    @Test func syncsOverTheSocketInsteadOfHTTP() async throws {
        let db = try AppDatabase.inMemory()
        try db.save([stroke("mine", hlc: "")])
        let transport = StubTransport([])
        let engine = SyncEngine(db: db, transport: transport)
        let (socket, room) = try await SyncSocketTests().live()
        engine.socket = socket
        async let more = engine.syncOnce()
        try await SyncSocketTests().waitUntil { room.lastSync != nil }
        room.reply(["t": "sync", "id": room.lastSync!["id"] as! String, "changes": [], "cursor": 6, "more": false])
        #expect(try await more == false)
        #expect(transport.sent.isEmpty)
        let after = try db.pendingBatch(entityLimit: 100, eventLimit: 500)
        #expect(after.entities.isEmpty)
        #expect(after.since == 6)
    }

    @Test func appliesRowsThatContinueFromTheCursorAndNotAfterAGap() throws {
        let db = try AppDatabase.inMemory()
        _ = try db.applySync(sent: .init(since: 0, entities: [], events: []), changes: [], cursor: 10)
        guard case .gap = try db.applyRows(from: 12, to: 13, changes: [stroke("late", hlc: "0000000000005-0000-web")]) else { Issue.record("expected a gap"); return }
        guard case .applied(let rows) = try db.applyRows(from: 10, to: 12, changes: [stroke("a", hlc: "0000000000006-0000-web")]) else { Issue.record("expected applied"); return }
        #expect(rows.map(\.id) == ["a"])
        guard case .stale = try db.applyRows(from: 8, to: 11, changes: []) else { Issue.record("expected stale"); return }
        #expect(try db.pendingBatch(entityLimit: 100, eventLimit: 500).since == 12)
    }

    @Test func aReplyNeverMovesTheCursorBack() throws {
        let db = try AppDatabase.inMemory()
        _ = try db.applySync(sent: .init(since: 0, entities: [], events: []), changes: [], cursor: 10)
        _ = try db.applyRows(from: 10, to: 20, changes: [])
        _ = try db.applySync(sent: .init(since: 10, entities: [], events: []), changes: [], cursor: 12)
        #expect(try db.pendingBatch(entityLimit: 100, eventLimit: 500).since == 20)
    }
}
