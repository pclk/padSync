import Foundation
import GRDB
import Observation
import PadData
import PadModel

/// `SyncTransport` backed by `Server.request` for macOS native `PadData` sync.
struct MacHTTPTransport: SyncTransport {
    func send(_ method: String, _ path: String, body: Data?) async throws -> (Data, Int) {
        try await perform(method, path, body: body, timeout: 15)
    }

    func get(_ path: String, timeout: TimeInterval) async throws -> (Data, Int) {
        try await perform("GET", path, body: nil, timeout: timeout)
    }

    private func perform(_ method: String, _ path: String, body: Data?, timeout: TimeInterval) async throws -> (Data, Int) {
        var req = await Server.request(path)
        req.httpMethod = method
        req.timeoutInterval = timeout
        req.cachePolicy = .reloadIgnoringLocalCacheData
        if let body {
            req.httpBody = body
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let (data, res) = try await URLSession.shared.data(for: req)
        let status = (res as? HTTPURLResponse)?.statusCode ?? 0
        if status == 401 { await Server.noteUnauthorized(req) }
        return (data, status)
    }
}

/// A live stroke arriving from another device (e.g. the iPad) over the sync WebSocket before it is saved.
struct LiveStrokeFrame: Sendable, Equatable, Identifiable {
    let id: String
    let notebookId: String
    let sectionId: String
    let tool: String
    let color: String
    let size: Double
    let pts: [Double]
    let updatedAt: Date
}

/// Live viewport / scroll position pushed by the iPad (`{t: "view"}`).
struct LiveViewFrame: Sendable, Equatable {
    let device: String
    let deviceKind: String
    let notebookId: String
    let sectionId: String
    let offsetY: Double
    let at: Int64
    var screen: [String: CGRect] = [:]

    static func rectangles(_ view: JSONValue?) -> [String: CGRect] {
        guard let x0 = view?["x0"]?.double, let x1 = view?["x1"]?.double, x1 > x0 else { return [:] }
        var result: [String: CGRect] = [:]
        for slice in view?["slices"]?.array ?? [] {
            guard let id = slice["sectionId"]?.string, let top = slice["y0"]?.double,
                  let bottom = slice["y1"]?.double, bottom > top else { continue }
            result[id] = CGRect(x: x0, y: top, width: x1 - x0, height: bottom - top)
        }
        return result
    }
}

/// The native macOS offline-first store & real-time sync coordinator (`PadData` + GRDB SQLite).
///
/// Runs independently of WebKit so sync, Dock badge updates, pending-card notifications, and live
/// iPad frames stay alive even when the window is minimized, hidden, or closed — no transparent
/// window parking hack or private WebKit occlusion API required.
@MainActor @Observable
final class MacStore {
    let database: AppDatabase
    let sync: SyncEngine
    let socket: SyncSocket
    let transport: SyncTransport

    private(set) var socketStatus: SyncSocket.Status = .suspended
    private(set) var pendingCardsCount: Int = 0
    private(set) var liveStrokes: [String: LiveStrokeFrame] = [:]
    private(set) var latestRemoteView: LiveViewFrame?
    private(set) var lastRemoteActivityAt: Date?
    private(set) var storageError: String?

    @ObservationIgnored var onBadgeCount: (Int) -> Void = { _ in }
    @ObservationIgnored var onPendingCardsAdded: (_ added: Int, _ total: Int) -> Void = { _, _ in }
    @ObservationIgnored var onChatOrJobHint: ([String: Any]) -> Void = { _ in }

    @ObservationIgnored private var pendingObservation: Task<Void, Never>?
    @ObservationIgnored private var previousPendingCount: Int?
    @ObservationIgnored private var staleStrokeCleaner: Task<Void, Never>?
    @ObservationIgnored private var started = false

    init(database: AppDatabase? = nil, transport: SyncTransport = MacHTTPTransport(), socket: SyncSocket? = nil) {
        if let database {
            self.database = database
        } else if Server.testBase != nil || AppDelegate.underTest {
            self.database = (try? AppDatabase.inMemory()) ?? (try! AppDatabase.unavailable())
        } else {
            do {
                self.database = try AppDatabase.openShared()
            } catch {
                self.storageError = error.localizedDescription
                self.database = try! AppDatabase.unavailable()
            }
        }
        self.transport = transport
        self.sync = SyncEngine(db: self.database, transport: transport)
        self.socket = socket ?? SyncSocket(
            makeConnection: { URLSessionRoomConnection() },
            makeRequest: { await Server.syncSocketRequest() }
        )
        wireSocket()
        observePendingCards()
    }

    deinit {
        pendingObservation?.cancel()
        staleStrokeCleaner?.cancel()
    }

    func start() {
        guard !started else { return }
        started = true
        sync.socket = socket
        sync.active = true
        sync.start()
        socket.active = true
    }

    private func ensureStaleStrokeCleanerRunning() {
        guard staleStrokeCleaner == nil else { return }
        staleStrokeCleaner = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(5))
                guard let self else { break }
                self.pruneStaleLiveStrokes()
                if self.liveStrokes.isEmpty {
                    self.staleStrokeCleaner = nil
                    break
                }
            }
        }
    }

    func stop() {
        started = false
        socket.active = false
        sync.stop()
        staleStrokeCleaner?.cancel()
        staleStrokeCleaner = nil
    }

    func restartForSessionChange() {
        socket.active = false
        sync.stop()
        started = false
        start()
    }

    // MARK: - Socket wiring

    private func wireSocket() {
        socket.onStatus = { [weak self] status in
            guard let self else { return }
            self.socketStatus = status
            self.sync.socketLive = (status == .live)
        }
        socket.onRowsText = { [weak self] text in
            self?.sync.enqueueRows(text)
        }
        socket.onRows = { [weak self] rows in
            Task { await self?.sync.applyRows(rows) }
        }
        socket.onConfig = { [weak self] data in
            self?.sync.apply(config: data)
        }
        socket.onInk = { [weak self] msg in
            self?.handleInkFrame(msg)
        }
        socket.onView = { [weak self] msg in
            self?.handleViewFrame(msg)
        }
        socket.onHint = { [weak self] msg in
            self?.onChatOrJobHint(msg)
        }
        sync.onWake = { [weak self] _ in
            guard let self, self.started else { return }
            if !self.socket.isLive {
                self.socket.active = false
                self.socket.active = true
            }
        }
    }

    private func handleInkFrame(_ msg: [String: Any]) {
        guard let id = msg["id"] as? String else { return }
        if (msg["done"] as? Bool) == true || (msg["cancel"] as? Bool) == true {
            liveStrokes.removeValue(forKey: id)
            return
        }
        guard let notebookId = msg["notebookId"] as? String,
              let sectionId = msg["sectionId"] as? String,
              let rawPts = msg["pts"] as? [NSNumber] else { return }
        let tool = msg["tool"] as? String ?? "pen"
        let color = msg["color"] as? String ?? "#111827"
        let size = (msg["size"] as? NSNumber)?.doubleValue ?? 3.2
        let frame = LiveStrokeFrame(
            id: id,
            notebookId: notebookId,
            sectionId: sectionId,
            tool: tool,
            color: color,
            size: size,
            pts: rawPts.map(\.doubleValue),
            updatedAt: .now
        )
        liveStrokes[id] = frame
        lastRemoteActivityAt = .now
        ensureStaleStrokeCleanerRunning()
    }

    /// The iPad might already be stationary when the Mac opens the notebook.
    func observeSavedView() async {
        let rows = ValueObservation.tracking { db in
            try Entity.fetchOne(db, sql: """
                SELECT * FROM entity WHERE kind = 'presence' AND deleted = 0 AND id LIKE 'presence-%'
                AND json_extract(data, '$.deviceKind') = 'ipad'
                ORDER BY json_extract(data, '$.at') DESC LIMIT 1
                """)
        }.removeDuplicates().values(in: database.writer)
        do {
            for try await row in rows {
                guard let row, var msg = row.data.any as? [String: Any],
                      let at = row.data["at"]?.double, Date.now.timeIntervalSince1970 * 1000 - at < 120_000 else { continue }
                msg["notebookId"] = row.notebookId
                handleViewFrame(msg)
            }
        } catch { if !Task.isCancelled { storageError = error.localizedDescription } }
    }

    private func handleViewFrame(_ msg: [String: Any]) {
        guard let notebookId = msg["notebookId"] as? String,
              let sectionId = msg["sectionId"] as? String else { return }
        let deviceKind = msg["deviceKind"] as? String ?? ""
        // Follow non-desktop devices (iPad / iPhone) just like watchLiveView in src/lib/live-view.ts.
        guard deviceKind != "desktop" else { return }
        let offsetY = (msg["offsetY"] as? NSNumber)?.doubleValue ?? 0
        let device = msg["device"] as? String ?? "ipad"
        let at = (msg["at"] as? NSNumber)?.int64Value ?? Int64(Date.now.timeIntervalSince1970 * 1000)
        guard at >= (latestRemoteView?.at ?? 0) else { return }
        latestRemoteView = LiveViewFrame(
            device: device,
            deviceKind: deviceKind,
            notebookId: notebookId,
            sectionId: sectionId,
            offsetY: offsetY,
            at: at, screen: LiveViewFrame.rectangles(msg["view"].map { JSONValue(any: $0) })
        )
        lastRemoteActivityAt = .now
    }

    private func pruneStaleLiveStrokes() {
        let cutoff = Date.now.addingTimeInterval(-12)
        for (id, frame) in liveStrokes where frame.updatedAt < cutoff {
            liveStrokes.removeValue(forKey: id)
        }
    }

    // MARK: - Pending cards badge & notifications

    private struct CardStamp: Equatable {
        let count: Int
        let maxHlc: String?
        let deletedSum: Int
    }

    private func observePendingCards() {
        pendingObservation = Task { [weak self, database] in
            // Gate the json_extract scan behind a lightweight indexed stamp on kind = 'card'
            // so incoming iPad strokes don't trigger full card JSON scans on every write.
            let stamps = ValueObservation.tracking { db -> CardStamp in
                let row = try Row.fetchOne(
                    db,
                    sql: "SELECT count(*), max(hlc), coalesce(sum(deleted), 0) FROM entity WHERE kind = 'card'"
                )
                return CardStamp(
                    count: row?[0] ?? 0,
                    maxHlc: row?[1],
                    deletedSum: row?[2] ?? 0
                )
            }.removeDuplicates().values(in: database.writer)
            do {
                var lastPending: Int?
                for try await _ in stamps {
                    guard let self else { break }
                    let count = try await database.writer.read { db in
                        try Int.fetchOne(
                            db,
                            sql: "SELECT count(*) FROM entity WHERE kind = 'card' AND deleted = 0 AND json_extract(data, '$.status') = 'pending'"
                        ) ?? 0
                    }
                    guard count != lastPending else { continue }
                    lastPending = count
                    self.pendingCardsCount = count
                    self.onBadgeCount(count)
                    if let before = self.previousPendingCount, count > before {
                        self.onPendingCardsAdded(count - before, count)
                    }
                    self.previousPendingCount = count
                }
            } catch {}
        }
    }

    // MARK: - Assets (PDFs & Canonical Artifacts)

    func pdfURL(documentId: String) async throws -> URL {
        try await PDFFiles.download(documentId, transport: transport)
    }

    func artifact(for section: Entity, index: Int) async -> LayoutArtifact? {
        guard LayoutRevision.hasPrintedContent(section.data) else { return nil }
        let rev = LayoutRevision.revision(section.data, index: index)
        if let local = LayoutArtifacts.cached(rev) { return local }
        return await LayoutArtifacts.load(rev, transport: transport)
    }

    /// Generates an artifact locally via `ArtifactMaker` when neither local cache nor Worker has one.
    func produceArtifactIfMissing(for section: Entity, index: Int, using maker: ArtifactMaker) async -> LayoutArtifact? {
        guard LayoutRevision.hasPrintedContent(section.data) else { return nil }
        let rev = LayoutRevision.revision(section.data, index: index)
        if let existing = await artifact(for: section, index: index) { return existing }
        let wire: JSONValue = .object([
            "id": .string(section.id),
            "kind": .string(section.kind.rawValue),
            "hlc": .string(section.hlc),
            "data": section.data,
        ])
        let jsonData = wire.serialized()
        guard let text = String(data: jsonData, encoding: .utf8),
              let made = try? await maker.make(sectionJSON: text, index: index),
              let pdfBytes = Data(base64Encoded: made.pdf),
              let geomJSON = try? JSONValue.parse(Data(made.geometry.utf8)),
              let geom = ArtifactGeometry(json: geomJSON) else { return nil }
        let stored = try? LayoutArtifacts.store(rev, pdf: pdfBytes, geometry: geom)
        Task.detached(priority: .utility) { [transport] in
            _ = await LayoutArtifacts.upload(rev, pdf: pdfBytes, geometry: geom, transport: transport)
        }
        return stored
    }
}
