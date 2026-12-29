import Foundation
import PadModel
import GRDB

/// The native offline store: entities, the event log and a little metadata, in SQLite under
/// Application Support (iOS never evicts it, unlike a PWA's IndexedDB). Same tables as the
/// Dexie database in src/lib/db.ts.
public final class AppDatabase: Sendable {
    public let writer: any DatabaseWriter
    public let hlc: HLC

    public init(_ writer: any DatabaseWriter) throws {
        self.writer = writer
        try Self.migrator.migrate(writer)
        let existing = try writer.read { db in
            (
                device: try Self.meta(db, "device")?.string,
                // Range predicate >= '0' AND < ':' enables a direct B-tree index seek on entity_hlc
                // (unlike leading-bracket GLOB '[0-9]...'), and HLC.isValid filters exact format below.
                newest: try String.fetchAll(db, sql: "SELECT hlc FROM entity WHERE hlc >= '0' AND hlc < ':' ORDER BY hlc DESC LIMIT 16")
            )
        }
        let device: String
        if let id = existing.device {
            device = id
        } else {
            device = try writer.write { db in
                if let id = try Self.meta(db, "device")?.string { return id }
                let id = Self.newDeviceId()
                try Self.setMeta(db, "device", .string(id))
                return id
            }
        }
        hlc = HLC(device: device)
        // The clock must not run behind anything already stored, or a new write could lose to it.
        // Valid stamps only: a malformed historic one can sort above every real clock.
        if let newest = existing.newest.first(where: HLC.isValid) { hlc.observe(newest) }
    }

    public var device: String { hlc.device }

    public static func openShared() throws -> AppDatabase {
        #if DEBUG
        if StoreFaults.failOpen { throw StoreFaults.Injected() }
        #endif
        let folder = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
        return try open(at: folder.appendingPathComponent(fileName))
    }

    /// The store's file in Application Support. Kept from the first native build: renaming it
    /// would strand every install's data.
    public static let fileName = "padsync.sqlite"

    /// The store in the file at `url`, migrated in place to the current schema.
    public static func open(at url: URL) throws -> AppDatabase {
        var config = Configuration()
        config.label = "padsync"
        return try AppDatabase(try DatabasePool(path: url.path, configuration: config))
    }

    public static func inMemory() throws -> AppDatabase {
        try AppDatabase(DatabaseQueue())
    }

    /// Stands in when the real store can't open (AppModel.storageError): empty, and every write
    /// fails, so nothing — the editor, the web's store bridge, a sync — can look saved while it lives
    /// only in memory. An empty schema in a temporary file, opened read-only: `PRAGMA query_only`
    /// isn't enough, since GRDB turns it off again after each read on a queue.
    public static func unavailable() throws -> AppDatabase {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("padsync-unavailable-\(UUID().uuidString).sqlite")
        _ = try AppDatabase(DatabaseQueue(path: file.path))
        var config = Configuration()
        config.readonly = true
        return try AppDatabase(DatabaseQueue(path: file.path, configuration: config))
    }

    /// 8 base-36 characters, like deviceId() in src/lib/db.ts.
    public static func newDeviceId() -> String {
        let alphabet = Array("0123456789abcdefghijklmnopqrstuvwxyz")
        return String((0..<8).map { _ in alphabet.randomElement()! })
    }

    private static var migrator: DatabaseMigrator {
        var m = DatabaseMigrator()
        m.registerMigration("v1") { db in
            try db.create(table: "entity") { t in
                t.primaryKey("id", .text)
                t.column("kind", .text).notNull()
                t.column("notebookId", .text).notNull()
                t.column("parentId", .text).notNull()
                t.column("data", .blob).notNull()
                t.column("hlc", .text).notNull()
                t.column("deleted", .boolean).notNull()
                t.column("dirty", .boolean).notNull()
            }
            try db.create(index: "entity_dirty", on: "entity", columns: ["dirty"])
            try db.create(index: "entity_notebook", on: "entity", columns: ["notebookId", "kind"])
            try db.create(index: "entity_parent", on: "entity", columns: ["parentId", "kind", "deleted"])
            try db.create(table: "event") { t in
                t.primaryKey("id", .text)
                t.column("notebookId", .text).notNull()
                t.column("sectionId", .text)
                t.column("type", .text).notNull()
                t.column("t", .integer).notNull()
                t.column("device", .text).notNull()
                t.column("data", .blob).notNull()
                t.column("synced", .boolean).notNull()
            }
            try db.create(index: "event_synced", on: "event", columns: ["synced"])
            try db.create(table: "meta") { t in
                t.primaryKey("key", .text)
                t.column("value", .blob).notNull()
            }
        }
        // Answers "which notebook was edited last" from each notebook's newest row
        // ([notebookId+hlc] in src/lib/db.ts).
        m.registerMigration("v2") { db in
            try db.create(index: "entity_notebook_hlc", on: "entity", columns: ["notebookId", "hlc"])
        }
        // The words in each section's ink, read on this iPad for search (HandwritingIndex). Never synced.
        m.registerMigration("v3") { db in
            try db.create(table: "inkText") { t in
                t.primaryKey("sectionId", .text)
                t.column("notebookId", .text).notNull()
                t.column("text", .text).notNull()
                t.column("stamp", .text).notNull()
            }
        }
        // Every notebook's rows of one kind (StoreBridge `list` without a notebook: all cards).
        m.registerMigration("v4") { db in
            try db.create(index: "entity_kind", on: "entity", columns: ["kind"])
        }
        // A section's newest stroke stamp, erased strokes included, in one seek
        // (HandwritingIndex.stale on every foreground).
        m.registerMigration("v5") { db in
            try db.create(index: "entity_parent_kind_hlc", on: "entity", columns: ["parentId", "kind", "hlc"])
        }
        // Page history (Store/History.swift, FT-014): the version of a row each local rewrite
        // replaced (db.revisions in src/lib/db.ts). Never synced; the room keeps its own.
        m.registerMigration("v6") { db in
            try db.create(table: "revision") { t in
                t.column("entityId", .text).notNull()
                t.column("hlc", .text).notNull()
                t.column("kind", .text).notNull()
                t.column("notebookId", .text).notNull()
                t.column("parentId", .text).notNull()
                t.column("data", .blob).notNull()
                t.column("deleted", .boolean).notNull()
                t.column("savedAt", .double).notNull()
                t.primaryKey(["entityId", "hlc"])
            }
            try db.create(index: "revision_entity_saved", on: "revision", columns: ["entityId", "savedAt"])
            try db.create(index: "revision_parent", on: "revision", columns: ["parentId"])
            try db.create(index: "revision_saved", on: "revision", columns: ["savedAt"])
        }
        // Index entity(hlc) for O(1) launch HLC seeding and entity(notebookId, parentId) for fast page history.
        m.registerMigration("v7") { db in
            try db.create(index: "entity_hlc", on: "entity", columns: ["hlc"])
            try db.create(index: "entity_notebook_parent", on: "entity", columns: ["notebookId", "parentId"])
        }
        return m
    }

    // MARK: Metadata

    public static func meta(_ db: Database, _ key: String) throws -> JSONValue? {
        try Data.fetchOne(db, sql: "SELECT value FROM meta WHERE key = ?", arguments: [key]).map(JSONValue.parse)
    }

    public static func setMeta(_ db: Database, _ key: String, _ value: JSONValue) throws {
        try db.execute(sql: "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", arguments: [key, value.serialized()])
    }

    public func cursor() throws -> Int64 {
        try writer.read { db in try Self.meta(db, "cursor")?.int ?? 0 }
    }

    /// The room's mark for the stored cursor (worker/src/core.ts CursorMark), if it gave one for that
    /// very seq. Sent with `since`: a room put back from an older copy, then pushed past the cursor,
    /// no longer has that write there, and answers with a reset.
    static func cursorMark(_ db: Database, cursor: Int64) throws -> CursorMark? {
        guard case .object(let o) = try meta(db, "cursorMark"), o["seq"]?.int == cursor,
              let id = o["id"]?.string, let hlc = o["hlc"]?.string else { return nil }
        return CursorMark(id: id, hlc: hlc)
    }

    /// Keeps the room's mark for `given` when the cursor was set to that seq.
    static func keepMark(_ db: Database, cursor: Int64, given: Int64, _ mark: CursorMark?) throws {
        guard let mark, cursor == given else { return }
        try setMeta(db, "cursorMark", .object(["seq": .int(given), "id": .string(mark.id), "hlc": .string(mark.hlc)]))
    }

    // MARK: Local writes

    /// Stamps each entity with a fresh clock, marks it dirty and stores it. Returns what was written.
    @discardableResult
    public func save(_ entities: [Entity]) throws -> [Entity] {
        try save(entities, validating: { _ in })
    }

    /// Validate a snapshot (e.g. an open crop or text draft) in the same transaction as the
    /// write, so an incoming sync cannot change the row between the check and the edit.
    @discardableResult
    public func save(_ entities: [Entity], validating validate: @Sendable (Database) throws -> Void) throws -> [Entity] {
        #if DEBUG
        if StoreFaults.failSaves > 0 {
            StoreFaults.failSaves -= 1
            throw StoreFaults.Injected()
        }
        #endif
        return try writer.write { db in
            try validate(db)
            let now = Date().timeIntervalSince1970 * 1000
            if entities.count > 1 {
                let historyIds = entities.compactMap { Self.historyKinds.contains($0.kind) ? $0.id : nil }
                if !historyIds.isEmpty { try Self.keepRevisions(db, ids: historyIds, now: now) }
            } else if let first = entities.first, Self.historyKinds.contains(first.kind) {
                try Self.keepRevision(db, id: first.id, now: now)
            }
            let upsert = try db.cachedStatement(sql: """
                INSERT OR REPLACE INTO entity (id, kind, notebookId, parentId, data, hlc, deleted, dirty)
                VALUES (?, ?, ?, ?, ?, ?, ?, 1)
                """)
            let stamps = hlc.nowBatch(count: entities.count)
            var saved: [Entity] = []
            saved.reserveCapacity(entities.count)
            for (idx, var e) in entities.enumerated() {
                e.hlc = stamps[idx]
                e.dirty = true
                try upsert.execute(arguments: [
                    e.id, e.kind.rawValue, e.notebookId, e.parentId,
                    e.data.serialized(), e.hlc, e.deleted,
                ])
                saved.append(e)
            }
            return saved
        }
    }

    public func log(_ event: PadEvent) throws {
        try writer.write { db in try event.insert(db, onConflict: .ignore) }
    }

    // MARK: Sync

    public struct Batch: Sendable {
        public init(since: Int64, entities: [Entity], events: [PadEvent], mark: CursorMark? = nil) {
            self.since = since; self.entities = entities; self.events = events; self.mark = mark
        }
        public var since: Int64
        /// The room's mark for `since`, when it gave one.
        public var mark: CursorMark?
        public var entities: [Entity]
        public var events: [PadEvent]
        public var isEmpty: Bool { entities.isEmpty && events.isEmpty }
    }

    /// The largest row the room stores (worker/src/core.ts MAX_ROW_BYTES): a bigger one is refused.
    public static let maxRowBytes = 6_000_000

    /// Up to `entityLimit` unacknowledged entities and `eventLimit` unsent events, with the pull cursor.
    /// Rows in the quarantine (too large to sync) are left out, so they never hold up the others.
    public func pendingBatch(entityLimit: Int, eventLimit: Int) throws -> Batch {
        try writer.read { db in
            let held = try Self.quarantine(db)
            let read = try Entity.filter(sql: "dirty = 1").limit(entityLimit + held.count).fetchAll(db)
            let since = try Self.meta(db, "cursor")?.int ?? 0
            return Batch(since: since,
                         entities: Array(read.filter { held[$0.id] != $0.hlc }.prefix(entityLimit)),
                         events: try PadEvent.filter(sql: "synced = 0").limit(eventLimit).fetchAll(db),
                         mark: try Self.cursorMark(db, cursor: since))
        }
    }

    // Rows too large to sync wait in meta "quarantine" (id → the stamp that was too large) instead of
    // failing every push; edited again (a new stamp), a row gets another try. src/lib/sync.ts does the same.
    public static func quarantine(_ db: Database) throws -> [String: String] {
        guard case .object(let o) = try meta(db, "quarantine") ?? .object([:]) else { return [:] }
        return o.compactMapValues(\.string)
    }

    /// Raw dirty entity row for zero-parse sync push encoding.
    struct RawEntityRow: Sendable {
        var id: String
        var kind: Entity.Kind
        var notebookId: String
        var parentId: String
        var dataBlob: Data
        var hlc: String
        var deleted: Bool
    }

    struct RawEventRow: Sendable {
        var id: String
        var notebookId: String
        var sectionId: String?
        var type: String
        var t: Int64
        var device: String
        var dataBlob: Data
    }

    struct RawPendingBatch: Sendable {
        var since: Int64
        var entities: [RawEntityRow]
        var events: [RawEventRow]
        var mark: CursorMark?
        var generation: String?
        var heldCount: Int
    }

    /// Reads pending dirty rows keeping `data` as raw UTF-8 JSON BLOBs to avoid parse/re-encode overhead.
    func pendingRawBatch(entityLimit: Int, eventLimit: Int) throws -> RawPendingBatch {
        try writer.read { db in
            let held = try Self.quarantine(db)
            let entityRows = try Row.fetchAll(
                db,
                sql: "SELECT id, kind, notebookId, parentId, data, hlc, deleted FROM entity WHERE dirty = 1 LIMIT ?",
                arguments: [entityLimit + held.count]
            )
            var entities: [RawEntityRow] = []
            entities.reserveCapacity(min(entityLimit, entityRows.count))
            for r in entityRows {
                let id: String = r["id"]
                let hlc: String = r["hlc"]
                if held[id] == hlc { continue }
                guard let kindRaw: String = r["kind"], let kind = Entity.Kind(rawValue: kindRaw) else { continue }
                entities.append(RawEntityRow(
                    id: id, kind: kind, notebookId: r["notebookId"], parentId: r["parentId"],
                    dataBlob: r["data"], hlc: hlc, deleted: r["deleted"]
                ))
                if entities.count >= entityLimit { break }
            }
            let eventRows = try Row.fetchAll(
                db,
                sql: "SELECT id, notebookId, sectionId, type, t, device, data FROM event WHERE synced = 0 LIMIT ?",
                arguments: [eventLimit]
            )
            let events = eventRows.map { r in
                RawEventRow(
                    id: r["id"], notebookId: r["notebookId"], sectionId: r["sectionId"],
                    type: r["type"], t: r["t"], device: r["device"], dataBlob: r["data"]
                )
            }
            let since = try Self.meta(db, "cursor")?.int ?? 0
            return RawPendingBatch(
                since: since, entities: entities, events: events,
                mark: try Self.cursorMark(db, cursor: since),
                generation: try Self.meta(db, "generation")?.string,
                heldCount: held.count
            )
        }
    }

    /// Sets rows aside as too large to sync (by id and hlc).
    func quarantinePairs(_ rows: [(id: String, hlc: String)]) throws {
        guard !rows.isEmpty else { return }
        try writer.write { db in
            var held = try Self.quarantine(db)
            for r in rows { held[r.id] = r.hlc }
            try Self.setMeta(db, "quarantine", .object(held.mapValues(JSONValue.string)))
        }
    }

    /// Sets rows aside as too large to sync.
    public func quarantine(_ rows: [Entity]) throws {
        try quarantinePairs(rows.map { ($0.id, $0.hlc) })
    }

    /// How many rows are set aside as too large to sync.
    public func quarantinedCount() throws -> Int {
        try writer.read { db in try Self.quarantine(db).count }
    }

    /// Applies one /api/sync response in a single transaction: acknowledges what was sent
    /// (unless it was rewritten while the request was in flight), stores remote rows newer than
    /// ours and moves the cursor. Returns the remote rows that were applied.
    ///
    /// `reset`: the room was restored or recreated since our cursor (worker/src/core.ts SyncResult),
    /// so its cursor replaces ours. `generation`: the room's, kept to send with the next sync.
    ///
    /// `unacked`: rows the room didn't take this round (a conflict whose winner didn't fit the reply,
    /// or a row refused as too large): they stay dirty.
    public func applySync(sent: Batch, changes: [Entity], cursor: Int64, reset: Bool = false, generation: String? = nil, mark: CursorMark? = nil, unacked: Set<String> = []) throws -> [Entity] {
        try writer.write { db in
            if !sent.entities.isEmpty {
                let ackEntity = try db.cachedStatement(sql: "UPDATE entity SET dirty = 0 WHERE id = ? AND hlc = ?")
                for e in sent.entities where !unacked.contains(e.id) {
                    try ackEntity.execute(arguments: [e.id, e.hlc])
                }
            }
            if !sent.events.isEmpty {
                let ackEvent = try db.cachedStatement(sql: "UPDATE event SET synced = 1 WHERE id = ?")
                for e in sent.events {
                    try ackEvent.execute(arguments: [e.id])
                }
            }
            let applied = try putNewer(db, changes, sent: Dictionary(sent.entities.map { ($0.id, $0.hlc) }, uniquingKeysWith: { $1 }))
            let known = try Self.meta(db, "generation")?.string
            if reset || (known != nil && generation != nil && known != generation) {
                // The old room's numbers mean nothing in this one.
                try Self.setMeta(db, "cursor", .int(cursor))
                try db.execute(sql: "DELETE FROM meta WHERE key = 'snapshot'")
                // What the room took after the copy it was restored from is gone from it but still
                // here: send every row again (sync.ts does the same). One it still has, with the
                // same stamp and content, is a no-op there.
                try db.execute(sql: "UPDATE entity SET dirty = 1 WHERE kind != 'presence'")
            } else {
                // Rows the room sent while this request was out may have moved the cursor past this
                // reply's. Both only ever cover everything up to themselves, so keep the larger.
                let stored = try Self.meta(db, "cursor")?.int ?? 0
                try Self.setMeta(db, "cursor", .int(max(stored, cursor)))
            }
            try Self.keepMark(db, cursor: try Self.meta(db, "cursor")?.int ?? 0, given: cursor, mark)
            if let generation { try Self.setMeta(db, "generation", .string(generation)) }
            return applied
        }
    }

    /// The room generation this store's cursor belongs to.
    public func roomGeneration() throws -> String? {
        try writer.read { db in try Self.meta(db, "generation")?.string }
    }

    /// Stores the rows newer than ours, clean; returns them. Inside the caller's write.
    /// `sent`: what this round pushed (id → hlc). A row coming back with the very stamp we sent is
    /// the room keeping another write that had the same stamp, and its copy wins.
    private func putNewer(_ db: Database, _ changes: [Entity], sent: [String: String] = [:]) throws -> [Entity] {
        guard !changes.isEmpty else { return [] }
        // Batch-fetch existing HLCs in chunks of 400 instead of N individual SELECTs.
        var existing: [String: String] = [:]
        existing.reserveCapacity(changes.count)
        let chunkSize = 400
        var start = 0
        while start < changes.count {
            let end = min(start + chunkSize, changes.count)
            let ids = changes[start..<end].map(\.id)
            let placeholders = Array(repeating: "?", count: ids.count).joined(separator: ",")
            let rows = try Row.fetchCursor(db, sql: "SELECT id, hlc FROM entity WHERE id IN (\(placeholders))", arguments: StatementArguments(ids))
            while let r = try rows.next() {
                existing[r[0] as String] = r[1] as String
            }
            start = end
        }
        let upsert = try db.cachedStatement(sql: """
            INSERT OR REPLACE INTO entity (id, kind, notebookId, parentId, data, hlc, deleted, dirty)
            VALUES (?, ?, ?, ?, ?, ?, ?, 0)
            """)
        var applied: [Entity] = []
        applied.reserveCapacity(changes.count)
        var maxValidHlc: String?
        for var remote in changes {
            let validRemote = HLC.isValid(remote.hlc)
            if validRemote {
                if let cur = maxValidHlc {
                    if HLC.isNewer(remote.hlc, than: cur) { maxValidHlc = remote.hlc }
                } else {
                    maxValidHlc = remote.hlc
                }
            }
            let local = existing[remote.id]
            let wins: Bool
            if let local {
                wins = (validRemote && (!HLC.isValid(local) || HLC.isNewer(remote.hlc, than: local)))
                    || (local == remote.hlc && sent[remote.id] == remote.hlc)
            } else {
                wins = true
            }
            guard wins else { continue }
            remote.dirty = false
            try upsert.execute(arguments: [
                remote.id, remote.kind.rawValue, remote.notebookId, remote.parentId,
                remote.data.serialized(), remote.hlc, remote.deleted,
            ])
            existing[remote.id] = remote.hlc
            applied.append(remote)
        }
        if let maxValidHlc { hlc.observe(maxValidHlc) }
        return try RowMove.remark(db, applied, device: device)
    }

    // MARK: Snapshots

    /// Catching up from GET /api/sync/snapshot (SyncStore.snapshot in worker/src/core.ts) instead
    /// of page by page, kept in meta "snapshot" so a relaunch resumes where it stopped. A port of
    /// snapshotOnce in src/lib/sync.ts.
    public struct SnapshotProgress: Sendable, Equatable {
        /// What a fresh store takes before anything else (FT-042, PRIORITY_KINDS in src/lib/sync.ts):
        /// its library and cards, so a deck can be studied in seconds while the ink still arrives.
        public static let priorityKinds = ["folder", "notebook", "card", "cardstate"]

        /// The first pass, of these kinds only; then the whole snapshot from 0 to the same head.
        public var kinds: [String]?
        public var after: Int64
        /// The room's head when the snapshot began; set by the first reply.
        public var upto: Int64?
        /// Began with nothing from the server here, so deleted ink is left out.
        public var fresh: Bool

        public var json: JSONValue {
            var o: [String: JSONValue] = ["after": .int(after), "upto": upto.map(JSONValue.int) ?? .null, "fresh": .bool(fresh)]
            if let kinds { o["kinds"] = .array(kinds.map(JSONValue.string)) }
            return .object(o)
        }

        public init(after: Int64, upto: Int64?, fresh: Bool, kinds: [String]? = nil) {
            self.after = after
            self.upto = upto
            self.fresh = fresh
            self.kinds = kinds
        }

        public init?(json: JSONValue) {
            guard case .object(let o) = json, let after = o["after"]?.int else { return nil }
            var kinds: [String]?
            if case .array(let xs)? = o["kinds"] { kinds = xs.compactMap(\.string) }
            self.init(after: after, upto: o["upto"]?.int, fresh: o["fresh"]?.bool ?? false, kinds: kinds)
        }
    }

    /// The snapshot under way; a new one if this device never synced; else nil.
    public func snapshotProgress() throws -> SnapshotProgress? {
        try writer.write { db in
            if let saved = try Self.meta(db, "snapshot").flatMap(SnapshotProgress.init(json:)) { return saved }
            guard try Self.meta(db, "cursor") == nil else { return nil }
            // Only a store with no rows from the server can skip deleted ink: one that had them
            // must hear that they were deleted.
            let hasServerRows = try Bool.fetchOne(db, sql: "SELECT EXISTS(SELECT 1 FROM entity WHERE dirty = 0)") ?? false
            let progress = SnapshotProgress(after: 0, upto: nil, fresh: !hasServerRows, kinds: hasServerRows ? nil : SnapshotProgress.priorityKinds)
            try Self.setMeta(db, "snapshot", progress.json)
            return progress
        }
    }

    /// Far behind the room (a long time away): starts a snapshot from the cursor. True if it did.
    public func startSnapshot(ifBehind head: Int64, by gap: Int64) throws -> Bool {
        try writer.write { db in
            let cursor = try Self.meta(db, "cursor")?.int ?? 0
            guard head - cursor > gap, try Self.meta(db, "snapshot") == nil else { return false }
            try Self.setMeta(db, "snapshot", SnapshotProgress(after: cursor, upto: nil, fresh: false).json)
            return true
        }
    }

    /// One snapshot reply: its rows where newer, then where to ask next, or, once done, the cursor
    /// at the snapshot's head.
    /// A reply from another room generation (restored mid-snapshot) starts it again from 0 instead.
    @discardableResult
    public func applySnapshot(_ changes: [Entity], upto: Int64, after: Int64, done: Bool, fresh: Bool, kinds: [String]? = nil, generation: String? = nil, mark: CursorMark? = nil) throws -> [Entity] {
        try writer.write { db in
            let known = try Self.meta(db, "generation")?.string
            if let generation, let known, generation != known {
                try Self.setMeta(db, "generation", .string(generation))
                try Self.setMeta(db, "cursor", .int(0))
                try Self.setMeta(db, "snapshot", SnapshotProgress(after: 0, upto: nil, fresh: false).json)
                return []
            }
            if let generation { try Self.setMeta(db, "generation", .string(generation)) }
            let applied = try putNewer(db, changes)
            if done, kinds != nil {
                // Cards and notebooks are here: now everything, to the same head (the cursor waits for it).
                try Self.setMeta(db, "snapshot", SnapshotProgress(after: 0, upto: upto, fresh: fresh).json)
            } else if done {
                try db.execute(sql: "DELETE FROM meta WHERE key = 'snapshot'")
                let stored = try Self.meta(db, "cursor")?.int ?? 0
                try Self.setMeta(db, "cursor", .int(max(stored, upto)))
                try Self.keepMark(db, cursor: max(stored, upto), given: upto, mark)
            } else {
                try Self.setMeta(db, "snapshot", SnapshotProgress(after: after, upto: upto, fresh: fresh, kinds: kinds).json)
            }
            return applied
        }
    }

    /// A server from before snapshots: back to the ordinary pull, from wherever this store got to.
    public func abandonSnapshot() throws {
        try writer.write { db in
            try db.execute(sql: "DELETE FROM meta WHERE key = 'snapshot'")
            try Self.setMeta(db, "cursor", .int(try Self.meta(db, "cursor")?.int ?? 0))
        }
    }

    public enum RowsResult: Sendable { case applied([Entity]), stale, gap }

    /// Rows another device pushed, everything in (from, to]: stored where newer than ours, and the
    /// cursor moved to `to`, only when they continue straight on from the cursor.
    public func applyRows(from: Int64, to: Int64, changes: [Entity], generation: String? = nil, mark: CursorMark? = nil) throws -> RowsResult {
        try writer.write { db in
            // Rows from another generation of the room: our cursor can't place them; a sync reconciles.
            if let generation, let known = try Self.meta(db, "generation")?.string, generation != known { return .gap }
            let cursor = try Self.meta(db, "cursor")?.int ?? 0
            if to <= cursor { return .stale }
            if from > cursor { return .gap }
            let applied = try putNewer(db, changes)
            try Self.setMeta(db, "cursor", .int(to))
            try Self.keepMark(db, cursor: to, given: to, mark)
            return .applied(applied)
        }
    }

    /// Pulls everything again on the next sync (Settings → re-download).
    public func resetCursor() throws {
        try writer.write { db in try Self.setMeta(db, "cursor", .int(0)) }
    }
}
