import Foundation

/// The app's way to the server for PadData (plan 1.1c): requests carry the session (Server), and a
/// 401 signs the app out. The package itself never sees `Server`, which imports WebKit.
struct HTTPTransport: SyncTransport {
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

extension SyncEngine {
    /// The engine on the app's own transport.
    convenience init(db: AppDatabase) {
        self.init(db: db, transport: HTTPTransport())
    }
}

extension SyncSocket {
    /// The socket opened with a ticket from the app's session.
    convenience init(makeConnection: @escaping () -> RoomConnection = { URLSessionRoomConnection() }) {
        self.init(makeConnection: makeConnection, makeRequest: { await Server.syncSocketRequest() })
    }
}
