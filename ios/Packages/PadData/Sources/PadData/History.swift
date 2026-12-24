import Foundation
import PadModel
import GRDB

// A page's history (FT-014), as src/lib/history.ts: every version known of a page and what's on
// it — rows as they are (erased ones too: they're kept), versions local rewrites replaced (the
// `revision` table), and, signed in, what the room kept (GET /api/notebooks/:id/history). The page
// can be seen as it was at any of those moments, and chosen items brought back under their own ids
// with new stamps, so nothing else on the page is touched.

/// One version of a row.
public struct HistoryVersion: Sendable, Hashable {
    public var id: String
    public var kind: Entity.Kind
    public var notebookId: String
    public var parentId: String
    public var data: JSONValue
    public var hlc: String
    public var deleted: Bool

    public init(id: String, kind: Entity.Kind, notebookId: String, parentId: String, data: JSONValue, hlc: String, deleted: Bool) {
        self.id = id; self.kind = kind; self.notebookId = notebookId; self.parentId = parentId
        self.data = data; self.hlc = hlc; self.deleted = deleted
    }

    public init(_ e: Entity) {
        self.init(id: e.id, kind: e.kind, notebookId: e.notebookId, parentId: e.parentId, data: e.data, hlc: e.hlc, deleted: e.deleted)
    }

    /// A row as the room's history reply sends it (worker/src/api/history.ts).
    public init?(wire: [String: Any]) {
        guard let e = Entity(wire: wire) else { return nil }
        self.init(e)
    }

    /// The wall-clock ms of its stamp.
    public var wall: Double { Double(hlc.prefix(13)) ?? 0 }
}

/// Everything known about one page's past.
public struct PageHistory: Sendable {
    public let sectionId: String
    /// Oldest first; one per row and stamp.
    public let versions: [HistoryVersion]
    /// Each row's newest version: the page as it is.
    public let current: [String: HistoryVersion]
    /// The moments the page changed (wall ms), oldest first.
    public let moments: [Double]

    public init(sectionId: String, versions: [HistoryVersion]) {
        var byKey: [String: HistoryVersion] = [:]
        for v in versions where !v.hlc.isEmpty { byKey["\(v.id)@\(v.hlc)"] = v }
        let sorted = byKey.values.sorted { $0.hlc < $1.hlc }
        var current: [String: HistoryVersion] = [:]
        for v in sorted { current[v.id] = v }
        self.sectionId = sectionId
        self.versions = sorted
        self.current = current
        self.moments = Array(Set(sorted.map(\.wall))).sorted()
    }

    /// Each row as it was at `at`: its newest version stamped then or before.
    public func state(at: Double) -> [String: HistoryVersion] {
        var out: [String: HistoryVersion] = [:]
        for v in versions where v.wall <= at { out[v.id] = v }
        return out
    }

    /// What was on the page at `at` (erased ink and deleted notes left out).
    public func live(at: Double) -> [HistoryVersion] {
        state(at: at).values.filter { !$0.deleted }.sorted { $0.hlc < $1.hlc }
    }

    public struct Restorable: Sendable, Hashable, Identifiable {
        public init(version: HistoryVersion, change: Change) {
            self.version = version; self.change = change
        }
        public enum Change: String, Sendable { case deleted, changed }
        public var id: String { version.id }
        public let version: HistoryVersion
        public let change: Change
        public var label: String {
            switch version.kind {
            case .textbox:
                let line = version.data["text"]?.string?.split(separator: "\n").first.map(String.init) ?? ""
                return "Note “\(line.isEmpty ? "(empty)" : String(line.prefix(40)))”"
            case .stroke: return "Stroke"
            case .image: return "Picture"
            case .section: return version.data["title"]?.string.map { "Page “\($0)”" } ?? "Page"
            default: return version.kind.rawValue
            }
        }
    }

    /// What was on the page at `at`, where it shows: what was written on something a drop-down opened, with
    /// that open, given how the page opens. Without that, only what's on the page itself.
    public func shown(at: Double, opening: PageOpening?) -> [HistoryVersion] {
        let live = live(at: at)
        let open = opening?.showing(live.filter { $0.id != sectionId && $0.parentId != sectionId }.map(\.parentId), section: sectionId)
        return live.compactMap { v in
            guard v.id != sectionId else { return v }
            guard let open else { return v.parentId == sectionId ? v : nil }
            let row = Entity(id: v.id, kind: v.kind, notebookId: v.notebookId, parentId: v.parentId, data: v.data, hlc: v.hlc, deleted: false, dirty: false)
            return open.shown(row, section: sectionId).map { var v = v; v.data = $0.data; return v }
        }
    }

    /// What was there at `at` and isn't the same now.
    public func restorable(at: Double) -> [Restorable] {
        let order: [Entity.Kind] = [.section, .textbox, .image, .stroke]
        return state(at: at).values.compactMap { then -> Restorable? in
            guard !then.deleted, let now = current[then.id] else { return nil }
            if now.deleted == then.deleted && now.parentId == then.parentId && now.data == then.data { return nil }
            // Restored with the newest stamp known (perhaps only the room's): the write must pass it.
            var version = then
            version.hlc = max(then.hlc, now.hlc)
            return Restorable(version: version, change: now.deleted ? .deleted : .changed)
        }.sorted { (order.firstIndex(of: $0.version.kind) ?? 9, $0.version.hlc) < (order.firstIndex(of: $1.version.kind) ?? 9, $1.version.hlc) }
    }
}

extension AppDatabase {
    public static let historyKinds: Set<Entity.Kind> = [.stroke, .textbox, .image, .section]
    public static let revisionCoalesceMs: Double = 5_000
    public static let maxRevisionsPerEntity = 50
    public static let revisionRetentionMs: Double = 30 * 24 * 60 * 60_000

    /// Keeps the stored version of `id` (about to be rewritten), unless one was kept moments ago.
    /// Copies the raw `data` BLOB directly in SQL without deserializing/re-serializing JSON.
    public static func keepRevision(_ db: Database, id: String, now: Double) throws {
        let insert = try db.cachedStatement(sql: """
            INSERT OR IGNORE INTO revision (entityId, hlc, kind, notebookId, parentId, data, deleted, savedAt)
            SELECT id, hlc, kind, notebookId, parentId, data, deleted, ?
            FROM entity
            WHERE id = ? AND hlc != '' AND NOT EXISTS (
                SELECT 1 FROM revision WHERE entityId = ? AND savedAt > ?
            )
            """)
        try insert.execute(arguments: [now, id, id, now - revisionCoalesceMs])
        guard db.changesCount > 0 else { return }
        // Fast index-backed prune: uses covering index revision_entity_saved(entityId, savedAt)
        // and exits immediately with zero deletes when an entity has <= maxRevisionsPerEntity rows.
        let prune = try db.cachedStatement(sql: """
            DELETE FROM revision WHERE rowid IN (
                SELECT rowid FROM revision WHERE entityId = ? ORDER BY savedAt DESC LIMIT -1 OFFSET ?
            )
            """)
        try prune.execute(arguments: [id, maxRevisionsPerEntity])
    }

    /// Batched revision snapshot for multi-entity rewrites (lasso move, bulk erase, restore).
    /// Copies raw BLOBs directly in SQL with 1 query per chunk and skips pruning unless any entity exceeds the cap.
    public static func keepRevisions(_ db: Database, ids: [String], now: Double) throws {
        let unique = Array(Set(ids))
        guard !unique.isEmpty else { return }
        let cutoff = now - revisionCoalesceMs
        let chunkSize = 400
        var start = 0
        var insertedAny = false
        while start < unique.count {
            let end = min(start + chunkSize, unique.count)
            let slice = Array(unique[start..<end])
            let placeholders = Array(repeating: "?", count: slice.count).joined(separator: ",")
            var args: [any DatabaseValueConvertible] = [now]
            args.append(contentsOf: slice)
            args.append(cutoff)
            try db.execute(sql: """
                INSERT OR IGNORE INTO revision (entityId, hlc, kind, notebookId, parentId, data, deleted, savedAt)
                SELECT e.id, e.hlc, e.kind, e.notebookId, e.parentId, e.data, e.deleted, ?
                FROM entity e
                WHERE e.id IN (\(placeholders)) AND e.hlc != '' AND NOT EXISTS (
                    SELECT 1 FROM revision r WHERE r.entityId = e.id AND r.savedAt > ?
                )
                """, arguments: StatementArguments(args))
            if db.changesCount > 0 { insertedAny = true }
            start = end
        }
        guard insertedAny else { return }
        let prune = try db.cachedStatement(sql: """
            DELETE FROM revision WHERE rowid IN (
                SELECT rowid FROM revision WHERE entityId = ? ORDER BY savedAt DESC LIMIT -1 OFFSET ?
            )
            """)
        start = 0
        while start < unique.count {
            let end = min(start + chunkSize, unique.count)
            let slice = Array(unique[start..<end])
            let placeholders = Array(repeating: "?", count: slice.count).joined(separator: ",")
            var args: [any DatabaseValueConvertible] = slice
            args.append(maxRevisionsPerEntity)
            let overflow = try String.fetchAll(db, sql: """
                SELECT entityId FROM revision WHERE entityId IN (\(placeholders))
                GROUP BY entityId HAVING COUNT(*) > ?
                """, arguments: StatementArguments(args))
            for id in overflow {
                try prune.execute(arguments: [id, maxRevisionsPerEntity])
            }
            start = end
        }
    }

    /// Forgets kept versions older than the retention.
    public func pruneRevisions(now: Double = Date().timeIntervalSince1970 * 1000) throws {
        try writer.write { db in try db.execute(sql: "DELETE FROM revision WHERE savedAt < ?", arguments: [now - Self.revisionRetentionMs]) }
    }

    /// The page's versions on this iPad: its rows (deleted too) and the versions kept here.
    public func localHistory(notebookId: String, sectionId: String) throws -> [HistoryVersion] {
        try writer.read { db in
            let entityStmt = try db.cachedStatement(sql: """
                SELECT id, kind, notebookId, parentId, data, hlc, deleted, dirty FROM entity
                WHERE id = ? AND notebookId = ? AND kind IN ('stroke', 'textbox', 'image', 'section')
                UNION ALL
                SELECT id, kind, notebookId, parentId, data, hlc, deleted, dirty FROM entity
                WHERE notebookId = ? AND \(FoldRow.onPage) AND id != ? AND kind IN ('stroke', 'textbox', 'image', 'section')
                """)
            let revStmt = try db.cachedStatement(sql: """
                SELECT entityId, kind, notebookId, parentId, data, hlc, deleted FROM revision
                WHERE entityId = ? AND notebookId = ?
                UNION ALL
                SELECT entityId, kind, notebookId, parentId, data, hlc, deleted FROM revision
                WHERE \(FoldRow.onPage) AND notebookId = ? AND entityId != ?
                """)
            // The page's own, and what's on the things its drop-downs opened.
            let on = FoldRow.onPage(sectionId)
            func isOn(_ id: String, _ parent: String) -> Bool { id == sectionId || FoldRow.isOn(parent, section: sectionId) }
            var out: [HistoryVersion] = []
            let entityCursor = try Row.fetchCursor(entityStmt, arguments: StatementArguments([sectionId, notebookId, notebookId] + on + [sectionId]))
            while let r = try entityCursor.next() {
                guard isOn(r[0], r[3]), let kind = Entity.Kind(rawValue: r[1] as String),
                      let data = try? JSONValue.parse(r[4] as Data) else { continue }
                out.append(HistoryVersion(id: r[0], kind: kind, notebookId: r[2], parentId: r[3], data: data, hlc: r[5], deleted: r[6]))
            }
            let revCursor = try Row.fetchCursor(revStmt, arguments: StatementArguments([sectionId, notebookId] + on + [notebookId, sectionId]))
            while let r = try revCursor.next() {
                guard isOn(r[0], r[3]), let kind = Entity.Kind(rawValue: r[1] as String),
                      let data = try? JSONValue.parse(r[4] as Data) else { continue }
                out.append(HistoryVersion(id: r[0], kind: kind, notebookId: r[2], parentId: r[3], data: data, hlc: r[5], deleted: r[6]))
            }
            return out
        }
    }

    /// The notebook's deleted pages.
    public func deletedSections(notebookId: String) throws -> [Entity] {
        try writer.read { db in
            try Entity.fetchAll(db, sql: "SELECT * FROM entity WHERE notebookId = ? AND kind = 'section' AND deleted = 1", arguments: [notebookId])
        }
    }

    /// Writes each chosen version again under its own id: live, its data and page as then, a new
    /// stamp. Only those rows are written. Returns the rows as they were before (for undo).
    @discardableResult
    public func restore(_ versions: [HistoryVersion]) throws -> (restored: [Entity], before: [Entity]) {
        guard !versions.isEmpty else { return ([], []) }
        let before = try writer.read { db in try Entity.fetchAll(db, keys: versions.map(\.id)) }
        // A stamp from the room this store never saw must still be passed.
        for v in versions { hlc.observe(v.hlc) }
        let rows = versions.map { v in
            Entity(id: v.id, kind: v.kind, notebookId: v.notebookId, parentId: v.parentId, data: v.data, hlc: v.hlc, deleted: false, dirty: true)
        }
        return (try save(rows), before)
    }

    /// Undoes a restore: the rows as they were, written again (a row that wasn't here goes back to deleted).
    public func unrestore(before: [Entity], restoredIds: [String]) throws {
        let had = Set(before.map(\.id))
        let now = try writer.read { db in try Entity.fetchAll(db, keys: restoredIds) }
        try save(before + now.filter { !had.contains($0.id) }.map { var e = $0; e.deleted = true; return e })
    }
}

public enum RemoteHistory {
    /// The room's copy of a page's history; nil when it can't be asked (signed out, offline).
    public static func fetch(notebookId: String, sectionId: String, transport: SyncTransport) async -> [HistoryVersion]? {
        let nb = notebookId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? notebookId
        let sec = sectionId.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? sectionId
        guard let (data, code) = try? await transport.send("GET", "/api/notebooks/\(nb)/history?sectionId=\(sec)", body: nil), code == 200,
              let body = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        let rows = ((body["current"] as? [[String: Any]]) ?? []) + ((body["revisions"] as? [[String: Any]]) ?? [])
        return rows.compactMap(HistoryVersion.init(wire:)).filter { AppDatabase.historyKinds.contains($0.kind) }
    }
}
