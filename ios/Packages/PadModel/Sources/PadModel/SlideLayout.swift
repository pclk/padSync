import Foundation

/// A slide (a PDF page in a notebook) fills the page or sits on its left half, with the right free to
/// write on. Port of src/lib/slide-layout.ts (goldens: slides.json). Changing that on a page already
/// written on takes its ink along: what's on the slide stays on the same words, so it shrinks and grows
/// with it, and everything else keeps its size and moves as one piece, beside the slide or under it.
/// Nothing is ever put over something else or off the page.
public enum SlideLayout {
    static let pageWidth = 1376.0, screenHeight = 1032.0
    private static let half = pageWidth / 2
    /// How far ink may run over an edge and still belong inside it.
    private static let slop = 8.0

    /// Where a thing goes: every point p to p·k + (dx, dy).
    public struct Move: Sendable, Equatable {
        public var k: Double, dx: Double, dy: Double
        public init(k: Double, dx: Double, dy: Double) { self.k = k; self.dx = dx; self.dy = dy }
        /// The way back.
        public var inverse: Move { Move(k: 1 / k, dx: -dx / k, dy: -dy / k) }
    }

    public struct Change: Sendable {
        /// The section's data with its slide at the new size.
        public var data: JSONValue
        /// By row id.
        public var moves: [String: Move]
    }

    public struct Frame: Sendable, Equatable { public var width: Double, height: Double, minHeight: Double }

    /// `slideFrame` in pdf-meta.ts: a `w` × `h` page as a slide. On the left half it has the page's height
    /// to write in, up to a screen, as it would at full width.
    public static func frame(_ w: Double, _ h: Double, half onHalf: Bool) -> Frame {
        let full = (pageWidth * h / w).rounded(.up)
        guard onHalf else { return Frame(width: pageWidth, height: full, minHeight: full) }
        let height = (half * h / w).rounded(.up)
        return Frame(width: half, height: height, minHeight: max(height, min(full, screenHeight)))
    }

    /// A PDF page whose slide can change size. A book's page can't: it has a notes margin of its own.
    public static func isSlide(_ data: JSONValue) -> Bool {
        data["pdf"]?.object != nil && (data["margin"] == nil || data["margin"] == .null)
    }

    /// Whether the slide is on the left half of the page.
    public static func onLeftHalf(_ data: JSONValue) -> Bool { isSlide(data) && width(data) < pageWidth }

    private static func width(_ data: JSONValue) -> Double { data["pdf"]?["width"]?.double ?? pageWidth }

    private struct Box {
        var x0: Double, y0: Double, x1: Double, y1: Double

        init?(_ row: Entity) {
            let d = row.data
            switch row.kind {
            case .stroke:
                guard let pts = d["pts"]?.array, pts.count >= 2 else { return nil }
                (x0, y0, x1, y1) = (.infinity, .infinity, -.infinity, -.infinity)
                for i in Swift.stride(from: 0, to: pts.count - 1, by: 6) {
                    guard let x = pts[i].double, let y = pts[i + 1].double else { continue }
                    x0 = min(x0, x); x1 = max(x1, x); y0 = min(y0, y); y1 = max(y1, y)
                }
                guard x0.isFinite, y0.isFinite else { return nil }
            case .image, .textbox:
                guard let x = d["x"]?.double, let y = d["y"]?.double, let w = d["w"]?.double,
                      let h = row.kind == .image ? d["h"]?.double : d["fontSize"]?.double.map({ $0 * 1.4 }) else { return nil }
                (x0, y0, x1, y1) = (x, y, x + w, y + h)
            default: return nil
            }
        }

        func moved(_ dx: Double, _ dy: Double) -> Box {
            var b = self
            b.x0 += dx; b.x1 += dx; b.y0 += dy; b.y1 += dy
            return b
        }

        /// On a slide of this size: centred on it, and not running out past its side.
        func isOn(_ w: Double, _ h: Double) -> Bool { (x0 + x1) / 2 < w && (y0 + y1) / 2 < h && x1 <= w + slop }
    }

    /// The page with its slide on the left half, or filling it, and where each of `rows` (the page's live
    /// ink, text boxes and pictures) goes. Nil when there's nothing to change.
    public static func change(_ data: JSONValue, rows: [Entity], half onHalf: Bool) -> Change? {
        guard isSlide(data), onLeftHalf(data) != onHalf, var pdf = data["pdf"]?.object, let h0 = pdf["height"]?.double, h0 > 0, var out = data.object else { return nil }
        let w0 = width(data), to = frame(w0, h0, half: onHalf), k = to.width / w0
        let boxes = rows.compactMap { r in Box(r).map { (id: r.id, box: $0) } }
        let off = boxes.filter { !$0.box.isOn(w0, h0) }
        var dx = 0.0, dy = 0.0
        if !off.isEmpty, !onHalf {
            // Notes beside the slide go under it, from the left edge. Ones already under it stay under it.
            let beside = off.contains { $0.box.y0 < h0 }
            dx = beside ? -min(half, max(0, (off.map(\.box.x0).min() ?? 0).rounded(.down))) : 0
            dy = beside ? to.height : to.height - h0
        } else if !off.isEmpty {
            // Back where they were beside the slide, if they still fit; else beside it when they're narrow
            // enough, or under it.
            let shift = pdf["notesShift"]?.array?.compactMap(\.double) ?? []
            let fits = shift.count == 2 && off.allSatisfy {
                let b = $0.box.moved(-shift[0], -shift[1])
                return b.x0 >= -slop && b.x1 <= pageWidth + slop && b.y0 >= -slop && !b.isOn(to.width, to.height)
            }
            if fits { (dx, dy) = (-shift[0], -shift[1]) }
            else if off.allSatisfy({ $0.box.x1 <= half + slop }) { (dx, dy) = (half, -h0) }
            else { dy = to.height - h0 }
        }
        let outside = Set(off.map(\.id))
        pdf["height"] = .number(to.height)
        pdf["width"] = onHalf ? .number(to.width) : nil
        pdf["notesShift"] = !onHalf && !off.isEmpty ? .array([.number(dx), .number(dy)]) : nil
        out["pdf"] = .object(pdf)
        out["minHeight"] = .number(to.minHeight)
        return Change(data: .object(out), moves: Dictionary(boxes.map { ($0.id, outside.contains($0.id) ? Move(k: 1, dx: dx, dy: dy) : Move(k: k, dx: 0, dy: 0)) },
                                                            uniquingKeysWith: { a, _ in a }))
    }

    private static func r3(_ v: Double) -> JSONValue { .number(jsRound(v * 1000) / 1000) }

    /// `movedBy`: a stroke, text box or picture at its new place and size.
    public static func moved(_ row: Entity, by m: Move) -> Entity {
        guard var o = row.data.object else { return row }
        let x = { (v: Double) in r3(v * m.k + m.dx) }, y = { (v: Double) in r3(v * m.k + m.dy) }
        var row = row
        if row.kind == .stroke {
            guard var pts = o["pts"]?.array else { return row }
            for i in Swift.stride(from: 0, to: pts.count - 1, by: 6) {
                if let a = pts[i].double, let b = pts[i + 1].double { pts[i] = x(a); pts[i + 1] = y(b) }
            }
            o["pts"] = .array(pts)
            if m.k != 1 {
                if let size = o["size"]?.double { o["size"] = r3(size * m.k) }
                // The PencilKit copy stays as it was drawn, with how much it's been scaled since.
                let scale = r3((o["pkScale"]?.double ?? 1) * m.k)
                o["pkScale"] = o["pk"]?.string?.isEmpty == false && scale.double != 1 ? scale : nil
            }
        } else {
            if let v = o["x"]?.double { o["x"] = x(v) }
            if let v = o["y"]?.double { o["y"] = y(v) }
            if m.k != 1 { for key in ["w", row.kind == .image ? "h" : "fontSize"] { if let v = o[key]?.double { o[key] = r3(v * m.k) } } }
        }
        row.data = .object(o)
        return row
    }
}
