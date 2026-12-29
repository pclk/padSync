import CoreGraphics
import QuartzCore

/// What marks a page's drop-downs over its drawing. A line is a full-height row, which shows that something
/// is behind it; a small one, on a page from before rows, runs on in dots to the column's edge instead. Where
/// what's behind it has your own writing on it, dots go on into the pad in ink with a pencil at the end. Lines
/// drawn out of the fold sheet get their arrow here too (the sheet has none, since the same line is drawn
/// open and closed). The web's is `FoldMarks.tsx`.
public final class PageLinesLayer: CALayer {
    public static let dots = "#8497ad", ink = "#2447a8"

    /// One line's marks, each a layer no bigger than itself: a page can be many screens tall.
    private struct Marks {
        let dots = CAShapeLayer(), ink = CAShapeLayer(), pencil = CAShapeLayer(), triangle = CAShapeLayer()
        var all: [CAShapeLayer] { [dots, ink, pencil, triangle] }
    }

    private var grips: [CAShapeLayer] = [], rules: [CAShapeLayer] = []
    private var dividers: [PageOpening.Divider] = []
    private var column = 0.0

    /// Small grips in the gutter, and a dotted line across the page, pad and all, wherever a question starts
    /// or ends: what's written above it stays with what's above. The web's are `LessonDividers.tsx`.
    /// The layer never takes touches away from the Pencil.
    public func showDividers(_ values: [PageOpening.Divider], column: Double, width: Double) {
        guard values != dividers || column != self.column else { return }
        dividers = values
        self.column = column
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        defer { CATransaction.commit() }
        (rules + grips).forEach { $0.removeFromSuperlayer() }
        rules = values.compactMap(\.rule).map { y in
            let rule = CAShapeLayer()
            rule.contentsScale = max(2, scale)
            rule.strokeColor = Self.color("#818cf8")
            rule.fillColor = nil
            rule.lineWidth = 2.2
            rule.lineCap = .round
            rule.lineDashPattern = [0, 7]
            let path = CGMutablePath()
            path.addPath(Self.rule(4, column - 2, y))
            path.addPath(Self.rule(column + 40, width - 4, y))
            rule.path = path
            addSublayer(rule)
            return rule
        }
        grips = values.map { d in
            let grip = CAShapeLayer()
            grip.frame = CGRect(x: column + 3, y: (d.rule ?? d.y) - 9, width: 30, height: 18)
            grip.cornerRadius = 6
            grip.backgroundColor = Self.color(d.space > 0 ? "#e0e7ff" : "#f1f5f9")
            grip.strokeColor = Self.color(d.space > 0 ? "#4338ca" : "#71839b")
            grip.lineCap = .round
            grip.lineWidth = 1.8
            let path = CGMutablePath()
            for y in [7.0, 11.0] {
                path.move(to: CGPoint(x: 8, y: y))
                path.addLine(to: CGPoint(x: 22, y: y))
            }
            grip.path = path
            addSublayer(grip)
            return grip
        }
    }

    private var marks: [Marks] = []
    private var shown: [PageOpening.Line] = []
    private var hiding: Set<Int> = []
    private var scale: CGFloat = 0

    override public init() { super.init() }
    override public init(layer: Any) { super.init(layer: layer) }
    required init?(coder: NSCoder) { fatalError("not used") }

    /// A line opening is the page changing, not its marks moving about.
    override public func action(forKey event: String) -> (any CAAction)? { nil }

    /// `hiding`: the lines (`n`) with writing folded away under them; `column`: the printed column's width.
    public func show(_ lines: [PageOpening.Line], hiding: Set<Int>, column: Double, scale: CGFloat) {
        guard lines != shown || hiding != self.hiding || scale != self.scale else { return }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        defer { CATransaction.commit() }
        shown = lines
        self.hiding = hiding
        self.scale = scale
        rules.forEach { $0.contentsScale = max(2, scale) }
        while marks.count > lines.count { marks.removeLast().all.forEach { $0.removeFromSuperlayer() } }
        while marks.count < lines.count {
            let m = Marks()
            for (layer, color) in [(m.dots, Self.dots), (m.ink, Self.ink)] {
                layer.strokeColor = Self.color(color)
                layer.fillColor = nil
                layer.lineWidth = 2.2
                layer.lineCap = .round
                layer.lineDashPattern = [0, 7]
            }
            m.pencil.fillColor = Self.color(Self.ink)
            m.all.forEach(addSublayer)
            marks.append(m)
        }
        for (line, m) in zip(lines, marks) {
            m.all.forEach { $0.contentsScale = scale }
            let y = line.mid + 3, right = line.x + line.w, from = max(right, column) + 14, to = from + 72
            m.dots.path = !line.open && !line.row && right - line.end > 24 ? Self.rule(line.end + 11, right - 2, y) : nil
            let written = !line.open && hiding.contains(line.n)
            m.ink.path = written ? Self.rule(from, to, y) : nil
            m.pencil.path = written ? Self.pencil(at: CGPoint(x: to + 9, y: y + 1)) : nil
            m.triangle.path = !line.bare ? nil : line.row ? Self.chevron(line) : Self.triangle(line)
            m.triangle.fillColor = line.row ? nil : Self.color(line.color)
            m.triangle.strokeColor = line.row ? Self.color(line.color) : nil
            m.triangle.lineWidth = 2
            m.triangle.lineCap = .round
            m.triangle.lineJoin = .round
        }
    }

    private static func rule(_ x0: Double, _ x1: Double, _ y: Double) -> CGPath {
        let path = CGMutablePath()
        path.move(to: CGPoint(x: x0, y: y))
        path.addLine(to: CGPoint(x: x1, y: y))
        return path
    }

    private static func triangle(_ line: PageOpening.Line) -> CGPath {
        let c = CGPoint(x: line.x + 4, y: line.mid), path = CGMutablePath()
        path.addLines(between: line.open
            ? [CGPoint(x: c.x - 4, y: c.y - 3), CGPoint(x: c.x + 4, y: c.y - 3), CGPoint(x: c.x, y: c.y + 4)]
            : [CGPoint(x: c.x - 3, y: c.y - 4), CGPoint(x: c.x + 4, y: c.y), CGPoint(x: c.x - 3, y: c.y + 4)])
        path.closeSubpath()
        return path
    }

    /// A row's arrow, where the page's own is (globals.css): down when closed, up when open.
    private static func chevron(_ line: PageOpening.Line) -> CGPath {
        let c = CGPoint(x: line.x + line.w - 23, y: line.y + line.h / 2), d = line.open ? 2.5 : -2.5, path = CGMutablePath()
        path.addLines(between: [CGPoint(x: c.x - 5, y: c.y + d), CGPoint(x: c.x, y: c.y - d), CGPoint(x: c.x + 5, y: c.y + d)])
        return path
    }

    /// A pencil leaning on its point at `p`.
    private static func pencil(at p: CGPoint) -> CGPath {
        let path = CGMutablePath(), turn = CGAffineTransform(translationX: p.x, y: p.y).rotated(by: .pi / 4)
        path.addLines(between: [CGPoint(x: 0, y: 0), CGPoint(x: -2, y: -4), CGPoint(x: 2, y: -4)], transform: turn)
        path.closeSubpath()
        path.addRect(CGRect(x: -2, y: -11.5, width: 4, height: 7), transform: turn)
        path.addRect(CGRect(x: -2, y: -14.5, width: 4, height: 2.2), transform: turn)
        return path
    }

    static func color(_ hex: String) -> CGColor {
        let v = UInt32(hex.dropFirst(), radix: 16) ?? 0x2f6fdf
        return CGColor(srgbRed: CGFloat(v >> 16 & 0xff) / 255, green: CGFloat(v >> 8 & 0xff) / 255, blue: CGFloat(v & 0xff) / 255, alpha: 1)
    }
}
