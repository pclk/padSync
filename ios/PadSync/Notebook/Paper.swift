import UIKit

/// Page paper: the patterns, colours, line weights and page sizes of src/lib/paper.ts, the same
/// numbers in page units. Change both together.
enum Paper {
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
        case "lines": Pattern(tile: lines(36, 24))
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

    static func paperColor(_ id: String?) -> UIColor {
        let hex = switch id {
        case "ivory": "#fbf7ec"
        case "yellow": "#fdf5bf"
        case "grey": "#f1f3f5"
        case "blue": "#edf3fb"
        case "green": "#edf6ee"
        case "pink": "#fbeff2"
        default: "#ffffff"
        }
        return UIColor(hex: hex) ?? .white
    }

    static func lineColor(_ role: Role, weight: String?) -> UIColor {
        let hex: String = switch (weight, role) {
        case ("faint", .dot): "#dfe5ec"
        case ("faint", .grid): "#eef1f5"
        case ("faint", .rule): "#e9eef4"
        case ("faint", .major): "#d9e0e9"
        case ("faint", .margin): "#f6cfcf"
        case ("faint", .guide): "#e6ebf1"
        case ("bold", .dot): "#94a3b8"
        case ("bold", .grid): "#cbd5e1"
        case ("bold", .rule): "#b8c5d6"
        case ("bold", .major): "#94a3b8"
        case ("bold", .margin): "#e06666"
        case ("bold", .guide): "#aebbcc"
        case (_, .dot): "#cbd5e1"
        case (_, .grid): "#e2e8f0"
        case (_, .rule): "#dbe3ee"
        case (_, .major): "#c3cfdd"
        case (_, .margin): "#f0a3a3"
        case (_, .guide): "#d3dce8"
        }
        return UIColor(hex: hex) ?? .lightGray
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

    /// `blankPage`: a new page's paper fields from the notebook's `paper`, or dotted white
    /// screen-sized without one. White paper and normal lines are left out, as on the web.
    static func blankPageFields(notebookPaper: JSONValue?) -> [String: JSONValue] {
        guard let p = notebookPaper else { return ["template": .string("dots"), "minHeight": .int(Int64(screenHeight))] }
        let template = p["template"]?.string.flatMap { templates.contains($0) ? $0 : nil } ?? "dots"
        var out: [String: JSONValue] = ["template": .string(template), "minHeight": .int(Int64(pageHeight(p["size"]?.string)))]
        if let c = p["color"]?.string, c != "white", ["ivory", "yellow", "grey", "blue", "green", "pink"].contains(c) { out["paperColor"] = .string(c) }
        if let w = p["weight"]?.string, w == "faint" || w == "bold" { out["lineWeight"] = .string(w) }
        return out
    }

    @MainActor private static let tiles = NSCache<NSString, UIImage>()
    @MainActor private static let patternColors = NSCache<NSString, UIColor>()

    /// The tile as a pattern fill, cached: made again for every page and placeholder that appeared
    /// while scrolling, it was part of the main thread's work then (plan 13.2).
    @MainActor static func patternColor(_ template: String, weight: String?) -> UIColor? {
        let key = "\(template)|\(weight ?? "normal")" as NSString
        if let hit = patternColors.object(forKey: key) { return hit }
        guard let image = tileImage(template, weight: weight) else { return nil }
        let color = UIColor(patternImage: image)
        patternColors.setObject(color, forKey: key)
        return color
    }

    /// The tile drawn for `weight`, cached.
    @MainActor static func tileImage(_ template: String, weight: String?) -> UIImage? {
        guard let tile = pattern(template).tile else { return nil }
        let key = "\(template)|\(weight ?? "normal")" as NSString
        if let hit = tiles.object(forKey: key) { return hit }
        let format = UIGraphicsImageRendererFormat()
        format.opaque = false
        let image = UIGraphicsImageRenderer(size: tile.size, format: format).image { ctx in
            let cg = ctx.cgContext
            for shape in tile.shapes {
                switch shape {
                case let .rect(x, y, w, h, role):
                    lineColor(role, weight: weight).setFill()
                    cg.fill(CGRect(x: x, y: y, width: w, height: h))
                case let .dot(x, y, r, role):
                    lineColor(role, weight: weight).setFill()
                    cg.fillEllipse(in: CGRect(x: x - r, y: y - r, width: 2 * r, height: 2 * r))
                case let .line(x1, y1, x2, y2, width, role):
                    lineColor(role, weight: weight).setStroke()
                    cg.setLineWidth(width)
                    cg.move(to: CGPoint(x: x1, y: y1))
                    cg.addLine(to: CGPoint(x: x2, y: y2))
                    cg.strokePath()
                }
            }
        }
        tiles.setObject(image, forKey: key)
        return image
    }
}
