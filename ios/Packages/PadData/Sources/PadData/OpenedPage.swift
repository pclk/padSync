import CoreGraphics
import CryptoKit
import Foundation
import PadModel

extension PageOpening {
    /// Where a row's first point or its top is, in its own section units.
    private static func start(_ row: Entity) -> Double? {
        row.kind == .stroke ? row.data["pts"]?.array.flatMap { $0.count > 1 ? $0[1].double : nil } : row.data["y"]?.double
    }

    private static func startX(_ row: Entity) -> Double {
        (row.kind == .stroke ? row.data["pts"]?.array?.first?.double : row.data["x"]?.double) ?? 0
    }

    /// The row with everything in it moved by `dy`. A stroke's archived PencilKit copy (`pk`, `pkAt`) stays
    /// as it was drawn: it's read by how far `pts` moved from it (StrokeCodec.original).
    static func moved(_ row: Entity, by dy: Double) -> Entity {
        guard abs(dy) > 0.004, var data = row.data.object else { return row }
        var row = row
        if row.kind == .stroke {
            guard var pts = data["pts"]?.array else { return row }
            let step = pts.count % 6 == 0 ? 6 : 4
            for i in stride(from: 1, to: pts.count, by: step) { if let y = pts[i].double { pts[i] = .double(r2(y + dy)) } }
            data["pts"] = .array(pts)
        } else if let y = data["y"]?.double {
            data["y"] = .double(r2(y + dy))
        }
        row.data = .object(data)
        return row
    }

    /// Ink, a text box or a picture as it shows on `section`'s page; nil when it's folded away.
    public func shown(_ row: Entity, section: String) -> Entity? {
        guard let y = Self.start(row) else { return row.parentId == section ? row : nil }
        guard let at = place(row.parentId == section ? "" : row.parentId, y, id: row.id, x: Self.startX(row)) else { return nil }
        var out = Self.moved(row, by: at - y)
        out.parentId = section
        return out
    }

    /// The other way: a row as edited on `section`'s page, as it's kept.
    public func stored(_ row: Entity, section: String) -> Entity {
        guard row.parentId == section, let y = Self.start(row) else { return row }
        let at = locate(y, id: row.id, x: Self.startX(row))
        var out = Self.moved(row, by: at.y - y)
        if !at.owner.isEmpty { out.parentId = at.owner }
        return out
    }

    /// Where ink and other things on the page are as they show, for `toggled`.
    public static func boxes(_ rows: [Entity]) -> [InkBox] {
        rows.compactMap { row in
            if row.kind == .stroke {
                guard let pts = row.data["pts"]?.array, pts.count > 3 else { return nil }
                let step = pts.count % 6 == 0 ? 6 : 4
                var x0 = Double.infinity, y0 = Double.infinity, x1 = -Double.infinity, y1 = -Double.infinity
                for i in stride(from: 0, to: pts.count - 1, by: step) {
                    guard let x = pts[i].double, let y = pts[i + 1].double else { continue }
                    x0 = min(x0, x); x1 = max(x1, x); y0 = min(y0, y); y1 = max(y1, y)
                }
                guard x0.isFinite, let y = pts[1].double else { return nil }
                return InkBox(id: row.id, x0: x0, y0: y0, x1: x1, y1: y1, start: y)
            }
            guard let x = row.data["x"]?.double, let y = row.data["y"]?.double else { return nil }
            return InkBox(id: row.id, x0: x, y0: y, x1: x + (row.data["w"]?.double ?? 200), y1: y + (row.data["h"]?.double ?? 40), start: y)
        }
    }
}

/// A page as it shows with lines open, drawn from its own layout and its fold sheet into a PDF of its own,
/// so everything that draws, caches or exports a page's artifact does the same with an open one.
public enum OpenedPage {
    private static let folder: URL = {
        let base = (try? FileManager.default.url(for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: true)) ?? FileManager.default.temporaryDirectory
        let dir = base.appendingPathComponent("opened", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }()
    /// Old ones are drawn again when they're wanted.
    private static let kept = 80

    /// What names a page as it shows now: its layout, and what's open where.
    public static func key(_ revision: String, _ opening: PageOpening) -> String {
        guard opening.isOpen else { return revision }
        let slices = opening.slices().map { "\($0.sheet ? "s" : "p")\($0.from),\($0.to),\($0.top)" }.joined(separator: ";")
        let text = "\(opening.closed.producer)|\(opening.sheet.producer)|\(opening.closed.snapshotHeight)|\(slices)"
        return "\(revision)+" + SHA256.hash(data: Data(text.utf8)).prefix(8).map { String(format: "%02x", $0) }.joined()
    }

    /// The page with its lines open as far as is known without drawing it: `artifact` puts its PDF there.
    public static func planned(_ page: LayoutArtifact, opening: PageOpening) -> (page: LayoutArtifact, drawn: Bool) {
        guard opening.isOpen else { return (page, true) }
        let key = key(page.revision, opening), url = folder.appendingPathComponent("\(key).pdf")
        return (LayoutArtifact(revision: key, geometry: opening.geometry(), pdf: url), FileManager.default.fileExists(atPath: url.path))
    }

    /// The page with its lines open. Off the main thread: a long page takes about a tenth of a second.
    public static func artifact(_ page: LayoutArtifact, sheet: LayoutArtifact, opening: PageOpening) -> LayoutArtifact? {
        guard opening.isOpen else { return page }
        let key = key(page.revision, opening), url = folder.appendingPathComponent("\(key).pdf"), geometry = opening.geometry()
        if FileManager.default.fileExists(atPath: url.path) {
            try? FileManager.default.setAttributes([.modificationDate: Date()], ofItemAtPath: url.path)
            return LayoutArtifact(revision: key, geometry: geometry, pdf: url)
        }
        // Room only, until the sheet is here (FoldGuess): the page is all there is to draw.
        guard let own = CGPDFDocument(page.pdf as CFURL)?.page(at: 1), let all = opening.isGuess ? own : CGPDFDocument(sheet.pdf as CFURL)?.page(at: 1),
              let pdf = draw(opening, page: own, sheet: all, size: CGSize(width: geometry.width, height: geometry.snapshotHeight)) else { return nil }
        do { try pdf.write(to: url, options: .atomic) } catch { return nil }
        prune()
        return LayoutArtifact(revision: key, geometry: geometry, pdf: url)
    }

    static func draw(_ opening: PageOpening, page: CGPDFPage, sheet: CGPDFPage, size: CGSize) -> Data? {
        let out = NSMutableData()
        var box = CGRect(origin: .zero, size: size)
        guard let consumer = CGDataConsumer(data: out), let ctx = CGContext(consumer: consumer, mediaBox: &box, nil) else { return nil }
        ctx.beginPDFPage(nil)
        guard page.getBoxRect(.mediaBox).width > 0, sheet.getBoxRect(.mediaBox).width > 0 else { return nil }
        /// Draws what's in `area` of the page, from what's at `from` in the source; `by`: stretched, or upside down.
        func put(_ source: CGPDFPage, _ area: CGRect, from: Double, by: Double = 1) {
            let media = source.getBoxRect(.mediaBox), scale = size.width / media.width
            ctx.saveGState()
            // PDF pages count up from the bottom.
            ctx.clip(to: CGRect(x: area.minX, y: size.height - area.maxY, width: area.width, height: area.height))
            ctx.translateBy(x: 0, y: size.height - (by < 0 ? area.maxY : area.minY) + (from - media.height * scale) * by)
            ctx.scaleBy(x: scale, y: scale * by)
            ctx.translateBy(x: -media.minX, y: -media.minY)
            ctx.drawPDFPage(source)
            ctx.restoreGState()
        }
        for s in opening.slices() where !(s.sheet && opening.isGuess) {
            put(s.sheet ? sheet : page, CGRect(x: 0, y: s.top, width: size.width, height: s.to - s.from), from: s.from)
        }
        if opening.isGuess {
            let home = opening.closed.actions.filter { $0.kind == "fold" }
            for line in opening.lines() where line.open && line.w > 0 {
                let at = home[line.n], end = line.y + line.h, room = line.top + line.height - end
                // The column and any box around the line go on down past the room.
                if room > 0 { put(page, CGRect(x: 0, y: end, width: size.width, height: room), from: at.y + at.h + 0.5, by: room) }
                // A row's arrow points up. It's the page's own, so in the line's colour, on its tint.
                if line.row { put(page, CGRect(x: line.x + line.w - 34, y: line.y, width: 22, height: line.h), from: at.y, by: -1) }
            }
        }
        ctx.endPDFPage()
        ctx.closePDF()
        return out as Data
    }

    private static func prune() {
        let files = (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
        guard files.count > kept else { return }
        let dated = files.map { ($0, (try? $0.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast) }.sorted { $0.1 < $1.1 }
        for (url, _) in dated.prefix(files.count - kept) { try? FileManager.default.removeItem(at: url) }
    }
}
