import Foundation
import GRDB
import Observation
import PadData
import PadModel

/// Sends PDFs that are only on this Mac to the server, so the iPad can open them while the Mac is
/// off: ones imported before uploading was the default, and ones imported offline or whose upload
/// failed. A PDF keeps its `local-` id on the server, so none of its pages are rewritten. One you
/// chose to keep on this Mac in Import options is never sent.
@MainActor @Observable
final class MacPDFUploads {
    struct Item: Equatable, Sendable {
        var id: String
        var name: String
        var notebookId: String
    }

    /// Names of the PDFs other devices can't open yet, for the library's status line.
    private(set) var waiting: [String] = []

    @ObservationIgnored private let database: AppDatabase
    @ObservationIgnored private let client: MacChatClient
    @ObservationIgnored private let signedIn: @MainActor () async -> Bool
    @ObservationIgnored private var task: Task<Void, Never>?
    @ObservationIgnored private var retry: Task<Void, Never>?
    @ObservationIgnored private var again = false
    /// Times a PDF couldn't be read or the server turned it down. After a few it waits for the next
    /// launch, so it isn't read and sent all day. Being offline doesn't count.
    @ObservationIgnored private var refusals: [String: Int] = [:]
    nonisolated static let maxRefusals = 5
    nonisolated static let retryAfter: Duration = .seconds(300)

    init(database: AppDatabase, client: MacChatClient = .init(), signedIn: @escaping @MainActor () async -> Bool = { await Server.signedIn() }) {
        self.database = database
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

    /// What was decided for each `local-` PDF, in this Mac's own (unsynced) meta.
    enum Place: String { case mac, server }
    nonisolated static let placesKey = "pdf-originals"

    /// `.mac`: chosen to stay here; written before its notebook, so it is never sent in between.
    /// `.server`: sent.
    nonisolated static func note(_ db: Database, _ id: String, _ place: Place) throws {
        var places = try AppDatabase.meta(db, placesKey)?.object ?? [:]
        places[id] = .string(place.rawValue)
        try AppDatabase.setMeta(db, placesKey, .object(places))
    }

    /// PDFs in live notebooks that haven't been sent and weren't chosen to stay here.
    nonisolated static func unsent(_ db: Database) throws -> [Item] {
        let places = try AppDatabase.meta(db, placesKey)?.object ?? [:]
        // A problem sheet has no PDF page: its questions name the original in `sources`.
        return try Row.fetchAll(db, sql: """
            SELECT s.notebookId AS notebook,
              coalesce(json_extract(s.data, '$.pdf.documentId'), json_extract(s.data, '$.sources[0].attachmentId')) AS doc,
              coalesce(json_extract(s.data, '$.pdf.name'), json_extract(s.data, '$.sources[0].name')) AS name
            FROM entity s JOIN entity n ON n.id = s.notebookId AND n.kind = 'notebook' AND n.deleted = 0
            WHERE s.kind = 'section' AND s.deleted = 0 AND doc LIKE 'local-%'
            GROUP BY doc ORDER BY doc
            """).compactMap { row in
                guard let id = row["doc"] as String?, PDFFiles.validId(id), places[id] == nil else { return nil }
                return Item(id: id, name: (row["name"] as String?) ?? "PDF", notebookId: row["notebook"])
            }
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
        guard let unsent = try? await database.writer.read({ try Self.unsent($0) }) else { return false }
        // Another Mac's import is that Mac's to send.
        let todo = unsent.filter { PDFFiles.hasLocalFile($0.id) }
        waiting = todo.map(\.name)
        guard !todo.isEmpty, await signedIn() else { return true }
        var done = true
        for item in todo where refusals[item.id, default: 0] < Self.maxRefusals {
            if Task.isCancelled { return false }
            do {
                try await send(item)
                try await database.writer.write { try Self.note($0, item.id, .server) }
                if let i = waiting.firstIndex(of: item.name) { waiting.remove(at: i) }
            } catch {
                done = false
                switch error {
                case is URLError, is CancellationError, MacChatClient.Failure.signedOut, MacChatClient.Failure.unavailable: break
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
        let file = PDFFiles.localURL(item.id)
        let (data, pdf) = try await Task.detached(priority: .utility) {
            let data = try Data(contentsOf: file, options: .mappedIfSafe)
            return (data, try NativeBridge.extractPDF(data: data))
        }.value
        _ = try await MacImportFile.upload(data, pdf, name: item.name, notebook: item.notebookId, id: item.id, client: client) { _ in }
    }
}
