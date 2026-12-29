import Foundation
import PadModel

extension PageOpening {
    /// What its lines hold isn't here yet: only the room for it.
    public var isGuess: Bool { sheet.producer == FoldGuess.producer }
}

/// A page's fold sheet before it's here, so a line opens as it's tapped: the page as laid out, with room under
/// each open line about as tall as what it holds (PadModel.PageOutline). `PageOpening` works on it as on any
/// sheet, so what's written meanwhile is kept by its line and stays there when the sheet comes. It has no words
/// of its own; the iPad shows their shapes in the room (PageSkeleton).
public enum FoldGuess {
    public static let producer = "guess:1"

    public static func sheet(of page: LayoutArtifact, folds: [PageOutline.Fold], open: [Int: Double]) -> LayoutArtifact {
        LayoutArtifact(revision: page.revision, geometry: sheet(of: page.geometry, folds: folds, open: open), pdf: page.pdf)
    }

    /// `open`: how tall what each open line holds is, by its place among the page's drop-downs.
    public static func sheet(of closed: ArtifactGeometry, folds: [PageOutline.Fold], open: [Int: Double]) -> ArtifactGeometry {
        let lines = closed.actions.filter { $0.kind == "fold" }
        let keys = PageOpening.keys(lines.map { $0.data["text"]?.string ?? "" })
        // A page whose HTML has other drop-downs than were laid out says nothing of them.
        let folds = folds.count == lines.count ? folds : []
        /// One that starts open is part of the page.
        func taps(_ n: Int) -> Bool { lines[n].h > 0 && (folds.isEmpty || !folds[n].open) }
        func room(_ n: Int) -> Double { taps(n) ? open[n] ?? 0 : 0 }
        var sheet = closed, held: [Int: (y: Double, h: Double)] = [:]
        sheet.producer = producer
        sheet.text = []
        sheet.blocks = []
        sheet.actions = lines.enumerated().map { n, line in
            var line = line, data: [String: JSONValue] = ["text": .string(line.data["text"]?.string ?? "")]
            if line.data["row"]?.bool == true { data["row"] = .bool(true) }
            if line.h > 0 {
                line.y += lines.indices.reduce(0) { $0 + (taps($1) && lines[$1].y + lines[$1].h <= lines[n].y + 0.01 ? room($1) : 0) }
                guard taps(n) else { line.data = .object(data); return line }
                held[n] = (line.y + line.h, room(n))
                data["fold"] = SheetFold(key: keys[n], y: line.y + line.h, h: room(n), wide: folds.isEmpty ? false : folds[n].wide).json
            } else if !folds.isEmpty, !folds[n].open, let up = folds[n].up, let outer = held[up] {
                // Inside another: what's written on it stays out of the way at the end of that one.
                held[n] = (outer.y + outer.h, 0)
                data["fold"] = SheetFold(key: keys[n], y: outer.y + outer.h, h: 0, up: up).json
            }
            line.data = .object(data)
            return line
        }
        let more = lines.indices.reduce(0) { $0 + room($1) }
        sheet.contentHeight += more
        sheet.snapshotHeight += more
        return sheet
    }
}
