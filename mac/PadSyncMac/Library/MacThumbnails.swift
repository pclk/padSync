import AppKit
import CoreGraphics
import Foundation
import GRDB
import ImageIO
import Observation
import PadData
import PadModel
import SwiftUI
import UniformTypeIdentifiers

/// Library card previews (NotebookThumb.tsx, src/lib/thumbnail.ts): the top of each notebook's first
/// page — its paper or PDF page, printed page, pictures, text and ink — drawn natively with Quartz
/// off the main thread, pre-decoded into GPU-ready BGRX `CGImage`s, and kept per edit stamp in a
/// thread-safe bounded RAM `NSCache` and in `~/Library/Caches`, so scrolling and returning to the
/// library never stall the main thread or redo work. Nothing here is stored or synced.
@MainActor
final class MacThumbnails {
    enum Kind: String, Sendable {
        /// 16:10, the top of the first page (`THUMB_HEIGHT`).
        case card
        /// 2:3, a book's cover.
        case cover
    }

    /// One preview's image, observed by SwiftUI cards (`ContinueCard`, `MacBookshelfView`), so a
    /// finished render redraws only that card.
    @MainActor @Observable
    final class Box {
        fileprivate(set) var cgImage: CGImage?
        @ObservationIgnored fileprivate var stamp: Int64 = -1
        @ObservationIgnored fileprivate var loading = false
        @ObservationIgnored fileprivate var attempts = 0
    }

    private final class CacheEntry: NSObject, @unchecked Sendable {
        let image: CGImage
        let stamp: Int64
        let complete: Bool
        init(image: CGImage, stamp: Int64, complete: Bool) {
            self.image = image
            self.stamp = stamp
            self.complete = complete
        }
    }

    /// Thread-safe disk decode coordinator so prefetches decode directly into `ramCache`
    /// with ZERO `@MainActor` hops or Swift `Task` allocations.
    private final class DiskCacheCoordinator: @unchecked Sendable {
        let ramCache: NSCache<NSString, CacheEntry> = {
            let c = NSCache<NSString, CacheEntry>()
            c.totalCostLimit = 256 * 1024 * 1024
            c.countLimit = 400
            return c
        }()
        private let lock = NSLock()
        private var inFlightDisk: Set<String> = []
        private let decodeQueue = DispatchQueue(label: "padSync.thumbs.decode", qos: .userInitiated, attributes: .concurrent)

        func cached(_ key: String, stamp: Int64) -> CGImage? {
            guard let entry = ramCache.object(forKey: key as NSString), entry.stamp == stamp else { return nil }
            return entry.image
        }

        func store(_ image: CGImage, key: String, stamp: Int64, complete: Bool) {
            let cost = image.bytesPerRow * image.height
            ramCache.setObject(CacheEntry(image: image, stamp: stamp, complete: complete), forKey: key as NSString, cost: cost)
        }

        func remove(_ key: String) {
            ramCache.removeObject(forKey: key as NSString)
        }

        func removeAll() {
            ramCache.removeAllObjects()
            lock.lock()
            inFlightDisk.removeAll()
            lock.unlock()
        }

        /// Prefetches a disk-cached JPEG directly into `ramCache` with zero main-thread work.
        func prefetchDisk(key: String, notebookId: String, stamp: Int64, kind: Kind) {
            if cached(key, stamp: stamp) != nil { return }
            let token = "\(key):\(stamp)"
            lock.lock()
            if inFlightDisk.contains(token) { lock.unlock(); return }
            inFlightDisk.insert(token)
            lock.unlock()

            decodeQueue.async { [weak self] in
                guard let self else { return }
                let url = MacThumbnails.cacheURL(notebookId, stamp: stamp, kind: kind)
                if let img = MacThumbnails.decodeCachedJPEG(at: url) {
                    self.store(img, key: key, stamp: stamp, complete: true)
                }
                self.lock.lock()
                self.inFlightDisk.remove(token)
                self.lock.unlock()
            }
        }

        /// Decodes a disk-cached JPEG on the background queue; invokes `onResult(image)` on main thread.
        func loadDisk(key: String, notebookId: String, stamp: Int64, kind: Kind, onResult: @escaping @Sendable (CGImage?) -> Void) {
            decodeQueue.async { [weak self] in
                let url = MacThumbnails.cacheURL(notebookId, stamp: stamp, kind: kind)
                let img = MacThumbnails.decodeCachedJPEG(at: url)
                if let img {
                    self?.store(img, key: key, stamp: stamp, complete: true)
                }
                DispatchQueue.main.async {
                    onResult(img)
                }
            }
        }
    }

    @ObservationIgnored private let store: MacStore
    @ObservationIgnored private let disk = DiskCacheCoordinator()
    private var boxes: [String: Box] = [:]
    private var inFlight: [String: (stamp: Int64, callbacks: [(CGImage) -> Void])] = [:]
    private let limiter = RenderLimiter(width: 3)

    nonisolated static let cardPixelWidth: CGFloat = 640

    init(store: MacStore) {
        self.store = store
    }

    /// O(1) synchronous RAM cache lookup for recycled AppKit cards (zero allocation, zero Task).
    func cachedCGImage(_ notebookId: String, stamp: Int64, kind: Kind = .card) -> CGImage? {
        disk.cached("\(kind.rawValue):\(notebookId)", stamp: stamp)
    }

    /// Requests a pre-decoded `CGImage` for a card. Returns immediately if cached in RAM;
    /// otherwise decodes from disk off the main thread (or renders via Quartz) and invokes `onReady`.
    func requestCGImage(
        _ notebookId: String,
        stamp: Int64,
        kind: Kind = .card,
        onReady: @escaping @MainActor (CGImage) -> Void
    ) {
        let key = "\(kind.rawValue):\(notebookId)"
        if let hit = disk.cached(key, stamp: stamp) {
            onReady(hit)
            return
        }
        if var existing = inFlight[key], existing.stamp == stamp {
            existing.callbacks.append(onReady)
            inFlight[key] = existing
            return
        }
        inFlight[key] = (stamp: stamp, callbacks: [onReady])

        // Fast path: decode disk-cached JPEG on background DispatchQueue (zero Swift Task overhead).
        disk.loadDisk(key: key, notebookId: notebookId, stamp: stamp, kind: kind) { [weak self] diskHit in
            MainActor.assumeIsolated {
                guard let self else { return }
                if let diskHit {
                    self.finish(key: key, stamp: stamp, image: diskHit, complete: true, notebookId: notebookId, kind: kind, attempt: 0)
                } else {
                    self.startQuartzRender(key: key, notebookId: notebookId, stamp: stamp, kind: kind, attempt: 0)
                }
            }
        }
    }

    /// Prefetches a disk-cached thumbnail into RAM ahead of the viewport with ZERO main-thread hops.
    func prefetch(_ notebookId: String, stamp: Int64, kind: Kind = .card) {
        disk.prefetchDisk(key: "\(kind.rawValue):\(notebookId)", notebookId: notebookId, stamp: stamp, kind: kind)
    }

    /// The preview for `notebookId` at edit `stamp`, for SwiftUI cards (`ContinueCard`, `MacBookshelfView`).
    func box(_ notebookId: String, stamp: Int64, kind: Kind = .card) -> Box {
        let key = "\(kind.rawValue):\(notebookId)"
        let box = boxes[key] ?? Box()
        boxes[key] = box
        if let hit = disk.cached(key, stamp: stamp) {
            if box.stamp != stamp || box.cgImage !== hit {
                box.cgImage = hit
                box.stamp = stamp
            }
            return box
        }
        if box.stamp != stamp && !box.loading {
            box.loading = true
            requestCGImage(notebookId, stamp: stamp, kind: kind) { [weak box] img in
                guard let box else { return }
                box.loading = false
                box.cgImage = img
                box.stamp = stamp
            }
        }
        return box
    }

    private func finish(key: String, stamp: Int64, image: CGImage, complete: Bool, notebookId: String, kind: Kind, attempt: Int) {
        let pending = inFlight.removeValue(forKey: key)
        if let box = boxes[key] {
            box.loading = false
            box.cgImage = image
            box.stamp = stamp
        }
        if let pending, pending.stamp == stamp {
            for cb in pending.callbacks { cb(image) }
        }
        if !complete && attempt < 6 {
            let nextAttempt = attempt + 1
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(Double(nextAttempt) * 3))
                guard let self else { return }
                self.disk.remove(key)
                if self.inFlight[key] == nil {
                    self.inFlight[key] = (stamp: stamp, callbacks: [])
                    self.startQuartzRender(key: key, notebookId: notebookId, stamp: stamp, kind: kind, attempt: nextAttempt)
                }
            }
        }
    }

    private func startQuartzRender(key: String, notebookId: String, stamp: Int64, kind: Kind, attempt: Int) {
        let database = store.database
        let store = store
        let limiter = limiter
        Task { [weak self] in
            let rendered = await limiter.run {
                await Self.renderFresh(notebookId: notebookId, stamp: stamp, kind: kind, database: database, store: store)
            }
            guard let self else { return }
            if let rendered {
                self.disk.store(rendered.image, key: key, stamp: stamp, complete: rendered.complete)
                self.finish(key: key, stamp: stamp, image: rendered.image, complete: rendered.complete, notebookId: notebookId, kind: kind, attempt: attempt)
            } else {
                self.inFlight.removeValue(forKey: key)
                self.boxes[key]?.loading = false
            }
        }
    }

    /// Section previews share the render limit, but never replace first-page thumbnails.
    func preview(_ id: String, index: Int) async -> Rendered? {
        let store = store
        let database = store.database
        return await limiter.run {
            guard !Task.isCancelled else { return nil }
            return await Self.renderFresh(notebookId: id, stamp: 0, kind: .card, database: database, store: store, section: index)
        }
    }

    /// Drops every preview (a sign-out, a reset).
    func reset() {
        boxes.removeAll()
        inFlight.removeAll()
        disk.removeAll()
    }

    // MARK: - Rendering & Decoding

    struct Rendered: @unchecked Sendable {
        let image: CGImage
        let complete: Bool
    }

    nonisolated static let cacheFolder: URL = {
        let base = (try? FileManager.default.url(for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: true)) ?? FileManager.default.temporaryDirectory
        let dir = base.appendingPathComponent("padSync/thumbs", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }()

    nonisolated static func cacheURL(_ notebookId: String, stamp: Int64, kind: Kind) -> URL {
        let safe = notebookId.replacingOccurrences(of: "/", with: "_")
        return cacheFolder.appendingPathComponent("\(kind.rawValue)-\(safe)-\(stamp).jpg")
    }

    /// Decodes a cached JPEG into a native little-endian BGRX `CGImage` off the main thread so
    /// CoreAnimation/Metal uploads an already-decompressed bitmap with zero main-thread decode.
    nonisolated static func decodeCachedJPEG(at url: URL) -> CGImage? {
        guard let src = CGImageSourceCreateWithURL(url as CFURL, nil),
              let raw = CGImageSourceCreateImageAtIndex(src, 0, [kCGImageSourceShouldCache: false] as CFDictionary) else {
            return nil
        }
        let w = raw.width, h = raw.height
        guard w > 0, h > 0, let space = CGColorSpace(name: CGColorSpace.sRGB) else { return raw }
        let bitmapInfo = CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.noneSkipFirst.rawValue
        guard let ctx = CGContext(
            data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
            space: space, bitmapInfo: bitmapInfo
        ) else { return raw }
        ctx.draw(raw, in: CGRect(x: 0, y: 0, width: w, height: h))
        return ctx.makeImage() ?? raw
    }

    nonisolated static func renderFresh(notebookId: String, stamp: Int64, kind: Kind, database: AppDatabase, store: MacStore, section: Int? = nil) async -> Rendered? {
        guard var bundle = try? await database.writer.read({ db in try page(db, notebookId: notebookId, index: section ?? 0) }) else {
            return nil
        }
        var pdf: SendablePDFDoc?
        var complete = true
        if let ref = bundle.pdfRef {
            if PDFFiles.hasLocalFile(ref.documentId) {
                pdf = CGPDFDocument(PDFFiles.localURL(ref.documentId) as CFURL).map(SendablePDFDoc.init)
            } else if let url = try? await store.pdfURL(documentId: ref.documentId) {
                pdf = CGPDFDocument(url as CFURL).map(SendablePDFDoc.init)
            }
            if pdf == nil { complete = false }
        }
        var printed: SendablePDFDoc?
        if bundle.pdfRef == nil, let rev = bundle.layoutRevision {
            // Only the explicitly selected page can fetch a missing print layout.
            let art = if section != nil {
                await store.artifact(for: bundle.entity, index: bundle.index)
            } else {
                LayoutArtifacts.cached(rev)
            }
            if let art {
                printed = CGPDFDocument(art.pdf as CFURL).map(SendablePDFDoc.init)
                bundle.height = max(bundle.height, ceil(art.geometry.contentHeight + 80))
            }
            if section != nil && printed == nil { complete = false }
        }
        guard !Task.isCancelled else { return nil }
        let image: CGImage? = await Task.detached(priority: .utility) { [bundle] in
            draw(bundle, kind: kind, pdf: pdf?.document, printed: printed?.document, fullPage: section != nil)
        }.value
        guard let image else { return nil }
        if complete && section == nil {
            let cached = cacheURL(notebookId, stamp: stamp, kind: kind)
            if let jpeg = QuartzRenderer.encodeImage(image, type: UTType.jpeg.identifier as CFString, quality: 0.86) {
                let prefix = "\(kind.rawValue)-\(notebookId.replacingOccurrences(of: "/", with: "_"))-"
                if let old = try? FileManager.default.contentsOfDirectory(atPath: cacheFolder.path) {
                    for name in old where name.hasPrefix(prefix) { try? FileManager.default.removeItem(at: cacheFolder.appendingPathComponent(name)) }
                }
                try? jpeg.write(to: cached, options: .atomic)
            }
        }
        return Rendered(image: image, complete: complete)
    }

    /// The notebook's first live page with its own strokes, text boxes and images only.
    nonisolated static func firstPage(_ db: Database, notebookId: String) throws -> MacNotebookModel.SectionBundle? {
        try page(db, notebookId: notebookId, index: 0)
    }

    /// Only load ink and media for the section visible in the preview.
    nonisolated static func page(_ db: Database, notebookId: String, index: Int) throws -> MacNotebookModel.SectionBundle? {
        let sections = try Entity.fetchAll(db, sql: "SELECT * FROM entity WHERE notebookId = ? AND kind = 'section' AND deleted = 0", arguments: [notebookId])
        guard sections.indices.contains(index) else { return nil }
        func earlier(_ a: Entity, _ b: Entity) -> Bool {
            let oa = a.data["order"]?.double ?? 0, ob = b.data["order"]?.double ?? 0
            return oa != ob ? oa < ob : Library.codeUnitCompare(a.id, b.id) < 0
        }
        // Gallery thumbnails request the first section only. Avoid sorting a long notebook for each card.
        let first = index == 0 ? sections.min(by: earlier) ?? sections[0] : sections.sorted(by: earlier)[index]
        let children = try Entity.fetchAll(db, sql: "SELECT * FROM entity WHERE parentId = ? AND kind IN ('stroke', 'textbox', 'image') AND deleted = 0", arguments: [first.id])
        return MacNotebookModel.makeBundle(first, index: index,
                                           strokes: children.filter { $0.kind == .stroke },
                                           texts: children.filter { $0.kind == .textbox },
                                           images: children.filter { $0.kind == .image })
    }

    private nonisolated static let outlineRenders = RenderLimiter(width: 2)

    /// Render only visible outline rows, from local files. Each render opens its own
    /// document so scrolling the outline never contends with the canvas for a PDF.
    nonisolated static func outline(_ page: MacNotebookModel.SectionBundle) async -> CGImage? {
        await outlineRenders.run {
            guard !Task.isCancelled else { return nil }
            var pdf: CGPDFDocument?
            var printed: CGPDFDocument?
            if let ref = page.pdfRef {
                guard PDFFiles.hasLocalFile(ref.documentId) else { return nil }
                pdf = CGPDFDocument(PDFFiles.localURL(ref.documentId) as CFURL)
            } else if let rev = page.layoutRevision {
                guard let artifact = LayoutArtifacts.cached(rev) else { return nil }
                printed = CGPDFDocument(artifact.pdf as CFURL)
            }
            return draw(page, kind: .card, pdf: pdf, printed: printed, fullPage: true,
                        pageLimit: CGSize(width: 128, height: 160))
        }
    }

    /// Draws the preview: a 16:10 window on the top of the page, or a 2:3 cover.
    nonisolated static func draw(_ page: MacNotebookModel.SectionBundle, kind: Kind, pdf: CGPDFDocument?, printed: CGPDFDocument?, fullPage: Bool = false,
                                 pageLimit: CGSize = CGSize(width: 1400, height: 5600)) -> CGImage? {
        let pageW = max(1, CGFloat(page.width))
        let pageH = max(1, CGFloat(page.height))
        // Full pages never enter the thumbnail cache. Bound long continuous sheets in both dimensions.
        let scale = min(pageLimit.width / pageW, pageLimit.height / pageH)
        let pxW: CGFloat = fullPage ? max(1, (pageW * scale).rounded()) : (kind == .card ? cardPixelWidth : 420)
        let pxH: CGFloat = fullPage ? max(1, (pageH * scale).rounded()) : (kind == .card ? (pxW * 10 / 16).rounded() : (pxW * 1.5).rounded())
        let bitmapInfo = CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.noneSkipFirst.rawValue
        guard let space = CGColorSpace(name: CGColorSpace.sRGB),
              let ctx = CGContext(data: nil, width: Int(pxW), height: Int(pxH), bitsPerComponent: 8, bytesPerRow: 0,
                                  space: space, bitmapInfo: bitmapInfo) else { return nil }
        ctx.interpolationQuality = .high
        ctx.setFillColor(CGColor(srgbRed: 0xFD / 255, green: 0xFD / 255, blue: 0xFB / 255, alpha: 1))
        ctx.fill(CGRect(x: 0, y: 0, width: pxW, height: pxH))
        ctx.translateBy(x: 0, y: pxH)

        if kind == .cover, let ref = page.pdfRef, let doc = pdf, let p = doc.page(at: ref.page) {
            let box = p.getBoxRect(.mediaBox)
            let s = max(pxW / box.width, pxH / box.height)
            ctx.scaleBy(x: s, y: -s)
            ctx.setFillColor(CGColor(gray: 1, alpha: 1))
            ctx.fill(CGRect(x: 0, y: 0, width: box.width, height: box.height))
            QuartzRenderer.drawPDFPage(p, in: ctx, targetWidth: box.width, targetHeight: box.height)
            return ctx.makeImage()
        }

        let s = pxW / pageW
        ctx.scaleBy(x: s, y: -s)
        let visibleH = pxH / s
        if let ref = page.pdfRef, let doc = pdf, let p = doc.page(at: ref.page) {
            ctx.setFillColor(CGColor(gray: 1, alpha: 1))
            ctx.fill(CGRect(x: 0, y: 0, width: CGFloat(ref.pdfWidth), height: CGFloat(ref.height)))
            QuartzRenderer.drawPDFPage(p, in: ctx, targetWidth: CGFloat(ref.pdfWidth), targetHeight: CGFloat(ref.height))
        } else if let doc = printed, let p = doc.page(at: 1) {
            let box = p.getBoxRect(.mediaBox)
            if box.width > 0 {
                QuartzRenderer.drawPDFPage(p, in: ctx, targetWidth: pageW, targetHeight: pageW * box.height / box.width)
            }
        }
        if page.pdfRef == nil && printed == nil {
            MacPaper.draw(in: ctx, width: pageW, height: visibleH, template: page.template,
                          color: page.entity.data["paperColor"]?.string, weight: page.entity.data["lineWeight"]?.string)
        }
        QuartzRenderer.drawImages(page.images, in: ctx)
        QuartzRenderer.drawTextBoxes(page.texts, in: ctx)
        let visible = page.compiledStrokes.indices.filter { i in
            let spec = page.strokes[i]
            var minY = Double.infinity
            var j = 1
            let step = max(4, spec.stride)
            while j < spec.pts.count { minY = min(minY, spec.pts[j]); j += step }
            return minY - spec.size < Double(visibleH)
        }
        let ordered = visible.filter { page.compiledStrokes[$0].isHighlighter } + visible.filter { !page.compiledStrokes[$0].isHighlighter }
        QuartzRenderer.drawCompiledStrokes(ordered.map { page.compiledStrokes[$0] }, in: ctx)
        return ctx.makeImage()
    }
}

/// At most `width` previews drawn at once, so a library full of PDFs doesn't stall everything else.
actor RenderLimiter {
    private let width: Int
    private var running = 0
    private var waiting: [CheckedContinuation<Void, Never>] = []

    init(width: Int) { self.width = width }

    func run<T: Sendable>(_ work: @Sendable () async -> T) async -> T {
        if running >= width {
            await withCheckedContinuation { waiting.append($0) }
        }
        running += 1
        defer {
            running -= 1
            if !waiting.isEmpty { waiting.removeFirst().resume() }
        }
        return await work()
    }
}

/// A notebook's preview, drawn on demand as its card appears (`NotebookThumb`).
struct NotebookThumbView: View {
    let thumbs: MacThumbnails
    let notebookId: String
    let stamp: Int64
    var kind: MacThumbnails.Kind = .card

    var body: some View {
        let box = thumbs.box(notebookId, stamp: stamp, kind: kind)
        ZStack {
            Pad.paper
            if let cgImage = box.cgImage {
                Image(decorative: cgImage, scale: 2.0)
                    .resizable()
                    .interpolation(.medium)
                    .aspectRatio(contentMode: .fill)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            }
        }
        .clipped()
    }
}
