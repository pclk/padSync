import CoreGraphics
import Foundation
import PadModel

/// Page paper for the Mac (src/lib/paper.ts, as ios/PadSync/Notebook/Paper.swift has it for the
/// iPad): every pattern, colour, line weight and page size, in page units, drawn with CoreGraphics.
/// Change all three together.
enum MacPaper {
    enum Role { case dot, grid, rule, major, margin, guide }

    enum Shape {
        case rect(x: CGFloat, y: CGFloat, w: CGFloat, h: CGFloat, Role)
        case dot(x: CGFloat, y: CGFloat, r: CGFloat, Role)
        case line(x1: CGFloat, y1: CGFloat, x2: CGFloat, y2: CGFloat, width: CGFloat, Role)
    }

    enum Decor {
        /// A vertical rule at x (nil: down the middle).
        case vline(x: CGFloat?, width: CGFloat, Role)
        case hlineBottom(fromBottom: CGFloat, width: CGFloat, Role)
    }

    struct Tile {
        var size: CGSize
        /// CSS background-position: where the first tile starts.
        var offset: CGPoint
        var shapes: [Shape]
    }

    struct Pattern {
        var tile: Tile?
        var decor: [Decor] = []
    }

    static let pageWidth: CGFloat = 1376
    static let screenHeight: CGFloat = 1032

    private static func rule(_ y: CGFloat, _ w: CGFloat, _ role: Role = .rule, _ h: CGFloat = 1) -> Shape { .rect(x: 0, y: y, w: w, h: h, role) }
    private static func col(_ x: CGFloat, _ h: CGFloat, _ role: Role = .grid) -> Shape { .rect(x: x, y: 0, w: 1, h: h, role) }
    private static func grid(_ n: CGFloat) -> Tile { Tile(size: CGSize(width: n, height: n), offset: .zero, shapes: [rule(0, n, .grid), col(0, n)]) }
    private static func dots(_ n: CGFloat, _ r: CGFloat = 1.15) -> Tile {
        Tile(size: CGSize(width: n, height: n), offset: CGPoint(x: n / 2, y: n / 2), shapes: [.dot(x: n / 2, y: n / 2, r: r, .dot)])
    }
    private static func lines(_ n: CGFloat, _ y: CGFloat) -> Tile { Tile(size: CGSize(width: 8, height: n), offset: CGPoint(x: 0, y: y), shapes: [rule(0, 8)]) }

    static func pattern(_ template: String) -> Pattern {
        switch template {
        case "dots": Pattern(tile: dots(28))
        case "grid": Pattern(tile: grid(28))
        // "ruled": what earlier Mac builds called the web's "lines".
        case "lines", "ruled": Pattern(tile: lines(36, 24))
        case "dots-small": Pattern(tile: dots(20, 1))
        case "dots-large": Pattern(tile: dots(44, 1.4))
        case "lines-narrow": Pattern(tile: lines(28, 20))
        case "lines-wide": Pattern(tile: lines(48, 32))
        case "college": Pattern(tile: lines(32, 96), decor: [.vline(x: 120, width: 1.5, .margin)])
        case "legal": Pattern(tile: lines(34, 102), decor: [.vline(x: 112, width: 1, .margin), .vline(x: 118, width: 1, .margin)])
        case "handwriting":
            Pattern(tile: Tile(size: CGSize(width: 12, height: 84), offset: CGPoint(x: 0, y: 12),
                               shapes: [rule(0, 12, .rule), .rect(x: 0, y: 22, w: 6, h: 1, .guide), rule(44, 12, .major)]))
        case "grid-small": Pattern(tile: grid(20))
        case "grid-large": Pattern(tile: grid(48))
        case "graph":
            Pattern(tile: Tile(size: CGSize(width: 100, height: 100), offset: .zero,
                               shapes: [20, 40, 60, 80].flatMap { v in [rule(v, 100, .grid), col(v, 100)] } + [rule(0, 100, .major), col(0, 100, .major)]))
        case "isometric":
            Pattern(tile: Tile(size: CGSize(width: 52, height: 30), offset: .zero, shapes: [
                .line(x1: 0, y1: 0, x2: 52, y2: 30, width: 1, .grid), .line(x1: 0, y1: 30, x2: 52, y2: 0, width: 1, .grid), col(0, 30), col(26, 30),
            ]))
        case "isometric-dots":
            Pattern(tile: Tile(size: CGSize(width: 52, height: 30), offset: .zero,
                               shapes: [(0, 0), (52, 0), (0, 30), (52, 30), (26, 15)].map { .dot(x: $0.0, y: $0.1, r: 1.2, .dot) }))
        case "cornell": Pattern(tile: lines(36, 24), decor: [.vline(x: 344, width: 1.5, .major), .hlineBottom(fromBottom: 240, width: 2, .major)])
        case "columns": Pattern(tile: lines(36, 24), decor: [.vline(x: nil, width: 1.5, .major)])
        case "checklist":
            Pattern(tile: Tile(size: CGSize(width: pageWidth, height: 48), offset: .zero, shapes: [
                rule(47, pageWidth),
                .rect(x: 56, y: 22, w: 20, h: 1.5, .major), .rect(x: 56, y: 40.5, w: 20, h: 1.5, .major),
                .rect(x: 56, y: 22, w: 1.5, h: 20, .major), .rect(x: 74.5, y: 22, w: 1.5, h: 20, .major),
            ]))
        case "music": Pattern(tile: Tile(size: CGSize(width: 8, height: 120), offset: CGPoint(x: 0, y: 24), shapes: [0, 12, 24, 36, 48].map { rule($0, 8, .major) }))
        default: Pattern()
        }
    }

    static func paperHex(_ id: String?) -> UInt32 {
        switch id {
        case "ivory": 0xFBF7EC
        case "yellow": 0xFDF5BF
        case "grey": 0xF1F3F5
        case "blue": 0xEDF3FB
        case "green": 0xEDF6EE
        case "pink": 0xFBEFF2
        default: 0xFFFFFF
        }
    }

    static func lineHex(_ role: Role, weight: String?) -> UInt32 {
        switch (weight, role) {
        case ("faint", .dot): 0xDFE5EC
        case ("faint", .grid): 0xEEF1F5
        case ("faint", .rule): 0xE9EEF4
        case ("faint", .major): 0xD9E0E9
        case ("faint", .margin): 0xF6CFCF
        case ("faint", .guide): 0xE6EBF1
        case ("bold", .dot): 0x94A3B8
        case ("bold", .grid): 0xCBD5E1
        case ("bold", .rule): 0xB8C5D6
        case ("bold", .major): 0x94A3B8
        case ("bold", .margin): 0xE06666
        case ("bold", .guide): 0xAEBBCC
        case (_, .dot): 0xCBD5E1
        case (_, .grid): 0xE2E8F0
        case (_, .rule): 0xDBE3EE
        case (_, .major): 0xC3CFDD
        case (_, .margin): 0xF0A3A3
        case (_, .guide): 0xD3DCE8
        }
    }

    static func cg(_ hex: UInt32) -> CGColor {
        CGColor(srgbRed: CGFloat((hex >> 16) & 0xFF) / 255, green: CGFloat((hex >> 8) & 0xFF) / 255, blue: CGFloat(hex & 0xFF) / 255, alpha: 1)
    }

    /// `PAGE_SIZES`: a page size's starting height.
    static func pageHeight(_ size: String?) -> CGFloat {
        switch size {
        case "wide": (pageWidth * 9 / 16).rounded()
        case "a4-landscape": (pageWidth * 210 / 297).rounded()
        case "letter-landscape": (pageWidth * 8.5 / 11).rounded()
        case "square": pageWidth
        case "a4-portrait": (pageWidth * 297 / 210).rounded()
        case "letter-portrait": (pageWidth * 11 / 8.5).rounded()
        case "legal-portrait": (pageWidth * 14 / 8.5).rounded()
        case "tall": screenHeight * 3
        default: screenHeight
        }
    }

    static let templates: Set<String> = [
        "plain", "dots", "grid", "lines", "dots-small", "dots-large", "lines-narrow", "lines-wide", "college", "legal", "handwriting",
        "grid-small", "grid-large", "graph", "isometric", "isometric-dots", "cornell", "columns", "checklist", "music",
    ]

    /// A notebook's paper (`PaperChoice`).
    struct Choice: Equatable, Sendable {
        var template = "dots"
        var color = "white"
        var weight = "normal"
        var size = "screen"

        var json: JSONValue {
            .object(["template": .string(template), "color": .string(color), "weight": .string(weight), "size": .string(size)])
        }

        /// `paperFields`: a new page's fields for this paper; white paper and normal lines left out, as on the web.
        var sectionFields: [String: JSONValue] {
            var out: [String: JSONValue] = ["template": .string(template), "minHeight": .int(Int64(MacPaper.pageHeight(size)))]
            if color != "white" { out["paperColor"] = .string(color) }
            if weight != "normal" { out["lineWeight"] = .string(weight) }
            return out
        }
    }

    /// `PAPER_PRESETS`, as the New notebook dialog offers them.
    static let presets: [(label: String, paper: Choice)] = [
        ("Lecture notes", Choice(template: "college", color: "ivory", size: "a4-portrait")),
        ("Problem sets", Choice(template: "grid", color: "white", size: "screen")),
        ("Bullet journal", Choice(template: "dots-small", color: "ivory", size: "a4-portrait")),
        ("Cornell notes", Choice(template: "cornell", color: "white", size: "letter-portrait")),
        ("Engineering pad", Choice(template: "graph", color: "green", size: "letter-portrait")),
        ("Legal pad", Choice(template: "legal", color: "yellow", size: "legal-portrait")),
        ("Sketchbook", Choice(template: "plain", color: "ivory", size: "square")),
        ("Whiteboard", Choice(template: "plain", color: "white", size: "wide")),
        ("3D sketching", Choice(template: "isometric", color: "white", weight: "faint", size: "a4-landscape")),
        ("Handwriting practice", Choice(template: "handwriting", color: "white", size: "screen")),
        ("Sheet music", Choice(template: "music", color: "ivory", size: "a4-portrait")),
        ("To-do list", Choice(template: "checklist", color: "white", size: "tall")),
    ]

    /// The patterns as the picker lists them (`PAPER_PATTERNS` labels).
    static let patternLabels: [(id: String, label: String)] = [
        ("plain", "Blank"), ("dots", "Dots"), ("dots-small", "Fine dots"), ("dots-large", "Wide dots"),
        ("lines", "Lined"), ("lines-narrow", "Narrow ruled"), ("lines-wide", "Wide ruled"), ("college", "College ruled"),
        ("legal", "Legal pad"), ("handwriting", "Handwriting"), ("grid", "Grid"), ("grid-small", "Fine grid"),
        ("grid-large", "Large grid"), ("graph", "Graph"), ("isometric", "Isometric"), ("isometric-dots", "Isometric dots"),
        ("cornell", "Cornell notes"), ("columns", "Two columns"), ("checklist", "Checklist"), ("music", "Music staves"),
    ]
    static let colorLabels: [(id: String, label: String)] = [
        ("white", "White"), ("ivory", "Ivory"), ("yellow", "Legal yellow"), ("grey", "Grey"), ("blue", "Blue"), ("green", "Green"), ("pink", "Pink"),
    ]
    static let sizeLabels: [(id: String, label: String)] = [
        ("screen", "Fit the screen"), ("wide", "Widescreen"), ("a4-landscape", "A4 landscape"), ("letter-landscape", "Letter landscape"),
        ("square", "Square"), ("a4-portrait", "A4 portrait"), ("letter-portrait", "Letter portrait"), ("legal-portrait", "Legal portrait"), ("tall", "Long page"),
    ]

    /// Fills `(0, 0, width, height)` of a top-down page-unit context with the paper and its pattern.
    /// Batches all tile geometry into per-role CGPaths and clips iteration to the dirty clip rect,
    /// turning 3,400–9,300 individual CGColor + draw calls per page into 1–2 batched draws.
    static func draw(in ctx: CGContext, width: CGFloat, height: CGFloat, template: String, color: String? = nil, weight: String? = nil) {
        ctx.saveGState()
        let pageRect = CGRect(x: 0, y: 0, width: width, height: height)
        let clip = ctx.boundingBoxOfClipPath
        let visible = (clip.isNull || clip.isInfinite || clip.isEmpty) ? pageRect : pageRect.intersection(clip)
        ctx.setFillColor(cg(paperHex(color)))
        ctx.fill(visible.isEmpty ? pageRect : visible)
        let p = pattern(template)
        if let tile = p.tile, tile.size.width > 0, tile.size.height > 0, !visible.isEmpty {
            ctx.clip(to: pageRect)
            let tw = tile.size.width
            let th = tile.size.height
            // Tiles repeat from their offset in both directions, like a CSS background.
            let baseX = tile.offset.x.truncatingRemainder(dividingBy: tw) - (tile.offset.x > 0 ? tw : 0)
            let baseY = tile.offset.y.truncatingRemainder(dividingBy: th) - (tile.offset.y > 0 ? th : 0)
            let firstCol = floor((visible.minX - baseX) / tw)
            let firstRow = floor((visible.minY - baseY) / th)
            let startX = baseX + firstCol * tw
            let startY = baseY + firstRow * th
            let maxX = visible.maxX
            let maxY = visible.maxY

            // Group fill shapes by role and stroke shapes by (role, width) so we resolve CGColor once per group.
            var fillPaths: [Role: CGMutablePath] = [:]
            struct StrokeKey: Hashable { let role: Role; let widthBits: UInt64 }
            var strokePaths: [StrokeKey: (role: Role, width: CGFloat, path: CGMutablePath)] = [:]

            var y = startY
            while y < maxY {
                var x = startX
                while x < maxX {
                    for shape in tile.shapes {
                        switch shape {
                        case let .rect(sx, sy, w, h, role):
                            let path = fillPaths[role] ?? { let p = CGMutablePath(); fillPaths[role] = p; return p }()
                            path.addRect(CGRect(x: x + sx, y: y + sy, width: w, height: h))
                        case let .dot(sx, sy, r, role):
                            let path = fillPaths[role] ?? { let p = CGMutablePath(); fillPaths[role] = p; return p }()
                            path.addEllipse(in: CGRect(x: x + sx - r, y: y + sy - r, width: 2 * r, height: 2 * r))
                        case let .line(x1, y1, x2, y2, w, role):
                            let key = StrokeKey(role: role, widthBits: Double(w).bitPattern)
                            let entry = strokePaths[key] ?? {
                                let p = CGMutablePath()
                                let e = (role, w, p)
                                strokePaths[key] = e
                                return e
                            }()
                            entry.path.move(to: CGPoint(x: x + x1, y: y + y1))
                            entry.path.addLine(to: CGPoint(x: x + x2, y: y + y2))
                        }
                    }
                    x += tw
                }
                y += th
            }

            for (role, path) in fillPaths {
                ctx.setFillColor(cg(lineHex(role, weight: weight)))
                ctx.addPath(path)
                ctx.fillPath()
            }
            for (_, entry) in strokePaths {
                ctx.setStrokeColor(cg(lineHex(entry.role, weight: weight)))
                ctx.setLineWidth(entry.width)
                ctx.addPath(entry.path)
                ctx.strokePath()
            }
        }
        for d in p.decor {
            switch d {
            case let .vline(x, w, role):
                ctx.setFillColor(cg(lineHex(role, weight: weight)))
                let at = x ?? (width / 2)
                ctx.fill(CGRect(x: at - w / 2, y: 0, width: w, height: height))
            case let .hlineBottom(fromBottom, w, role):
                ctx.setFillColor(cg(lineHex(role, weight: weight)))
                ctx.fill(CGRect(x: 0, y: height - fromBottom, width: width, height: w))
            }
        }
        ctx.restoreGState()
    }
}
