import Foundation
import PDFKit
import UIKit
import os

/// PDF backgrounds for imported pages. Files download once from the Mac or /api/pdfs and stay in
/// Application Support (PadData's PDFFiles); pages render with PDFKit, one at a time, into a
/// memory-bounded cache.
actor PDFStore {
    static let shared = PDFStore()
    private weak var nearby: NearbyLink?
    func useNearby(_ link: NearbyLink?) { nearby = link }

    typealias Failure = PDFFiles.Failure

    /// Thread-safe NSCache wrapper for Swift 6 Sendable conformance.
    private final class ImageCache: @unchecked Sendable {
        let storage = NSCache<NSString, UIImage>()
        func object(forKey key: NSString) -> UIImage? { storage.object(forKey: key) }
        func setObject(_ obj: UIImage, forKey key: NSString, cost: Int) { storage.setObject(obj, forKey: key, cost: cost) }
        func removeAllObjects() { storage.removeAllObjects() }
        var totalCostLimit: Int {
            get { storage.totalCostLimit }
            set { storage.totalCostLimit = newValue }
        }
    }

    private struct SendablePage: @unchecked Sendable { let page: PDFPage }

    private var documents: [String: PDFDocument] = [:]
    private var order: [String] = [] // most recent last; two open documents at most
    private var downloads: [String: Task<URL, Error>] = [:]
    private var inFlight: [String: Task<UIImage, Never>] = [:]
    private let images = ImageCache()

    init() {
        images.totalCostLimit = Self.imageBudget()
        // Rendered pages draw again as they're seen (plan 4.9); NSCache is safe from any thread.
        let images = images
        NotificationCenter.default.addObserver(forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: nil) { _ in
            images.removeAllObjects()
        }
    }

    /// Rendered pages' byte budget (plan 4.9): a sixth of what this process may still allocate,
    /// between 64 and 256 MB, so a smaller device or a busy moment keeps fewer pages.
    static func imageBudget(available: Int = os_proc_available_memory()) -> Int {
        let mb = 1024 * 1024
        guard available > 0 else { return 256 * mb } // the simulator and macOS report 0
        return min(256 * mb, max(64 * mb, available / 6))
    }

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
    /// Deduplicates in-flight renders and checks the thread-safe cache without blocking on renders.
    func image(documentId: String, page: Int, size: CGSize, scale requested: CGFloat) async throws -> UIImage {
        guard size.width > 0, size.height > 0 else { throw Failure.unavailable("Page \(page) has no size") }
        let scale = Self.boundedScale(size: size, requestedScale: requested)
        let key = Self.imageKey(documentId, page, size, scale)
        if let hit = images.object(forKey: key) { return hit }
        let keyStr = key as String
        if let existing = inFlight[keyStr] { return await existing.value }
        let doc = try await document(documentId)
        guard let pdfPage = doc.page(at: page - 1) else { throw Failure.unavailable("Page \(page) is missing from the PDF") }
        let cache = self.images
        let sendablePage = SendablePage(page: pdfPage)
        let task = Task.detached(priority: .userInitiated) { () -> UIImage in
            let p = sendablePage.page
            let format = UIGraphicsImageRendererFormat()
            format.scale = scale
            format.opaque = true
            let image = UIGraphicsImageRenderer(size: size, format: format).image { ctx in
                UIColor.white.setFill()
                ctx.fill(CGRect(origin: .zero, size: size))
                let box = p.bounds(for: .cropBox)
                let rotated = p.rotation % 180 != 0
                let pageWidth = rotated ? box.height : box.width
                let cg = ctx.cgContext
                // PDF space is bottom-up; flip, then scale the page to the section's width.
                cg.translateBy(x: 0, y: size.height)
                cg.scaleBy(x: size.width / pageWidth, y: -size.width / pageWidth)
                p.draw(with: .cropBox, to: cg)
            }
            cache.setObject(image, forKey: keyStr as NSString, cost: Int(ceil(size.width * scale) * ceil(size.height * scale) * 4))
            return image
        }
        inFlight[keyStr] = task
        defer { inFlight[keyStr] = nil }
        return await task.value
    }

    /// A cached image at any scale, sharpest first, to show while the wanted one renders.
    /// Nonisolated so cache hits return immediately without queuing behind an in-flight PDF render.
    nonisolated func cachedImage(documentId: String, page: Int, size: CGSize, scales: [CGFloat]) -> UIImage? {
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

    /// Downloads the PDF into the app's folder, checked, unless it's already there.
    func prefetch(_ id: String) async throws {
        _ = try await localFile(id)
    }

    private func localFile(_ id: String) async throws -> URL {
        let file = PDFFiles.localURL(id)
        if FileManager.default.fileExists(atPath: file.path) { return file }
        if let running = downloads[id] { return try await running.value }
        let task = Task { [nearby] in try await PDFFiles.download(id, transport: HTTPTransport(), nearby: nearby) }
        downloads[id] = task
        defer { downloads[id] = nil }
        return try await task.value
    }
}
