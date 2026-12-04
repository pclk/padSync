import Foundation
import GRDB

/// Read-side queries over the store. Each returns live rows only (deleted = 0).
extension AppDatabase {
    struct NotebookSummary: Sendable, Equatable {
        /// The live notebook; nil while it hasn't synced here, or once it was deleted (`deleted`).
        var notebook: Entity?
        var sections: [Entity]
        /// Live strokes per section id.
        var strokeCounts: [String: Int]
        /// The notebook's row is here but deleted (on this or another device), not merely missing.
        var deleted: Bool = false
        var title: String { notebook?.data["title"]?.string ?? "Untitled notebook" }
    }

    static func notebookSummary(_ db: Database, id: String) throws -> NotebookSummary {
        let notebook = try Entity.filter(key: id).fetchOne(db)
        let sections = try liveSections(db, notebookId: id)
        let rows = try Row.fetchAll(db, sql: """
            SELECT parentId, count(*) AS n FROM entity
            WHERE notebookId = ? AND kind = 'stroke' AND deleted = 0 GROUP BY parentId
            """, arguments: [id])
        let counts = Dictionary(uniqueKeysWithValues: rows.map { ($0["parentId"] as String, $0["n"] as Int) })
        return NotebookSummary(notebook: notebook?.deleted == false ? notebook : nil, sections: sections, strokeCounts: counts,
                               deleted: notebook?.deleted == true)
    }

    /// A notebook's sections as the editor, Contents and Ask AI show them: live, not in the orphan
    /// tray, in page order. Every native reader of a notebook's pages goes through this.
    static func liveSections(_ db: Database, notebookId: String) throws -> [Entity] {
        try Entity
            .filter(sql: "notebookId = ? AND kind = 'section' AND deleted = 0", arguments: [notebookId])
            .fetchAll(db)
            .filter { !$0.isOrphaned }
            .sorted { ($0.data["order"]?.double ?? 0) < ($1.data["order"]?.double ?? 0) }
    }

    /// Emits a fresh summary whenever the notebook's rows change (local edits or a sync).
    func observeNotebook(id: String) -> AsyncValueObservation<NotebookSummary> {
        ValueObservation
            .tracking { db in try Self.notebookSummary(db, id: id) }
            .removeDuplicates()
            .values(in: writer)
    }

    /// What the open editor needs of its notebook: whether it's here, deleted, its title and reading.
    struct NotebookMeta: Sendable, Equatable {
        /// The live notebook; nil while it hasn't synced here, or once it was deleted (`deleted`).
        var notebook: Entity?
        /// The notebook's row is here but deleted (on this or another device), not merely missing.
        var deleted: Bool
        var title: String { notebook?.data["title"]?.string ?? "Untitled notebook" }
    }

    /// The notebook's own row only, by primary key: no sections or strokes are read.
    static func notebookMeta(_ db: Database, id: String) throws -> NotebookMeta {
        let row = try Entity.filter(key: id).fetchOne(db)
        return NotebookMeta(notebook: row?.deleted == false ? row : nil, deleted: row?.deleted == true)
    }

    /// Emits when the notebook's row changes (a rename, reading mode, a deletion), and not when its
    /// pages or ink do: a write to another row re-reads this one row by key at most, and an
    /// unchanged result is dropped.
    func observeNotebookMeta(id: String) -> AsyncValueObservation<NotebookMeta> {
        ValueObservation
            .tracking { db in try Self.notebookMeta(db, id: id) }
            .removeDuplicates()
            .values(in: writer)
    }

    /// The live notebook edited most recently on any device: the newest clock stamp among its rows,
    /// presence and card reviews aside (lastEditedTimes in src/lib/store.ts, the library's "Recently edited").
    static func latestNotebookId(_ db: Database) throws -> String? {
        try recentNotebooks(db, limit: 1).first?.id
    }

    /// The meta key holding the notebook last open on this device (AppModel.openNotebook).
    static let lastOpenKey = "lastOpen"

    /// The notebook last open on this device, if it still exists here.
    static func lastOpenNotebookId(_ db: Database) throws -> String? {
        guard let id = try meta(db, lastOpenKey)?.string,
              let row = try Entity.filter(key: id).fetchOne(db), row.kind == .notebook, !row.deleted else { return nil }
        return id
    }

    /// Live notebooks by when they were last edited, newest first.
    static func recentNotebooks(_ db: Database, limit: Int) throws -> [(id: String, title: String, edited: Date)] {
        try Row.fetchAll(db, sql: """
            SELECT * FROM (
                SELECT n.id, n.data,
                       (SELECT max(e.hlc) FROM entity e WHERE e.notebookId = n.id AND e.kind NOT IN ('presence', 'cardstate')) AS newest
                FROM entity n WHERE n.kind = 'notebook' AND n.deleted = 0
            ) ORDER BY newest DESC LIMIT ?
            """, arguments: [limit]).map { row in
            let data = (try? JSONValue.parse(row["data"] as Data)) ?? .null
            let stamp: String = row["newest"] ?? ""
            let ms = HLC.decode(stamp)?.0 ?? data["createdAt"]?.int ?? 0
            return (row["id"], data["title"]?.string ?? "Untitled notebook", Date(timeIntervalSince1970: Double(ms) / 1000))
        }
    }
}

extension Entity {
    /// A section emptied by removing its source waits in the course's orphan tray
    /// (src/lib/sources.ts, src/lib/pipeline.ts). Truthy as in JavaScript: a cleared mark is null,
    /// missing, false, 0 or "".
    var isOrphaned: Bool {
        // A section whose replaced PDF page didn't match waits in the web's placement tray too (src/lib/pdf-migration.ts).
        if let m = data["migrationPending"], m != .null { return true }
        return switch data["orphaned"] {
        case nil, .null?, .bool(false)?, .int(0)?, .string("")?: false
        case .double(let d)?: d != 0 && !d.isNaN
        default: true
        }
    }
}
