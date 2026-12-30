import UIKit

/// Draws a section's canonical artifact (plan 4.3): the vector PDF of its printed content, laid
/// over the paper in section units (one PDF point per unit). Tiled, so it is sharp at every zoom
/// and only what's on screen at the current zoom is ever drawn, off the main thread, with memory
/// bounded by the tiles in view. A small render of the whole page sits under the tiles from the
/// start, so scrolling never shows a blank page while a tile draws.
final class ArtifactView: UIView {
    /// One document, read by tile threads one at a time (CGPDFDocument isn't safe to draw from many
    /// at once).
    final class Document: @unchecked Sendable {
        let page: CGPDFPage
        let box: CGRect
        private let document: CGPDFDocument
        let lock = NSLock()

        init?(url: URL) {
            guard let doc = CGPDFDocument(url as CFURL), let page = doc.page(at: 1) else { return nil }
            document = doc
            self.page = page
            box = page.getBoxRect(.mediaBox)
        }

        /// Documents already opened (plan 13.2): a page mounting while scrolling finds its PDF parsed,
        /// opened off the main thread when the notebook opened (`prepare`). NSCache lets them go under
        /// memory pressure; an artifact's file never changes, so a kept one is never stale.
        nonisolated(unsafe) private static let opened: NSCache<NSURL, Document> = {
            let cache = NSCache<NSURL, Document>()
            cache.countLimit = 96
            return cache
        }()

        static func open(_ url: URL) -> Document? {
            if let hit = opened.object(forKey: url as NSURL) { return hit }
            guard let doc = Document(url: url) else { return nil }
            opened.setObject(doc, forKey: url as NSURL)
            return doc
        }

        /// Opens these artifacts' PDFs and their small renders ahead (call off the main thread).
        static func prepare(_ urls: [URL]) {
            for url in urls.prefix(opened.countLimit) { _ = open(url)?.underlay() }
        }

        private var underlayImage: UIImage?

        /// The small render, if it's made already.
        var readyUnderlay: UIImage? { lock.withLock { underlayImage } }

        /// The whole page small, for under the tiles: made once per document (any thread).
        func underlay() -> UIImage {
            lock.lock()
            if let underlayImage { lock.unlock(); return underlayImage }
            lock.unlock()
            // About a quarter of a pixel per unit: a 1376-wide page is a ~350 px image.
            let made = thumbnail(scale: 0.25)
            lock.lock()
            underlayImage = made
            lock.unlock()
            return made
        }

        /// Draws the page into `ctx`, whose space is section units (y down) from the page's top left.
        func draw(in ctx: CGContext) {
            lock.lock()
            defer { lock.unlock() }
            ctx.saveGState()
            ctx.translateBy(x: 0, y: box.height)
            ctx.scaleBy(x: 1, y: -1)
            ctx.translateBy(x: -box.minX, y: -box.minY)
            ctx.drawPDFPage(page)
            ctx.restoreGState()
        }

        /// Part of the page as sharp as it shows on screen, to stand in for the tiles until they've drawn it.
        func render(_ area: CGRect, scale: CGFloat) -> UIImage {
            let format = UIGraphicsImageRendererFormat()
            format.scale = scale
            format.opaque = false
            return UIGraphicsImageRenderer(size: area.size, format: format).image {
                $0.cgContext.translateBy(x: -area.minX, y: -area.minY)
                self.draw(in: $0.cgContext)
            }
        }

        /// The whole page at a small scale, for under the tiles.
        func thumbnail(scale: CGFloat) -> UIImage {
            let format = UIGraphicsImageRendererFormat()
            format.scale = scale
            format.opaque = false
            return UIGraphicsImageRenderer(size: box.size, format: format).image { self.draw(in: $0.cgContext) }
        }
    }

    /// The tiles: a CATiledLayer drawing the page at the zoom on screen.
    private final class Tiles: UIView {
        final class Layer: CATiledLayer {
            // No fade: a tile appears over the underlay the moment it's drawn.
            override class func fadeDuration() -> CFTimeInterval { 0 }
        }
        override class var layerClass: AnyClass { Layer.self }
        nonisolated let document: Document
        /// Told (on the main thread) which rect a tile has drawn, in section units.
        nonisolated(unsafe) var onTile: ((CGRect) -> Void)?

        init(document: Document, frame: CGRect) {
            self.document = document
            super.init(frame: frame)
            isOpaque = false
            backgroundColor = .clear
            let tiled = layer as! CATiledLayer
            tiled.tileSize = CGSize(width: 512, height: 512)
            // Up to 8× sharper than one pixel per unit (300% zoom on a 2× screen is 6×), and down to 1/4.
            tiled.levelsOfDetail = 6
            tiled.levelsOfDetailBias = 3
        }

        required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

        // Called on CATiledLayer's threads (not the main actor), the context clipped to one tile,
        // in section units. Reads only the document (locked) and the callback.
        nonisolated override func draw(_ rect: CGRect) {
            guard let ctx = UIGraphicsGetCurrentContext() else { return }
            document.draw(in: ctx)
            if let onTile { DispatchQueue.main.async { onTile(rect) } }
        }
    }

    private let document: Document
    private let underlay = UIImageView()
    private let tiles: Tiles
    private let underlayMask = CAShapeLayer()
    /// What's on screen, already drawn, when the page changed under the reader: gone once the tiles have it.
    private var cover: UIImageView?
    /// Cells of `cell` units square that a tile has covered.
    private var drawn = Set<Int>()
    private let cell: CGFloat = 128
    let url: URL

    /// Nil when the file isn't a readable PDF. `cover`: a part of it already drawn (`Document.render`).
    init?(url: URL, size: CGSize, cover: (area: CGRect, image: UIImage)? = nil) {
        guard let document = Document.open(url) else { return nil }
        self.document = document
        self.url = url
        tiles = Tiles(document: document, frame: CGRect(origin: .zero, size: size))
        super.init(frame: CGRect(origin: .zero, size: size))
        isOpaque = false
        backgroundColor = .clear
        isUserInteractionEnabled = false
        for v in [underlay, tiles] as [UIView] {
            v.frame = bounds
            v.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            addSubview(v)
        }
        if let cover {
            let v = UIImageView(image: cover.image)
            v.frame = cover.area
            insertSubview(v, belowSubview: tiles)
            self.cover = v
        }
        underlay.contentMode = .scaleToFill
        // The soft underlay shows only where no tile has drawn yet, so it never sits as a halo
        // round the sharp text: a mask of the cells still waiting.
        underlay.layer.mask = underlayMask
        updateMask()
        tiles.onTile = { [weak self] rect in self?.tileDrew(rect) }
        let doc = document
        if let ready = doc.readyUnderlay {
            underlay.image = ready
        } else {
            Task.detached(priority: .userInitiated) {
                let thumb = doc.underlay()
                await MainActor.run { [weak self] in self?.underlay.image = thumb }
            }
        }
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    /// An export can cover tiles that haven't drawn yet or have already been discarded.
    func drawPage(in context: CGContext) {
        document.draw(in: context)
    }

    private var columns: Int { max(1, Int((bounds.width / cell).rounded(.up))) }

    private func tileDrew(_ rect: CGRect) {
        let cols = columns
        let c0 = Int((rect.minX / cell).rounded(.up)), c1 = Int((rect.maxX / cell).rounded(.down))
        let r0 = Int((rect.minY / cell).rounded(.up)), r1 = Int((rect.maxY / cell).rounded(.down))
        // Whole cells inside the tile; the page's last column and row end at its edge.
        let lastCol = cols - 1, lastRow = Int((bounds.height / cell).rounded(.up)) - 1
        let cEnd = rect.maxX >= bounds.width ? lastCol : c1 - 1, rEnd = rect.maxY >= bounds.height ? lastRow : r1 - 1
        guard c0 <= cEnd, r0 <= rEnd else { return }
        var changed = false
        for r in r0...rEnd { for c in c0...cEnd where drawn.insert(r * cols + c).inserted { changed = true } }
        if changed { updateMask() }
        if let area = cover?.frame, covered(area) {
            cover?.removeFromSuperview()
            cover = nil
        }
    }

    /// Whether the tiles have drawn all of `area`.
    private func covered(_ area: CGRect) -> Bool {
        let cols = columns, rows = Int((bounds.height / cell).rounded(.up))
        let across = stride(from: Int(max(0, area.minX) / cell), to: min(cols, Int((area.maxX / cell).rounded(.up))), by: 1)
        let down = stride(from: Int(max(0, area.minY) / cell), to: min(rows, Int((area.maxY / cell).rounded(.up))), by: 1)
        return down.allSatisfy { r in across.allSatisfy { drawn.contains(r * cols + $0) } }
    }

    private func updateMask() {
        let cols = columns, rows = max(1, Int((bounds.height / cell).rounded(.up)))
        let path = CGMutablePath()
        // Nor round the sharp picture that stands in for them.
        func has(_ r: Int, _ c: Int) -> Bool {
            drawn.contains(r * cols + c) || cover?.frame.contains(CGRect(x: CGFloat(c) * cell, y: CGFloat(r) * cell, width: cell, height: cell).intersection(bounds)) == true
        }
        for r in 0..<rows {
            var c = 0
            while c < cols {
                guard !has(r, c) else { c += 1; continue }
                let start = c
                while c < cols, !has(r, c) { c += 1 }
                path.addRect(CGRect(x: CGFloat(start) * cell, y: CGFloat(r) * cell, width: CGFloat(c - start) * cell, height: cell))
            }
        }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        underlayMask.frame = underlay.bounds
        underlayMask.path = path
        CATransaction.commit()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        updateMask()
    }

    /// Drops drawn tiles (a memory warning); they draw again as they're seen.
    func purge() {
        drawn.removeAll()
        updateMask()
        tiles.layer.contents = nil
        tiles.setNeedsDisplay()
    }
}
