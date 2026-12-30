import Foundation
import PadModel

// Shared with src/lib/lesson-spacing.ts. A handle at the bottom of added paper.
// Its key names the following printed block. Its position includes open disclosures.
extension PageOpening {
    public struct Divider: Sendable, Equatable {
        public let key: String
        public let at: Double
        public let y: Double
        /// The remaining blank part of the paper and the part occupied by open replies.
        public let space: Double
        public let used: Double
        public let keep: [String]
        /// Where a dotted line crosses the page, when the block above or below is a question.
        public let rule: Double?

        /// A drag moves later notes with their questions. Fit (no delta) follows the
        /// remainder of the current note even if it has run past the divider.
        public func resized(section: String, ink: [InkBox], column: Double, line: Double, delta: Double? = nil) -> FoldRow {
            var pinned = Set(keep), bottom = -Double.infinity
            let top = y - space
            var floor = top
            for b in ink where b.start <= y + PageOpening.inkCut || pinned.contains(b.id) {
                if b.x0 >= column - 10 { bottom = max(bottom, b.y1) }
                if b.y1 > top { floor = max(floor, b.y1 + 4) }
            }
            if delta == nil {
                let below = ink.filter { $0.x0 >= column - 10 && $0.start > y + PageOpening.inkCut }.sorted { $0.y0 < $1.y0 }
                for b in below {
                    if b.y0 > bottom + line || b.y0 > y + 900 { break }
                    pinned.insert(b.id)
                    bottom = max(bottom, b.y1)
                }
            }
            // A reply can end between ruled lines. The drag delta already snapped at the handle.
            let desired = delta.map { space + $0 } ?? (((bottom + line - top) / line + 0.5).rounded(.down) * line)
            let height = PageOpening.r2(used + max(0, ceil((floor - top) / line) * line, desired))
            return FoldRow(id: FoldRow.id(section: section, key: key), key: key, open: height > 0, keep: pinned.sorted(), at: at, space: height)
        }
    }

    /// The pad beside an open answer is part of the question’s writing space.
    public func nearbyDivider(start: Double, bottom: Double, line: Double, x: Double = 0) -> Divider? {
        guard let d = dividers.first(where: { start <= $0.y }),
              bottom >= d.y - line else { return nil }
        let owner = locate(start, x: x).owner
        return owner.isEmpty || owner.hasSuffix("-" + d.key) ? d : nil
    }

    static func isReply(_ title: String) -> Bool {
        switch title {
        case "Hint", "Answer", "Solution", "Worked solution", "Check your guess", "Selected printed answers", "AI solution": true
        default: title.hasPrefix("Printed answers for ") || title.hasPrefix("AI solution for ")
        }
    }

    /// For each of a page's cuts, in order: how far from it the line goes, or nil without a question on either
    /// side. A layout names no block, but a question is the one with its answer folded under it. An older
    /// PDF's cut is halfway between words, so beside a question's box it's on the border: half its padding off.
    static func questionRules(_ g: ArtifactGeometry, _ cuts: [(key: String, at: Double)]) -> [Double?] {
        let older = !g.actions.contains { $0.kind == "spacing" }
        let boxes = g.actions.filter { $0.h > 0 && ($0.kind == "problem" || $0.kind == "source") }
        // By block: how much of its edge the cuts around it missed.
        var asks: [Int: Double] = [:]
        for a in g.actions where a.h > 0 {
            let title = a.kind == "fold" ? a.data["text"]?.string ?? "" : "", y = a.y + a.h / 2
            guard a.kind == "problem" || isReply(title) else { continue }
            asks[cuts.firstIndex { y < $0.at } ?? cuts.count] = older && !boxes.contains { y > $0.y && y < $0.y + $0.h } ? 4.5 : 0
        }
        return cuts.indices.map { i in asks[i] == nil && asks[i + 1] == nil ? nil : (asks[i] ?? 0) - (asks[i + 1] ?? 0) }
    }

    /// Spacing may have been added in live HTML, before adopting a legacy PDF (or vice versa).
    static func matchCuts(_ g: ArtifactGeometry, _ rows: [FoldRow]) -> [(key: String, at: Double)] {
        var cuts = lessonCuts(g)
        let used = Set(rows.map(\.key))
        for row in rows where (row.space ?? 0) > 0 && !cuts.contains(where: { $0.key == row.key }) {
            let legacy = row.key.hasPrefix("5ace0000-")
            let available = cuts.indices.filter { !used.contains(cuts[$0].key) && cuts[$0].key.hasPrefix("5ace0000-") != legacy }
            if let nearest = available.min(by: { abs(cuts[$0].at - row.at) < abs(cuts[$1].at - row.at) }),
               abs(cuts[nearest].at - row.at) < 48 { cuts[nearest].key = row.key }
        }
        return cuts
    }

    static func lessonCuts(_ g: ArtifactGeometry) -> [(key: String, at: Double)] {
        var cuts: [(key: String, at: Double)] = g.actions.compactMap { a in
            guard a.kind == "spacing", let key = a.data["key"]?.string else { return nil }
            return (key, a.y)
        }
        guard cuts.isEmpty, !g.producer.isEmpty, !g.actions.contains(where: { $0.kind == "spacing" }) else { return cuts }
        // Legacy PDFs predate the block markers. Keep source images, problems and
        // summaries whole, using just the whitespace between printed runs.
        var boxes = g.text.filter { $0.w > 0 && $0.h > 0 }.map { ($0.y, $0.h) }
        for a in g.actions where ["source", "problem", "fold"].contains(a.kind) && a.w > 0 && a.h > 0 {
            boxes.append((a.y, a.h))
        }
        var bottom = 0.0, last = 0.0
        for (y, h) in boxes.sorted(by: { $0.0 < $1.0 }) {
            let gap = y - bottom, at = r2((bottom + y) / 2)
            if bottom > 0, gap >= 16, gap < 55, at >= last + 54 {
                cuts.append(("5ace0000-\(cuts.count)", at))
                last = at
            }
            bottom = max(bottom, y + h)
        }
        return cuts
    }
}
