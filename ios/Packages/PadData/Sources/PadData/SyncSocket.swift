import Foundation
import PadModel

/// Which write sits at a cursor's seq, as the room gave it with that cursor (worker/src/core.ts CursorMark).
public struct CursorMark: Sendable, Equatable {
    public init(id: String, hlc: String) { self.id = id; self.hlc = hlc }
    public init?(json: Any?) {
        guard let o = json as? [String: Any], let id = o["id"] as? String, let hlc = o["hlc"] as? String else { return nil }
        self.init(id: id, hlc: hlc)
    }
    public var id: String
    public var hlc: String
    var wire: [String: String] { ["id": id, "hlc": hlc] }
}

/// Rows another device pushed, as the sync room sends them: everything with a seq in (from, to].
public struct RoomRows: Sendable {
    public init(from: Int64, to: Int64, changes: [Entity], generation: String? = nil, mark: CursorMark? = nil, epoch: Int? = nil) {
        self.from = from; self.to = to; self.changes = changes; self.generation = generation; self.mark = mark; self.epoch = epoch
    }

    public var from: Int64
    public var to: Int64
    public var changes: [Entity]
    /// The room's generation these seqs belong to (worker/src/core.ts Broadcast).
    public var generation: String? = nil
    /// The write at `to`.
    public var mark: CursorMark? = nil
    /// The sync epoch when the frame arrived (plan 1.3): dropped if the session changed before it applies.
    public var epoch: Int? = nil
}

/// The socket under the sync socket: URLSession's, a fake in tests.
@MainActor
public protocol RoomConnection: AnyObject {
    var onText: (String) -> Void { get set }
    var onClose: (String) -> Void { get set }
    func open(_ request: URLRequest)
    func send(_ text: String)
    func close()
}

/// The socket to this user's sync room (worker/src/index.ts), a port of src/lib/sync-socket.ts.
/// `request` sends one sync — the same body POST /api/sync takes — and returns the room's reply;
/// `onRows` gets the rows other devices push. Open while the app is in the foreground.
@MainActor
public final class SyncSocket {
    public enum Status: String, Sendable { case connecting, live, fallback, suspended }

    public struct Refused: Error {
        public var status: Int
        public init(status: Int) { self.status = status }
    }
    public struct Dropped: Error { public init() {} }

    public private(set) var status: Status = .suspended
    public var onStatus: (Status) -> Void = { _ in }
    public var onRows: (RoomRows) -> Void = { _ in }
    /// When set, `rows` frames go here as text instead, undecoded: SyncEngine decodes them off the
    /// main actor, in order (enqueueRows).
    public var onRowsText: ((String) -> Void)?
    /// A new sync config from the room ({t: "config"}), as JSON.
    public var onConfig: (Data) -> Void = { _ in }
    /// Dialogue mode's status from the device running it ({t: "dialogue"}, src/lib/dialogue.ts): the
    /// subtitle the moment it changes, ahead of the synced row.
    public var onDialogue: ([String: Any]) -> Void = { _ in }
    /// The cards remote's frames ({t: "cards"}, plan 9.4): probe/here/find/offer/act/end.
    public var onCards: ([String: Any]) -> Void = { _ in }
    /// A card the Mac's AI puts over the open page (`page_callout`, PadModel PageCallout); never stored.
    public var onCallout: ([String: Any]) -> Void = { _ in }
    /// Live ink strokes drawn on another device ({t: "ink"}).
    public var onInk: ([String: Any]) -> Void = { _ in }
    /// Live scroll-follow frames from another device ({t: "view"}).
    public var onView: ([String: Any]) -> Void = { _ in }
    /// Chat / background job update hints ({t: "chat"} / {t: "job"}).
    public var onHint: ([String: Any]) -> Void = { _ in }

    /// Sends a frame the room passes on to the other devices (live ink). False while not live.
    @discardableResult
    public func sendFrame(_ frame: [String: Any]) -> Bool {
        guard status == .live, let connection,
              let data = try? JSONSerialization.data(withJSONObject: frame), let text = String(data: data, encoding: .utf8) else { return false }
        connection.send(text)
        return true
    }

    /// In the foreground. Turning it on connects; off closes the socket.
    public var active = false {
        didSet {
            guard active != oldValue else { return }
            if active { connect() } else { suspend() }
        }
    }

    public var isLive: Bool { status == .live }

    public static let pingInterval: TimeInterval = 25
    public static let pongTimeout: TimeInterval = 10
    public static let requestTimeout: TimeInterval = 15
    /// Each try asks the server for a ticket, so a long sign-out doesn't keep calling it.
    public static let ticketRetryMax: TimeInterval = 5 * 60

    private let makeConnection: () -> RoomConnection
    private let makeRequest: () async -> URLRequest?
    private var connection: RoomConnection?
    private var generation = 0
    private var failures = 0
    private var retry: Task<Void, Never>?
    private var pinger: Task<Void, Never>?
    private var pongDue: Task<Void, Never>?
    private var nextId = 0
    private var pending: [String: CheckedContinuation<Data, Error>] = [:]
    /// When each pending sync went out, to line the clock up with the room's (serverNow).
    private var sentAt: [String: Date] = [:]
    /// The room's clock minus this device's, from the quickest round trip (sync-socket.ts observeClock).
    private var clockOffset: TimeInterval = 0
    private var clockRtt: TimeInterval = .infinity
    private var clockAt: Date?

    /// This device's time on the room's clock, in ms; nil until a sync over the socket has answered.
    public func serverNow() -> Int64? {
        guard clockAt != nil else { return nil }
        return Int64(((Date.now.timeIntervalSince1970 + clockOffset) * 1000).rounded())
    }

    private func observeClock(id: String, now: Any?) {
        guard let sent = sentAt.removeValue(forKey: id), let now = (now as? NSNumber)?.doubleValue else { return }
        let received = Date.now
        let rtt = received.timeIntervalSince(sent)
        if rtt <= clockRtt || received.timeIntervalSince(clockAt ?? .distantPast) > 600 {
            clockOffset = now / 1000 - (sent.timeIntervalSince1970 + received.timeIntervalSince1970) / 2
            clockRtt = rtt
            clockAt = received
        }
    }

    public let nearby: NearbyLink?

    /// `makeRequest`: the socket URL with a fresh ticket, or nil when offline or signed out.
    public init(nearbyRole: NearbyLink.Role? = nil, makeConnection: @escaping () -> RoomConnection = { URLSessionRoomConnection() },
         makeRequest: @escaping () async -> URLRequest?) {
        self.nearby = nearbyRole.map(NearbyLink.init)
        self.makeConnection = makeConnection
        self.makeRequest = makeRequest
    }

    /// Back online or signed in: reconnect now instead of waiting out the backoff.
    public func wake() {
        guard active else { return }
        failures = 0
        if connection == nil { connect() }
    }

    /// False after a sign-out: no socket, and no ticket requests, until `reauthenticate()`.
    public private(set) var signedIn = true

    /// Signed out: the socket authenticated for that session closes now, pending requests fail
    /// (their rows stay dirty), and nothing reconnects until a sign-in.
    public func signOut() {
        signedIn = false
        failures = 0
        teardown(.suspended)
    }

    /// Signed in, or a different session: never keep a socket opened for the old one. Closes it and,
    /// while active, opens a new one with a fresh ticket.
    public func reauthenticate() {
        signedIn = true
        failures = 0
        teardown(.suspended)
        if active { connect() }
    }

    /// The wait after `failures` failures: 1 s doubling to 30 s (before jitter).
    public nonisolated static func backoff(failures: Int) -> TimeInterval {
        min(30, pow(2, Double(min(failures, 5))))
    }

    private func publish(_ next: Status) {
        status = next
        onStatus(next)
    }

    private func connect() {
        guard active, signedIn, connection == nil else { return }
        retry?.cancel()
        generation += 1
        let current = generation
        publish(.connecting)
        Task { [self] in
            guard var request = await makeRequest() else {
                // Offline or signed out: try again later. Signing in or coming online wakes it sooner.
                guard current == generation else { return }
                publish(.fallback)
                let delay = min(Self.ticketRetryMax, Self.backoff(failures: failures))
                failures += 1
                retry = Task { [weak self] in
                    try? await Task.sleep(for: .seconds(delay))
                    guard let self, !Task.isCancelled else { return }
                    self.connect()
                }
                return
            }
            guard current == generation, active, connection == nil else { return }
            let conn = makeConnection()
            conn.onText = { [weak self] text in self?.received(text, generation: current) }
            conn.onClose = { [weak self] reason in self?.lost(reason, generation: current) }
            connection = conn
            if let nearby { request.setValue(nearby.role.rawValue, forHTTPHeaderField: "X-PadSync-Nearby") }
            conn.open(request)
        }
    }

    private func received(_ text: String, generation current: Int) {
        guard current == generation else { return }
        // The room only answers once the socket is open, so the first frame (usually the pong to the
        // ping sent on open) proves it.
        if status != .live { opened() }
        if text == "pong" { pongDue?.cancel(); return }
        // Rows and sync replies can be megabytes: hand them on without parsing them here, on the main actor.
        if let onRowsText, text.hasPrefix(#"{"t":"rows","#) { return onRowsText(text) }
        if let reply = Self.peekSync(text), let waiter = pending.removeValue(forKey: reply.id) {
            observeClock(id: reply.id, now: reply.now.map { NSNumber(value: $0) })
            if let code = reply.status, code >= 400 { waiter.resume(throwing: Refused(status: code)) } else { waiter.resume(returning: Data(text.utf8)) }
            return
        }
        guard let data = text.data(using: .utf8),
              let msg = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let kind = msg["t"] as? String else { return }
        // Only the room can originate this prefix. Do not accept it hidden inside a relayed frame.
        if kind == "nearby", text.hasPrefix(#"{"t":"nearby","#) {
            nearby?.receivePairing(msg)
        } else if kind == "rows" {
            guard let from = (msg["from"] as? NSNumber)?.int64Value, let to = (msg["to"] as? NSNumber)?.int64Value,
                  let changes = msg["changes"] as? [[String: Any]] else { return }
            onRows(RoomRows(from: from, to: to, changes: changes.compactMap(Entity.init(wire:)), generation: msg["generation"] as? String, mark: CursorMark(json: msg["mark"])))
        } else if kind == "config", let config = msg["config"], let body = try? JSONSerialization.data(withJSONObject: config) {
            onConfig(body)
        } else if kind == "dialogue" {
            onDialogue(msg)
        } else if kind == "cards" {
            onCards(msg)
        } else if kind == "page_callout" {
            onCallout(msg)
        } else if kind == "ink" {
            onInk(msg)
        } else if kind == "view" {
            onView(msg)
        } else if kind == "chat" || kind == "job" {
            onHint(msg)
        } else if kind == "sync", let id = msg["id"] as? String, let waiter = pending.removeValue(forKey: id) {
            observeClock(id: id, now: msg["now"])
            if let code = (msg["status"] as? NSNumber)?.intValue, code >= 400 {
                waiter.resume(throwing: Refused(status: code))
            } else {
                waiter.resume(returning: data)
            }
        }
    }

    /// The socket is up: start the heartbeat. URLSession reports the open only through its
    /// delegate, so `URLSessionRoomConnection` sends a ping at once and the pong (or any frame) lands here.
    private func opened() {
        failures = 0
        publish(.live)
        pinger?.cancel()
        let current = generation
        pinger = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(Self.pingInterval))
                guard let self, !Task.isCancelled, current == self.generation else { return }
                self.connection?.send("ping")
                self.pongDue?.cancel()
                // A socket the network dropped silently still looks open; no pong means it's gone.
                self.pongDue = Task { [weak self] in
                    try? await Task.sleep(for: .seconds(Self.pongTimeout))
                    guard let self, !Task.isCancelled, current == self.generation else { return }
                    self.lost("no pong", generation: current)
                }
            }
        }
    }

    private func teardown(_ next: Status) {
        if next == .suspended { nearby?.clear() } else { nearby?.roomLost() }
        generation += 1
        pinger?.cancel(); pongDue?.cancel(); retry?.cancel()
        let old = connection
        connection = nil
        old?.onText = { _ in }
        old?.onClose = { _ in }
        old?.close()
        for (_, waiter) in pending { waiter.resume(throwing: Dropped()) }
        pending = [:]
        sentAt = [:]
        publish(next)
    }

    private func lost(_ reason: String, generation current: Int) {
        guard current == generation else { return }
        teardown(.fallback)
        guard active else { return }
        let base = Self.backoff(failures: failures)
        failures += 1
        let delay = base / 2 + Double.random(in: 0...(base / 2))
        retry = Task { [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard let self, !Task.isCancelled else { return }
            self.connect()
        }
    }

    private func suspend() {
        teardown(.suspended)
    }

    /// While it is connecting, waits up to `seconds` for it to open, so a sync on start or wake can use it.
    public func ready(within seconds: TimeInterval) async {
        let deadline = Date.now.addingTimeInterval(seconds)
        while status == .connecting, Date.now < deadline {
            try? await Task.sleep(for: .milliseconds(50))
        }
    }

    /// A sync reply's id, status and room time, read from the front and back of the frame the room
    /// writes (`{"t":"sync","id":…,…,"now":…}`, worker/src/room.ts) without parsing its rows. Nil
    /// for anything else, which is then parsed whole.
    public nonisolated static func peekSync(_ text: String) -> (id: String, status: Int?, now: Double?)? {
        let head = #"{"t":"sync","id":""#
        guard text.hasPrefix(head) else { return nil }
        let rest = text.utf8.dropFirst(head.utf8.count)
        guard let quote = rest.firstIndex(of: UInt8(ascii: "\"")), let id = String(rest[rest.startIndex..<quote]) else { return nil }
        let after = text.utf8[text.utf8.index(after: quote)...]
        var status: Int?
        let statusKey = #","status":"#
        if String(decoding: after.prefix(statusKey.utf8.count), as: UTF8.self) == statusKey {
            status = Int(String(decoding: after.dropFirst(statusKey.utf8.count).prefix { $0 >= 48 && $0 <= 57 }, as: UTF8.self))
        }
        var now: Double?
        if let r = text.range(of: #","now":"#, options: .backwards) {
            now = Double(text[r.upperBound...].prefix { $0.isNumber || $0 == "." })
        }
        return (id, status, now)
    }

    /// One sync over the socket: the reply's JSON, or nil when the socket isn't live (use HTTP).
    /// Throws `Refused` when the room rejected the batch, `Dropped` when the socket went away.
    public func request(_ body: [String: Any]) async throws -> Data? {
        guard let encoded = try? JSONSerialization.data(withJSONObject: body) else { return nil }
        return try await request(encoded: encoded)
    }

    /// The same, with the body already encoded (off the main actor, SyncEngine.preparePush).
    public func request(encoded body: Data) async throws -> Data? {
        guard isLive, let connection else { return nil }
        nextId += 1
        let id = "r\(nextId)"
        guard let bodyText = String(data: body, encoding: .utf8) else { return nil }
        let text = #"{"t":"sync","id":"# + "\"\(id)\"" + #","body":"# + bodyText + "}"
        let current = generation
        let timeout = Task { [weak self] in
            try? await Task.sleep(for: .seconds(Self.requestTimeout))
            guard let self, !Task.isCancelled, let waiter = self.pending.removeValue(forKey: id) else { return }
            waiter.resume(throwing: Dropped())
            self.lost("request timeout", generation: current)
        }
        defer { timeout.cancel() }
        return try await withCheckedThrowingContinuation { (waiter: CheckedContinuation<Data, Error>) in
            pending[id] = waiter
            sentAt[id] = .now
            connection.send(text)
        }
    }
}

/// URLSession's WebSocket.
@MainActor
public final class URLSessionRoomConnection: RoomConnection {
    public init() {}
    public var onText: (String) -> Void = { _ in }
    public var onClose: (String) -> Void = { _ in }
    private var task: URLSessionWebSocketTask?

    public func open(_ request: URLRequest) {
        let task = URLSession.shared.webSocketTask(with: request)
        self.task = task
        task.resume()
        // The room answers "ping" with "pong" without waking: that reply is how the socket shows it's open.
        send("ping")
        receive(task)
    }

    private func receive(_ task: URLSessionWebSocketTask) {
        task.receive { [weak self] result in
            Task { @MainActor in
                guard let self, self.task === task else { return }
                switch result {
                case .success(.string(let text)):
                    self.onText(text)
                    self.receive(task)
                case .success:
                    self.receive(task)
                case .failure(let error):
                    self.task = nil
                    self.onClose(error.localizedDescription)
                }
            }
        }
    }

    public func send(_ text: String) {
        guard let task else { return }
        task.send(.string(text)) { [weak self] error in
            guard let error else { return }
            Task { @MainActor in
                guard let self, self.task === task else { return }
                self.task = nil
                task.cancel(with: .goingAway, reason: nil)
                self.onClose(error.localizedDescription)
            }
        }
    }

    public func close() {
        task?.cancel(with: .normalClosure, reason: nil)
        task = nil
    }
}
