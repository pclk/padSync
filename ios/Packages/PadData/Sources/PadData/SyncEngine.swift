import Foundation
import PadModel
import Network
import Observation

/// Sync timing from /api/sync-config, in ms (src/lib/sync-policy.ts). A field the server leaves
/// out keeps its default, so an older or newer server still decodes.
public struct SyncConfig: Decodable, Sendable, Equatable {
    public var debounceMs = 2000
    public var visiblePollMs = 5000
    public var hiddenPollMs = 60000
    public var retryBaseMs = 2000
    /// How often a stroke in progress goes to other devices; 0 is off (LiveInk).
    public var liveInkMs = 0
    /// How soon erasing, lasso moves, recolouring and text are sent (Settings → Performance "Erase and move").
    public var editSyncMs = 2000
    /// How often the place goes to a following Mac while scrolling; 0 sends only the saved place.
    public var followMs = 0

    public init() {}

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let d = SyncConfig()
        debounceMs = try c.decodeIfPresent(Int.self, forKey: .debounceMs) ?? d.debounceMs
        visiblePollMs = try c.decodeIfPresent(Int.self, forKey: .visiblePollMs) ?? d.visiblePollMs
        hiddenPollMs = try c.decodeIfPresent(Int.self, forKey: .hiddenPollMs) ?? d.hiddenPollMs
        retryBaseMs = try c.decodeIfPresent(Int.self, forKey: .retryBaseMs) ?? d.retryBaseMs
        liveInkMs = try c.decodeIfPresent(Int.self, forKey: .liveInkMs) ?? d.liveInkMs
        editSyncMs = try c.decodeIfPresent(Int.self, forKey: .editSyncMs) ?? d.editSyncMs
        followMs = try c.decodeIfPresent(Int.self, forKey: .followMs) ?? d.followMs
    }

    private enum CodingKeys: String, CodingKey { case debounceMs, visiblePollMs, hiddenPollMs, retryBaseMs, liveInkMs, editSyncMs, followMs }
}

/// How the engine reaches the server; a stub in tests.
public protocol SyncTransport: Sendable {
    /// Returns the body and HTTP status. Throws only when the server can't be reached.
    func send(_ method: String, _ path: String, body: Data?) async throws -> (Data, Int)
    /// A GET that may take longer than a sync round trip: a snapshot reply.
    func get(_ path: String, timeout: TimeInterval) async throws -> (Data, Int)
}

extension SyncTransport {
    public func get(_ path: String, timeout: TimeInterval) async throws -> (Data, Int) {
        try await send("GET", path, body: nil)
    }
}

/// Offline-first sync, a port of src/lib/sync.ts. Local writes land in SQLite marked dirty; this
/// pushes them (after a short delay) and pulls everything the server has seen since our cursor, in
/// one round trip: over the socket to the sync room when it's open (SyncSocket), else POST /api/sync.
/// The room also sends other devices' rows down the socket (`applyRows`), so polling is a safety net.
@MainActor @Observable
public final class SyncEngine {
    public enum Status: String, Sendable {
        case idle, syncing, synced, offline, localOnly, needsLogin, error
    }

    public private(set) var status: Status = .idle
    public private(set) var lastSyncedAt: Date?
    public private(set) var config = SyncConfig()
    /// Recent runs, for the status sheet (plan 1.5).
    public private(set) var log = SyncLog()
    /// When the next try after a failure is due (the sheet's countdown); distantPast when none.
    public private(set) var nextRetryAt = Date.distantPast

    /// Poll at the visible rate (a notebook is open) or the hidden one (only web screens show,
    /// and they sync themselves).
    public var active = false {
        didSet { if active != oldValue, started { schedule(after: pollDelay, reason: "activity") } }
    }

    /// While the socket is live it delivers every change, and polling only guards against a bug.
    public var socketLive = false {
        didSet {
            guard started, socketLive != oldValue else { return }
            // A fresh socket catches up at once: rows sent while it was closed were not delivered.
            if socketLive { requestSync(after: 0, reason: "socket open") } else { schedule(after: pollDelay, reason: "socket lost") }
        }
    }

    /// The sync room's socket; requests go over it while it's live.
    @ObservationIgnored public var socket: SyncSocket?

    /// Called on every wake, so the socket can reconnect when the network comes back.
    @ObservationIgnored public var onWake: (String) -> Void = { _ in }

    /// True while the Pencil is down; a sync waits (at most 3 s) for the stroke to end.
    @ObservationIgnored public var isInking: () -> Bool = { false }

    @ObservationIgnored private let db: AppDatabase
    @ObservationIgnored private let transport: SyncTransport
    @ObservationIgnored public private(set) var started = false
    @ObservationIgnored private var timer: Task<Void, Never>?
    @ObservationIgnored private var dueAt = Date.distantFuture
    @ObservationIgnored private var running = false
    @ObservationIgnored private var again = false
    @ObservationIgnored private var failures = 0
    @ObservationIgnored private var retryAt = Date.distantPast
    @ObservationIgnored private var inkHeldSince: Date?
    @ObservationIgnored private var configCheckedAt = Date.distantPast
    /// The last local edit, request or incoming change. Polls slow down once it's old.
    @ObservationIgnored private var activeAt = Date.now
    /// The session/store epoch (plan 1.3): bumped on sign-out, a new sign-in and stop. Work that
    /// started under an older epoch is checked after every network wait and dropped before it
    /// applies, so nothing fetched for one login lands under another, or in a replaced store.
    @ObservationIgnored public private(set) var epoch = 0
    public struct EpochChanged: Error { public init() {} }

    private func check(_ e: Int) throws { if e != epoch { throw EpochChanged() } }
    public static let idleAfter: TimeInterval = 5 * 60
    public static let idlePoll: TimeInterval = 10 * 60
    @ObservationIgnored private var pathMonitor: NWPathMonitor?

    public nonisolated static let entityBatch = 100 // strokes are a few KB; keep a push well under 4.5 MB
    /// Pasted images ride in their rows: a push also stops once its rows pass this size.
    public nonisolated static let pushBytes = 2_500_000
    public nonisolated static let eventBatch = 500
    public static let inkHoldMax: TimeInterval = 3
    /// A store this many rows behind the room catches up from a snapshot (SNAPSHOT_GAP in src/lib/sync-policy.ts).
    public nonisolated static let snapshotGap: Int64 = 20_000
    /// A snapshot reply is up to 16 MB before gzip.
    public static let snapshotTimeout: TimeInterval = 120

    public init(db: AppDatabase, transport: SyncTransport) {
        self.db = db
        self.transport = transport
    }

    public func start() {
        guard !started else { return }
        started = true
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
            guard path.status == .satisfied else { return }
            Task { @MainActor in self?.wake(reason: "online") }
        }
        monitor.start(queue: .global(qos: .utility))
        pathMonitor = monitor
        requestSync(after: 0, reason: "start")
    }

    /// False from a sign-out until `signedIn()`: no round is scheduled or run, so a local edit, a
    /// poll or coming online can't send this account's rows on whatever credential is left (FT-003).
    @ObservationIgnored public private(set) var isSignedIn = true

    /// The session was removed: show it, and nothing syncs until `signedIn()`.
    public func signedOut() {
        isSignedIn = false
        newEpoch()
        status = .needsLogin
        timer?.cancel()
        timer = nil
        dueAt = .distantFuture
    }

    /// Pushes everything waiting before iOS suspends the app: rounds until nothing is left, the
    /// network or session fails, or the task is cancelled (the background time ran out). Never
    /// alongside another round: it waits for one under way, then takes its place.
    public func flushForBackground() async {
        guard isSignedIn else { return }
        while running {
            if Task.isCancelled { return }
            try? await Task.sleep(for: .milliseconds(50))
        }
        running = true
        defer {
            running = false
            if again {
                again = false
                schedule(after: 0, reason: "follow-up")
            }
        }
        while !Task.isCancelled, isSignedIn {
            let more: Bool
            do {
                if let step = try await snapshotOnce() { more = step } else { more = try await syncOnce() }
            } catch is EpochChanged {
                return
            } catch {
                status = .error
                return
            }
            if [.offline, .needsLogin, .localOnly, .error].contains(status) || !more { return }
        }
    }

    /// Signed in (again): rounds may run once more. Call `wake` after it to sync at once.
    public func signedIn() {
        isSignedIn = true
    }

    /// A new session (signed in again, perhaps as someone else): what's in flight is dropped, and
    /// socket rows still queued from the old session are never applied.
    public func newEpoch() {
        epoch += 1
        rowFrames?.finish()
        rowFrames = nil
    }

    public func stop() {
        newEpoch()
        started = false
        timer?.cancel()
        timer = nil
        dueAt = .distantFuture
        pathMonitor?.cancel()
        pathMonitor = nil
    }

    /// Back online, back in the foreground, or just signed in: skip any backoff.
    /// Settings → Re-download everything: the cursor goes back to 0 and everything is pulled again
    /// (local edits not yet sent stay and go first).
    public func redownload() {
        try? db.resetCursor()
        retryAt = .distantPast
        requestSync(after: 0, reason: "re-download")
    }

    public func wake(reason: String) {
        onWake(reason)
        retryAt = .distantPast
        configCheckedAt = .distantPast
        requestSync(after: 0, reason: reason)
    }

    /// A local edit (default delay: the send delay) or an explicit request.
    public func requestSync(after delay: TimeInterval? = nil, reason: String = "local edit") {
        activeAt = .now
        schedule(after: delay ?? Double(config.debounceMs) / 1000, reason: reason)
    }

    /// An erase, a lasso move, a recolour or text: after the "Erase and move" delay, which may be
    /// sooner than the send delay new strokes wait (requestEditSync in sync.ts).
    public func requestEditSync(reason: String = "edit") {
        requestSync(after: Double(min(config.editSyncMs, config.debounceMs)) / 1000, reason: reason)
    }

    /// The poll while the socket is live (SOCKET_POLL_MS in sync.ts): it costs one socket message.
    public static let socketPoll: TimeInterval = 10 * 60
    /// How long a sync waits for a connecting socket before using HTTP (SOCKET_WAIT_MS in sync.ts).
    public static let socketWait: TimeInterval = 2

    public var pollDelay: TimeInterval {
        let configured = Double(active ? config.visiblePollMs : config.hiddenPollMs) / 1000
        let delay = socketLive ? max(Self.socketPoll, configured) : configured
        return Date.now.timeIntervalSince(activeAt) > Self.idleAfter ? max(delay, Self.idlePoll) : delay
    }

    /// A later request never postpones an earlier deadline, which bounds latency while writing.
    private func schedule(after delay: TimeInterval, reason: String) {
        guard started, isSignedIn else { return }
        let due = max(Date.now.addingTimeInterval(delay), retryAt)
        if timer != nil, due >= dueAt { return }
        timer?.cancel()
        dueAt = due
        timer = Task { [weak self] in
            try? await Task.sleep(for: .seconds(max(0, due.timeIntervalSinceNow)))
            guard !Task.isCancelled, let self else { return }
            self.timer = nil
            self.dueAt = .distantFuture
            await self.run(reason: reason)
        }
    }

    private func run(reason: String) async {
        guard isSignedIn else { return }
        if Date.now < retryAt { return schedule(after: retryAt.timeIntervalSinceNow, reason: reason) }
        if isInking() {
            let since = inkHeldSince ?? .now
            inkHeldSince = since
            let left = Self.inkHoldMax - Date.now.timeIntervalSince(since)
            if left > 0 { return schedule(after: min(0.25, left), reason: reason) }
        }
        inkHeldSince = nil
        if running { again = true; return }
        running = true
        let began = Date.now
        await refreshConfig()
        do {
            while started, isSignedIn {
                let more: Bool
                if let step = try await snapshotOnce() { more = step } else { more = try await syncOnce() }
                if !more { break }
            }
        } catch is EpochChanged {
            // Signed out or in again mid-round: that round's result is dropped, not an error.
        } catch {
            status = .error
        }
        running = false
        log.record(at: began, reason: reason, ms: Date.now.timeIntervalSince(began) * 1000, outcome: status.rawValue, ok: status == .synced)
        if status == .synced {
            failures = 0
            retryAt = .distantPast
        } else {
            failures += 1
            let backoff = Double(config.retryBaseMs) / 1000 * pow(2, Double(min(failures - 1, 16)))
            retryAt = Date.now.addingTimeInterval(min(60, backoff))
        }
        nextRetryAt = retryAt
        let pending = again
        again = false
        if pending {
            schedule(after: 0, reason: "follow-up")
        } else {
            schedule(after: max(pollDelay, retryAt.timeIntervalSinceNow), reason: "poll")
        }
    }

    private func refreshConfig() async {
        // Timing changes rarely; waking (foreground, online, sign-in) refreshes it sooner.
        guard Date.now.timeIntervalSince(configCheckedAt) > 600 else { return }
        configCheckedAt = .now
        guard let (data, code) = try? await transport.send("GET", "/api/sync-config", body: nil), code == 200,
              let next = try? JSONDecoder().decode(SyncConfig.self, from: data) else { return }
        config = next
    }

    /// An admin changed the timing (a performance preset), sent down the socket: take it now.
    public func apply(config data: Data) {
        guard let next = try? JSONDecoder().decode(SyncConfig.self, from: data) else { return }
        config = next
        configCheckedAt = .now
    }

    /// Rows set aside as too large to sync (AppDatabase.quarantine); shown with the sync badge.
    public private(set) var heldRows = 0

    /// A row's UTF-8 bytes on the wire: its data, its other fields, the JSON around them and a comma.
    public nonisolated static func wireBytes(_ e: Entity) -> Int {
        e.data.serialized().count + e.id.utf8.count + e.kind.rawValue.utf8.count + e.notebookId.utf8.count
            + e.parentId.utf8.count + e.hlc.utf8.count + 80
    }

    /// A push read and encoded off the main actor.
    public struct PreparedPush: Sendable {
        public init(batch: AppDatabase.Batch, read: Int, body: Data, held: Int) {
            self.batch = batch; self.read = read; self.body = body; self.held = held
        }
        public var batch: AppDatabase.Batch
        /// Dirty rows read (before the byte budget), to tell whether more wait.
        public var read: Int
        /// The request body, JSON: `{since, generation?, changes, events}`.
        public var body: Data
        public var held: Int
    }

    /// Tests: called with `Thread.isMainThread` from the work that must stay off the main thread.
    public nonisolated(unsafe) static var workProbe: ((Bool) -> Void)?

    /// Appends a JSON-escaped string literal (with surrounding quotes) to `out` using bulk slice copies.
    private nonisolated static func appendJSONString(_ s: String, to out: inout Data) {
        out.append(0x22) // "
        var str = s
        str.withUTF8 { buf in
            var start = 0
            let count = buf.count
            var i = 0
            while i < count {
                let b = buf[i]
                if b >= 0x20 && b != 0x22 && b != 0x5c {
                    i += 1
                    continue
                }
                if i > start {
                    out.append(buf.baseAddress! + start, count: i - start)
                }
                switch b {
                case 0x22: out.append(contentsOf: [0x5c, 0x22])
                case 0x5c: out.append(contentsOf: [0x5c, 0x5c])
                case 0x08: out.append(contentsOf: [0x5c, 0x62])
                case 0x0c: out.append(contentsOf: [0x5c, 0x66])
                case 0x0a: out.append(contentsOf: [0x5c, 0x6e])
                case 0x0d: out.append(contentsOf: [0x5c, 0x72])
                case 0x09: out.append(contentsOf: [0x5c, 0x74])
                default:
                    let hex: [UInt8] = [0x30,0x31,0x32,0x33,0x34,0x35,0x36,0x37,0x38,0x39,0x61,0x62,0x63,0x64,0x65,0x66]
                    out.append(contentsOf: [0x5c, 0x75, 0x30, 0x30, hex[Int(b >> 4)], hex[Int(b & 0xf)]])
                }
                i += 1
                start = i
            }
            if count > start {
                out.append(buf.baseAddress! + start, count: count - start)
            }
        }
        out.append(0x22) // "
    }

    private nonisolated static func appendRawEntity(_ e: AppDatabase.RawEntityRow, to out: inout Data) {
        out.append(contentsOf: #"{"id":"#.utf8); appendJSONString(e.id, to: &out)
        out.append(contentsOf: #","kind":"#.utf8); appendJSONString(e.kind.rawValue, to: &out)
        out.append(contentsOf: #","notebookId":"#.utf8); appendJSONString(e.notebookId, to: &out)
        out.append(contentsOf: #","parentId":"#.utf8); appendJSONString(e.parentId, to: &out)
        out.append(contentsOf: #","hlc":"#.utf8); appendJSONString(e.hlc, to: &out)
        out.append(contentsOf: (e.deleted ? #","deleted":1,"data":"# : #","deleted":0,"data":"#).utf8)
        out.append(e.dataBlob)
        out.append(0x7d) // }
    }

    private nonisolated static func appendRawEvent(_ e: AppDatabase.RawEventRow, to out: inout Data) {
        out.append(contentsOf: #"{"id":"#.utf8); appendJSONString(e.id, to: &out)
        out.append(contentsOf: #","notebookId":"#.utf8); appendJSONString(e.notebookId, to: &out)
        out.append(contentsOf: #","sectionId":"#.utf8)
        if let s = e.sectionId { appendJSONString(s, to: &out) } else { out.append(contentsOf: "null".utf8) }
        out.append(contentsOf: #","type":"#.utf8); appendJSONString(e.type, to: &out)
        out.append(contentsOf: #","t":"#.utf8); out.append(contentsOf: String(e.t).utf8)
        out.append(contentsOf: #","device":"#.utf8); appendJSONString(e.device, to: &out)
        out.append(contentsOf: #","data":"#.utf8); out.append(e.dataBlob)
        out.append(0x7d) // }
    }

    /// Reads the next batch, sets aside rows too large to sync, keeps it within `pushBytes` (UTF-8,
    /// envelope included) and streams it directly into a single body buffer (zero per-row Data allocs).
    public nonisolated static func preparePush(_ db: AppDatabase) throws -> PreparedPush {
        workProbe?(Thread.isMainThread)
        let raw = try db.pendingRawBatch(entityLimit: entityBatch, eventLimit: eventBatch)
        let read = raw.entities.count
        var tooLarge: [(id: String, hlc: String)] = []
        var candidates: [AppDatabase.RawEntityRow] = []
        candidates.reserveCapacity(raw.entities.count)
        var estBytes = 256
        for e in raw.entities {
            if e.dataBlob.count > AppDatabase.maxRowBytes {
                tooLarge.append((e.id, e.hlc))
            } else {
                candidates.append(e)
                estBytes += e.dataBlob.count + 160
            }
        }
        var heldCount = raw.heldCount
        if !tooLarge.isEmpty {
            try db.quarantinePairs(tooLarge)
            heldCount += tooLarge.count
        }
        // Encode events once directly from raw blobs.
        var eventsBytes = Data([0x5b]) // [
        for (i, ev) in raw.events.enumerated() {
            if i > 0 { eventsBytes.append(0x2c) }
            appendRawEvent(ev, to: &eventsBytes)
        }
        eventsBytes.append(0x5d) // ]

        var body = Data()
        body.reserveCapacity(min(estBytes + eventsBytes.count, pushBytes + 1024))
        body.append(contentsOf: #"{"since":"#.utf8)
        body.append(contentsOf: String(raw.since).utf8)
        if let generation = raw.generation {
            body.append(contentsOf: #","generation":"#.utf8)
            appendJSONString(generation, to: &body)
        }
        if let mark = raw.mark {
            body.append(contentsOf: #","mark":{"id":"#.utf8)
            appendJSONString(mark.id, to: &body)
            body.append(contentsOf: #","hlc":"#.utf8)
            appendJSONString(mark.hlc, to: &body)
            body.append(0x7d)
        }
        body.append(contentsOf: #","changes":["#.utf8)

        // Stream entities directly into `body`, rolling back if the next row exceeds `pushBytes`.
        var used = 128 + eventsBytes.count
        var chosen: [AppDatabase.RawEntityRow] = []
        chosen.reserveCapacity(candidates.count)
        for (i, e) in candidates.enumerated() {
            let markPos = body.count
            if i > 0 { body.append(0x2c) }
            appendRawEntity(e, to: &body)
            let added = body.count - markPos
            if i > 0 && used + added > pushBytes {
                body.removeSubrange(markPos...)
                break
            }
            used += added
            chosen.append(e)
        }
        body.append(contentsOf: #"],"events":"#.utf8)
        body.append(eventsBytes)
        body.append(0x7d)

        // Lightweight batch metadata for applySync (acknowledgement only uses id + hlc).
        let batch = AppDatabase.Batch(
            since: raw.since,
            entities: chosen.map { Entity(id: $0.id, kind: $0.kind, notebookId: $0.notebookId, parentId: $0.parentId, data: .null, hlc: $0.hlc, deleted: $0.deleted, dirty: true) },
            events: raw.events.map { PadEvent(id: $0.id, notebookId: $0.notebookId, sectionId: $0.sectionId, type: $0.type, t: $0.t, device: $0.device, data: .null, synced: false) },
            mark: raw.mark
        )
        return PreparedPush(batch: batch, read: read, body: body, held: heldCount)
    }

    /// A reply applied: whether more is to do, and what the main actor shows.
    public struct AppliedReply: Sendable {
        public init(more: Bool, applied: Int, held: Int?) {
            self.more = more; self.applied = applied; self.held = held
        }
        public var more: Bool
        public var applied: Int
        public var held: Int?
    }

    /// Decodes a sync reply and applies it (acknowledgements, rows, cursor, generation, set-aside
    /// rows, a snapshot start), all off the main actor. Nil for a reply that isn't one.
    public nonisolated static func applyReply(_ db: AppDatabase, _ data: Data, sent: PreparedPush) throws -> AppliedReply? {
        workProbe?(Thread.isMainThread)
        guard let json = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let changes = json["changes"] as? [[String: Any]],
              let cursor = (json["cursor"] as? NSNumber)?.int64Value else { return nil }
        let remote = changes.compactMap(Entity.init(wire:))
        let reset = json["reset"] as? Bool ?? false
        let deferred = Set(json["deferred"] as? [String] ?? [])
        let rejected = Set(json["rejected"] as? [String] ?? [])
        _ = try db.applySync(sent: sent.batch, changes: remote, cursor: cursor, reset: reset, generation: json["generation"] as? String,
                             mark: CursorMark(json: json["mark"]), unacked: deferred.union(rejected))
        var held: Int?
        if !rejected.isEmpty {
            try db.quarantine(sent.batch.entities.filter { rejected.contains($0.id) })
            held = try db.quarantinedCount()
        }
        // Far behind (a long time away): the rest comes from a snapshot, not page by page.
        if let head = (json["head"] as? NSNumber)?.int64Value, try db.startSnapshot(ifBehind: head, by: snapshotGap) {
            return AppliedReply(more: true, applied: remote.count, held: held)
        }
        let batch = sent.batch
        // A restored room keeps pulling from the start.
        let more = reset || (json["more"] as? Bool ?? false) || sent.read == entityBatch || batch.entities.count < sent.read || batch.events.count == eventBatch
        return AppliedReply(more: more, applied: remote.count, held: held)
    }

    /// One push+pull round trip; true when there's more to do.
    public func syncOnce() async throws -> Bool {
        let db = db
        let e = epoch
        let push = try await Task.detached(priority: .utility) { try Self.preparePush(db) }.value
        heldRows = push.held
        if status != .synced || !push.batch.isEmpty { status = .syncing }

        var data = Data(), code = 0
        // On start or wake the socket is usually a moment from open; a sync over it costs no function call.
        await socket?.ready(within: Self.socketWait)
        do {
            if let reply = try await socket?.request(encoded: push.body) { (data, code) = (reply, 200) }
        } catch is SyncSocket.Refused {
            // The room refused the batch itself: sending it again over HTTP would be refused too.
            status = .error
            return false
        } catch {
            // The socket dropped mid-request; HTTP below finishes this round.
        }
        if code == 0 {
            do {
                (data, code) = try await transport.send("POST", "/api/sync", body: push.body)
            } catch {
                status = .offline
                return false
            }
        }
        try check(e)
        switch code {
        case 200..<300: break
        case 401: status = .needsLogin; return false
        case 503: status = .localOnly; return false
        default: status = .error; return false
        }
        let reply = data
        guard let applied = try await Task.detached(priority: .utility, operation: { try Self.applyReply(db, reply, sent: push) }).value else {
            status = .error
            return false
        }
        if let held = applied.held { heldRows = held }
        if applied.applied > 0 { activeAt = .now }
        status = .synced
        lastSyncedAt = .now
        return applied.more
    }

    /// Decodes a snapshot reply (up to 16 MB) and applies it off the main actor; nil if it was cut off.
    public nonisolated static func applySnapshotReply(_ db: AppDatabase, _ data: Data, fresh: Bool, kinds: [String]? = nil) throws -> Int? {
        workProbe?(Thread.isMainThread)
        guard let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let changes = json["changes"] as? [[String: Any]],
              let upto = (json["upto"] as? NSNumber)?.int64Value,
              let after = (json["after"] as? NSNumber)?.int64Value,
              let done = json["done"] as? Bool else { return nil }
        let remote = changes.compactMap(Entity.init(wire:))
        return try db.applySnapshot(remote, upto: upto, after: after, done: done, fresh: fresh, kinds: kinds, generation: json["generation"] as? String,
                                    mark: CursorMark(json: json["mark"])).count
    }

    /// One snapshot reply, applied (AppDatabase.SnapshotProgress); true when there's more to do.
    /// Nil when no snapshot is under way: a store that never synced starts one here.
    public func snapshotOnce() async throws -> Bool? {
        guard let progress = try db.snapshotProgress() else { return nil }
        let e = epoch
        status = .syncing
        var path = "/api/sync/snapshot?after=\(progress.after)"
        if let upto = progress.upto { path += "&upto=\(upto)" }
        if progress.fresh { path += "&fresh=1" }
        if let kinds = progress.kinds { path += "&kinds=\(kinds.joined(separator: ","))" }
        let data: Data, code: Int
        do {
            (data, code) = try await transport.get(path, timeout: Self.snapshotTimeout)
        } catch {
            status = .offline
            return false
        }
        try check(e)
        let db = db
        switch code {
        case 200..<300: break
        case 401: status = .needsLogin; return false
        case 503: status = .localOnly; return false
        case 404:
            try db.abandonSnapshot()
            return true
        default: status = .error; return false
        }
        let fresh = progress.fresh
        let kinds = progress.kinds
        guard let applied = try await Task.detached(priority: .utility, operation: { try Self.applySnapshotReply(db, data, fresh: fresh, kinds: kinds) }).value else {
            // Cut off mid-reply: ask again from the same place.
            status = .offline
            return false
        }
        if applied > 0 { activeAt = .now }
        return true
    }

    /// Socket `rows` frames, as text, applied one after another in the order they came.
    @ObservationIgnored private var rowFrames: AsyncStream<(Int, String)>.Continuation?

    /// A `rows` frame from the socket, still text: decoded and applied off the main actor, strictly
    /// after the frames before it (SyncSocket.onRowsText).
    public func enqueueRows(_ text: String) {
        if rowFrames == nil {
            let (stream, continuation) = AsyncStream<(Int, String)>.makeStream()
            rowFrames = continuation
            Task { [weak self] in
                for await (e, frame) in stream {
                    guard let self else { return }
                    // Queued under a session since ended: never applied.
                    guard e == self.epoch else { continue }
                    await self.applyRows(text: frame)
                }
            }
        }
        rowFrames?.yield((epoch, text))
    }

    /// Decodes a `rows` frame and applies it to the store; nil if it isn't one.
    public nonisolated static func applyRowsFrame(_ db: AppDatabase, _ text: String) throws -> AppDatabase.RowsResult? {
        workProbe?(Thread.isMainThread)
        guard let msg = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any],
              let from = (msg["from"] as? NSNumber)?.int64Value, let to = (msg["to"] as? NSNumber)?.int64Value,
              let changes = msg["changes"] as? [[String: Any]] else { return nil }
        return try db.applyRows(from: from, to: to, changes: changes.compactMap(Entity.init(wire:)), generation: msg["generation"] as? String,
                                mark: CursorMark(json: msg["mark"]))
    }

    private func applyRows(text: String) async {
        let db = db
        do {
            guard let result = try await Task.detached(priority: .utility, operation: { try Self.applyRowsFrame(db, text) }).value else { return }
            rowsApplied(result)
        } catch {
            requestSync(after: 0, reason: "socket rows failed to apply")
        }
    }

    private func rowsApplied(_ result: AppDatabase.RowsResult) {
        switch result {
        case .gap: requestSync(after: 0, reason: "socket gap")
        case .applied(let applied):
            if !applied.isEmpty { activeAt = .now; lastSyncedAt = .now }
        case .stale: break
        }
    }

    /// Another device's push, sent down the socket. Applied only when it continues straight on
    /// from our cursor; after a gap, a normal sync fetches what's missing instead.
    public func applyRows(_ rows: RoomRows) async {
        let db = db
        guard rows.epoch == nil || rows.epoch == epoch else { return }
        do {
            let result = try await Task.detached { try db.applyRows(from: rows.from, to: rows.to, changes: rows.changes, generation: rows.generation, mark: rows.mark) }.value
            switch result {
            case .gap: requestSync(after: 0, reason: "socket gap")
            case .applied(let applied):
                if !applied.isEmpty { activeAt = .now; lastSyncedAt = .now }
            case .stale: break
            }
        } catch {
            requestSync(after: 0, reason: "socket rows failed to apply")
        }
    }
}
