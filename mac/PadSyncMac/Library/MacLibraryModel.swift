import Foundation
import GRDB
import ImageIO
import Observation
import PadData
import PadModel
import UniformTypeIdentifiers

/// Native macOS Library view model over GRDB `AppDatabase` + `PadModel.Library`.
/// Keeps O(1) lookup indexes precomputed on background SQLite reads so SwiftUI body passes stay <0.1 ms.
@MainActor @Observable
final class MacLibraryModel {
    struct DeletedItem: Sendable, Equatable, Identifiable {
        var id: String
        var isFolder: Bool
        var name: String
        var deletedAt: Int64
        var folderId: String?
    }

    struct Snapshot: Sendable, Equatable {
        var folders: [LibraryFolder] = []
        var notebooks: [LibraryNotebook] = []
        var edited: [String: Int64] = [:]
        var pages: [String: Int] = [:]
        var blankNotebooks: Set<String> = []
        /// Changes whenever a notebook's first-page preview may have: its newest edit and how much ink it has.
        var thumbStamps: [String: Int64] = [:]
        var deleted: [DeletedItem] = []
        var folderMap: [String: LibraryFolder] = [:]
        var notebookMap: [String: LibraryNotebook] = [:]
        var foldersByParent: [String: [LibraryFolder]] = [:]
        var notebooksByFolder: [String: [LibraryNotebook]] = [:]
        /// The Overviews and Lessons the course pipeline published, and the teaching week of each notebook in a course.
        var weekPages: [String: MacWeekPage] = [:]
        var weeks: [String: Int] = [:]
        var books: [LibraryNotebook] = []
        /// The courses in use: archived ones are left out.
        var courses: [LibraryFolder] = []
        /// The folders you archived, for the Archive (one inside another archived folder is in there).
        var archived: [LibraryFolder] = []
        /// Every archived folder, the ones inside an archived one included (`Library.archivedFolders`).
        var archivedIds: Set<String> = []
        var recent: [LibraryNotebook] = []
        var nonShelfCount = 0
        var loaded = false
    }

    var presentation = LibraryPersonalization.read(MacAppModel.places) {
        didSet { presentation.save(MacAppModel.places) }
    }
    private(set) var snapshot = Snapshot() {
        didSet { insideFolders = [:] }
    }
    @ObservationIgnored private var insideFolders: [String: Set<String>] = [:]
    private(set) var importStatus: String?
    var importError: String?
    /// The notebook open on the iPad (its newest presence row), to follow from the sidebar.
    private(set) var ipadNotebookId: String?
    /// When each notebook was last opened on this Mac, for Continue (`readRecentOpened`).
    private(set) var opened: [String: Int64] = MacLibraryModel.readOpened()

    @ObservationIgnored let database: AppDatabase
    @ObservationIgnored let sync: SyncEngine
    /// Sends the PDFs an import couldn't. Without it (tests) every PDF stays on this Mac.
    @ObservationIgnored let uploads: MacPDFUploads?
    @ObservationIgnored private var observation: Task<Void, Never>?
    @ObservationIgnored private var presenceObservation: Task<Void, Never>?
    @ObservationIgnored private var localRefreshTask: Task<Void, Never>?
    @ObservationIgnored private var localWritePending = false

    nonisolated static let deletedRetention: Int64 = 30 * 86_400_000

    init(database: AppDatabase, sync: SyncEngine, uploads: MacPDFUploads? = nil) {
        self.database = database
        self.sync = sync
        self.uploads = uploads
        observation = Task { [weak self, database] in
            // Gate on non-presence entity changes so iPad scroll/presence heartbeats never wake Library reads.
            // Use `.bufferingNewest(1)` so rapid sync/stroke bursts coalesce instead of forming a 500ms × N FIFO backlog.
            let stamps = ValueObservation.tracking { db -> String in
                let row = try Row.fetchOne(db, sql: """
                    SELECT count(*) AS c, coalesce(max(hlc), '') AS m FROM entity
                    WHERE kind NOT IN ('presence', 'cardstate')
                    """)
                return "\(row?["c"] as Int? ?? 0)|\(row?["m"] as String? ?? "")"
            }.removeDuplicates().values(in: database.writer, bufferingPolicy: .bufferingNewest(1))
            do {
                var last = ContinuousClock.now - .seconds(10)
                for try await _ in stamps {
                    guard let self else { break }
                    // Local mutations refresh immediately; remote iPad stroke bursts throttle to at most 2 Hz.
                    let isLocal = self.localWritePending
                    self.localWritePending = false
                    if !isLocal {
                        let since = ContinuousClock.now - last
                        if since < .milliseconds(500) { try? await Task.sleep(for: .milliseconds(500) - since) }
                    }
                    last = ContinuousClock.now
                    let value = try await database.writer.read { try Self.read($0) }
                    if value != self.snapshot { self.snapshot = value }
                }
            } catch {}
        }
        let me = database.device
        presenceObservation = Task { [weak self, database] in
            let rows = ValueObservation.tracking { db -> String? in
                var best: (at: Double, notebookId: String)?
                for row in try Row.fetchAll(db, sql: "SELECT notebookId, data FROM entity WHERE kind = 'presence' AND deleted = 0") {
                    let data = (try? JSONValue.parse(row["data"] as Data)) ?? .null
                    guard data["deviceKind"]?.string == "ipad", data["device"]?.string != me else { continue }
                    let at = data["at"]?.double ?? 0
                    let nb: String = row["notebookId"]
                    if !nb.isEmpty, at > (best?.at ?? -1) { best = (at, nb) }
                }
                return best?.notebookId
            }.removeDuplicates().values(in: database.writer, bufferingPolicy: .bufferingNewest(1))
            do {
                for try await id in rows {
                    guard let self else { break }
                    self.ipadNotebookId = id
                }
            } catch {}
        }
    }

    /// Marks a local Library mutation so the UI reflects it immediately without waiting on the 500 ms remote-sync throttle.
    func noteLocalWrite() {
        localWritePending = true
        localRefreshTask?.cancel()
        let database = self.database
        localRefreshTask = Task { [weak self] in
            guard let value = try? await database.writer.read({ try Self.read($0) }) else { return }
            guard let self, !Task.isCancelled else { return }
            if value != self.snapshot { self.snapshot = value }
        }
    }

    deinit {
        observation?.cancel()
        presenceObservation?.cancel()
    }

    // MARK: - Recently opened (Continue)

    nonisolated static let openedKey = "padsync.library.opened"

    static func readOpened() -> [String: Int64] {
        guard let raw = MacAppModel.places.dictionary(forKey: openedKey) else { return [:] }
        return raw.compactMapValues { ($0 as? NSNumber)?.int64Value }
    }

    /// Notes that a notebook was opened (`recordRecentOpened`): the newest 24 are kept.
    func markOpened(_ id: String, at: Int64 = Int64(Date.now.timeIntervalSince1970 * 1000)) {
        var next = opened
        next[id] = at
        let top = next.sorted { $0.value > $1.value }.prefix(24)
        opened = Dictionary(uniqueKeysWithValues: top.map { ($0.key, $0.value) })
        MacAppModel.places.set(opened.mapValues { NSNumber(value: $0) }, forKey: Self.openedKey)
    }

    /// In an archived folder, so out of the library, ⌘K and search. Books are on their shelf, not in a folder.
    func isArchived(_ nb: LibraryNotebook) -> Bool {
        !nb.onShelf && snapshot.archivedIds.contains(nb.folderId ?? "")
    }

    /// The notebooks opened or edited last across every folder (`continueNotebooks`).
    func continueNotebooks(limit: Int = 4, excluding: Set<String> = []) -> [LibraryNotebook] {
        let live = snapshot.notebooks.filter { !$0.onShelf && !excluding.contains($0.id) && !isArchived($0) }
        func rank(_ nb: LibraryNotebook) -> Int64 { max(opened[nb.id] ?? 0, snapshot.edited[nb.id] ?? nb.createdAt) }
        return Array(live.sorted { a, b in
            let ra = rank(a), rb = rank(b)
            return ra != rb ? ra > rb : Library.codeUnitCompare(a.id, b.id) < 0
        }.prefix(limit))
    }

    nonisolated static func read(_ db: Database) throws -> Snapshot {
        var s = Snapshot(loaded: true)
        let now = Int64(Date.now.timeIntervalSince1970 * 1000)

        for row in try Row.fetchAll(db, sql: "SELECT id, data, deleted, hlc FROM entity WHERE kind = 'folder'") {
            let data = (try? JSONValue.parse(row["data"] as Data)) ?? .null
            let folder = LibraryFolder(id: row["id"], data: data)
            if row["deleted"] as Bool {
                let at = HLC.decode(row["hlc"] as String)?.0 ?? 0
                if now - at < deletedRetention {
                    s.deleted.append(DeletedItem(id: folder.id, isFolder: true, name: folder.name, deletedAt: at, folderId: folder.folderId))
                }
            } else {
                s.folders.append(folder)
            }
        }

        // Single-pass GROUP BY aggregation across all notebooks instead of 3 correlated subqueries per notebook.
        var statsByNb: [String: (newest: String?, pages: Int, ink: Int64)] = [:]
        for row in try Row.fetchAll(db, sql: """
            SELECT notebookId,
                   max(CASE WHEN kind NOT IN ('presence', 'cardstate') THEN hlc END) AS newest,
                   sum(CASE WHEN kind = 'section' AND deleted = 0 THEN 1 ELSE 0 END) AS pages,
                   max(CASE WHEN kind = 'section' AND deleted = 0 THEN
                       json_type(data, '$.pdf') IS NOT NULL OR json_type(data, '$.html') IS NOT NULL
                       OR json_type(data, '$.blocks[0]') IS NOT NULL OR json_type(data, '$.title') IS NOT NULL
                       OR json_type(data, '$.margin') IS NOT NULL OR json_type(data, '$.kind') IS NOT NULL
                       ELSE 0 END) AS printed,
                   sum(CASE WHEN kind IN ('stroke', 'textbox', 'image') AND deleted = 0 THEN 1 ELSE 0 END) AS ink
            FROM entity
            WHERE notebookId != ''
            GROUP BY notebookId
            """) {
            let nbId: String = row["notebookId"]
            if !(row["printed"] as Bool) && (row["ink"] as Int) == 0 { s.blankNotebooks.insert(nbId) }
            statsByNb[nbId] = (row["newest"], row["pages"] ?? 0, row["ink"] ?? 0)
        }

        for row in try Row.fetchAll(db, sql: "SELECT id, data, deleted, hlc FROM entity WHERE kind = 'notebook'") {
            let data = (try? JSONValue.parse(row["data"] as Data)) ?? .null
            var notebook = LibraryNotebook(id: row["id"], data: data)
            notebook.title = MacWeekPage.title(data)
            if row["deleted"] as Bool {
                let at = HLC.decode(row["hlc"] as String)?.0 ?? 0
                if now - at < deletedRetention {
                    s.pages[notebook.id] = statsByNb[notebook.id]?.pages ?? 0
                    s.deleted.append(DeletedItem(id: notebook.id, isFolder: false, name: notebook.title, deletedAt: at, folderId: notebook.folderId))
                }
                continue
            }
            s.notebooks.append(notebook)
            s.weekPages[notebook.id] = data["doc"]?.string.flatMap(MacWeekPage.init(doc:))
            let st = statsByNb[notebook.id]
            if let newest = st?.newest, let wall = HLC.decode(newest)?.0 {
                s.edited[notebook.id] = wall
            }
            s.pages[notebook.id] = st?.pages ?? 0
            let ink: Int64 = st?.ink ?? 0
            s.thumbStamps[notebook.id] = (s.edited[notebook.id] ?? notebook.createdAt) &+ ink &* 7919
        }

        s.deleted.sort { $0.deletedAt > $1.deletedAt }
        let fmap = Dictionary(uniqueKeysWithValues: s.folders.map { ($0.id, $0) })
        s.folderMap = fmap
        s.notebookMap = Dictionary(uniqueKeysWithValues: s.notebooks.map { ($0.id, $0) })

        s.archivedIds = Library.archivedFolders(fmap)
        var fByParent: [String: [LibraryFolder]] = [:]
        for f in s.folders {
            let p = Library.folderOf(f.folderId, folders: fmap)
            if Library.isHidden(f.id, from: p, archived: s.archivedIds, folders: fmap) { s.archived.append(f) }
            else { fByParent[p, default: []].append(f) }
        }
        s.archived = Library.sortFolders(s.archived)
        s.foldersByParent = fByParent.mapValues { Library.sortFolders($0) }
        s.courses = Library.sortFolders(s.folders.filter { $0.courseCode != nil && !s.archivedIds.contains($0.id) })

        var nByFolder: [String: [LibraryNotebook]] = [:]
        var books: [LibraryNotebook] = []
        var nonBooks: [LibraryNotebook] = []
        for nb in s.notebooks {
            if nb.onShelf {
                books.append(nb)
            } else {
                let p = Library.folderOf(nb.folderId, folders: fmap)
                if !s.archivedIds.contains(p) { nonBooks.append(nb) }
                if fmap[p]?.courseCode != nil {
                    s.weeks[nb.id] = LibraryWeek.number(for: nb.title, page: s.weekPages[nb.id])
                }
                nByFolder[p, default: []].append(nb)
            }
        }
        s.notebooksByFolder = nByFolder.mapValues { Library.select($0, query: "", sort: .recent, edited: s.edited) }
        s.books = Library.select(books, query: "", sort: .recent, edited: s.edited)
        s.recent = Array(Library.select(nonBooks, query: "", sort: .recent, edited: s.edited).prefix(4))
        s.nonShelfCount = nonBooks.count
        return s
    }

    // MARK: - Queries

    func folders(in parent: String) -> [LibraryFolder] {
        snapshot.foldersByParent[parent] ?? []
    }

    func notebooks(in folder: String, sort: LibrarySort = .recent) -> [LibraryNotebook] {
        let all = snapshot.notebooksByFolder[folder] ?? []
        return sort == .recent ? all : Library.select(all, query: "", sort: sort, edited: snapshot.edited)
    }

    /// Every notebook in a folder and the folders inside it: a course's, for its cards and its pages.
    func notebooks(within folder: String) -> Set<String> {
        let folders = snapshot.folderMap
        if let known = insideFolders[folder] { return known }
        let found = Set(snapshot.notebooks.filter { Library.isWithin(Library.folderOf($0.folderId, folders: folders), folder, folders: folders) }.map(\.id))
        insideFolders[folder] = found
        return found
    }

    /// Every notebook and book, the ones edited last first.
    func byRecency() -> [LibraryNotebook] { Library.select(snapshot.notebooks, query: "", sort: .recent, edited: snapshot.edited) }

    func books(query: String = "", sort: LibrarySort = .recent) -> [LibraryNotebook] {
        Library.select(snapshot.books, query: query, sort: sort, edited: snapshot.edited)
    }

    func breadcrumb(for folderId: String) -> [LibraryFolder] {
        Library.folderPath(folderId, folders: snapshot.folderMap)
    }

    /// The course a notebook is in, or else its folder.
    func place(of nb: LibraryNotebook) -> String {
        let path = breadcrumb(for: nb.folderId ?? "")
        return path.last(where: { $0.courseCode != nil })?.courseCode ?? path.last?.name ?? "Library"
    }

    /// The same, for a notebook that shares its title with another of `shown` (`twinPlaces`, src/lib/library.ts).
    func twinPlace(of nb: LibraryNotebook, among shown: [LibraryNotebook]) -> String? {
        shown.contains { $0.id != nb.id && $0.title == nb.title } ? place(of: nb) : nil
    }

    func editedLabel(for notebook: LibraryNotebook) -> String {
        let ts = snapshot.edited[notebook.id] ?? notebook.createdAt
        let now = Int64(Date.now.timeIntervalSince1970 * 1000)
        switch Library.edited(ts, now: now) {
        case .justNow: return "Just now"
        case .minutes(let m): return "\(m)m ago"
        case .hours(let h): return "\(h)h ago"
        case .yesterday: return "Yesterday"
        case .days(let d): return "\(d)d ago"
        case .date(let ms):
            let d = Date(timeIntervalSince1970: Double(ms) / 1000)
            return Self.shortDateFormatter.string(from: d)
        }
    }

    private static let shortDateFormatter: DateFormatter = {
        let f = DateFormatter()
        f.dateStyle = .medium
        f.timeStyle = .none
        return f
    }()

    // MARK: - Mutations (compatible with src/lib/store.ts)

    @discardableResult
    func createNotebook(title: String, folderId: String? = nil, template: String = "dots") throws -> String {
        let now = Int64(Date.now.timeIntervalSince1970 * 1000)
        let nbId = Self.nanoid()
        let secId = Self.nanoid()
        var nbData: [String: JSONValue] = [
            "title": .string(title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "Untitled notebook" : title),
            "createdAt": .int(now),
        ]
        if let folderId, !folderId.isEmpty { nbData["folderId"] = .string(folderId) }

        let nb = Entity(id: nbId, kind: .notebook, notebookId: nbId, parentId: "", data: .object(nbData), hlc: "", deleted: false, dirty: true)
        let sec = Entity(
            id: secId,
            kind: .section,
            notebookId: nbId,
            parentId: "",
            data: .object([
                "order": .int(1),
                "createdAt": .int(now),
                "template": .string(template),
                "minHeight": .int(1100),
                "blocks": .array([]),
            ]),
            hlc: "",
            deleted: false,
            dirty: true
        )
        try database.save([nb, sec])
        noteLocalWrite()
        sync.requestEditSync()
        return nbId
    }

    @discardableResult
    func createFolder(name: String, parentId: String? = nil) throws -> String {
        let now = Int64(Date.now.timeIntervalSince1970 * 1000)
        let id = Self.nanoid()
        var data: [String: JSONValue] = [
            "name": .string(name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "New Folder" : name),
            "createdAt": .int(now),
        ]
        if let parentId, !parentId.isEmpty { data["folderId"] = .string(parentId) }
        let folder = Entity(id: id, kind: .folder, notebookId: "", parentId: "", data: .object(data), hlc: "", deleted: false, dirty: true)
        try database.save([folder])
        noteLocalWrite()
        sync.requestEditSync()
        return id
    }

    func renameNotebook(id: String, title: String) throws {
        let clean = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, var e = try fetchEntity(id) else { return }
        e.data["title"] = .string(clean)
        try database.save([e])
        noteLocalWrite()
        sync.requestEditSync()
    }

    func renameFolder(id: String, name: String) throws {
        let clean = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, var e = try fetchEntity(id) else { return }
        e.data["name"] = .string(clean)
        try database.save([e])
        noteLocalWrite()
        sync.requestEditSync()
    }

    func moveNotebook(id: String, folderId: String?) throws {
        guard var e = try fetchEntity(id), var obj = e.data.object else { return }
        if let folderId, !folderId.isEmpty {
            obj["folderId"] = .string(folderId)
        } else {
            obj.removeValue(forKey: "folderId")
        }
        e.data = .object(obj)
        try database.save([e])
        noteLocalWrite()
        sync.requestEditSync()
    }

    func setDeleted(id: String, deleted: Bool) throws {
        guard var e = try fetchEntity(id) else { return }
        e.deleted = deleted
        try database.save([e])
        noteLocalWrite()
        sync.requestEditSync()
    }

    func fetchEntity(_ id: String) throws -> Entity? {
        try database.writer.read { db in try Entity.fetchOne(db, key: id) }
    }

    func fetchEntities(_ ids: [String]) throws -> [String: Entity] {
        guard !ids.isEmpty else { return [:] }
        return try database.writer.read { db in
            let rows = try Entity.fetchAll(db, keys: ids)
            return Dictionary(uniqueKeysWithValues: rows.map { ($0.id, $0) })
        }
    }

    /// Native PDF / EPUB import directly from disk using PDFKit + CryptoKit or PadModel.Epub.
    @discardableResult
    func importFile(url: URL, folderId: String? = nil, asBook: Bool = false, upload: Bool = true, drafts: [JSONValue]? = nil, prepared: Data? = nil,
                    slides: MacSlides = MacSlides()) async -> String? {
        importError = nil
        let ext = url.pathExtension.lowercased()
        guard ext == "pdf" || ext == "epub" || (!asBook && ["html","htm","xhtml"].contains(ext)) else {
            importError = "Unsupported file type .\(ext). Drop a PDF or EPUB file."
            return nil
        }
        importStatus = "Reading \(url.lastPathComponent)…"
        defer { importStatus = nil }

        do {
            let data: Data
            if let prepared { data = prepared }
            else { data = try await MacImportFile.read(url) }
            if ext == "epub" {
                return try await importEPUB(data: data, fileName: url.lastPathComponent)
            } else if ext == "pdf" {
                return try await importPDF(data: data, fileName: url.lastPathComponent, folderId: folderId, asBook: asBook, upload: upload, drafts: drafts, slides: slides)
            }
            let page = try await MacImportFile.html(data, name: url.lastPathComponent)
            return try saveConverted(title: page.str("title"), sections: page["sections"]?.array ?? [], folder: folderId)
        } catch {
            importError = error.localizedDescription
            return nil
        }
    }

    private func importPDF(data: Data, fileName: String, folderId: String?, asBook: Bool, upload: Bool, drafts: [JSONValue]?, slides: MacSlides) async throws -> String {
        let extracted = try await Task.detached(priority: .userInitiated) {
            try NativeBridge.extractPDF(data: data, includePreview: false)
        }.value

        guard !extracted.pages.isEmpty, extracted.pages.allSatisfy({ $0.width > 0 && $0.height > 0 && $0.height / $0.width <= 8 }) else {
            throw MacChatClient.Failure.server("Unsupported PDF dimensions or empty document.")
        }
        let notebookId = Self.nanoid()
        // On the server before the notebook exists, so the iPad never gets pages it can't draw.
        // Offline or refused, the PDF is saved here all the same and `uploads` sends it later.
        var remoteId: String?
        if upload, let uploads {
            remoteId = try await uploads.importing(data, extracted, name: fileName, notebook: notebookId) { self.importStatus = $0 }
        }
        let documentId = remoteId ?? "local-\(Self.nanoid())"
        defer { if upload, remoteId == nil { uploads?.start() } }
        let localFile = PDFFiles.localURL(documentId)
        do {
            if !upload { try await database.writer.write { try MacPDFUploads.note($0, documentId, .mac) } }
            try data.write(to: localFile, options: .atomic)
            let title = (fileName as NSString).deletingPathExtension
            if let drafts {
                let result = try await MacFileCodec.convert(.object(["op":"sheet", "drafts":.array(drafts),
                    "source":.object(["attachmentId":.string(documentId), "name":.string(fileName)])]))
                return try saveConverted(title: title, sections: result.array ?? [], folder: folderId, id: notebookId)
            }
            return try savePDF(extracted, documentId: documentId, notebookId: notebookId, title: title, fileName: fileName,
                               folderId: folderId, asBook: asBook, slides: slides)
        } catch {
            try? FileManager.default.removeItem(at: localFile)
            if let remoteId { await MacImportFile.abort(remoteId) }
            throw error
        }
    }

    private func saveConverted(title: String, sections: [JSONValue], folder: String?, id: String = MacLibraryModel.nanoid()) throws -> String {
        guard !sections.isEmpty else { throw MacChatClient.Failure.server("No pages found. Check the file and retry.") }
        let now = Int64(Date.now.timeIntervalSince1970 * 1000)
        var book: JSONValue = .object(["title":.string(title), "createdAt":.int(now)])
        if let folder, !folder.isEmpty { book["folderId"] = .string(folder) }
        var rows = [Entity(id: id, kind: .notebook, notebookId: id, parentId: "", data: book, hlc: "", deleted: false, dirty: true)]
        for (i, var section) in sections.enumerated() {
            section["order"] = .int(Int64(i + 1))
            section["createdAt"] = .int(now + Int64(i))
            rows.append(Entity(id: Self.nanoid(), kind: .section, notebookId: id, parentId: "", data: section, hlc: "", deleted: false, dirty: true))
        }
        try database.save(rows)
        noteLocalWrite()
        sync.requestEditSync()
        return id
    }

    private func savePDF(_ extracted: NativeBridge.ExtractedPDF, documentId: String, notebookId: String, title: String,
                         fileName: String, folderId: String?, asBook: Bool, slides: MacSlides) throws -> String {
        let now = Int64(Date.now.timeIntervalSince1970 * 1000)
        var nbData: [String: JSONValue] = [
            "title": .string(title.isEmpty ? "Imported PDF" : title),
            "createdAt": .int(now),
        ]
        if let folderId, !folderId.isEmpty, !asBook { nbData["folderId"] = .string(folderId) }
        if asBook {
            nbData["reading"] = .object([
                "format": .string("pdf"),
                "companion": .bool(true),
                "reached": .int(0),
                "shelf": .bool(true),
            ])
        }

        var entities: [Entity] = [
            Entity(id: notebookId, kind: .notebook, notebookId: notebookId, parentId: "", data: .object(nbData), hlc: "", deleted: false, dirty: true)
        ]

        let pageWidth: Double = 1376
        for (i, page) in extracted.pages.enumerated() {
            let onHalf = !asBook && slides.half ? SlideLayout.frame(page.width, page.height, half: true) : nil
            let ratio = page.width > 0 ? (page.height / page.width) : (1948.0 / 1376.0)
            let pdfW = asBook ? (pageWidth * 0.68) : onHalf?.width ?? pageWidth
            let scaledH = onHalf?.height ?? (pdfW * ratio).rounded()
            var secData: [String: JSONValue] = [
                "order": .int(Int64(i + 1)),
                "createdAt": .int(now + Int64(i)),
                "template": .string(onHalf == nil ? "blank" : slides.paper),
                "minHeight": .double(onHalf?.minHeight ?? max(scaledH, 600)),
                "blocks": .array([]),
                "pdf": .object([
                    "documentId": .string(documentId),
                    "name": .string(fileName),
                    "page": .int(Int64(i + 1)),
                    "width": .double(pdfW),
                    "height": .double(scaledH),
                    "text": .string(page.text),
                ]),
            ]
            if asBook {
                secData["margin"] = .object(["side": .string("right"), "width": .double(0.32), "template": .string("ruled")])
            }
            entities.append(Entity(id: Self.nanoid(), kind: .section, notebookId: notebookId, parentId: "", data: .object(secData), hlc: "", deleted: false, dirty: true))
        }
        try database.save(entities)
        noteLocalWrite()
        sync.requestEditSync()
        return notebookId
    }

    private func importEPUB(data: Data, fileName: String) async throws -> String {
        let book = try await Epub.parse(data)
        let now = Int64(Date.now.timeIntervalSince1970 * 1000)
        let nbId = Self.nanoid()
        let title = book.title.isEmpty ? (fileName as NSString).deletingPathExtension : book.title
        var reading: [String: JSONValue] = [
            "format": .string("epub"),
            "companion": .bool(true),
            "reached": .int(0),
            "shelf": .bool(true),
        ]
        if let author = book.author, !author.isEmpty { reading["author"] = .string(author) }
        if let cover = book.cover.flatMap({ Self.encodeCover($0.bytes) }) { reading["cover"] = .string(cover) }

        var entities: [Entity] = [
            Entity(
                id: nbId,
                kind: .notebook,
                notebookId: nbId,
                parentId: "",
                data: .object([
                    "title": .string(title),
                    "createdAt": .int(now),
                    "reading": .object(reading),
                ]),
                hlc: "",
                deleted: false,
                dirty: true
            )
        ]

        let sections = try Epub.sections(book)
        for (i, sec) in sections.enumerated() {
            var dataObj = sec.object ?? [:]
            dataObj["order"] = .int(Int64(i + 1))
            dataObj["createdAt"] = .int(now + Int64(i))
            entities.append(Entity(id: Self.nanoid(), kind: .section, notebookId: nbId, parentId: "", data: .object(dataObj), hlc: "", deleted: false, dirty: true))
        }
        try database.save(entities)
        noteLocalWrite()
        sync.requestEditSync()
        return nbId
    }

    /// `encodeCover` in src/lib/page-images.ts: at most 360 px tall, a JPEG small enough to keep on the notebook row.
    nonisolated static func encodeCover(_ data: Data) -> String? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let size = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = size[kCGImagePropertyPixelWidth] as? Double, let height = size[kCGImagePropertyPixelHeight] as? Double, width > 0, height > 0,
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                  kCGImageSourceCreateThumbnailFromImageAlways: true,
                  kCGImageSourceThumbnailMaxPixelSize: max(width, height) * min(1, 360 / height)
              ] as CFDictionary),
              let jpeg = QuartzRenderer.encodeImage(image, type: UTType.jpeg.identifier as CFString, quality: 0.8) else { return nil }
        let src = "data:image/jpeg;base64," + jpeg.base64EncodedString()
        return src.utf8.count <= 120_000 ? src : nil
    }

    static func nanoid(_ length: Int = 21) -> String {
        let chars = Array("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_-")
        return String((0..<length).map { _ in chars.randomElement()! })
    }
}
