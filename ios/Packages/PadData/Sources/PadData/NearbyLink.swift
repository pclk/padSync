import Foundation
import Network
import Security

/// An optional direct link for previews and shared PDFs. The authenticated room gives the pair
/// a fresh random Bonjour name and TLS key. Neither goes to disk. Only the name is
/// advertised. Saved edits and acknowledgements never enter this transport.
@MainActor
public final class NearbyLink {
    public enum Role: String { case ipad, mac }
    public static let interval = 1.0 / 120
    static let service = "_padsync-live._tcp"
    private static let limit = 64 * 1024
    let role: Role
    public var enabled = true { didSet { if enabled != oldValue { restart() } } }
    public var onStatus: (Bool) -> Void = { _ in }
    public var onPreview: ([String: Any]) -> Void = { _ in }
    public private(set) var connected = false
    /// A new stream needs a stroke's prefix, even if the last connection had it.
    public private(set) var generation = 0
    public var needsRelay: Bool { !connected || relay }
    let pdf = NearbyPDF()
    private var relay = true
    private var pairing: (name: String, key: Data)?
    private var listener: NWListener?
    private var connection: NWConnection?
    private var retry: Task<Void, Never>?
    private var heartbeat: Task<Void, Never>?
    private var expiry: Task<Void, Never>?
    private var lastReply: TimeInterval = 0
    private var inFlight = 0
    private var failures = 0

    init(_ role: Role) { self.role = role }

    func receivePairing(_ frame: [String: Any]) {
        relay = frame["relay"] as? Bool ?? true
        if frame["reset"] as? Bool == true { return clear() }
        guard let name = frame["name"] as? String, UUID(uuidString: name) != nil,
              let encoded = frame["key"] as? String, let key = Data(base64Encoded: encoded),
              key.count == 32 else { return }
        expiry?.cancel()
        expiry = nil
        pairing = (name, key)
        restart()
    }

    func clear() {
        expiry?.cancel()
        expiry = nil
        pairing = nil
        relay = true
        restart()
    }

    /// A brief outage should not interrupt a connected pair. A sign-out, a
    /// replacement session or a reset from the room clears it immediately.
    func roomLost() {
        guard pairing != nil, expiry == nil else { return }
        relay = true
        expiry = Task { [weak self] in
            try? await Task.sleep(for: .seconds(60))
            if !Task.isCancelled { self?.clear() }
        }
    }

    private func restart() {
        retry?.cancel()
        retry = nil
        listener?.cancel()
        listener = nil
        disconnect()
        failures = 0
        start()
    }

    private func disconnect() {
        pdf.cancel()
        heartbeat?.cancel()
        heartbeat = nil
        connection?.cancel()
        connection = nil
        inFlight = 0
        if connected {
            connected = false
            onStatus(false)
        }
    }

    // Use the system TLS-PSK handshake on both ends. A Bonjour name alone
    // never authenticates a peer. TCP preserves the order of Pencil deltas.
    static func parameters(key: Data) -> NWParameters {
        let tls = NWProtocolTLS.Options()
        let options = tls.securityProtocolOptions
        sec_protocol_options_set_min_tls_protocol_version(options, .TLSv12)
        sec_protocol_options_set_max_tls_protocol_version(options, .TLSv12)
        sec_protocol_options_append_tls_ciphersuite(options, tls_ciphersuite_t(rawValue: UInt16(TLS_PSK_WITH_AES_128_GCM_SHA256))!)
        let secret = key.withUnsafeBytes { DispatchData(bytes: $0) }
        let identity = Data("padsync-preview-v1".utf8).withUnsafeBytes { DispatchData(bytes: $0) }
        sec_protocol_options_add_pre_shared_key(options, secret as __DispatchData, identity as __DispatchData)
        let tcp = NWProtocolTCP.Options()
        tcp.noDelay = true
        let params = NWParameters(tls: tls, tcp: tcp)
        params.prohibitedInterfaceTypes = [.cellular]
        params.serviceClass = .responsiveData
        let frames = NWProtocolWebSocket.Options()
        frames.maximumMessageSize = limit
        params.defaultProtocolStack.applicationProtocols.insert(frames, at: 0)
        return params
    }

    private func start() {
        guard enabled, let pairing else { return }
        let params = Self.parameters(key: pairing.key)
        switch role {
        case .ipad:
            let endpoint = NWEndpoint.service(name: pairing.name, type: Self.service, domain: "local.", interface: nil)
            attach(NWConnection(to: endpoint, using: params))
        case .mac:
            guard let server = try? NWListener(using: params) else { return retryLater() }
            listener = server
            server.service = .init(name: pairing.name, type: Self.service)
            server.newConnectionHandler = { [weak self, weak server] peer in
                MainActor.assumeIsolated {
                    guard let self, let server, self.listener === server, self.connection == nil else {
                        peer.cancel()
                        return
                    }
                    self.attach(peer)
                }
            }
            server.stateUpdateHandler = { [weak self, weak server] state in
                MainActor.assumeIsolated {
                    guard let self, let server, self.listener === server, case .failed = state else { return }
                    server.cancel()
                    self.listener = nil
                    self.disconnect()
                    self.retryLater()
                }
            }
            server.start(queue: .main)
        }
    }

    private func retryLater() {
        guard enabled, pairing != nil, retry == nil else { return }
        let delay = min(30, 1 << min(5, failures))
        failures += 1
        retry = Task { [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard !Task.isCancelled, let self else { return }
            self.retry = nil
            self.start()
        }
    }

    private func lost(_ peer: NWConnection) {
        guard peer === connection else { return }
        disconnect()
        if role == .ipad { retryLater() }
    }

    private func attach(_ peer: NWConnection) {
        connection = peer
        peer.stateUpdateHandler = { [weak self, weak peer] state in
            MainActor.assumeIsolated {
                guard let self, let peer, self.connection === peer else { return }
                switch state {
                case .ready:
                    self.read(peer)
                    if self.role == .ipad { self.write(Data([0]), to: peer) }
                case .failed, .cancelled: self.lost(peer)
                case .waiting where self.connected: self.lost(peer)
                default: break
                }
            }
        }
        peer.start(queue: .main)
        lastReply = ProcessInfo.processInfo.systemUptime
        heartbeat = Task { [weak self, weak peer] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1))
                guard !Task.isCancelled, let self, let peer, self.connection === peer else { return }
                let age = ProcessInfo.processInfo.systemUptime - self.lastReply
                if age > (self.connected ? 3 : 6) { return self.lost(peer) }
                if self.connected && self.role == .ipad { self.write(Data([0]), to: peer) }
            }
        }
    }

    private func read(_ peer: NWConnection) {
        peer.receiveMessage { [weak self, weak peer] data, _, _, error in
            MainActor.assumeIsolated {
                guard let self, let peer, self.connection === peer else { return }
                guard error == nil, let data, !data.isEmpty, data.count <= Self.limit else { return self.lost(peer) }
                if data.count == 1, data.first == (self.role == .mac ? 0 : 1) {
                    self.lastReply = ProcessInfo.processInfo.systemUptime
                    if self.role == .mac { self.write(Data([1]), to: peer) }
                    if !self.connected {
                        self.failures = 0
                        self.generation &+= 1
                        self.connected = true
                        self.onStatus(true)
                    }
                } else if self.connected, self.role == .ipad {
                    self.pdf.append(data)
                } else if self.connected, self.role == .mac,
                          let frame = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                    switch frame["t"] as? String {
                    case "ink", "view": self.onPreview(frame)
                    case "pdf":
                        self.pdf.serve(frame) { [weak self, weak peer] data in
                            guard let self, let peer, self.connection === peer else { return false }
                            return await withCheckedContinuation { reply in
                                self.write(data, to: peer) { reply.resume(returning: $0) }
                            }
                        }
                    default: return self.lost(peer)
                    }
                } else { return self.lost(peer) }
                if self.connection === peer { self.read(peer) }
            }
        }
    }

    /// Prefer falling back to the normal relay over queuing stale frames.
    @discardableResult
    public func send(_ frame: [String: Any]) -> Bool {
        guard role == .ipad, connected, let peer = connection,
              let type = frame["t"] as? String, type == "ink" || type == "view",
              let data = try? JSONSerialization.data(withJSONObject: frame), data.count <= Self.limit else { return false }
        guard inFlight < 16 else { lost(peer); return false }
        write(data, to: peer)
        return true
    }

    func sharedPDF(id: String, size: Int, hash: String) async -> Data? {
        guard role == .ipad, connected, let peer = connection else { return nil }
        return await pdf.request(id: id, size: size, hash: hash) { self.write($0, to: peer) }
    }

    private func write(_ data: Data, to peer: NWConnection, completion: (@Sendable (Bool) -> Void)? = nil) {
        inFlight += 1
        let context = NWConnection.ContentContext(identifier: "preview", metadata: [NWProtocolWebSocket.Metadata(opcode: .binary)])
        peer.send(content: data, contentContext: context, isComplete: true, completion: .contentProcessed { [weak self, weak peer] error in
            completion?(error == nil)
            MainActor.assumeIsolated {
                guard let self, let peer, self.connection === peer else { return }
                self.inFlight -= 1
                if error != nil { self.lost(peer) }
            }
        })
    }
}
