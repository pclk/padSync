import Foundation
import GRDB
import Observation

/// The library as the native screens show it: folders, notebooks, books and what's been deleted,
/// kept up to date from the store (local edits and sync alike), and the library's edits, each
/// written the way src/lib/store.ts writes it so the web app and the Mac see the same rows.
@MainActor @Observable
final class LibraryModel {
    struct Snapshot: Sendable, Equatable {
        var folders: [LibraryFolder] = []
        var notebooks: [LibraryNotebook] = []
        /// When each notebook was last edited (ms): its newest row's stamp, presence and card reviews aside.
        var edited: [String: Int64] = [:]
        /// Live pages per notebook.
        var pages: [String: Int] = [:]
        /// Deleted notebooks and folders still within the 30 days Recently deleted keeps them.
        var deleted: [Deleted] = []
        /// Precomputed lookups built once per read so SwiftUI body passes do O(1) lookups instead of O(N log N) sorts.
        var folderMap: [String: LibraryFolder] = [:]
        var foldersByParent: [String: [LibraryFolder]] = [:]
        var notebooksByFolder: [String: [LibraryNotebook]] = [:]
        /// The folders you archived, for the Archive (one inside another archived folder is in there).
        var archived: [LibraryFolder] = []
        /// Every archived folder, the ones inside an archived one included (`Library.archivedFolders`).
        var archivedIds: Set<String> = []
        var loaded = false
    }

    struct Deleted: Sendable, Equatable, Identifiable {
        var id: String
        var isFolder: Bool
        var name: String
        var deletedAt: Int64
        var folderId: String?
    }

    private(set) var snapshot = Snapshot()
    @ObservationIgnored private let database: AppDatabase
    @ObservationIgnored private let sync: SyncEngine
    @ObservationIgnored private var observation: Task<Void, Never>?

    /// Recently deleted keeps an item this long (plan 6.7), as page history does.
    nonisolated static let deletedRetention: Int64 = 30 * 86_400_000

    init(database: AppDatabase, sync: SyncEngine) {
        self.database = database
        self.sync = sync
        setCovered(false)
    }

    /// The iPad editor covers the entire library. Stop computing "recently edited"
    /// for each letter. Starting a new observation reads the latest snapshot on return.
    func setCovered(_ covered: Bool) {
        if covered {
            observation?.cancel()
            observation = nil
            return
        }
        guard observation == nil else { return }
        observation = Task { [weak self, database] in
            // Gate on non-presence/cardstate writes and coalesce rapid ink saves (at most ~2.5 Hz)
            // so continuous Apple Pencil writing doesn't rebuild the Library snapshot on every stroke.
            let stamps = ValueObservation.trackingConstantRegion { db -> String in
                let row = try Row.fetchOne(db, sql: """
                    SELECT count(*) AS c, coalesce(max(hlc), '') AS m FROM entity
                    WHERE kind NOT IN ('presence', 'cardstate')
                    """)
                return "\(row?["c"] as Int? ?? 0)|\(row?["m"] as String? ?? "")"
            }.removeDuplicates().values(in: database.writer, bufferingPolicy: .bufferingNewest(1))
            do {
                var last = ContinuousClock.now - .seconds(10)
                for try await _ in stamps {
                    let since = ContinuousClock.now - last
                    if since < .milliseconds(400) { try? await Task.sleep(for: .milliseconds(400) - since) }
                    guard !Task.isCancelled else { return }
                    last = ContinuousClock.now
                    let value = try await database.writer.read { try Self.read($0) }
                    guard let self, !Task.isCancelled else { break }
                    if value != self.snapshot { self.snapshot = value }
                    LaunchTimer.libraryLoaded(notebooks: value.notebooks.count)
                }
            } catch {}
        }
    }

    deinit { observation?.cancel() }

    var folderMap: [String: LibraryFolder] { snapshot.folderMap }

    nonisolated static func read(_ db: Database) throws -> Snapshot {
        var s = Snapshot(loaded: true)
        let now = Int64(Date.now.timeIntervalSince1970 * 1000)
        for row in try Row.fetchAll(db, sql: "SELECT id, data, deleted, hlc FROM entity WHERE kind = 'folder'") {
            let data = (try? JSONValue.parse(row["data"] as Data)) ?? .null
            let folder = LibraryFolder(id: row["id"], data: data)
            if row["deleted"] as Bool {
                let at = HLC.decode(row["hlc"] as String)?.0 ?? 0
                if now - at < deletedRetention { s.deleted.append(Deleted(id: folder.id, isFolder: true, name: folder.name, deletedAt: at, folderId: folder.folderId)) }
            } else {
                s.folders.append(folder)
            }
        }
        // Single-pass GROUP BY aggregation across all notebooks instead of 2 correlated subqueries per notebook.
        var statsByNb: [String: (newest: String?, pages: Int)] = [:]
        for row in try Row.fetchAll(db, sql: """
            SELECT notebookId,
                   max(CASE WHEN kind NOT IN ('presence', 'cardstate') THEN hlc END) AS newest,
                   sum(CASE WHEN kind = 'section' AND deleted = 0 THEN 1 ELSE 0 END) AS pages
            FROM entity
            WHERE notebookId != ''
            GROUP BY notebookId
            """) {
            let nbId: String = row["notebookId"]
            statsByNb[nbId] = (row["newest"], row["pages"] ?? 0)
        }
        for row in try Row.fetchAll(db, sql: "SELECT id, data, deleted, hlc FROM entity WHERE kind = 'notebook'") {
            let data = (try? JSONValue.parse(row["data"] as Data)) ?? .null
            let notebook = LibraryNotebook(id: row["id"], data: data)
            if row["deleted"] as Bool {
                let at = HLC.decode(row["hlc"] as String)?.0 ?? 0
                if now - at < deletedRetention { s.deleted.append(Deleted(id: notebook.id, isFolder: false, name: notebook.title, deletedAt: at, folderId: notebook.folderId)) }
                continue
            }
            s.notebooks.append(notebook)
            let st = statsByNb[notebook.id]
            if let newest = st?.newest, let wall = HLC.decode(newest)?.0 { s.edited[notebook.id] = wall }
            s.pages[notebook.id] = st?.pages ?? 0
        }
        s.deleted.sort { $0.deletedAt > $1.deletedAt }
        let fmap = Dictionary(uniqueKeysWithValues: s.folders.map { ($0.id, $0) })
        s.folderMap = fmap
        s.archivedIds = Library.archivedFolders(fmap)
        var fByParent: [String: [LibraryFolder]] = [:]
        for f in s.folders {
            let p = Library.folderOf(f.folderId, folders: fmap)
            if Library.isHidden(f.id, from: p, archived: s.archivedIds, folders: fmap) { s.archived.append(f) }
            else { fByParent[p, default: []].append(f) }
        }
        s.archived = Library.sortFolders(s.archived)
        s.foldersByParent = fByParent.mapValues { Library.sortFolders($0) }
        var nByFolder: [String: [LibraryNotebook]] = [:]
        for nb in s.notebooks where !nb.onShelf {
            let p = Library.folderOf(nb.folderId, folders: fmap)
            nByFolder[p, default: []].append(nb)
        }
        s.notebooksByFolder = nByFolder.mapValues { Library.select($0, query: "", sort: .recent, edited: s.edited) }
        return s
    }

    // MARK: Reading

    /// Notebooks (not books on the shelf) directly in a folder ("" = the top level).
    func notebooks(in folder: String, query: String = "", sort: LibrarySort = .recent, alsoMatching: Set<String> = []) -> [LibraryNotebook] {
        if query.isEmpty && sort == .recent && alsoMatching.isEmpty {
            return snapshot.notebooksByFolder[folder] ?? []
        }
        if query.isEmpty {
            let here = snapshot.notebooksByFolder[folder] ?? []
            return Library.select(here, query: "", sort: sort, edited: snapshot.edited, alsoMatching: alsoMatching)
        }
        // Archived notebooks are found only from inside their archived folder.
        let here = snapshot.notebooks.filter {
            !$0.onShelf && !Library.isHidden($0.folderId ?? "", from: folder, archived: snapshot.archivedIds, folders: folderMap)
        }
        return Library.select(here, query: query, sort: sort, edited: snapshot.edited, alsoMatching: alsoMatching)
    }

    func folders(in parent: String) -> [LibraryFolder] {
        snapshot.foldersByParent[parent] ?? []
    }

    /// In an archived folder, so out of the library and search. Books are on their shelf, not in a folder.
    func isArchived(_ nb: LibraryNotebook) -> Bool {
        !nb.onShelf && snapshot.archivedIds.contains(nb.folderId ?? "")
    }

    var books: [LibraryNotebook] { Library.select(snapshot.notebooks.filter(\.onShelf), query: "", sort: .recent, edited: snapshot.edited) }

    /// The notebooks edited or opened last, for Continue.
    func recent(limit: Int = 4) -> [LibraryNotebook] {
        Array(Library.select(snapshot.notebooks.filter { !$0.onShelf && !isArchived($0) }, query: "", sort: .recent, edited: snapshot.edited).prefix(limit))
    }

    func notebook(_ id: String) -> LibraryNotebook? { snapshot.notebooks.first { $0.id == id } }

    func handwriting(_ course: String) throws -> [HandwritingRecord] {
        try database.writer.read { db in
            let rows = try Entity.fetchAll(db, sql: "SELECT * FROM entity WHERE kind='mathreview' AND notebookId=? AND deleted=0", arguments:[course])
            return try rows.compactMap { row -> HandwritingRecord? in
                guard var value = row.data.object else { return nil }
                for (source, fingerprint) in [("source","fingerprint"),("questionSource","questionFingerprint")] {
                    guard let id = value[source]?.string, let current = try Entity.filter(key:id).fetchOne(db),
                          !current.deleted, current.notebookId == course, current.kind == .source,
                          current.data["state"]?.string != "deleted", current.data["fingerprint"] == value[fingerprint] else { return nil }
                }
                value["stamp"] = .string(row.hlc)
                let data = try JSONSerialization.data(withJSONObject: JSONValue.object(value).any)
                return try? JSONDecoder().decode(HandwritingRecord.self,from:data)
            }.sorted { ($0.week,$0.page,$0.id) < ($1.week,$1.page,$1.id) }
        }
    }

    func reviewHandwriting(_ course: String, item: HandwritingRecord, decision: [String:Any]) throws {
        guard var record = try row("math-"+item.id), record.kind == .mathreview, !record.deleted, record.notebookId == course,
              record.hlc == item.stamp, var value = record.data.object,
              try handwriting(course).contains(where: { $0.id == item.id && $0.stamp == item.stamp }) else {
            throw NSError(domain:"Review",code:1,userInfo:[NSLocalizedDescriptionKey:"The source or reading changed. Reload before reviewing."])
        }
        value["decision"] = JSONValue(any:decision)
        record.data = .object(value)
        try write([record])
    }

    // MARK: Writing

    private func write(_ entities: [Entity], event: (notebookId: String, type: String, data: [String: JSONValue])? = nil) throws {
        try database.save(entities)
        if let event {
            try? database.log(PadEvent(id: newId(), notebookId: event.notebookId, sectionId: nil, type: event.type,
                                       t: Int64(Date.now.timeIntervalSince1970 * 1000), device: database.device, data: .object(event.data), synced: false))
        }
        sync.requestSync(reason: "library edit")
    }

    private func row(_ id: String) throws -> Entity? { try database.writer.read { try Entity.filter(key: id).fetchOne($0) } }

    /// `createNotebook`: the notebook and its first page together; returns its id.
    @discardableResult
    func createNotebook(title: String, folder: String?, paper: JSONValue?) throws -> String {
        let now = Int64(Date.now.timeIntervalSince1970 * 1000)
        let id = newId()
        var data: [String: JSONValue] = ["title": .string(title.isEmpty ? "Untitled notebook" : title), "createdAt": .int(now)]
        if let folder, !folder.isEmpty { data["folderId"] = .string(folder) }
        if let paper { data["paper"] = paper }
        let notebook = Entity(id: id, kind: .notebook, notebookId: id, parentId: "", data: .object(data), hlc: "", deleted: false, dirty: true)
        var page = Sections.newSection(notebookId: id, after: nil, sorted: [], paper: paper)
        page.data["order"] = .int(1)
        try write([notebook, page], event: (id, "notebook_create", ["sections": .int(1)]))
        return id
    }

    @discardableResult
    func createFolder(name: String, parent: String?) throws -> String {
        let id = newId()
        var data: [String: JSONValue] = ["name": .string(name.isEmpty ? "Untitled folder" : name), "createdAt": .int(Int64(Date.now.timeIntervalSince1970 * 1000))]
        if let parent, !parent.isEmpty { data["folderId"] = .string(parent) }
        try write([Entity(id: id, kind: .folder, notebookId: id, parentId: "", data: .object(data), hlc: "", deleted: false, dirty: true)])
        return id
    }

    func rename(_ id: String, to name: String) throws {
        guard var e = try row(id), !name.isEmpty else { return }
        e.data[e.kind == .folder ? "name" : "title"] = .string(name)
        try write([e])
    }

    /// Moves notebooks and folders into `folder` ("" = the top level); a folder never into itself.
    func move(_ ids: [String], to folder: String) throws {
        let folders = folderMap
        var rows: [Entity] = []
        for id in ids {
            guard var e = try row(id) else { continue }
            if e.kind == .folder, !folder.isEmpty, Library.isWithin(folder, id, folders: folders) { continue }
            e.data["folderId"] = folder.isEmpty ? nil : .string(folder)
            if folder.isEmpty, case .object(var o) = e.data { o.removeValue(forKey: "folderId"); e.data = .object(o) }
            rows.append(e)
        }
        try write(rows)
    }

    /// Archives a folder with everything inside it, or brings it back (`setArchived` in store.ts).
    func setArchived(_ id: String, _ on: Bool) throws {
        guard var e = try row(id), e.kind == .folder, !e.deleted, case .object(var data) = e.data else { return }
        if on { data["archivedAt"] = .int(Int64(Date.now.timeIntervalSince1970 * 1000)) } else { data.removeValue(forKey: "archivedAt") }
        e.data = .object(data)
        try write([e])
    }

    /// Moves a notebook on or off the Books shelf (`reading.shelf`).
    func setOnShelf(_ id: String, _ on: Bool) throws {
        guard var e = try row(id), var reading = e.data["reading"], reading.object != nil else { return }
        reading["shelf"] = .bool(on)
        e.data["reading"] = reading
        try write([e])
    }

    /// Marks a book finished, or reading again (clears it and the spoiler line, `reached`).
    func setFinished(_ id: String, _ finished: Bool) throws {
        guard var e = try row(id), var reading = e.data["reading"], reading.object != nil else { return }
        if finished { reading["finishedAt"] = .int(Int64(Date.now.timeIntervalSince1970 * 1000)) } else {
            reading["finishedAt"] = nil
            reading["reached"] = .int(0)
        }
        e.data["reading"] = reading
        try write([e])
    }

    /// The reading companion on or off for a book (`reading.companion`).
    func setCompanion(_ id: String, _ on: Bool) throws {
        guard var e = try row(id), var reading = e.data["reading"], reading.object != nil else { return }
        reading["companion"] = .bool(on)
        e.data["reading"] = reading
        try write([e])
    }

    /// A book's reading state as it was, to undo a shelf change.
    func readingState(_ id: String) -> JSONValue? { (try? row(id))?.data["reading"] }

    func restoreReading(_ id: String, _ reading: JSONValue) throws {
        guard var e = try row(id) else { return }
        e.data["reading"] = reading
        try write([e])
    }

    /// The first live page of a notebook (Read again opens there).
    func firstSection(_ id: String) -> String? {
        try? database.writer.read { try AppDatabase.liveSections($0, notebookId: id).first?.id }
    }

    /// What a delete changed, to undo it exactly.
    struct Deletion: Sendable {
        var deletedIds: [String]
        var moved: [(id: String, from: String)]
    }

    /// Soft-deletes notebooks and folders; what was inside a deleted folder moves up to the nearest
    /// one that survives (`deleteFolders` in store.ts), so nothing is lost.
    @discardableResult
    func delete(_ ids: [String]) throws -> Deletion {
        let rows = try ids.compactMap { try row($0) }
        let gone = Set(rows.filter { $0.kind == .folder }.map(\.id))
        var moves: [Entity] = []
        var moved: [(id: String, from: String)] = []
        if !gone.isEmpty {
            let folders = folderMap
            let items: [(id: String, folderId: String?)] = snapshot.folders.map { ($0.id, $0.folderId) } + snapshot.notebooks.map { ($0.id, $0.folderId) }
            for m in Library.moveOutOf(deleting: gone, keep: Set(ids), items: items, folders: folders) {
                guard var e = try row(m.id) else { continue }
                if m.to.isEmpty, case .object(var o) = e.data { o.removeValue(forKey: "folderId"); e.data = .object(o) } else { e.data["folderId"] = .string(m.to) }
                moves.append(e)
                moved.append((m.id, m.from))
            }
        }
        let deleted = rows.map { var e = $0; e.deleted = true; return e }
        try write(moves + deleted, event: rows.first.map { ($0.kind == .notebook ? $0.id : "", "library_delete", ["count": .int(Int64(rows.count))]) })
        return Deletion(deletedIds: rows.map(\.id), moved: moved)
    }

    /// Undoes a delete: the items come back and what moved out of a folder goes back in.
    func undo(_ d: Deletion) throws {
        var rows = try d.deletedIds.compactMap { try row($0) }.map { var e = $0; e.deleted = false; return e }
        for m in d.moved {
            guard var e = try row(m.id) else { continue }
            e.data["folderId"] = .string(m.from)
            rows.append(e)
        }
        try write(rows)
    }

    /// Recently deleted: brings one item back where it was (its folder, if that still exists).
    func restore(_ id: String) throws {
        guard var e = try row(id), e.deleted else { return }
        e.deleted = false
        if let f = e.data["folderId"]?.string, folderMap[f] == nil, case .object(var o) = e.data { o.removeValue(forKey: "folderId"); e.data = .object(o) }
        try write([e])
    }
}
