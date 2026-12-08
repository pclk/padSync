import Foundation
import GRDB
import Testing
import PadModel
@testable import PadData

struct HLCTests {
    @Test func encodesLikeTheWebClock() {
        #expect(HLC.encode(wall: 1_732_000_000_000, counter: 7, device: "abc12345") == "1732000000000-0007-abc12345")
        #expect(HLC.decode("1732000000000-0007-abc12345")! == (1_732_000_000_000, 7))
        #expect(HLC.decode("garbage") == nil)
        #expect(HLC.device("1732000000000-0007-ab-cd") == "ab-cd")
    }

    @Test func staysMonotonicWithinAMillisecond() {
        let clock = HLC(device: "d", clock: { 1_000_000_000_000 })
        let a = clock.now(), b = clock.now()
        #expect(a == "1000000000000-0000-d")
        #expect(b == "1000000000000-0001-d")
        #expect(HLC.isNewer(b, than: a))
    }

    @Test func observingARemoteStampMovesPastIt() {
        let clock = HLC(device: "d", clock: { 1_000_000_000_000 })
        clock.observe("1000000005000-0003-other")
        #expect(clock.now() == "1000000005000-0004-d")
    }
}

struct JSONValueTests {
    @Test func keepsIntsDoublesAndBoolsApart() throws {
        let v = try JSONValue.parse(Data(#"{"a":1,"b":1.5,"c":true,"d":null,"e":[0,"x"],"t":1732000000000}"#.utf8))
        #expect(v["a"] == .int(1))
        #expect(v["b"] == .double(1.5))
        #expect(v["c"] == .bool(true))
        #expect(v["d"] == .null)
        #expect(v["e"] == .array([.int(0), .string("x")]))
        #expect(v["t"]?.int == 1_732_000_000_000)
        #expect(try JSONValue.parse(v.serialized()) == v)
    }
}

struct StoreTests {
    func stroke(_ id: String, hlc: String = "") -> Entity {
        Entity(id: id, kind: .stroke, notebookId: "nb", parentId: "s1", data: .object(["tool": .string("pen")]),
               hlc: hlc, deleted: false, dirty: false)
    }

    @Test func savingStampsAndMarksDirty() throws {
        let db = try AppDatabase.inMemory()
        let saved = try db.save([stroke("a")])
        #expect(saved[0].dirty)
        #expect(HLC.device(saved[0].hlc) == db.device)
        let batch = try db.pendingBatch(entityLimit: 100, eventLimit: 500)
        #expect(batch.entities.map(\.id) == ["a"])
        #expect(batch.since == 0)
    }

    @Test func acknowledgesOnlyWhatWasNotRewrittenInFlight() throws {
        let db = try AppDatabase.inMemory()
        try db.save([stroke("a"), stroke("b")])
        let batch = try db.pendingBatch(entityLimit: 100, eventLimit: 500)
        try db.save([stroke("b")]) // edited again while the request was out
        _ = try db.applySync(sent: batch, changes: [], cursor: 42)
        let left = try db.pendingBatch(entityLimit: 100, eventLimit: 500)
        #expect(left.entities.map(\.id) == ["b"])
        #expect(left.since == 42)
    }

    @Test func remoteRowsApplyOnlyWhenNewer() throws {
        let db = try AppDatabase.inMemory()
        let mine = try db.save([stroke("a")])[0]
        let older = stroke("a", hlc: "0000000000001-0000-zz")
        let newer = stroke("b", hlc: "9999999999999-0000-zz")
        let applied = try db.applySync(sent: .init(since: 0, entities: [], events: []), changes: [older, newer], cursor: 5)
        #expect(applied.map(\.id) == ["b"])
        let summary = try db.writer.read { try AppDatabase.notebookSummary($0, id: "nb") }
        #expect(summary.strokeCounts["s1"] == 2)
        // The clock moved past the remote stamp, so the next local write still wins.
        let next = try db.save([stroke("a")])[0]
        #expect(HLC.isNewer(next.hlc, than: newer.hlc))
        #expect(HLC.isNewer(next.hlc, than: mine.hlc))
    }
}

struct LatestNotebookTests {
    func row(_ id: String, _ kind: Entity.Kind, notebook: String, hlc: String, deleted: Bool = false) -> Entity {
        Entity(id: id, kind: kind, notebookId: notebook, parentId: "", data: .object([:]), hlc: hlc, deleted: deleted, dirty: false)
    }

    @Test func picksTheNotebookWithTheNewestEditAnywhereInIt() throws {
        let db = try AppDatabase.inMemory()
        let rows = [
            row("a", .notebook, notebook: "a", hlc: "1000000000003-0000-mac"), // renamed last, but...
            row("b", .notebook, notebook: "b", hlc: "1000000000001-0000-mac"),
            row("b-ink", .stroke, notebook: "b", hlc: "1000000000005-0000-mac"), // ...b has newer ink
            row("a-look", .presence, notebook: "a", hlc: "1000000000009-0000-ipad"), // looking isn't editing
            row("c", .notebook, notebook: "c", hlc: "1000000000008-0000-mac", deleted: true),
        ]
        _ = try db.applySync(sent: .init(since: 0, entities: [], events: []), changes: rows, cursor: 1)
        #expect(try db.writer.read { try AppDatabase.latestNotebookId($0) } == "b")
    }

    @Test func noNotebooksMeansNothingToOpen() throws {
        let db = try AppDatabase.inMemory()
        #expect(try db.writer.read { try AppDatabase.latestNotebookId($0) } == nil)
    }
}

/// Answers /api/sync from a script and records what was sent.
final class StubTransport: SyncTransport, @unchecked Sendable {
    var responses: [(Int, [String: Any])]
    var sent: [[String: Any]] = []

    init(_ responses: [(Int, [String: Any])]) { self.responses = responses }

    func send(_ method: String, _ path: String, body: Data?) async throws -> (Data, Int) {
        guard path == "/api/sync" else { return (Data(), 404) }
        sent.append(try JSONSerialization.jsonObject(with: body!) as! [String: Any])
        let (code, json) = responses.isEmpty ? (200, ["changes": [], "cursor": 0, "more": false]) : responses.removeFirst()
        return (try JSONSerialization.data(withJSONObject: json), code)
    }
}

@MainActor
struct SyncEngineTests {
    @Test func pushesDirtyRowsAndAppliesThePull() async throws {
        let db = try AppDatabase.inMemory()
        try db.save([Entity(id: "a", kind: .stroke, notebookId: "nb", parentId: "s1", data: .object([:]), hlc: "", deleted: false, dirty: false)])
        let remote: [String: Any] = ["id": "s1", "kind": "section", "notebookId": "nb", "parentId": "",
                                     "data": ["order": 1, "blocks": []], "hlc": "9999999999999-0000-web", "deleted": 0]
        let transport = StubTransport([(200, ["changes": [remote], "cursor": 7, "more": false])])
        let engine = SyncEngine(db: db, transport: transport)

        #expect(try await engine.syncOnce() == false)
        #expect(engine.status == .synced)
        let sent = transport.sent[0]
        #expect(sent["since"] as? Int == 0)
        let change = (sent["changes"] as! [[String: Any]])[0]
        #expect(change["id"] as? String == "a")
        #expect(change["deleted"] as? Int == 0)
        #expect(change["dirty"] == nil)
        let after = try db.pendingBatch(entityLimit: 100, eventLimit: 500)
        #expect(after.entities.isEmpty)
        #expect(after.since == 7)
        let summary = try await db.writer.read { try AppDatabase.notebookSummary($0, id: "nb") }
        #expect(summary.sections.map(\.id) == ["s1"])
    }

    @Test func reportsSignedOutAndKeepsWrites() async throws {
        let db = try AppDatabase.inMemory()
        try db.save([Entity(id: "a", kind: .stroke, notebookId: "nb", parentId: "s1", data: .object([:]), hlc: "", deleted: false, dirty: false)])
        let engine = SyncEngine(db: db, transport: StubTransport([(401, ["error": "unauthorized"])]))
        #expect(try await engine.syncOnce() == false)
        #expect(engine.status == .needsLogin)
        #expect(try db.pendingBatch(entityLimit: 100, eventLimit: 500).entities.count == 1)
    }

    @Test func asksForAnotherRoundWhenTheServerHasMore() async throws {
        let db = try AppDatabase.inMemory()
        let engine = SyncEngine(db: db, transport: StubTransport([(200, ["changes": [], "cursor": 200, "more": true])]))
        #expect(try await engine.syncOnce() == true)
    }

    private static func wire(_ id: String, _ hlc: String) -> [String: Any] {
        ["id": id, "kind": "stroke", "notebookId": "nb", "parentId": "s1", "data": ["pts": [1]], "hlc": hlc, "deleted": 0]
    }

    @Test func aStoreThatNeverSyncedCatchesUpFromASnapshot() async throws {
        let db = try AppDatabase.inMemory()
        let kinds = AppDatabase.SnapshotProgress.priorityKinds
        let card: [String: Any] = ["id": "c", "kind": "card", "notebookId": "deck", "parentId": "", "data": ["front": "Q"], "hlc": "0003", "deleted": 0]
        let transport = SnapshotStub([
            // FT-042: the deck first, alone…
            ["upto": 5, "after": 5, "done": true, "changes": [card]],
            // …then everything to the same head (the card again, ignored).
            ["upto": 5, "after": 3, "done": false, "changes": [Self.wire("a", "0001")]],
            ["upto": 5, "after": 5, "done": true, "changes": [Self.wire("b", "0002"), card]],
        ])
        let engine = SyncEngine(db: db, transport: transport)
        #expect(try await engine.snapshotOnce() == true)
        // The card is here, no ink yet, and the cursor waits for the whole snapshot.
        #expect(try await db.writer.read { try String.fetchAll($0, sql: "SELECT id FROM entity") } == ["c"])
        #expect(try db.snapshotProgress() == .init(after: 0, upto: 5, fresh: true))
        #expect(try db.cursor() == 0)
        #expect(try await engine.snapshotOnce() == true)
        #expect(try db.snapshotProgress() == .init(after: 3, upto: 5, fresh: true))
        #expect(try await engine.snapshotOnce() == true)
        #expect(try await engine.snapshotOnce() == nil)
        #expect(transport.paths == ["/api/sync/snapshot?after=0&fresh=1&kinds=\(kinds.joined(separator: ","))", "/api/sync/snapshot?after=0&upto=5&fresh=1", "/api/sync/snapshot?after=3&upto=5&fresh=1"])
        #expect(try db.cursor() == 5)
        let ids = try await db.writer.read { try String.fetchAll($0, sql: "SELECT id FROM entity ORDER BY id") }
        #expect(ids == ["a", "b", "c"])
    }

    @Test func aStoreHoldingServerRowsKeepsDeletedInk() throws {
        let db = try AppDatabase.inMemory()
        // A row from the server, but no cursor: a store whose cursor was reset.
        try db.writer.write { try Entity(id: "a", kind: .stroke, notebookId: "nb", parentId: "s1", data: .object([:]),
                                         hlc: "0001", deleted: false, dirty: false).insert($0) }
        #expect(try db.snapshotProgress()?.fresh == false)
    }

    @Test func farBehindSwitchesToASnapshotFromTheCursor() async throws {
        let db = try AppDatabase.inMemory()
        let engine = SyncEngine(db: db, transport: StubTransport([(200, ["changes": [], "cursor": 100, "more": false, "head": 50_000])]))
        #expect(try await engine.syncOnce() == true)
        #expect(try db.snapshotProgress() == .init(after: 100, upto: nil, fresh: false))
    }

    @Test func anOlderServerFallsBackToTheOrdinaryPull() async throws {
        let db = try AppDatabase.inMemory()
        let engine = SyncEngine(db: db, transport: StubTransport([]))
        #expect(try await engine.snapshotOnce() == true)
        #expect(try await engine.snapshotOnce() == nil)
        #expect(try db.cursor() == 0)
    }
}

/// Answers GET /api/sync/snapshot with the given replies, in order.
final class SnapshotStub: SyncTransport, @unchecked Sendable {
    var replies: [[String: Any]]
    var paths: [String] = []

    init(_ replies: [[String: Any]]) { self.replies = replies }

    func send(_ method: String, _ path: String, body: Data?) async throws -> (Data, Int) {
        guard path.hasPrefix("/api/sync/snapshot"), !replies.isEmpty else { return (Data(), 404) }
        paths.append(path)
        return (try JSONSerialization.data(withJSONObject: replies.removeFirst()), 200)
    }
}

/// Collects the SQL a database runs.
final class SQLLog: @unchecked Sendable {
    private let lock = NSLock()
    private var lines: [String] = []
    func append(_ sql: String) { lock.withLock { lines.append(sql) } }
    func reset() { lock.withLock { lines.removeAll() } }
    var all: [String] { lock.withLock { lines } }
}

/// PS-088: the editor's notebook observation reads the notebook's row only.
struct NotebookMetaTests {
    func row(_ id: String, _ kind: Entity.Kind, parent: String = "", data: [String: JSONValue] = [:], hlc: String, deleted: Bool = false) -> Entity {
        Entity(id: id, kind: kind, notebookId: "nb", parentId: parent, data: .object(data), hlc: hlc, deleted: deleted, dirty: false)
    }

    @Test func inkDoesNotWakeTheEditorsNotebookObservation() async throws {
        let log = SQLLog()
        var config = Configuration()
        config.prepareDatabase { db in db.trace { log.append("\($0)") } }
        let db = try AppDatabase(DatabaseQueue(configuration: config))
        func sync(_ rows: [Entity], _ cursor: Int64) throws {
            _ = try db.applySync(sent: .init(since: 0, entities: [], events: []), changes: rows, cursor: cursor)
        }
        try sync([row("nb", .notebook, data: ["title": .string("Maths")], hlc: "1000000000001-0000-mac"),
                  row("s1", .section, hlc: "1000000000001-0001-mac")], 1)
        var values = db.observeNotebookMeta(id: "nb").makeAsyncIterator()
        let first = try await values.next()
        #expect(first?.title == "Maths")
        #expect(first?.deleted == false)
        log.reset()
        for i in 0..<20 {
            try sync([row("k\(i)", .stroke, parent: "s1", hlc: String(format: "1000000000002-%04d-mac", i))], Int64(2 + i))
        }
        try sync([row("nb", .notebook, data: ["title": .string("Algebra"), "reading": .string("book")], hlc: "1000000000003-0000-mac")], 30)
        // The next value is the rename: the strokes emitted nothing.
        let renamed = try await values.next()
        #expect(renamed?.title == "Algebra")
        #expect(renamed?.notebook?.data["reading"] == .string("book"))
        // None of the old summary's section or stroke-count queries ran.
        #expect(!log.all.contains { $0.contains("GROUP BY parentId") || $0.contains("kind = 'section' AND deleted = 0") })
        try sync([row("nb", .notebook, data: ["title": .string("Algebra")], hlc: "1000000000004-0000-mac", deleted: true)], 31)
        let deleted = try await values.next()
        #expect(deleted?.deleted == true)
        #expect(deleted?.notebook == nil)
    }
}
