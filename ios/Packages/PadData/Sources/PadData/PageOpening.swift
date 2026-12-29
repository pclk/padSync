import CoreGraphics
import CryptoKit
import Foundation
import PadModel

// A page with some of its drop-downs open, in the page itself. Port of src/lib/page-opening.ts, held to
// it by Golden/opening.json: the page's own layout never changes, it's cut at each open line and what the
// line holds goes in between, out of the page's *fold sheet* (the same page laid out once with every
// drop-down open, FoldSheet below).
//
// Two kinds of y. **Stored**: ink on the page is kept where it is on the closed page, and ink written on
// what a line opened with that line (its `fold` row is the parent), from the top of what it opened.
// **Shown**: where that is with these lines open. `place` and `locate` go between the two.

/// A `fold` row (docs/developer/02-data-model.md): one of a page's drop-downs, open or closed.
public struct FoldRow: Sendable, Equatable {
    public var id: String
    /// Its title's hash and which one of that title (`PageOpening.keys`).
    public var key: String
    public var open: Bool
    /// Ink under the line that stays beside it when it opens: the rest of a note that runs past the line.
    public var keep: [String]
    /// Room left above a full-width opening for such a note.
    public var lead: Double
    /// The line's y on the closed page, for ink whose line a rewrite of the page took away.
    public var at: Double
    /// Non-nil for a blank opening between lesson blocks.
    public var space: Double?

    public init(id: String, key: String, open: Bool, keep: [String] = [], lead: Double = 0, at: Double = 0, space: Double? = nil) {
        self.id = id; self.key = key; self.open = open; self.keep = keep; self.lead = lead; self.at = at; self.space = space
    }

    public init?(_ row: Entity) {
        guard row.kind == .fold, !row.deleted, let key = row.data["key"]?.string else { return nil }
        self.init(id: row.id, key: key, open: row.data["open"]?.bool == true, keep: (row.data["keep"]?.array ?? []).compactMap(\.string),
                  lead: row.data["lead"]?.double ?? 0, at: row.data["at"]?.double ?? 0, space: row.data["space"]?.double)
    }

    public static func id(section: String, key: String) -> String { "fold-\(section)-\(key)" }

    /// Whether something written with this parent is on `section`'s page: on the page itself, or on what
    /// one of its lines opened.
    public static func isOn(_ parent: String, section: String) -> Bool {
        if parent == section { return true }
        let start = "fold-\(section)-"
        // Eight hex digits and a number: another page's id can't pass for the rest of this one's.
        return parent.hasPrefix(start) && parent.dropFirst(start.count).split(separator: "-", omittingEmptySubsequences: false).map(\.count).first == 8
            && parent.dropFirst(start.count).filter { $0 == "-" }.count == 1
    }

    /// The same in SQL, over the index on `parentId`, with its arguments. ("." follows "-".)
    public static let onPage = "(parentId = ? OR (parentId > ? AND parentId < ?))"
    public static func onPage(_ section: String) -> [String] { [section, "fold-\(section)-", "fold-\(section)."] }

    public var data: JSONValue {
        var o: [String: JSONValue] = ["key": .string(key), "open": .bool(open), "at": .double(at)]
        if !keep.isEmpty { o["keep"] = .array(keep.map(JSONValue.string)) }
        if let space { o["space"] = .double(space) }
        if lead > 0 { o["lead"] = .double(lead) }
        return .object(o)
    }
}

/// What the fold sheet records of a drop-down (its action's `data.fold`). Coordinates are the sheet's.
public struct SheetFold: Sendable, Equatable {
    public struct Page: Sendable, Equatable {
        public var p: String
        public var y: Double
        public init(p: String, y: Double) { self.p = p; self.y = y }
    }
    public var key: String
    /// What it holds: from the end of its line to where the page goes on.
    public var y: Double, h: Double
    /// The drop-down it's inside, by its place among the page's.
    public var up: Int?
    /// Laid out across the whole page, over the pad (a book's pages).
    public var wide: Bool, gold: Bool
    /// The room its marker takes at the start of the line, and its colour. The sheet leaves it out.
    public var mark: Double
    public var color: String
    /// A book's pages, each with its y from `y`.
    public var pages: [Page]

    public init(key: String, y: Double, h: Double, up: Int? = nil, wide: Bool = false, gold: Bool = false, mark: Double = 0, color: String = PageOpening.blue, pages: [Page] = []) {
        self.key = key; self.y = y; self.h = h; self.up = up; self.wide = wide; self.gold = gold; self.mark = mark; self.color = color; self.pages = pages
    }

    public init?(_ v: JSONValue?) {
        guard let v, let key = v["key"]?.string, let y = v["y"]?.double, let h = v["h"]?.double else { return nil }
        self.init(key: key, y: y, h: h, up: v["up"]?.int.map { Int($0) }, wide: v["wide"]?.bool == true, gold: v["gold"]?.bool == true,
                  mark: v["mark"]?.double ?? 0, color: v["color"]?.string ?? PageOpening.blue,
                  pages: (v["pages"]?.array ?? []).compactMap { p in p["y"]?.double.map { Page(p: p["p"]?.string ?? "", y: $0) } })
    }

    public var json: JSONValue {
        var o: [String: JSONValue] = ["key": .string(key), "y": .double(y), "h": .double(h), "up": up.map { .int(Int64($0)) } ?? .null, "mark": .double(mark), "color": .string(color)]
        if wide { o["wide"] = .bool(true) }
        if gold { o["gold"] = .bool(true) }
        if !pages.isEmpty { o["pages"] = .array(pages.map { .object(["p": .string($0.p), "y": .double($0.y)]) }) }
        return .object(o)
    }
}

/// The fold sheet's artifact: one more beside each page's own, under a revision made from the page's.
public enum FoldSheet {
    /// As `sheetRevision` in src/lib/page-opening.ts.
    public static func revision(of page: String) -> String {
        SHA256.hash(data: Data("folds:2:\(page)".utf8)).prefix(16).map { String(format: "%02x", $0) }.joined()
    }

    /// Whether a page has drop-downs, so a sheet.
    public static func needed(_ page: ArtifactGeometry) -> Bool { page.actions.contains { $0.kind == "fold" } }

    /// How wide the page's column is, with the pad to its right (`htmlPx`, src/lib/html-page.ts).
    public static func column(of data: JSONValue) -> Double {
        guard let html = data["html"], html != .null else { return 0 }
        return (Double(LayoutRevision.pageWidth) * min(0.8, max(0.3, html["width"]?.double ?? 0.5))).rounded()
    }
}

public struct PageOpening: Sendable {
    public static let blue = "#2f6fdf"
    /// Writing that starts up to this far under a line (an underline, a tail) belongs to the line.
    public static let inkCut = 3.0

    public struct Slice: Sendable, Equatable {
        public var sheet: Bool
        public var from: Double, to: Double, top: Double
    }

    /// A drop-down's line as shown.
    public struct Line: Sendable, Equatable {
        public var n: Int
        public var key: String, title: String
        public var open: Bool
        public var x: Double, y: Double, w: Double, h: Double
        /// Where its words end, and the middle of its last line of words.
        public var end: Double, mid: Double
        public var mark: Double
        public var color: String
        public var gold: Bool, wide: Bool
        /// Drawn from the sheet, which leaves the marker out.
        public var bare: Bool
        /// A full-height row, not a line of small print (isRow, src/lib/artifact-geometry.ts).
        public var row: Bool
        /// What it opened, when open.
        public var top: Double, height: Double
        public var pages: [SheetFold.Page]
        public var isReply: Bool { !wide && PageOpening.isReply(title) }
    }

    /// Something written or placed on the page, as shown: its box, and the y it starts at (what `place` goes by).
    public struct InkBox: Sendable {
        public var id: String
        public var x0: Double, y0: Double, x1: Double, y1: Double, start: Double
        public init(id: String, x0: Double, y0: Double, x1: Double, y1: Double, start: Double) {
            self.id = id; self.x0 = x0; self.y0 = y0; self.x1 = x1; self.y1 = y1; self.start = start
        }
    }

    private struct Node: Sendable {
        var n: Int
        var fold: SheetFold
        var row: FoldRow?
        var keep: Set<String>
        var open: Bool
        var shown = false
        var at = 0.0, own = 0.0, lead = 0.0, total = 0.0, top = 0.0
        var children: [Int] = []
    }

    public let closed: ArtifactGeometry
    public let sheet: ArtifactGeometry
    /// How much taller the page is than closed.
    public private(set) var grown = 0.0
    /// Room reserved below handwritten work moves only with the pad. A reply
    /// in the last question can use that room before making the page taller.
    public var padGrowth: Double { Self.r2(pad.reduce(0) { $0 + (nodes[$1].open ? nodes[$1].total : 0) }) }
    private let rows: [FoldRow]
    public private(set) var dividers: [Divider] = []
    private var nodes: [Node] = []
    private var top: [Int] = []
    private var pad: [Int] = []
    private var padX = Double.infinity
    private let column: Double
    private var byRow: [String: Int] = [:]
    private var strays: [String: FoldRow] = [:]
    private var closedFolds: [ArtifactGeometry.Action] = []
    private var sheetFolds: [ArtifactGeometry.Action] = []

    public static func r2(_ n: Double) -> Double { (n * 100 + 0.5).rounded(.down) / 100 }
    private static func title(_ a: ArtifactGeometry.Action) -> String { a.data["text"]?.string ?? "" }

    /// Each drop-down's key, from the titles in page order: the title's FNV-1a hash and its place among equals.
    public static func keys(_ titles: [String]) -> [String] {
        var seen: [String: Int] = [:]
        return titles.map { t in
            var h: UInt32 = 0x811c_9dc5
            for b in t.split(whereSeparator: \.isJSSpace).joined(separator: " ").utf8 { h = (h ^ UInt32(b)) &* 0x0100_0193 }
            let hex = String(h, radix: 16)
            let hash = String(repeating: "0", count: 8 - hex.count) + hex
            defer { seen[hash, default: 0] += 1 }
            return "\(hash)-\(seen[hash] ?? 0)"
        }
    }

    public init(closed: ArtifactGeometry, sheet: ArtifactGeometry, rows: [FoldRow], column: Double = 0) {
        self.column = column
        self.closed = closed
        self.sheet = sheet
        self.rows = rows
        closedFolds = closed.actions.filter { $0.kind == "fold" }
        sheetFolds = sheet.actions.filter { $0.kind == "fold" }
        var byKey = Dictionary(rows.map { ($0.key, $0) }, uniquingKeysWith: { _, b in b })
        var at: [Int: Int] = [:]
        for (n, a) in sheetFolds.enumerated() {
            // One that starts open is part of the page. A page laid out with other lines isn't this sheet's.
            guard let fold = SheetFold(a.data["fold"]), closedFolds.indices.contains(n) else { continue }
            let row = byKey[fold.key]
            at[n] = nodes.count
            if let row { byRow[row.id] = nodes.count }
            nodes.append(Node(n: n, fold: fold, row: row, keep: row?.open == true ? Set(row!.keep) : [], open: row?.open == true, lead: row?.lead ?? 0))
        }
        for i in nodes.indices {
            if let up = nodes[i].fold.up, let p = at[up] { nodes[p].children.append(i) } else { top.append(i) }
        }
        for r in rows where byRow[r.id] == nil { strays[r.id] = r }
        top = measure(nil, top)
        var height = total(top)
        // The print opens under each summary. On the pad the same height is paper
        // at the end of the question, so the last question has no pad cut at all.
        let cuts = Self.matchCuts(closed, rows)
        var used: [String: Double] = [:]
        for i in top {
            let c = nodes[i]
            guard c.open, reply(c), let row = c.row else { pad.append(i); continue }
            let line = closedFolds[c.n]
            padX = column > 0 ? column - 10 : min(padX, line.x + line.w)
            guard let cut = cuts.first(where: { $0.at >= c.at }) else { continue }
            used[cut.key] = Self.r2((used[cut.key] ?? 0) + c.total)
            // During sync the reply can arrive before its paper. Use the same parent id.
            if byKey[cut.key] == nil {
                let id = String(row.id.dropLast(row.key.count)) + cut.key
                byKey[cut.key] = FoldRow(id: id, key: cut.key, open: true, at: cut.at)
            }
        }
        for cut in cuts {
            guard let row = byKey[cut.key] else { continue }
            let taken = used[cut.key] ?? 0, space = max(taken, row.space ?? 0)
            guard space > 0, space.isFinite else { continue }
            let blank = Self.r2(space - taken)
            var node = Node(n: -1, fold: SheetFold(key: cut.key, y: 0, h: 0), row: row, keep: Set(row.keep), open: true, at: cut.at, own: blank, total: blank)
            byRow[row.id] = nodes.count
            strays[row.id] = nil
            top.append(nodes.count)
            nodes.append(node)
            height += blank
            if taken > 0 {
                node.total = space
                pad.append(nodes.count)
                nodes.append(node)
            } else { pad.append(nodes.count - 1) }
        }
        // A summary ending exactly at a divider opens above its blank paper.
        func order(_ i: Int) -> (Double, Int) { (nodes[i].at, nodes[i].n < 0 ? Int.max : nodes[i].n) }
        top = top.sorted { order($0) < order($1) }
        pad = pad.sorted { order($0) < order($1) }
        grown = Self.r2(height)
        show(top, 0)
        let rules = Self.questionRules(closed, cuts)
        dividers = zip(cuts, rules).map { cut, by in
            let row = byKey[cut.key], y = Self.r2(cut.at + shift(top, cut.at + 0.01, nil, 0))
            let taken = used[cut.key] ?? 0, blank = Self.r2(max(0, (row?.space ?? 0) - taken))
            return Divider(key: cut.key, at: cut.at, y: y, space: blank, used: taken, keep: row?.keep ?? [], rule: by.map { Self.r2(y + $0) })
        }
    }

    private func reply(_ c: Node) -> Bool {
        c.fold.up == nil && !c.fold.wide && Self.isReply(Self.title(closedFolds[c.n]))
    }

    /// Save extra height as normal, resizable paper. On closing, also cover a
    /// reply opened before its exact height was known.
    public func roomForToggle(_ n: Int, section: String) -> FoldRow? {
        guard let node = nodes.first(where: { $0.n == n }) else { return nil }
        var outer = node
        while let up = outer.fold.up, let parent = nodes.first(where: { $0.n == up }) { outer = parent }
        guard reply(outer), let d = dividers.first(where: { $0.at >= outer.at }) else { return nil }
        let space = Self.r2(d.used + (node.open ? 0 : node.total))
        guard space > (rows.first { $0.key == d.key }?.space ?? 0) else { return nil }
        return FoldRow(id: FoldRow.id(section: section, key: d.key), key: d.key, open: true, keep: d.keep, at: d.at, space: space)
    }

    private mutating func measure(_ up: Int?, _ list: [Int]) -> [Int] {
        for i in list {
            let fold = nodes[i].fold, n = nodes[i].n, a = sheetFolds[n], starts = own(up, list, fold.y)
            nodes[i].at = Self.r2(up != nil ? starts : closedFolds[n].y + closedFolds[n].h + starts - own(up, list, a.y + a.h))
            nodes[i].own = Self.r2(fold.h - nodes[i].children.reduce(0) { $0 + nodes[$1].fold.h })
            nodes[i].children = measure(i, nodes[i].children)
        }
        return list.sorted { (nodes[$0].at, nodes[$0].n) < (nodes[$1].at, nodes[$1].n) }
    }

    private mutating func total(_ list: [Int]) -> Double {
        var s = 0.0
        for i in list {
            nodes[i].total = Self.r2(nodes[i].lead + nodes[i].own + total(nodes[i].children))
            if nodes[i].open { s += nodes[i].total }
        }
        return s
    }

    private mutating func show(_ list: [Int], _ base: Double) {
        var shift = 0.0
        for i in list where nodes[i].open {
            nodes[i].shown = true
            nodes[i].top = Self.r2(base + nodes[i].at + shift + nodes[i].lead)
            show(nodes[i].children, nodes[i].top)
            shift += nodes[i].total
        }
    }

    /// Whether any line is open.
    public var isOpen: Bool { top.contains { nodes[$0].open } }

    /// The drop-down whose contents a `fold` row's are, and the ones it's inside, outermost first.
    private func around(_ row: String) -> [Node] {
        var out: [Node] = []
        var next = nodes.first { $0.n >= 0 && row.hasSuffix("-\($0.fold.key)") }
        while let c = next {
            out.insert(c, at: 0)
            next = c.fold.up.flatMap { up in nodes.first { $0.n == up } }
        }
        return out
    }

    /// The page with only these open: what's kept under these `fold` rows shows (page history's preview).
    public func showing(_ parents: some Sequence<String>, section: String) -> PageOpening {
        let open = Set(parents.flatMap { around($0).map(\.fold.key) })
        var next = rows.map { r in var r = r; r.open = open.contains(r.key); return r }
        for key in open.sorted() where !next.contains(where: { $0.key == key }) { next.append(FoldRow(id: FoldRow.id(section: section, key: key), key: key, open: true)) }
        return PageOpening(closed: closed, sheet: sheet, rows: next, column: column)
    }

    /// The line to open first for what's kept under a `fold` row to show; nil when it shows, or its line is gone.
    public func nextToOpen(_ row: String) -> Int? { around(row).first { !$0.open }?.n }

    /// The title of the line a `fold` row is for.
    public func title(of row: String) -> String? { around(row).last.map { Self.title(sheetFolds[$0.n]) } }

    /// A y on the sheet, in the space of what holds it: without what the drop-downs above it there hold.
    private func own(_ up: Int?, _ list: [Int], _ y: Double) -> Double {
        y - (up.map { nodes[$0].fold.y } ?? 0) - list.reduce(0) { $0 + (nodes[$1].fold.y < y - 0.01 ? nodes[$1].fold.h : 0) }
    }

    private func shift(_ list: [Int], _ y: Double, _ id: String?, _ cut: Double) -> Double {
        var s = 0.0
        for i in list where nodes[i].open && y > nodes[i].at + cut && !(id.map(nodes[i].keep.contains) ?? false) { s += nodes[i].total }
        return s
    }

    /// Where something stored at `y` under `owner` (a fold row, or the page) shows; nil when it's folded away.
    public func place(_ owner: String, _ y: Double, id: String? = nil, cut: Double = PageOpening.inkCut, x: Double = 0) -> Double? {
        let list = x >= padX ? pad : top
        if let i = byRow[owner] {
            let node = nodes[i]
            guard node.shown else { return nil }
            // A note beside a hint can continue onto added paper. Keep both halves
            // beside the hint when it opens, even though they have different parents.
            if node.n < 0, id != nil || x >= padX {
                return Self.r2(node.at + y + shift(list, node.at, id, 0))
            }
            return Self.r2(node.top + y + shift(node.children, y, id, cut))
        }
        let own = (strays[owner]?.at ?? 0) + y
        return Self.r2(own + shift(list, own, id, cut))
    }

    /// What a shown y belongs to: the fold row it's written on, or "" for the page, and its y there.
    public func locate(_ y: Double, id: String? = nil, x: Double = 0) -> (owner: String, y: Double) {
        var owner = "", base = 0.0, list = x >= padX ? pad : top
        while true {
            var shift = 0.0, kept = false
            var into: Int?
            for i in list where nodes[i].open {
                let c = nodes[i]
                if let id, c.keep.contains(id) { kept = true; continue }
                let from = base + c.at + shift + Self.inkCut
                if y <= from { break }
                if y > from + c.total { shift += c.total; continue }
                // The rest of a note that stays by its line can't be written on another opening half way.
                if c.n < 0 { return (c.row!.id, Self.r2(y - base - c.at - shift)) }
                if kept { return (owner, Self.r2(c.at + Self.inkCut + 0.01)) }
                into = i
                break
            }
            guard let into, let row = nodes[into].row else { return (owner, Self.r2(y - base - shift)) }
            owner = row.id
            base = nodes[into].top
            list = nodes[into].children
        }
    }

    /// The page as shown, in slices of its own layout and of the sheet, in the order to draw them.
    public func slices() -> [Slice] {
        var out: [Slice] = [], bands: [Slice] = []
        func add(_ sheet: Bool, _ from: Double, _ to: Double, _ top: Double) {
            if to - from > 0.005 { out.append(Slice(sheet: sheet, from: Self.r2(from), to: Self.r2(to), top: Self.r2(top))) }
        }
        // A part of what a drop-down holds, on the sheet: around everything its own drop-downs hold there.
        func part(_ node: Node, _ from: Double, _ to: Double, _ top: Double) {
            var y = from
            var offset = node.children.reduce(0.0) { $0 + (nodes[$1].at < from + 0.005 ? nodes[$1].fold.h : 0) }
            for i in node.children {
                let c = nodes[i]
                if c.at < from + 0.005 || c.at > to - 0.005 { continue }
                add(true, node.fold.y + y + offset, node.fold.y + c.at + offset, top + y - from)
                y = c.at
                offset += c.fold.h
            }
            add(true, node.fold.y + y + offset, node.fold.y + to + offset, top + y - from)
        }
        func walk(_ node: Node?, _ list: [Int], _ end: Double, _ base: Double) {
            var y = 0.0, shift = 0.0
            func upTo(_ to: Double) {
                if let node { part(node, y, to, base + y + shift) } else { add(false, y, to, y + shift) }
            }
            for i in list where nodes[i].open {
                let c = nodes[i]
                upTo(c.at)
                if c.n < 0 { y = c.at; shift += c.total; continue }
                if node == nil {
                    let a = sheetFolds[c.n], home = closedFolds[c.n]
                    bands.append(Slice(sheet: true, from: Self.r2(a.y), to: Self.r2(a.y + a.h), top: Self.r2(home.y + self.shift(top, home.y + 0.01, nil, 0))))
                }
                walk(c, c.children, c.own, c.top)
                y = c.at
                shift += c.total
            }
            upTo(end)
        }
        walk(nil, top, closed.snapshotHeight, 0)
        return out + bands
    }

    /// The drop-down whose contents hold a sheet y, innermost, or nil for the page's own.
    private func holder(_ y: Double) -> Node? {
        var at: Node?
        var list = top
        while let next = list.first(where: { nodes[$0].n >= 0 && y > nodes[$0].fold.y && y < nodes[$0].fold.y + nodes[$0].fold.h }) {
            at = nodes[next]
            list = nodes[next].children
        }
        return at
    }

    /// A sheet y inside a shown drop-down, as shown; `into` puts one at a line on the side of what's after or before it.
    private func fromSheet(_ node: Node, _ y: Double, _ into: Double) -> Double {
        let own = own(index(node), node.children, y + into)
        return Self.r2(node.top + own - into + shift(node.children, own, nil, 0))
    }

    private func index(_ node: Node) -> Int? { nodes.firstIndex { $0.n == node.n } }

    /// The page's geometry with these lines open: every tap region and line of text where it shows.
    /// Each fold action carries its place among the page's (`n`).
    public func geometry() -> ArtifactGeometry {
        func page(_ y: Double, _ h: Double) -> (Double, Double) {
            let from = y + shift(top, y + 0.01, nil, 0)
            return (Self.r2(from), Self.r2(y + h + shift(top, y + h - 0.01, nil, 0) - from))
        }
        func held(_ y: Double, _ h: Double) -> (Double, Double)? {
            guard h > 0, let node = holder(y + h / 2), node.shown else { return nil }
            let from = fromSheet(node, y, 0.01)
            return (Self.r2(from), Self.r2(fromSheet(node, y + h, -0.01) - from))
        }
        func numbered(_ actions: [ArtifactGeometry.Action]) -> [ArtifactGeometry.Action] {
            var n: Int64 = 0
            return actions.map { a in
                guard a.kind == "fold" else { return a }
                var a = a, data = a.data.object ?? [:]
                data["n"] = .int(n)
                a.data = .object(data)
                n += 1
                return a
            }
        }
        var out = closed
        out.contentHeight = Self.r2(closed.contentHeight + grown)
        out.snapshotHeight = (closed.snapshotHeight + grown).rounded(.up)
        out.blocks = closed.blocks.map { b in let (y, h) = page(b.y, b.h); return .init(i: b.i, y: y, h: h) }
        out.actions = numbered(closed.actions).filter { $0.h > 0 }.map { a in var a = a; (a.y, a.h) = page(a.y, a.h); return a }
            + numbered(sheet.actions).compactMap { a in held(a.y, a.h).map { var a = a; (a.y, a.h) = $0; return a } }
        out.text = closed.text.map { t in var t = t; (t.y, t.h) = page(t.y, t.h); return t }
            + sheet.text.compactMap { t in held(t.y, t.h).map { var t = t; (t.y, t.h) = $0; return t } }
        return out
    }

    /// Where a line's words end and the middle of its last line, from the text measured on it.
    private static func words(_ a: ArtifactGeometry.Action, _ text: [ArtifactGeometry.TextRun]) -> (end: Double, mid: Double) {
        var end = a.x, bottom = -1.0, mid = a.y + a.h / 2
        for t in text {
            let m = t.y + t.h / 2
            if m < a.y || m > a.y + a.h || t.x < a.x - 1 || t.x > a.x + a.w { continue }
            if m > bottom + 2 { bottom = m; mid = m; end = t.x + t.w } else { end = max(end, t.x + t.w) }
        }
        return (r2(end), r2(mid))
    }

    /// Every line there is to tap, as shown.
    public func lines() -> [Line] {
        var out: [Line] = []
        func add(_ i: Int, _ up: Node?) {
            let node = nodes[i], f = node.fold
            let a = up != nil ? sheetFolds[node.n] : closedFolds[node.n]
            let w = Self.words(a, up != nil ? sheet.text : closed.text)
            let y = up.map { fromSheet($0, a.y, 0.01) } ?? Self.r2(a.y + shift(top, a.y + 0.01, nil, 0))
            out.append(Line(n: node.n, key: f.key, title: Self.title(sheetFolds[node.n]), open: node.open, x: a.x, y: Self.r2(y), w: a.w, h: a.h,
                            end: w.end, mid: Self.r2(y + w.mid - a.y), mark: f.mark, color: f.color, gold: f.gold, wide: f.wide, bare: up != nil || node.open, row: a.data["row"]?.bool == true,
                            top: node.open ? node.top : 0, height: node.open ? Self.r2(node.total - node.lead) : 0, pages: node.open ? f.pages : []))
            if node.open { for c in node.children { add(c, node) } }
        }
        for i in top where nodes[i].n >= 0 { add(i, nil) }
        return out
    }

    /// The lines of a page whose sheet isn't here yet: all closed, with their markers in the drawing.
    public static func closedLines(_ closed: ArtifactGeometry) -> [Line] {
        let folds = closed.actions.filter { $0.kind == "fold" }
        let keys = keys(folds.map(title))
        return folds.enumerated().compactMap { n, a in
            guard a.w > 0, a.h > 0 else { return nil }
            let w = words(a, closed.text)
            return Line(n: n, key: keys[n], title: title(a), open: false, x: a.x, y: a.y, w: a.w, h: a.h, end: w.end, mid: w.mid, mark: 0, color: blue,
                        gold: false, wide: false, bare: false, row: a.data["row"]?.bool == true, top: 0, height: 0, pages: [])
        }
    }

    /// Whether anything written is folded away under a line: itself, or a drop-down inside it.
    public func hides(_ n: Int, written: Set<String>) -> Bool {
        func has(_ i: Int) -> Bool {
            let c = nodes[i]
            return (!c.shown && c.row.map { written.contains($0.id) } ?? false) || c.children.contains(where: has)
        }
        guard let i = nodes.firstIndex(where: { $0.n == n }) else { return false }
        return !nodes[i].open && has(i)
    }

    /// The `fold` row to open or close drop-down `n` of `section`, given the page's ink as it shows now.
    public func toggled(_ n: Int, section: String, ink: [InkBox], column: Double) -> FoldRow? {
        guard let i = nodes.firstIndex(where: { $0.n == n }) else { return nil }
        let node = nodes[i]
        let up = node.fold.up.flatMap { u in nodes.firstIndex { $0.n == u } }
        var at = node.at, p = up
        while let q = p {
            at += nodes[q].at
            p = nodes[q].fold.up.flatMap { u in nodes.firstIndex { $0.n == u } }
        }
        var row = FoldRow(id: FoldRow.id(section: section, key: node.fold.key), key: node.fold.key, open: !node.open, at: Self.r2(at))
        if node.open { return row }
        let beside = up.map { nodes[$0].children } ?? top
        let before = beside.prefix { $0 != i }.reduce(0.0) { $0 + (nodes[$1].open ? nodes[$1].total : 0) }
        let cut = Self.r2((up.map { nodes[$0].top } ?? 0) + node.at + before + Self.inkCut)
        let next = up == nil ? dividers.first { $0.y > cut } : nil
        let end = next?.y
        let nearby = end.map { limit in ink.filter { $0.start <= limit + Self.inkCut } } ?? ink
        let (keep, bottom) = Self.keptBeside(nearby, cut: cut, column: column)
        row.keep = keep
        if let next, next.space > 0, !node.fold.wide {
            row.keep = Set(keep).union(nearby.filter { $0.x0 >= column - 10 && $0.start > cut }.map(\.id)).sorted()
        }
        if node.fold.wide, bottom > cut { row.lead = Self.r2(bottom - cut + 16) }
        return row
    }

    /// The writing under a cut that belongs with what's above it: a note on the pad (right of `column`) that
    /// runs past the cut stays in one piece, and so does a mark on the printed words that the cut goes through.
    public static func keptBeside(_ ink: [InkBox], cut: Double, column: Double) -> (keep: [String], bottom: Double) {
        // Lines of a note closer than this are one note; and no more of it than this stays by the line.
        let noteGap = 24.0, noteRoom = 900.0, markRoom = 40.0
        var keep: [String] = []
        var lowest = cut
        for pad in [true, false] {
            let all = ink.filter { ($0.x0 >= column - 10) == pad }
            let gap = pad ? noteGap : 0, room = pad ? noteRoom : markRoom
            // Only what runs up to the cut from above starts it off.
            var reach = all.filter { $0.start <= cut }.map(\.y1).max() ?? -.infinity
            if reach + gap < cut { continue }
            let under = all.enumerated().filter { $0.element.start > cut }.sorted { ($0.element.y0, $0.offset) < ($1.element.y0, $1.offset) }.map(\.element)
            for b in under {
                if b.y0 > reach + gap || b.y0 > cut + room { break }
                keep.append(b.id)
                reach = max(reach, b.y1)
            }
            if pad { lowest = max(lowest, reach) }
        }
        return (keep, r2(lowest))
    }
}

private extension Character {
    /// What JavaScript's `\s` matches.
    var isJSSpace: Bool { unicodeScalars.allSatisfy { $0.properties.isWhitespace && $0 != "\u{85}" || $0 == "\u{FEFF}" } }
}
