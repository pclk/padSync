import Foundation

/// An iPad can ask for the bytes of a shared PDF after getting the normal
/// account-authorized metadata. The Mac only accepts uploaded UUIDs and must
/// match both size and digest. Local-only originals never qualify.
@MainActor
final class NearbyPDF {
    private static let maximum = 100 * 1024 * 1024
    private static let chunk = 60 * 1024
    private var receiving: CheckedContinuation<Data?, Never>?
    private var prefix = Data()
    private var size = 0
    private var bytes = Data()
    private var deadline: Task<Void, Never>?
    private var sending: Task<Void, Never>?
    private var lastChunk = 0.0
    // The test pair runs on one Mac with a single filesystem.
    var readFile: @Sendable (String) -> Data? = { id in
        guard let url = PDFFiles.fileURL(for: id) else { return nil }
        return try? Data(contentsOf: url, options: .mappedIfSafe)
    }

    func request(id: String, size: Int, hash: String, send: (Data) -> Void) async -> Data? {
        guard receiving == nil, UUID(uuidString: id) != nil, (5...Self.maximum).contains(size),
              hash.utf8.count == 64 else { return nil }
        let nonce = UUID().uuidString
        let frame: [String: Any] = ["t": "pdf", "id": id, "size": size, "hash": hash, "request": nonce]
        guard let request = try? JSONSerialization.data(withJSONObject: frame) else { return nil }
        prefix = Data(nonce.utf8)
        self.size = size
        lastChunk = ProcessInfo.processInfo.systemUptime
        return await withCheckedContinuation { reply in
            receiving = reply
            send(request)
            deadline = Task { [weak self] in
                for _ in 0..<30 {
                    try? await Task.sleep(for: .seconds(1))
                    guard !Task.isCancelled, let self else { return }
                    if ProcessInfo.processInfo.systemUptime - self.lastChunk > 1.5 { break }
                }
                self?.finish(nil)
            }
        }
    }

    // One ordered transfer per link. The nonce excludes a late chunk from a
    // timed-out request. A prefix without a payload is a cache miss.
    func append(_ data: Data) {
        guard receiving != nil, data.starts(with: prefix) else { return }
        let more = data.dropFirst(prefix.count)
        guard !more.isEmpty, bytes.count + more.count <= size else { return finish(nil) }
        bytes.append(more)
        lastChunk = ProcessInfo.processInfo.systemUptime
        if bytes.count == size { finish(bytes) }
    }

    private func finish(_ data: Data?) {
        deadline?.cancel()
        deadline = nil
        bytes = Data()
        receiving?.resume(returning: data)
        receiving = nil
    }

    func cancel() {
        sending?.cancel()
        sending = nil
        finish(nil)
    }

    func serve(_ frame: [String: Any], send: @escaping @MainActor (Data) async -> Bool) {
        guard let id = frame["id"] as? String, UUID(uuidString: id) != nil,
              let size = frame["size"] as? Int, (5...Self.maximum).contains(size),
              let hash = frame["hash"] as? String, hash.utf8.count == 64,
              let nonce = frame["request"] as? String, UUID(uuidString: nonce) != nil else { return }
        sending?.cancel()
        sending = Task { [readFile] in
            let header = Data(nonce.utf8)
            let file = await Task.detached(priority: .utility) { () -> Data? in
                guard let data = readFile(id), data.count == size,
                      (try? PDFFiles.verify(data, size: size, sha256: hash)) != nil else { return nil }
                return data
            }.value
            guard !Task.isCancelled else { return }
            guard let file else { _ = await send(header); return }
            // Wait for each write so heartbeats are never behind a whole file.
            for offset in stride(from: 0, to: file.count, by: Self.chunk) {
                guard !Task.isCancelled else { return }
                let end = min(file.count, offset + Self.chunk)
                guard await send(header + file[offset..<end]) else { return }
            }
        }
    }
}
