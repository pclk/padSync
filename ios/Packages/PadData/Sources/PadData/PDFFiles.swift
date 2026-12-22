import CryptoKit
import Foundation
import PadModel

/// PDF backgrounds on disk (plan 1.1f): where each lives in Application Support, the chunked
/// hand-over from the web view, and the download through /api/pdfs, checked against the stored
/// size and SHA-256 like openPdf in src/lib/pdf.ts. Rendering and outlines stay in the app
/// (PDFStore), which uses PDFKit and UIKit.
public enum PDFFiles {
    public enum Failure: LocalizedError {
        case unavailable(String)
        public var errorDescription: String? { if case .unavailable(let m) = self { m } else { nil } }
    }

    public static let folder: URL = {
        let base = (try? FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true))
            ?? FileManager.default.temporaryDirectory
        let dir = base.appendingPathComponent("pdfs", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }()

    /// Where a downloaded PDF is kept (any id: `/` becomes `_`).
    public static func localURL(_ id: String) -> URL {
        folder.appendingPathComponent("\(id.replacingOccurrences(of: "/", with: "_")).pdf")
    }

    /// Whether this iPad keeps the PDF (a course downloaded for offline study, FT-015).
    public static func hasLocalFile(_ id: String) -> Bool {
        FileManager.default.fileExists(atPath: localURL(id).path)
    }

    // MARK: PDFs from the web view

    // A PDF imported in the app's web view (Local only, or uploaded) arrives over the store bridge
    // in chunks (StoreBridge savePdfChunk / commitPdf / discardPdf), so a 100 MB file never sits in
    // memory whole: each chunk is appended to a staging file, which is checked and moved into place
    // on commit.

    /// A document id that can name a file: letters, digits, `_` and `-`.
    public static func validId(_ id: String) -> Bool {
        (1...100).contains(id.utf8.count) && id.utf8.allSatisfy { b in
            (b >= 48 && b <= 57) || (b >= 65 && b <= 90) || (b >= 97 && b <= 122) || b == 95 || b == 45
        }
    }

    public static func fileURL(for id: String) -> URL? {
        validId(id) ? folder.appendingPathComponent("\(id).pdf") : nil
    }

    private static func stagingURL(for id: String) -> URL? {
        validId(id) ? folder.appendingPathComponent(".staging-\(id).tmp") : nil
    }

    /// Writes `data` at `offset` of the staging file (`reset` starts it afresh). Chunks come in order.
    public static func stagePdfChunk(id: String, offset: Int, data: Data, reset: Bool) throws {
        guard let url = stagingURL(for: id) else { throw Failure.unavailable("Invalid document id") }
        if reset { try? FileManager.default.removeItem(at: url) }
        if !FileManager.default.fileExists(atPath: url.path) {
            guard offset == 0 else { throw Failure.unavailable("PDF chunk out of order") }
            FileManager.default.createFile(atPath: url.path, contents: nil)
        }
        let handle = try FileHandle(forWritingTo: url)
        defer { try? handle.close() }
        let end = try handle.seekToEnd()
        guard end == UInt64(offset) else { throw Failure.unavailable("PDF chunk out of order") }
        try handle.write(contentsOf: data)
    }

    /// Checks the staged file (its size, and that it's a PDF) and moves it into place.
    public static func commitPdf(id: String, size: Int) throws {
        guard let staged = stagingURL(for: id), let target = fileURL(for: id) else { throw Failure.unavailable("Invalid document id") }
        defer { try? FileManager.default.removeItem(at: staged) }
        let attributes = try FileManager.default.attributesOfItem(atPath: staged.path)
        guard (attributes[.size] as? NSNumber)?.intValue == size else { throw Failure.unavailable("PDF size mismatch") }
        let handle = try FileHandle(forReadingFrom: staged)
        let head = try handle.read(upToCount: 5) ?? Data()
        try handle.close()
        guard head == Data("%PDF-".utf8) else { throw Failure.unavailable("Not a PDF") }
        if FileManager.default.fileExists(atPath: target.path) {
            _ = try FileManager.default.replaceItemAt(target, withItemAt: staged)
        } else {
            try FileManager.default.moveItem(at: staged, to: target)
        }
    }

    public static func discardPdf(id: String) {
        if let staged = stagingURL(for: id) { try? FileManager.default.removeItem(at: staged) }
    }

    // MARK: Download

    /// The PDF's file, downloaded and checked unless it's already here.
    public static func download(_ id: String, transport: SyncTransport, nearby: NearbyLink? = nil,
                                fetch: @Sendable (URL) async throws -> (Data, Int) = PDFFiles.fetch) async throws -> URL {
        let file = localURL(id)
        if FileManager.default.fileExists(atPath: file.path) { return file }
        var comps = URLComponents()
        comps.path = "/api/pdfs"
        comps.queryItems = [URLQueryItem(name: "id", value: id)]
        let (meta, status) = try await transport.get(comps.string!, timeout: 60)
        let info = (try? JSONSerialization.jsonObject(with: meta) as? [String: Any]) ?? [:]
        if status == 401 { throw Failure.unavailable("Sign in to download this PDF") }
        // Imported on one device, which may send it later under this same id (MacPDFUploads).
        if status == 404, id.hasPrefix("local-") { throw Failure.unavailable("This PDF is only on the device that imported it") }
        guard status == 200, let urlString = info["url"] as? String, let url = URL(string: urlString) else {
            throw Failure.unavailable(info["error"] as? String ?? "PDF unavailable (it may be stored on another device only)")
        }
        let size = (info["size"] as? NSNumber)?.intValue
        let hash = info["sha256"] as? String
        if let nearby, let size, let hash, let local = await nearby.sharedPDF(id: id, size: size, hash: hash),
           (try? verify(local, size: size, sha256: hash)) != nil {
            try local.write(to: file, options: .atomic)
            return file
        }
        let (bytes, code) = try await fetch(url)
        guard code == 200 else { throw Failure.unavailable("PDF download failed") }
        try verify(bytes, size: size, sha256: hash)
        try bytes.write(to: file, options: .atomic)
        return file
    }

    /// A PDF's bytes as /api/pdfs described them: a PDF, of that size, with that SHA-256.
    public static func verify(_ bytes: Data, size: Int?, sha256: String?) throws {
        let hash = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
        guard bytes.starts(with: Data("%PDF-".utf8)), size == bytes.count, hash == sha256 else {
            throw Failure.unavailable("PDF integrity check failed")
        }
    }

    /// The signed URL /api/pdfs returned, fetched as is.
    @Sendable public static func fetch(_ url: URL) async throws -> (Data, Int) {
        let (bytes, res) = try await URLSession.shared.data(from: url)
        return (bytes, (res as? HTTPURLResponse)?.statusCode ?? 0)
    }
}
