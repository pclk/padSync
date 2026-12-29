import Foundation

/// The shape of a page of HTML before it's laid out: where its headings, lines, boxes and pictures will
/// be in its column, and about how tall it is. The iPad draws it as the page's skeleton, in the place and
/// at the width the words will have, and lays the notebook out at its height, so little moves when they come.
///
/// An estimate, from the numbers of the pipeline's stylesheet (`CSS` in bridge/pages.ts) and the
/// defaults in src/globals.css (`.html-page`). Nothing is ever placed by it: ink and taps wait for the layout.
public struct PageOutline: Sendable, Equatable {
    public enum Kind: Sendable, Equatable { case heading, text, picture, panel }

    public struct Piece: Sendable, Equatable {
        public var kind: Kind
        public var x: Double, y: Double, w: Double, h: Double
    }

    /// The column's width, and how tall the page is, in section units.
    public let column: Double
    public let height: Double
    /// Panels come before what's on them.
    public let pieces: [Piece]

    /// `rows`: its drop-downs' lines are full-height rows (false on a page that keeps small ones, `compactRows`).
    public init(body: String, css: String = "", column: Double, rows: Bool = true) {
        var scan = Scan(css: css, column: column, rows: rows)
        var body = body
        body.withUTF8 { scan.read($0) }
        self.column = column
        height = scan.finish()
        pieces = scan.pieces
    }

    // MARK: What a drop-down holds

    /// One of a page's drop-downs, in the page's order (`pageFolds`, src/lib/fold-sheet.ts).
    public struct Fold: Sendable, Equatable {
        /// The one it's inside, by its place among them.
        public var up: Int?
        /// It starts open: part of the page, with no line to tap.
        public var open: Bool
        /// A book's pages, laid out two across over the whole page.
        public var wide: Bool
        /// Where what it holds is in the page's HTML, in bytes.
        var holds: Range<Int>
    }

    public static func folds(in body: String) -> [Fold] {
        guard body.utf8.count > 0 else { return [] }
        var body = body
        return body.withUTF8 { Scan.folds($0) }
    }

    /// The shape of what `fold` holds, from the top of the room it opens and the start of its line, `width` wide.
    /// A book's pages are placed from the page's edge.
    public init(_ fold: Fold, of body: String, css: String = "", width: Double, rows: Bool = true) {
        let across = 640.0, room = fold.wide ? across : width
        var scan = Scan(css: css, holds: room, rows: rows)
        var body = body
        body.withUTF8 { b in scan.read(UnsafeBufferPointer(rebasing: b[fold.holds.clamped(to: 0..<b.count)])) }
        column = room
        let end = scan.finishHeld()
        guard fold.wide else { (height, pieces) = (end, scan.pieces); return }
        // globals.css, `[data-wide]`.
        let pictures = scan.pieces.filter { $0.kind == .picture }
        var y = 10.0, placed: [Piece] = []
        for i in stride(from: 0, to: pictures.count, by: 2) {
            let pair = pictures[i..<min(i + 2, pictures.count)]
            for (k, p) in pair.enumerated() {
                let h = p.h * across / p.w
                placed.append(Piece(kind: .picture, x: 38 + Double(k) * (across + 20), y: y, w: across, h: h))
            }
            y += pair.map { $0.h * across / $0.w }.max()! + 18
        }
        (height, pieces) = (placed.isEmpty ? end : y - 18 + 22, placed)
    }
}

/// One pass over the page's bytes. Tags in, boxes out: enough of HTML for what a page is made of.
private struct Scan {
    /// How words are set.
    struct Style {
        var size: Double, line: Double
        /// A character's width, in ems.
        var em = 0.5
        var heading = false
    }

    struct Open {
        var tag: String
        /// Behind a closed drop-down: every page is laid out with them all closed.
        var hidden: Bool
        var left: Double, right: Double
        var style: Style
        var padBottom = 0.0, marginBottom = 0.0
        /// Its box in `pieces`, whose height is known once it ends.
        var panel: Int?
        /// Line breaks count (`pre`).
        var verbatim = false
        /// How tall a picture on it may be.
        var tallest = Double.infinity
    }

    private(set) var pieces: [PageOutline.Piece] = []
    private var stack: [Open]
    private var y = 32.0
    /// The space under the last thing placed, which the next one's own space above runs into.
    private var gap = 0.0
    private let base: Double
    private let rows: Bool
    /// The words gathered since the last thing placed, in characters, line by line.
    private var words = [0.0]
    private var space = true
    /// What a drop-down holds, not a page: captions there don't show.
    private var held = false

    init(css: String, holds width: Double, rows: Bool) {
        self.init(css: css, column: width, rows: rows)
        held = true
        stack[0].left = 0
        stack[0].right = width
        y = 2
    }

    init(css: String, column: Double, rows: Bool) {
        self.rows = rows
        let size = Self.bodySize(css)
        base = size ?? 19
        stack = [Open(tag: "", hidden: false, left: 40, right: max(80, column - 40), style: Style(size: base, line: size == nil ? 1.6 : 1.55))]
    }

    /// The size a page's stylesheet sets its text at: `body { … font: 15px/1.55 … }`.
    private static func bodySize(_ css: String) -> Double? {
        guard let body = css.range(of: #"(^|[\s},])body\s*\{[^}]*"#, options: .regularExpression),
              let font = css[body].range(of: #"font(-size)?:[^;}]*?[0-9.]+px"#, options: .regularExpression) else { return nil }
        let digits = css[body][font].dropLast(2).reversed().prefix { $0.isNumber || $0 == "." }
        return Double(String(digits.reversed())).flatMap { (8...40).contains($0) ? $0 : nil }
    }

    // MARK: Reading

    mutating func read(_ b: UnsafeBufferPointer<UInt8>) {
        var i = 0
        while i < b.count {
            guard b[i] == UInt8(ascii: "<") else { i = text(b, i); continue }
            guard i + 1 < b.count else { break }
            if b[i + 1] == UInt8(ascii: "!") {
                i = b[i...].starts(with: Array("<!--".utf8)) ? Self.find("-->", in: b, from: i + 4) : Self.find(">", in: b, from: i)
                continue
            }
            let closing = b[i + 1] == UInt8(ascii: "/")
            var j = i + (closing ? 2 : 1)
            let nameStart = j
            while j < b.count, Self.isName(b[j]) { j += 1 }
            guard j > nameStart else { i = text(b, i, literal: true); continue }
            let tag = String(decoding: b[nameStart..<j], as: UTF8.self).lowercased()
            let (attrs, end) = Self.attributes(b, from: j)
            i = end
            if closing { close(tag); continue }
            switch tag {
            case "script", "style": i = Self.find("</\(tag)", in: b, from: i)
            case "br": words.append(0); space = true
            case "img": picture(Self.size(ofImage: attrs, in: b))
            case "svg":
                let box = attrs["viewbox"].map { String(decoding: b[$0], as: UTF8.self) }?.split { $0 == " " || $0 == "," }.compactMap { Double($0) } ?? []
                picture(Self.stated(attrs, in: b) ?? (box.count == 4 ? (box[2], box[3]) : nil))
                i = Self.find("</svg>", in: b, from: i)
            default: open(tag, classes: attrs["class"].map { String(decoding: b[$0], as: UTF8.self) } ?? "")
            }
        }
        flush()
    }

    /// The words up to the next tag, or to the end of a formula. TeX is counted by what it shows.
    private mutating func text(_ b: UnsafeBufferPointer<UInt8>, _ start: Int, literal: Bool = false) -> Int {
        var i = start
        let top = stack[stack.count - 1], hidden = top.hidden || top.tag == "details"
        if literal { add(1); i += 1 }
        while i < b.count, b[i] != UInt8(ascii: "<") {
            let c = b[i]
            if c == UInt8(ascii: "\\"), i + 1 < b.count, b[i + 1] == UInt8(ascii: "(") || b[i + 1] == UInt8(ascii: "[") {
                let shown = b[i + 1] == UInt8(ascii: "[")
                let end = Self.find(shown ? "\\]" : "\\)", in: b, from: i + 2)
                if !hidden { formula(b[(i + 2)..<max(i + 2, end - 2)], shown: shown) }
                i = end
                continue
            }
            i += 1
            if hidden { continue }
            switch c {
            case UInt8(ascii: "\n") where top.verbatim: words.append(0)
            case 0x20, 0x09, 0x0A, 0x0D: if !space { add(1); space = true }
            case UInt8(ascii: "&"):
                // An entity is one character.
                var j = i
                while j < b.count, j - i < 10, Self.isName(b[j]) || b[j] == UInt8(ascii: "#") { j += 1 }
                if j < b.count, b[j] == UInt8(ascii: ";") { i = j + 1 }
                add(1)
            default: if c & 0xC0 != 0x80 { add(1) }
            }
        }
        return i
    }

    private mutating func add(_ n: Double) {
        words[words.count - 1] += n
        space = false
    }

    private mutating func formula(_ tex: Slice<UnsafeBufferPointer<UInt8>>, shown: Bool) {
        var n = 0.0, rows = 1.0, i = tex.startIndex, tall = false
        while i < tex.endIndex {
            let c = tex[i]
            i += 1
            if c == UInt8(ascii: "\\") {
                if i < tex.endIndex, tex[i] == c { rows += 1; i += 1; continue }
                let from = i
                while i < tex.endIndex, Self.isLetter(tex[i]) { i += 1 }
                if tex[from..<i].elementsEqual("frac".utf8) || tex[from..<i].elementsEqual("dfrac".utf8) || tex[from..<i].elementsEqual("sum".utf8) { tall = true }
                n += 1
            } else if ![UInt8(ascii: "{"), UInt8(ascii: "}"), UInt8(ascii: "^"), UInt8(ascii: "_"), UInt8(ascii: "&"), 0x20, 0x0A].contains(c), c & 0xC0 != 0x80 {
                n += 1
            }
        }
        guard shown else { return add(n) }
        flush()
        let top = stack[stack.count - 1], size = top.style.size
        let h = size * 1.5 * rows * (tall ? 1.6 : 1), w = min(top.right - top.left, max(40, n / rows * size * 0.55))
        place(.picture, x: (top.left + top.right - w) / 2, w: w, h: h, above: size * 0.8, below: size * 0.8)
    }

    // MARK: Boxes

    private static let inline: Set<String> = ["a", "abbr", "b", "bdi", "cite", "code", "del", "dfn", "em", "i", "ins", "kbd", "label", "mark", "q", "s", "samp", "small", "span", "strong", "sub", "sup", "time", "u", "var", "wbr", "input", "button", "source", "track", "col", "colgroup"]

    private mutating func open(_ tag: String, classes: String) {
        guard !Self.inline.contains(tag) else { return }
        // A cell runs on along its row.
        if tag == "td" || tag == "th" { return add(3) }
        flush()
        // Ends left out: a paragraph ends the one before it, and an item the item.
        if tag == "p", stack.last?.tag == "p" { close("p") }
        if tag == "li", stack.last?.tag == "li" { close("li") }
        let parent = stack[stack.count - 1], own = base != 19
        let named = Set(classes.split(separator: " "))
        var box = Open(tag: tag, hidden: parent.hidden || (parent.tag == "details" && tag != "summary"),
                       left: parent.left, right: parent.right, style: parent.style, tallest: parent.tallest)
        if held, tag == "figcaption" { box.hidden = true }
        var above = 0.0, pad: (x: Double, y: Double)?
        func has(_ names: Substring...) -> Bool { !named.isDisjoint(with: names) }
        let small = Style(size: base * 0.8, line: 1.25)
        switch tag {
        case "section" where own: box.left += 24; box.right -= 24; above = 20; box.padBottom = 28
        case "h1": box.style = Style(size: base * 1.6, line: 1.25, em: 0.55, heading: true); box.marginBottom = base * 0.8
        case "h2": box.style = Style(size: base * 1.4, line: 1.25, em: 0.55, heading: true); above = own ? 2 : base * 1.3; box.marginBottom = own ? 12 : base * 0.5
        case "h3" where own: box.style = Style(size: base * 0.8, line: 1.3, em: 0.7, heading: true); above = 20; box.marginBottom = 8
        case "h3", "h4", "h5", "h6": box.style = Style(size: base * 1.08, line: 1.35, em: 0.55, heading: true); above = own ? 22 : base; box.marginBottom = own ? 8 : base * 0.3
        case "p": above = own ? 0 : base * 0.5; box.marginBottom = own ? 8 : base * 0.5
        case "ul", "ol": box.left += 22; box.marginBottom = own ? 8 : base * 0.5; above = own ? 0 : base * 0.5
        case "pre": box.style = Style(size: base * 0.87, line: 1.5, em: 0.62); box.verbatim = true; pad = (12, 10); above = 6; box.marginBottom = 10
        case "table": above = 4; box.marginBottom = 10
        case "tr": box.padBottom = 6
        case "summary" where rows: box.style = Style(size: 15, line: 1.35); pad = (14, 11.9)
        case "summary": box.style = small
        case "figcaption": box.style = small; above = 4
        case "figure": above = own ? 0 : base * 0.5; box.marginBottom = own ? 0 : base * 0.5
        case "blockquote": box.left += 3 + parent.style.size * 0.8; above = own ? 0 : base * 0.5; box.marginBottom = own ? 0 : base * 0.5
        default: break
        }
        // The pipeline's own pieces.
        if has("ai") { box.style.line = 1.6 }
        if has("lead") { box.style.size = base * 1.07 }
        if has("crumbs", "cite", "why", "tag-line", "also", "label", "qtitle", "key") { box.style = small; box.marginBottom = has("cite", "crumbs", "also") ? 0 : 4 }
        if has("also") { above = 14 }
        if has("fig") { box.marginBottom = 12 }
        if has("drawing") { box.tallest = 280 }
        if has("srcs", "more", "made", "book-pages") { box.marginBottom = 12 }
        if has("more", "made") { above = 18 }
        if has("problem", "quote", "book") { pad = (14, 10); box.marginBottom = 12 }
        if has("recall") { pad = (12, 8); box.marginBottom = 10 }
        if has("predict", "pitfall", "watchfor") { pad = (14, 10); above = 6; box.marginBottom = 14 }
        if has("for-you") { pad = (14, 12); above = 20 }
        if has("gap", "slot") { pad = (12, 9); box.style = small; above = has("gap") ? 16 : 0 }
        if box.hidden { stack.append(box); return }
        if let pad {
            place(.panel, x: box.left, w: box.right - box.left, h: 0, above: above, below: 0)
            box.panel = pieces.count - 1
            box.left += pad.x
            box.right -= pad.x
            y += pad.y
            box.padBottom = pad.y
        } else if tag == "section" {
            y += above
        } else {
            gap = max(gap, above)
        }
        stack.append(box)
    }

    private mutating func close(_ tag: String) {
        guard !Self.inline.contains(tag), tag != "td", tag != "th" else { return }
        flush()
        guard let i = stack.lastIndex(where: { $0.tag == tag }), i > 0 else { return }
        while stack.count > i {
            let box = stack.removeLast()
            guard !box.hidden else { continue }
            if box.panel != nil || box.padBottom > 0 { gap = 0 }
            y += box.padBottom
            if let panel = box.panel { pieces[panel].h = y - pieces[panel].y }
            gap = max(gap, box.marginBottom)
        }
    }

    private mutating func place(_ kind: PageOutline.Kind, x: Double, w: Double, h: Double, above: Double, below: Double) {
        y += max(gap, above)
        pieces.append(.init(kind: kind, x: x, y: y, w: w, h: h))
        y += h
        gap = below
    }

    private mutating func picture(_ size: (w: Double, h: Double)?) {
        let top = stack[stack.count - 1]
        guard !top.hidden, top.tag != "details" else { return }
        flush()
        let room = top.right - top.left
        // A picture that says nothing of its size is taken for a slide.
        let size = size ?? (room, room * 0.6)
        let fit = min(1, room / size.w, top.tallest / size.h)
        guard size.w * fit > 12, size.h * fit > 12 else { return }
        place(.picture, x: top.left, w: size.w * fit, h: size.h * fit, above: 2, below: 4)
    }

    /// The words gathered so far, as lines.
    private mutating func flush() {
        defer { words = [0]; space = true }
        let top = stack[stack.count - 1]
        guard !top.hidden, top.tag != "details", words.contains(where: { $0 > 0 }) else { return }
        // Blank lines at a listing's ends don't show.
        let kept = words.drop { $0 == 0 }.reversed().drop { $0 == 0 }.reversed()
        let style = top.style, room = max(40, top.right - top.left), line = style.size * style.line, bar = (style.size * 0.55).rounded()
        y += gap
        gap = 0
        for n in kept {
            var left = n * style.size * style.em
            repeat {
                // A line ends at a word, a little short of the column.
                let w = min(left, room * (left > room ? 0.97 : 1))
                if w > 0 { pieces.append(.init(kind: style.heading ? .heading : .text, x: top.left, y: y + (line - bar) / 2, w: max(w, bar), h: bar)) }
                y += line
                left -= room * 0.97
            } while left > style.size
        }
    }

    mutating func finish() -> Double {
        while stack.count > 1 { close(stack[stack.count - 1].tag) }
        return (y + 24).rounded(.up)
    }

    mutating func finishHeld() -> Double {
        while stack.count > 1 { close(stack[stack.count - 1].tag) }
        return (y + gap + 16).rounded(.up)
    }

    /// The page's drop-downs, each counted at its line.
    static func folds(_ b: UnsafeBufferPointer<UInt8>) -> [PageOutline.Fold] {
        var out: [PageOutline.Fold] = []
        /// Those being read: their place in `out`, once their line is.
        var inside: [(n: Int?, open: Bool, wide: Bool)] = []
        var i = 0
        while let at = next(UInt8(ascii: "<"), in: b, from: i) {
            guard at + 1 < b.count else { break }
            if b[at + 1] == UInt8(ascii: "!") { i = b[at...].starts(with: Array("<!--".utf8)) ? find("-->", in: b, from: at + 4) : at + 2; continue }
            let closing = b[at + 1] == UInt8(ascii: "/")
            var j = at + (closing ? 2 : 1)
            let nameStart = j
            while j < b.count, isName(b[j]) { j += 1 }
            guard j > nameStart else { i = at + 1; continue }
            let tag = String(decoding: b[nameStart..<j], as: UTF8.self).lowercased()
            let (attrs, end) = attributes(b, from: j)
            i = end
            switch (tag, closing) {
            case ("details", false):
                let named = attrs["class"].map { String(decoding: b[$0], as: UTF8.self).split(separator: " ") } ?? []
                inside.append((nil, attrs["open"] != nil, named.contains("book-pages")))
            case ("summary", false):
                guard let own = inside.last, own.n == nil else { continue }
                inside[inside.count - 1].n = out.count
                out.append(.init(up: inside.dropLast().last { $0.n != nil && !$0.open }?.n, open: own.open, wide: own.wide, holds: end..<b.count))
            case ("summary", true):
                if let n = inside.last?.n, out[n].holds.upperBound == b.count { out[n].holds = end..<b.count }
            case ("details", true):
                if let n = inside.popLast()?.n { out[n].holds = min(out[n].holds.lowerBound, at)..<at }
            case ("script", false), ("style", false): i = find("</\(tag)", in: b, from: i)
            default: break
            }
        }
        return out
    }

    // MARK: Bytes

    private static func isLetter(_ c: UInt8) -> Bool { (0x41...0x5A).contains(c & 0xDF) }
    private static func isName(_ c: UInt8) -> Bool { isLetter(c) || (0x30...0x39).contains(c) || c == UInt8(ascii: "-") }

    private static func next(_ byte: UInt8, in b: UnsafeBufferPointer<UInt8>, from i: Int) -> Int? {
        guard let base = UnsafeRawPointer(b.baseAddress), i < b.count, let hit = memchr(base + i, Int32(byte), b.count - i) else { return nil }
        return UnsafeRawPointer(hit) - base
    }

    /// Just past the next `text`, or the end.
    private static func find(_ text: String, in b: UnsafeBufferPointer<UInt8>, from start: Int) -> Int {
        let want = Array(text.utf8)
        var i = start
        while i + want.count <= b.count {
            guard let hit = next(want[0], in: b, from: i) else { return b.count }
            i = hit
            if i + want.count <= b.count, b[i..<(i + want.count)].elementsEqual(want) { return i + want.count }
            i += 1
        }
        return b.count
    }

    /// A tag's attributes, as where their values are, and just past its end. A picture's data is stepped
    /// over, not read: a page can hold megabytes of it.
    private static func attributes(_ b: UnsafeBufferPointer<UInt8>, from start: Int) -> ([String: Range<Int>], Int) {
        var out: [String: Range<Int>] = [:], i = start
        while i < b.count, b[i] != UInt8(ascii: ">") {
            guard isName(b[i]) else { i += 1; continue }
            let from = i
            while i < b.count, isName(b[i]) || b[i] == UInt8(ascii: ":") { i += 1 }
            let name = String(decoding: b[from..<i], as: UTF8.self).lowercased()
            guard i + 1 < b.count, b[i] == UInt8(ascii: "=") else { out[name] = i..<i; continue }
            i += 1
            if b[i] == UInt8(ascii: "\"") || b[i] == UInt8(ascii: "'") {
                let end = next(b[i], in: b, from: i + 1) ?? b.count
                out[name] = (i + 1)..<max(i + 1, end)
                i = min(b.count, end + 1)
            } else {
                let value = i
                while i < b.count, b[i] != UInt8(ascii: ">"), b[i] > 0x20 { i += 1 }
                out[name] = value..<i
            }
        }
        return (out, min(b.count, i + 1))
    }

    /// The size its attributes give a picture.
    private static func stated(_ attrs: [String: Range<Int>], in b: UnsafeBufferPointer<UInt8>) -> (w: Double, h: Double)? {
        guard let w = attrs["width"].flatMap({ Double(String(decoding: b[$0], as: UTF8.self)) }), let h = attrs["height"].flatMap({ Double(String(decoding: b[$0], as: UTF8.self)) }), w > 0, h > 0 else { return nil }
        return (w, h)
    }

    private static func size(ofImage attrs: [String: Range<Int>], in b: UnsafeBufferPointer<UInt8>) -> (w: Double, h: Double)? {
        if let stated = stated(attrs, in: b) { return stated }
        guard let src = attrs["src"], b[src].starts(with: Array("data:image/".utf8)), let comma = b[src].prefix(64).firstIndex(of: UInt8(ascii: ",")) else { return nil }
        // Its header says; a photo's comes after whatever its camera wrote.
        let head = b[(comma + 1)..<min(src.upperBound, comma + 1 + 65_536)]
        guard let data = Data(base64Encoded: Data(head.prefix(head.count / 4 * 4))) else { return nil }
        return PictureHeader.size([UInt8](data))
    }
}

/// A picture's size from its first bytes: WebP, PNG or JPEG.
enum PictureHeader {
    static func size(_ d: [UInt8]) -> (w: Double, h: Double)? {
        func big(_ i: Int) -> Int { Int(d[i]) << 8 | Int(d[i + 1]) }
        func little(_ i: Int) -> Int { Int(d[i + 1]) << 8 | Int(d[i]) }
        var size: (Int, Int)?
        if d.count >= 30, d.starts(with: Array("RIFF".utf8)), d[8..<12].elementsEqual("WEBP".utf8) {
            switch d[15] {
            case UInt8(ascii: "X"): size = (1 + little(24) + Int(d[26]) << 16, 1 + little(27) + Int(d[29]) << 16)
            case UInt8(ascii: "L"):
                let bits = little(21) | little(23) << 16
                size = (1 + bits & 0x3FFF, 1 + (bits >> 14) & 0x3FFF)
            default: size = (little(26) & 0x3FFF, little(28) & 0x3FFF)
            }
        } else if d.count >= 24, d.starts(with: [0x89, 0x50, 0x4E, 0x47]) {
            size = (big(16) << 16 | big(18), big(20) << 16 | big(22))
        } else if d.starts(with: [0xFF, 0xD8]) {
            var i = 2
            while i + 9 < d.count, d[i] == 0xFF {
                let marker = d[i + 1]
                if (0xC0...0xCF).contains(marker), ![0xC4, 0xC8, 0xCC].contains(marker) { size = (big(i + 7), big(i + 5)); break }
                i += marker == 0xFF ? 1 : 2 + big(i + 2)
            }
        }
        return size.flatMap { $0.0 > 0 && $0.1 > 0 ? (Double($0.0), Double($0.1)) : nil }
    }
}
