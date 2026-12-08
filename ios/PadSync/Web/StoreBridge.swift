import Foundation
import GRDB
import WebKit

/// Phase 4 groundwork: the web screens read and write the native store directly, through the
/// `padsyncStore` message handler, instead of keeping their own Dexie copy that only meets the
/// native one through the server. The web side is `src/lib/native-store.ts`.
///
/// Requests are `{ op, ... }` and each gets one reply (`postMessage` returns a promise):
/// - `get { id }` → the entity or null
/// - `list { notebookId?, kind?, parentId?, includeDeleted? }` → entities, in id order; without a
///   notebook, every notebook's rows of `kind` (the cards screen's "All notebooks")
/// - `notebooks {}` → every notebook entity (including deleted, as Dexie's `kind` index gives them)
/// - `searchInk { query }` → `[{ notebookId, sectionId, line }]`, notebooks whose handwriting
///   (read on the iPad, HandwritingIndex) contains the query, one hit each
/// - `inbox {}` → `[{ id, name, base64 }]`, PDFs shared to padSync (PadSyncShare) not yet imported
/// - `clearInbox { ids }` → removes those once the library has started importing them
/// - `put { entities }` → stores them with a fresh hlc, dirty, and asks for a sync; replies with
///   what was written
/// - `log { events }` → adds them to the event log, from this device, and asks for a sync
/// - `pdfStatus { ids }` → the ids of those PDFs the app keeps (version 6)
/// - `prefetchPdf { id }` → downloads a stored PDF into the app's folder, checked (version 6)
///
/// Entities travel in the Dexie shape (`deleted` and `dirty` as 0/1). When anything in the store
/// changes, the page gets a `padsync-native-change` event, so live queries can re-run.
enum StoreBridge {
    static let handlerName = "padsyncStore"

    struct BridgeError: Error, LocalizedError {
        let message: String
        var errorDescription: String? { message }
    }

    /// Runs one request against the store. Pure enough to test without a web view.
    static func handle(_ body: Any, db: AppDatabase) throws -> (result: Any, wrote: Bool) {
        guard let body = body as? [String: Any], let op = body["op"] as? String else {
            throw BridgeError(message: "expected { op }")
        }
        switch op {
        case "get":
            guard let id = body["id"] as? String else { throw BridgeError(message: "get needs id") }
            let e = try db.writer.read { db in try Entity.fetchOne(db, key: id) }
            return (e.map(dexie) ?? NSNull(), false)
        case "list":
            let notebookId = body["notebookId"] as? String, kind = body["kind"] as? String
            guard notebookId != nil || kind != nil else { throw BridgeError(message: "list needs notebookId or kind") }
            var request = Entity.all()
            if let notebookId { request = request.filter(Column("notebookId") == notebookId) }
            if let kind { request = request.filter(Column("kind") == kind) }
            if let parentId = body["parentId"] as? String { request = request.filter(Column("parentId") == parentId) }
            if body["includeDeleted"] as? Bool != true { request = request.filter(Column("deleted") == false) }
            let rows = try db.writer.read { db in try request.order(Column("id")).fetchAll(db) }
            return (rows.map(dexie), false)
        case "notebooks":
            let rows = try db.writer.read { db in
                try Entity.filter(Column("kind") == Entity.Kind.notebook.rawValue).order(Column("id")).fetchAll(db)
            }
            return (rows.map(dexie), false)
        case "put":
            guard let list = body["entities"] as? [Any] else { throw BridgeError(message: "put needs entities") }
            let entities = try list.map { item -> Entity in
                guard let wire = item as? [String: Any], let e = Entity(wire: wire.merging(["hlc": ""]) { old, _ in old }) else {
                    throw BridgeError(message: "bad entity")
                }
                return e
            }
            return (try db.save(entities).map(dexie), !entities.isEmpty)
        case "log":
            guard let list = body["events"] as? [Any] else { throw BridgeError(message: "log needs events") }
            let events = try list.map { item -> PadEvent in
                guard let wire = item as? [String: Any], var e = PadEvent(wire: wire) else { throw BridgeError(message: "bad event") }
                // Logged on this device, like the rows it stamps.
                e.device = db.device
                return e
            }
            for e in events { try db.log(e) }
            return (NSNull(), !events.isEmpty)
        case "inbox":
            return (Inbox.list().map { ["id": $0.id, "name": $0.name, "base64": $0.base64] }, false)
        case "inboxList":
            return (Inbox.entries().map { ["id": $0.id, "name": $0.name, "size": $0.size] }, false)
        case "inboxRead":
            guard let id = body["id"] as? String else { throw BridgeError(message: "inboxRead needs an id") }
            return (Inbox.read(id).map { ["id": $0.id, "name": $0.name, "base64": $0.base64] } ?? NSNull(), false)
        case "savePdfChunk", "commitPdf", "discardPdf":
            return (try StoreBridge.pdf(body), false)
        case "pdfStatus":
            // FT-015: which of these PDFs the app keeps.
            guard let ids = body["ids"] as? [String] else { throw BridgeError(message: "pdfStatus needs ids") }
            return (ids.filter(PDFFiles.hasLocalFile), false)
        case "clearInbox":
            guard let ids = body["ids"] as? [String] else { throw BridgeError(message: "clearInbox needs ids") }
            Inbox.remove(ids)
            return (NSNull(), false)
        case "searchInk":
            guard let query = body["query"] as? String else { throw BridgeError(message: "searchInk needs query") }
            let hits = try db.writer.read { db in try HandwritingIndex.search(db, query: query) }
            return (hits.map { ["notebookId": $0.notebookId, "sectionId": $0.sectionId, "line": $0.line] }, false)
        default:
            throw BridgeError(message: "unknown op \(op)")
        }
    }

    /// The Dexie row shape (src/lib/types.ts `Entity`).
    static func dexie(_ e: Entity) -> [String: Any] {
        var row = e.wire
        row["dirty"] = e.dirty ? 1 : 0
        return row
    }

    /// Fired on the page after a commit that touched entities. Debounced by the observer.
    static let changeScript = "window.dispatchEvent(new CustomEvent('padsync-native-change'))"
    /// Fired when shared PDFs are waiting (`inbox`).
    static let inboxScript = "window.dispatchEvent(new CustomEvent('padsync-inbox'))"
}

/// PDFs the Share extension saved to the App Group, named `<ms>-<original name>`.
enum Inbox {
    static let waiting = Notification.Name("padsync.inbox")

    static func files(in folder: URL? = AppGroup.inbox) -> [URL] {
        guard let folder else { return [] }
        return ((try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)) ?? [])
            .filter { $0.pathExtension.lowercased() == "pdf" }
            .sorted { $0.lastPathComponent < $1.lastPathComponent }
    }

    /// Every waiting PDF with its bytes: the bridge's `inbox` op, for web apps from before `inboxList`.
    static func list(in folder: URL? = AppGroup.inbox) -> [(id: String, name: String, base64: String)] {
        files(in: folder).compactMap { url in
            guard let data = try? Data(contentsOf: url) else { return nil }
            let id = url.lastPathComponent
            return (id, InboxNames.displayName(for: id), data.base64EncodedString())
        }
    }

    /// The waiting PDFs, names and sizes only: no file is read.
    static func entries(in folder: URL? = AppGroup.inbox) -> [(id: String, name: String, size: Int)] {
        guard let folder else { return [] }
        let urls = ((try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: [.fileSizeKey])) ?? [])
            .filter { $0.pathExtension.lowercased() == "pdf" }
            .sorted { $0.lastPathComponent < $1.lastPathComponent }
        return urls.map { url in
            let id = url.lastPathComponent
            return (id, InboxNames.displayName(for: id), (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
        }
    }

    /// One waiting PDF's bytes, by its id from `entries`; nil if it's gone or the id isn't a plain name.
    nonisolated static func read(_ id: String, in folder: URL? = AppGroup.inbox) -> (id: String, name: String, base64: String)? {
        guard let folder, safe(id), let data = try? Data(contentsOf: folder.appendingPathComponent(id)) else { return nil }
        return (id, InboxNames.displayName(for: id), data.base64EncodedString())
    }

    /// Only plain names from the inbox, never a path.
    nonisolated static func safe(_ id: String) -> Bool { !id.isEmpty && !id.contains("/") && !id.hasPrefix(".") }

    static func remove(_ ids: [String], in folder: URL? = AppGroup.inbox) {
        guard let folder else { return }
        for id in ids where safe(id) {
            try? FileManager.default.removeItem(at: folder.appendingPathComponent(id))
        }
    }
}

extension StoreBridge {
    /// The PDF ops (bridge version 5): a chunk appended, the file committed, or the staging discarded.
    nonisolated static func pdf(_ body: [String: Any]) throws -> Any {
        guard let op = body["op"] as? String, let id = body["id"] as? String, PDFFiles.validId(id) else {
            throw BridgeError(message: "PDF ops need a valid id")
        }
        switch op {
        case "savePdfChunk":
            guard let base64 = body["base64"] as? String, let data = Data(base64Encoded: base64), let offset = (body["offset"] as? NSNumber)?.intValue else {
                throw BridgeError(message: "savePdfChunk needs offset and base64")
            }
            try PDFFiles.stagePdfChunk(id: id, offset: offset, data: data, reset: body["reset"] as? Bool ?? false)
        case "commitPdf":
            guard let size = (body["size"] as? NSNumber)?.intValue else { throw BridgeError(message: "commitPdf needs a size") }
            try PDFFiles.commitPdf(id: id, size: size)
        default:
            PDFFiles.discardPdf(id: id)
        }
        return NSNull()
    }
}

/// A PDF op's message body, handed to a background task (strings, numbers and bools only).
struct PdfMessage: @unchecked Sendable {
    let body: [String: Any]
    init(_ body: [String: Any]) { self.body = body }
}

/// One inbox file on its way back from a background read.
struct InboxRead: Sendable {
    let id: String
    let name: String
    let base64: String
}

/// Answers `padsyncStore` messages from one web view and tells it when the store changes.
@MainActor
final class StoreBridgeHandler: NSObject, WKScriptMessageHandlerWithReply {
    private let db: AppDatabase
    private let onWrite: () -> Void
    weak var web: WKWebView?
    private var observer: AnyDatabaseCancellable?
    private var pendingNotify = false
    private let notificationCenter: NotificationCenter
    /// The `Inbox.waiting` registration; removed by `teardown()` or, at the latest, `deinit`, so a
    /// recreated web screen never leaves the old handler's block behind in the notification center.
    nonisolated(unsafe) private var inboxToken: NSObjectProtocol?

    /// `onInbox` runs on each `Inbox.waiting` while registered (tests count it).
    init(db: AppDatabase, onWrite: @escaping () -> Void, notificationCenter: NotificationCenter = .default,
         onInbox: (@MainActor () -> Void)? = nil) {
        self.db = db
        self.onWrite = onWrite
        self.notificationCenter = notificationCenter
        super.init()
        inboxToken = notificationCenter.addObserver(forName: Inbox.waiting, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                onInbox?()
                _ = self?.web?.evaluateJavaScript(StoreBridge.inboxScript)
            }
        }
        observer = DatabaseRegionObservation(tracking: Table(Entity.databaseTableName))
            .start(in: db.writer, onError: { _ in }, onChange: { [weak self] _ in
                Task { @MainActor in self?.storeChanged() }
            })
    }

    /// Stops telling the web view anything: the web screen is going away (WebScreen.dismantleUIView).
    func teardown() {
        if let inboxToken { notificationCenter.removeObserver(inboxToken) }
        inboxToken = nil
        observer?.cancel()
        observer = nil
        web = nil
    }

    deinit {
        if let inboxToken { notificationCenter.removeObserver(inboxToken) }
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) async -> (Any?, String?) {
        // PDF chunks are decoded and written off the main thread too.
        if let body = message.body as? [String: Any], let op = body["op"] as? String, ["savePdfChunk", "commitPdf", "discardPdf"].contains(op) {
            let sendable = PdfMessage(body)
            let outcome = await Task.detached(priority: .userInitiated) { () -> String? in
                do { _ = try StoreBridge.pdf(sendable.body); return nil } catch { return error.localizedDescription }
            }.value
            return outcome.map { (nil, $0) } ?? (NSNull(), nil)
        }
        // A course downloaded for offline study (FT-015): the PDF fetched into the app's folder, checked.
        if let body = message.body as? [String: Any], body["op"] as? String == "prefetchPdf", let id = body["id"] as? String {
            do {
                try await PDFStore.shared.prefetch(id)
                return (NSNull(), nil)
            } catch {
                return (nil, error.localizedDescription)
            }
        }
        // A PDF is read and encoded off the main thread: it can be 100 MB.
        if let body = message.body as? [String: Any], body["op"] as? String == "inboxRead", let id = body["id"] as? String {
            let file = await Task.detached(priority: .userInitiated) { Inbox.read(id).map { InboxRead(id: $0.id, name: $0.name, base64: $0.base64) } }.value
            return (file.map { ["id": $0.id, "name": $0.name, "base64": $0.base64] } ?? NSNull(), nil)
        }
        do {
            // On the main thread: SQLite answers a notebook's rows in milliseconds, and the
            // message body and reply aren't Sendable.
            let (result, wrote) = try StoreBridge.handle(message.body, db: db)
            if wrote { onWrite() }
            return (result, nil)
        } catch {
            return (nil, error.localizedDescription)
        }
    }

    /// Sync applies rows in bursts; one event per 250 ms is plenty for live queries.
    private func storeChanged() {
        guard !pendingNotify else { return }
        pendingNotify = true
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(250))
            pendingNotify = false
            _ = try? await web?.evaluateJavaScript(StoreBridge.changeScript)
        }
    }
}
