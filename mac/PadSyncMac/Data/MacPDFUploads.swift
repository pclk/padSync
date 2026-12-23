import Foundation
import GRDB
import Observation
import PadData
import PadModel
import PDFKit

/// Sends PDFs that are only on this Mac to the server, so the iPad can open them while the Mac is
/// off: ones imported before uploading was the default, and ones imported offline or whose upload
/// failed. A PDF keeps its `local-` id on the server, so none of its pages are rewritten. One you
/// chose to keep on this Mac in Import options is never sent. A course scan independently
/// publishes small PDF originals, by fingerprint, without creating notebooks.
@MainActor @Observable
final class MacPDFUploads {
    struct Item: Equatable, Sendable {
        var id: String
        var name: String
        var notebookId: String
        var source: CourseSource?
    }

    /// Names of the PDFs other devices can't open yet, for the library's status line.
    private(set) var waiting: [String] = []

    @ObservationIgnored private let database: AppDatabase
    @ObservationIgnored private let client: MacChatClient
    @ObservationIgnored private let home: URL
    @ObservationIgnored private let signedIn: @MainActor () async -> Bool
    @ObservationIgnored private var task: Task<Void, Never>?
    @ObservationIgnored private var retry: Task<Void, Never>?
    @ObservationIgnored private var again = false
    /// Times a PDF couldn't be read or the server turned it down. After a few it waits for the next
    /// launch, so it isn't read and sent all day. Being offline doesn't count.
    @ObservationIgnored private var refusals: [String: Int] = [:]
    nonisolated static let maxRefusals = 5
    nonisolated static let retryAfter: Duration = .seconds(300)

    init(database: AppDatabase, client: MacChatClient = .init(), home: URL = FileManager.default.homeDirectoryForCurrentUser,
         signedIn: @escaping @MainActor () async -> Bool = { await Server.signedIn() }) {
        self.database = database
        self.home = home
        self.client = client
        self.signedIn = signedIn
    }

    /// The library's line about PDFs still to send, or nil.
    var status: String? {
        switch waiting.count {
        case 0: nil
        case 1: "“\(waiting[0])” is waiting to upload. Your iPad can open it once it’s on the server."
        default: "\(waiting.count) PDFs are waiting to upload. Your iPad can open them once they’re on the server."
        }
    }

    // MARK: Which PDFs

    /// Upload receipts and local import choices, in this Mac's own (unsynced) meta.
    enum Place: String { case mac, server }
    nonisolated static let placesKey = "pdf-originals"

    /// `.mac`: chosen to stay here; written before its notebook, so it is never sent in between.
    /// `.server`: sent.
    nonisolated static func note(_ db: Database, _ id: String, _ place: Place) throws {
        var places = try AppDatabase.meta(db, placesKey)?.object ?? [:]
        places[id] = .string(place.rawValue)
        try AppDatabase.setMeta(db, placesKey, .object(places))
    }

    /// Unsent notebook imports and scanned PDFs from live courses.
    nonisolated static func unsent(_ db: Database) throws -> [Item] {
        let places = try AppDatabase.meta(db, placesKey)?.object ?? [:]
        // A problem sheet has no PDF page: its questions name the original in `sources`.
        let notebooks = try Row.fetchAll(db, sql: """
            SELECT s.notebookId AS notebook,
              coalesce(json_extract(s.data, '$.pdf.documentId'), json_extract(s.data, '$.sources[0].attachmentId')) AS doc,
              coalesce(json_extract(s.data, '$.pdf.name'), json_extract(s.data, '$.sources[0].name')) AS name
            FROM entity s JOIN entity n ON n.id = s.notebookId AND n.kind = 'notebook' AND n.deleted = 0
            WHERE s.kind = 'section' AND s.deleted = 0 AND doc LIKE 'local-%'
            GROUP BY doc ORDER BY doc
            """).compactMap { row -> Item? in
                guard let id = row["doc"] as String?, PDFFiles.validId(id), places[id] == nil else { return nil }
                return Item(id: id, name: (row["name"] as String?) ?? "PDF", notebookId: row["notebook"])
            }
        let sources = try Row.fetchAll(db, sql: """
            SELECT s.*, json_extract(f.data, '$.course.code') AS code
            FROM entity s JOIN entity f ON f.id = s.notebookId AND f.kind = 'folder' AND f.deleted = 0
            WHERE s.kind = 'source' AND s.deleted = 0 AND json_extract(s.data, '$.origin') = 'folder'
              AND lower(json_extract(s.data, '$.path')) LIKE '%.pdf'
            ORDER BY json_extract(s.data, '$.size')
            """)
        var live = Set<String>()
        let originals = try sources.compactMap { row -> Item? in
            guard let code = row["code"] as String?, let source = CourseSource(try Entity(row: row), code: code),
                  let id = source.documentId else { return nil }
            live.insert(id)
            guard places[id] == nil else { return nil }
            return Item(id: id, name: source.name, notebookId: source.courseId, source: source)
        }
        // The server may sweep a file once its last course drops it. If it comes
        // back later, create will reuse a surviving copy or upload it again.
        let keep = places.filter { !$0.key.hasPrefix("source-") || live.contains($0.key) }
        if keep.count != places.count { try AppDatabase.setMeta(db, placesKey, .object(keep)) }
        return notebooks + originals
    }

    /// Follow the scanner's rules even for paths received from another device. Never
    /// upload through a symlink, or use the file that replaced the scanned version.
    nonisolated static func original(_ source: CourseSource, home: URL) -> URL? {
        let file = MacSourcesModel.localFileURL(courseCode: source.code, relativePath: source.path, homeDirectory: home.resolvingSymlinksInPath())
        guard file.resolvingSymlinksInPath().path == file.path,
              let info = try? file.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
              info.isRegularFile == true, info.fileSize == Int(source.size) else { return nil }
        return file
    }

    // MARK: Sending

    /// Called when the room connects and after an import that stayed here.
    func start() {
        retry?.cancel()
        retry = nil
        again = true
        guard task == nil else { return }
        task = Task { [weak self] in
            var done = true
            while let self, self.again, !Task.isCancelled {
                self.again = false
                done = await self.pass()
            }
            guard let self else { return }
            self.task = nil
            if self.again {
                self.start() // asked for again while stopping
            } else if !done, !Task.isCancelled {
                self.retry = Task { [weak self] in
                    try? await Task.sleep(for: Self.retryAfter)
                    if !Task.isCancelled { self?.start() }
                }
            }
        }
    }

    /// Sync stopped, or the account changed.
    func stop() {
        again = false
        retry?.cancel()
        retry = nil
        task?.cancel()
        refusals = [:]
        waiting = []
    }

    /// Sends each PDF in turn. False when one should be tried again later.
    func pass() async -> Bool {
        let database = database
        guard let unsent = try? await database.writer.write({ try Self.unsent($0) }) else { return false }
        // Another Mac's import is that Mac's to send. Check disk off the UI thread.
        let todo = await Task.detached(priority: .utility) { [home] in
            var seen = Set<String>()
            return unsent.filter { item in
                guard let source = item.source else { return PDFFiles.hasLocalFile(item.id) }
                return Self.original(source, home: home) != nil && seen.insert(item.id).inserted
            }
        }.value
        guard !Task.isCancelled else { return false }
        waiting = todo.map(\.name)
        guard !todo.isEmpty, await signedIn() else { return true }
        var done = true
        for item in todo where refusals[item.id, default: 0] < Self.maxRefusals {
            if Task.isCancelled { return false }
            do {
                if let source = item.source {
                    // A long initial upload can span another scan or course removal.
                    let current = try await database.writer.read { db -> Bool in
                        guard let folder = try Entity.fetchOne(db, key: source.courseId), !folder.deleted,
                              let code = folder.data["course"]?["code"]?.string,
                              let row = try Entity.fetchOne(db, key: source.id) else { return false }
                        return CourseSource(row, code: code) == source
                    }
                    guard current else { continue }
                }
                try await send(item)
                try await database.writer.write { try Self.note($0, item.id, .server) }
                if let i = waiting.firstIndex(of: item.name) { waiting.remove(at: i) }
            } catch {
                done = false
                switch error {
                case is CancellationError, MacChatClient.Failure.signedOut, MacChatClient.Failure.unavailable: return false
                case let error as URLError:
                    if [.notConnectedToInternet, .networkConnectionLost, .cannotConnectToHost].contains(error.code) { return false }
                default: refusals[item.id, default: 0] += 1
                }
            }
        }
        return done
    }

    /// A new import's upload: its server id, or nil when it can't be sent now (signed out, offline,
    /// or the server refused), which never fails the import.
    func importing(_ data: Data, _ pdf: NativeBridge.ExtractedPDF, name: String, notebook: String, progress: (String) -> Void) async throws -> String? {
        guard await signedIn() else { return nil }
        do {
            return try await MacImportFile.upload(data, pdf, name: name, notebook: notebook, client: client, progress: progress)
        } catch {
            try Task.checkCancellation()
            return nil
        }
    }

    private func send(_ item: Item) async throws {
        if let source = item.source {
            let (data, count) = try await Task.detached(priority: .utility) { [home] in
                guard let file = Self.original(source, home: home) else { throw CocoaError(.fileReadNoSuchFile) }
                let data = try Data(contentsOf: file)
                try PDFFiles.verify(data, size: Int(source.size), sha256: source.fingerprint)
                guard let pdf = PDFDocument(data: data), !pdf.isLocked, pdf.pageCount > 0 else { throw NativeBridge.BridgeError.invalidPDF }
                return (data, pdf.pageCount)
            }.value
            try Task.checkCancellation()
            _ = try await MacImportFile.upload(data, sha256: source.fingerprint, pageCount: count, name: source.name,
                                               notebook: source.courseId, id: item.id, client: client) { _ in }
            return
        }
        let file = PDFFiles.localURL(item.id)
        let (data, pdf) = try await Task.detached(priority: .utility) {
            let data = try Data(contentsOf: file, options: .mappedIfSafe)
            return (data, try NativeBridge.extractPDF(data: data))
        }.value
        _ = try await MacImportFile.upload(data, pdf, name: item.name, notebook: item.notebookId, id: item.id, client: client) { _ in }
    }
}
