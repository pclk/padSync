import AppKit
import CoreGraphics
import Foundation
import GRDB
import Observation
import PadData
import PadModel
import SwiftUI
import UniformTypeIdentifiers

/// Library card previews (NotebookThumb.tsx, src/lib/thumbnail.ts): the top of each notebook's first
/// page — its paper or PDF page, printed page, pictures, text and ink — drawn natively with Quartz
/// off the main thread, kept per edit stamp in memory and in ~/Library/Caches, so returning to the
/// library or re-sorting never redoes the work. Nothing here is stored or synced.
@MainActor
final class MacThumbnails {
    enum Kind: String, Sendable {
        /// 16:10, the top of the first page (`THUMB_HEIGHT`).
        case card
        /// 2:3, a book's cover.
        case cover
    }

    /// One preview's image, observed by the card that shows it, so a finished render redraws only that card.
    @MainActor @Observable
    final class Box {
        fileprivate(set) var image: NSImage?
        @ObservationIgnored fileprivate var stamp: Int64 = -1
        @ObservationIgnored fileprivate var loading = false
        @ObservationIgnored fileprivate var attempts = 0
    }

    @ObservationIgnored private let store: MacStore
    private var boxes: [String: Box] = [:]
    private let limiter = RenderLimiter(width: 3)

    nonisolated static let cardPixelWidth: CGFloat = 640

    init(store: MacStore) {
        self.store = store
    }

    /// The preview for `notebookId` at edit `stamp`, (re)drawn in the background when missing or stale.
    func box(_ notebookId: String, stamp: Int64, kind: Kind = .card) -> Box {
        let key = "\(kind.rawValue):\(notebookId)"
        let box = boxes[key] ?? Box()
        boxes[key] = box
        if box.stamp != stamp && !box.loading {
            box.loading = true
            let database = store.database
            let store = store
            let limiter = limiter
            Task { [weak self, weak box] in
                let image = await limiter.run {
                    await Self.load(notebookId: notebookId, stamp: stamp, kind: kind, database: database, store: store)
                }
                guard let box else { return }
                box.loading = false
                if let image {
                    box.image = image.image
                    box.stamp = stamp
                    // A preview drawn without its PDF (not uploaded or downloaded yet) is tried again shortly.
                    if !image.complete && box.attempts < 6 {
                        box.attempts += 1
                        try? await Task.sleep(for: .seconds(Double(box.attempts) * 3))
                        box.stamp = -1
                        _ = self?.box(notebookId, stamp: stamp, kind: kind)
                    }
                }
            }
        }
        return box
    }

    /// Drops every preview (a sign-out, a reset).
    func reset() { boxes.removeAll() }

    // MARK: - Rendering

    struct Rendered: @unchecked Sendable {
        let image: NSImage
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

    nonisolated static func load(notebookId: String, stamp: Int64, kind: Kind, database: AppDatabase, store: MacStore) async -> Rendered? {
        let cached = cacheURL(notebookId, stamp: stamp, kind: kind)
        if let data = try? Data(contentsOf: cached), let image = NSImage(data: data) {
            return Rendered(image: image, complete: true)
        }
        guard let bundle = try? await database.writer.read({ db in try firstPage(db, notebookId: notebookId) }) else {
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
        if pdf == nil, bundle.pdfRef == nil, let rev = bundle.layoutRevision, let art = LayoutArtifacts.cached(rev) {
            printed = CGPDFDocument(art.pdf as CFURL).map(SendablePDFDoc.init)
        }
        let image: CGImage? = await Task.detached(priority: .utility) {
            draw(bundle, kind: kind, pdf: pdf?.document, printed: printed?.document)
        }.value
        guard let image else { return nil }
        if complete, let jpeg = QuartzRenderer.encodeImage(image, type: UTType.jpeg.identifier as CFString, quality: 0.86) {
            // Older stamps of this notebook are stale now.
            let prefix = "\(kind.rawValue)-\(notebookId.replacingOccurrences(of: "/", with: "_"))-"
            if let old = try? FileManager.default.contentsOfDirectory(atPath: cacheFolder.path) {
                for name in old where name.hasPrefix(prefix) { try? FileManager.default.removeItem(at: cacheFolder.appendingPathComponent(name)) }
            }
            try? jpeg.write(to: cached, options: .atomic)
        }
        return Rendered(image: NSImage(cgImage: image, size: NSSize(width: image.width / 2, height: image.height / 2)), complete: complete)
    }

    /// The notebook's first live page with its own strokes, text boxes and images only.
    nonisolated static func firstPage(_ db: Database, notebookId: String) throws -> MacNotebookModel.SectionBundle? {
        let sections = try Entity.fetchAll(db, sql: "SELECT * FROM entity WHERE notebookId = ? AND kind = 'section' AND deleted = 0", arguments: [notebookId])
        guard let first = sections.min(by: { a, b in
            let oa = a.data["order"]?.double ?? 0, ob = b.data["order"]?.double ?? 0
            return oa != ob ? oa < ob : Library.codeUnitCompare(a.id, b.id) < 0
        }) else { return nil }
        let children = try Entity.fetchAll(db, sql: "SELECT * FROM entity WHERE parentId = ? AND kind IN ('stroke', 'textbox', 'image') AND deleted = 0", arguments: [first.id])
        return MacNotebookModel.makeBundle(first, index: 0,
                                           strokes: children.filter { $0.kind == .stroke },
                                           texts: children.filter { $0.kind == .textbox },
                                           images: children.filter { $0.kind == .image })
    }

    /// Draws the preview: a 16:10 window on the top of the page, or a 2:3 cover.
    nonisolated static func draw(_ page: MacNotebookModel.SectionBundle, kind: Kind, pdf: CGPDFDocument?, printed: CGPDFDocument?) -> CGImage? {
        let pageW = CGFloat(page.width)
        let pxW = kind == .card ? cardPixelWidth : 420
        let pxH = kind == .card ? (pxW * 10 / 16).rounded() : (pxW * 1.5).rounded()
        guard let space = CGColorSpace(name: CGColorSpace.sRGB),
              let ctx = CGContext(data: nil, width: Int(pxW), height: Int(pxH), bitsPerComponent: 8, bytesPerRow: 0,
                                  space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        ctx.interpolationQuality = .high
        ctx.setFillColor(CGColor(srgbRed: 0xFD / 255, green: 0xFD / 255, blue: 0xFB / 255, alpha: 1))
        ctx.fill(CGRect(x: 0, y: 0, width: pxW, height: pxH))
        ctx.translateBy(x: 0, y: pxH)

        // A PDF book's cover is its first page filling the cover, top-aligned (object-cover object-top).
        if kind == .cover, let ref = page.pdfRef, let doc = pdf, let p = doc.page(at: ref.page) {
            let box = p.getBoxRect(.mediaBox)
            let s = max(pxW / box.width, pxH / box.height)
            ctx.scaleBy(x: s, y: -s)
            ctx.setFillColor(CGColor(gray: 1, alpha: 1))
            ctx.fill(CGRect(x: 0, y: 0, width: box.width, height: box.height))
            QuartzRenderer.drawPDFPage(p, in: ctx, targetWidth: box.width, targetHeight: box.height)
            return ctx.makeImage()
        }

        // As the web's previews: no paper, only what's on the page over off-white; an empty page is
        // a light dot grid (`radial-gradient(#d5dbe5 1px) 14px`) at the card's own scale.
        let hasInk = !page.strokes.isEmpty || !page.texts.isEmpty || !page.images.isEmpty
        if page.pdfRef == nil, printed == nil, !hasInk {
            let unit = pxW / 260
            ctx.scaleBy(x: 1, y: -1)
            ctx.setFillColor(CGColor(srgbRed: 0xD5 / 255, green: 0xDB / 255, blue: 0xE5 / 255, alpha: 1))
            var y = unit * 0.5
            while y < pxH {
                var x = unit * 0.5
                while x < pxW {
                    ctx.fillEllipse(in: CGRect(x: x - unit * 0.5, y: y - unit * 0.5, width: unit, height: unit))
                    x += 14 * unit
                }
                y += 14 * unit
            }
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
        QuartzRenderer.drawImages(page.images, in: ctx)
        QuartzRenderer.drawTextBoxes(page.texts, in: ctx)
        // Highlighters first, as the canvas paints them; strokes wholly below the preview skipped.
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
            if let image = box.image {
                Image(nsImage: image)
                    .resizable()
                    .interpolation(.high)
                    .aspectRatio(contentMode: .fill)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
                    .transition(.opacity)
            }
        }
        .clipped()
        .animation(.easeOut(duration: 0.15), value: box.image != nil)
    }
}
