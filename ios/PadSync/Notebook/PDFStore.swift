import CryptoKit
import Foundation
import PDFKit
import UIKit

/// PDF backgrounds for imported pages. Files download once through /api/pdfs (checked against
/// the stored size and SHA-256, like openPdf in src/lib/pdf.ts) and stay in Application Support;
/// pages render with PDFKit, one at a time, into a memory-bounded cache.
actor PDFStore {
    static let shared = PDFStore()

    enum Failure: LocalizedError {
        case unavailable(String)
        var errorDescription: String? { if case .unavailable(let m) = self { m } else { nil } }
    }

    private var documents: [String: PDFDocument] = [:]
    private var order: [String] = [] // most recent last; two open documents at most
    private var downloads: [String: Task<URL, Error>] = [:]
    private let images = NSCache<NSString, UIImage>()

    init() {
        images.totalCostLimit = 256 * 1024 * 1024
    }

    private static let folder: URL = {
        let base = (try? FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true))
            ?? FileManager.default.temporaryDirectory
        let dir = base.appendingPathComponent("pdfs", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }()

    /// The most pixels one rendered page may have (about 64 MB of RGBA), and its longest side.
    static let maxRasterPixels: CGFloat = 16_000_000
    static let maxRasterDimension: CGFloat = 8192

    /// `requestedScale`, lowered as far as a page of `size` points needs to stay within the pixel
    /// and side budgets (a tall page at 4× would be ~925 MB). Ordinary pages keep the full scale.
    static func boundedScale(size: CGSize, requestedScale: CGFloat, maxPixels: CGFloat = maxRasterPixels, maxDimension: CGFloat = maxRasterDimension) -> CGFloat {
        guard size.width > 0, size.height > 0, requestedScale > 0 else { return max(requestedScale, 0.25) }
        let byPixels = (maxPixels / (size.width * size.height)).squareRoot()
        let bySide = maxDimension / max(size.width, size.height)
        return max(0.25, min(requestedScale, byPixels, bySide))
    }

    private static func imageKey(_ documentId: String, _ page: Int, _ size: CGSize, _ scale: CGFloat) -> NSString {
        "\(documentId):\(page):\(Int(size.width.rounded()))x\(Int(size.height.rounded())):\(scale)" as NSString
    }

    /// A rendered page `size` points at `scale` pixels per point (lowered for a huge page,
    /// boundedScale), cached by page, size and the scale it was drawn at.
    func image(documentId: String, page: Int, size: CGSize, scale requested: CGFloat) async throws -> UIImage {
        guard size.width > 0, size.height > 0 else { throw Failure.unavailable("Page \(page) has no size") }
        let scale = Self.boundedScale(size: size, requestedScale: requested)
        let key = Self.imageKey(documentId, page, size, scale)
        if let hit = images.object(forKey: key) { return hit }
        let doc = try await document(documentId)
        guard let pdfPage = doc.page(at: page - 1) else { throw Failure.unavailable("Page \(page) is missing from the PDF") }
        let format = UIGraphicsImageRendererFormat()
        format.scale = scale
        format.opaque = true
        let image = UIGraphicsImageRenderer(size: size, format: format).image { ctx in
            UIColor.white.setFill()
            ctx.fill(CGRect(origin: .zero, size: size))
            let box = pdfPage.bounds(for: .cropBox)
            let rotated = pdfPage.rotation % 180 != 0
            let pageWidth = rotated ? box.height : box.width
            let cg = ctx.cgContext
            // PDF space is bottom-up; flip, then scale the page to the section's width.
            cg.translateBy(x: 0, y: size.height)
            cg.scaleBy(x: size.width / pageWidth, y: -size.width / pageWidth)
            pdfPage.draw(with: .cropBox, to: cg)
        }
        images.setObject(image, forKey: key, cost: Int(ceil(size.width * scale) * ceil(size.height * scale) * 4))
        return image
    }

    /// A cached image at any scale, sharpest first, to show while the wanted one renders.
    func cachedImage(documentId: String, page: Int, size: CGSize, scales: [CGFloat]) -> UIImage? {
        for s in Set(scales.map { Self.boundedScale(size: size, requestedScale: $0) }).sorted(by: >) {
            if let hit = images.object(forKey: Self.imageKey(documentId, page, size, s)) { return hit }
        }
        return nil
    }

    private var contents: [String: PDFContents] = [:]

    /// The PDF's bookmarks and annotation-pack page map, for the notebook's Contents (cached).
    func contents(documentId id: String) async -> PDFContents? {
        if let hit = contents[id] { return hit }
        guard let doc = try? await document(id) else { return nil }
        let pack = doc.documentRef.flatMap(PackPage.embeddedPack(in:))
        var out = PDFContents(pack: pack?.pages, packFile: pack?.file)
        func walk(_ node: PDFOutline, depth: Int) {
            for i in 0..<node.numberOfChildren {
                guard let child = node.child(at: i) else { continue }
                if let label = child.label, let page = child.destination?.page {
                    out.bookmarks.append(.init(label: label, page: doc.index(for: page) + 1, depth: depth))
                }
                walk(child, depth: depth + 1)
            }
        }
        if let root = doc.outlineRoot { walk(root, depth: 0) }
        contents[id] = out
        return out
    }

    private func document(_ id: String) async throws -> PDFDocument {
        if let doc = documents[id] {
            order.removeAll { $0 == id }
            order.append(id)
            return doc
        }
        let file = try await localFile(id)
        guard let doc = PDFDocument(url: file) else { throw Failure.unavailable("The PDF couldn't be opened") }
        documents[id] = doc
        order.append(id)
        if order.count > 2 { documents[order.removeFirst()] = nil }
        return doc
    }

    /// Whether this iPad keeps the PDF (a course downloaded for offline study, FT-015).
    nonisolated static func hasLocalFile(_ id: String) -> Bool {
        FileManager.default.fileExists(atPath: folder.appendingPathComponent("\(id.replacingOccurrences(of: "/", with: "_")).pdf").path)
    }

    /// Downloads the PDF into the app's folder, checked, unless it's already there.
    func prefetch(_ id: String) async throws {
        _ = try await localFile(id)
    }

    private func localFile(_ id: String) async throws -> URL {
        let file = Self.folder.appendingPathComponent("\(id.replacingOccurrences(of: "/", with: "_")).pdf")
        if FileManager.default.fileExists(atPath: file.path) { return file }
        // Imported "Local only" on another device (or in this app's web view before the app kept a
        // copy): the server never had it, so don't ask.
        if id.hasPrefix("local-") { throw Failure.unavailable("This PDF is stored on another device only") }
        if let running = downloads[id] { return try await running.value }
        let task = Task { try await Self.download(id, to: file) }
        downloads[id] = task
        defer { downloads[id] = nil }
        return try await task.value
    }

    // MARK: PDFs from the web view

    // A PDF imported in the app's web view (Local only, or uploaded) arrives over the store bridge
    // in chunks (StoreBridge savePdfChunk / commitPdf / discardPdf), so a 100 MB file never sits in
    // memory whole: each chunk is appended to a staging file, which is checked and moved into place
    // on commit.

    /// A document id that can name a file: letters, digits, `_` and `-`.
    static func validId(_ id: String) -> Bool {
        (1...100).contains(id.utf8.count) && id.utf8.allSatisfy { b in
            (b >= 48 && b <= 57) || (b >= 65 && b <= 90) || (b >= 97 && b <= 122) || b == 95 || b == 45
        }
    }

    static func fileURL(for id: String) -> URL? {
        validId(id) ? folder.appendingPathComponent("\(id).pdf") : nil
    }

    private static func stagingURL(for id: String) -> URL? {
        validId(id) ? folder.appendingPathComponent(".staging-\(id).tmp") : nil
    }

    /// Writes `data` at `offset` of the staging file (`reset` starts it afresh). Chunks come in order.
    static func stagePdfChunk(id: String, offset: Int, data: Data, reset: Bool) throws {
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
    static func commitPdf(id: String, size: Int) throws {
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

    static func discardPdf(id: String) {
        if let staged = stagingURL(for: id) { try? FileManager.default.removeItem(at: staged) }
    }

    private static func download(_ id: String, to file: URL) async throws -> URL {
        var comps = URLComponents()
        comps.path = "/api/pdfs"
        comps.queryItems = [URLQueryItem(name: "id", value: id)]
        let (meta, res) = try await URLSession.shared.data(for: await Server.request(comps.string!))
        let info = try JSONSerialization.jsonObject(with: meta) as? [String: Any] ?? [:]
        guard (res as? HTTPURLResponse)?.statusCode == 200, let urlString = info["url"] as? String, let url = URL(string: urlString) else {
            throw Failure.unavailable(info["error"] as? String ?? "PDF unavailable (it may be stored on another device only)")
        }
        let (bytes, download) = try await URLSession.shared.data(from: url)
        guard (download as? HTTPURLResponse)?.statusCode == 200 else { throw Failure.unavailable("PDF download failed") }
        let hash = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
        guard bytes.starts(with: Data("%PDF-".utf8)), (info["size"] as? NSNumber)?.intValue == bytes.count, hash == info["sha256"] as? String else {
            throw Failure.unavailable("PDF integrity check failed")
        }
        try bytes.write(to: file, options: .atomic)
        return file
    }
}
