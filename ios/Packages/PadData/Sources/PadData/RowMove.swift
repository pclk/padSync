import Foundation
import GRDB
import PadModel

/// A page written on while its drop-downs' lines were small keeps them (`compactRows` in its section's data),
/// so its ink stays by its words. This moves the ink to the page laid out with full-height rows: each line of
/// handwriting goes as one piece, as far as the words beside it went, so a word or a formula never comes apart
/// and notes keep their order. The iPad does it once a page, when the Pencil is up (NotebookViewController).
public enum RowMove {
    /// A page's own layout and its fold sheet.
    public struct Layout: Sendable {
        public var closed: ArtifactGeometry, sheet: ArtifactGeometry
        public init(closed: ArtifactGeometry, sheet: ArtifactGeometry) { self.closed = closed; self.sheet = sheet }
    }

    public struct Moved: Sendable {
        /// The rows that change, the section with them.
        public var rows: [Entity]
        /// How far down what shows at a y goes.
        public var shift: @Sendable (Double) -> Double
    }

    /// How far things at a y go, from where each line was to where its row is: a line's own height stretches.
    static func shifts(from old: [(y: Double, h: Double)], to new: [(y: Double, h: Double)], end: Double) -> @Sendable (Double) -> Double {
        { y in
            for (a, b) in zip(old, new) {
                if y <= a.y { return b.y - a.y }
                if y < a.y + a.h { return b.y + (y - a.y) / a.h * b.h - y }
            }
            return end
        }
    }

    /// Everything written on `section` (`rows`: its ink, boxes, pictures and `fold` rows, as kept), where it
    /// belongs on the page laid out as `new`. Open drop-downs are closed. Nil when the layouts aren't of the
    /// same page, or something wouldn't show exactly where it was sent: the page then stays as it is.
    public static func moved(section: Entity, rows: [Entity], from old: Layout, to new: Layout) -> Moved? {
        let lines = { (l: Layout) in l.closed.actions.filter { $0.kind == "fold" } }
        let was = lines(old), now = lines(new)
        guard was.count == now.count, zip(was, now).allSatisfy({ $0.data["text"]?.string == $1.data["text"]?.string && ($0.h > 0) == ($1.h > 0) }) else { return nil }
        let place = { (a: [ArtifactGeometry.Action]) in a.filter { $0.h > 0 }.map { (y: $0.y, h: $0.h) } }
        let printed = shifts(from: place(was), to: place(now), end: new.closed.contentHeight - old.closed.contentHeight)

        // Which lines are open, and the writing space added between blocks, whose place moves with the words.
        var folds: [FoldRow] = [], opened: [FoldRow] = []
        for var f in rows.compactMap(FoldRow.init) {
            if f.space == nil { f.open = false; f.keep = []; f.lead = 0 }
            folds.append(f)
            f.at = PageOpening.r2(f.at + printed(f.at))
            opened.append(f)
        }
        let before = PageOpening(closed: old.closed, sheet: old.sheet, rows: folds), after = PageOpening(closed: new.closed, sheet: new.sheet, rows: opened)
        let spaces = { (o: PageOpening) in o.dividers.filter { $0.space > 0 }.map(\.key).sorted() }
        guard spaces(before) == spaces(after) else { return nil }
        let shown = { (o: PageOpening) in o.lines().sorted { $0.y < $1.y } }
        let from = shown(before), to = shown(after)
        guard from.map(\.n) == to.map(\.n) else { return nil }
        let shift = shifts(from: from.map { ($0.y, $0.h) }, to: to.map { ($0.y, $0.h) },
                           end: new.closed.contentHeight + after.grown - old.closed.contentHeight - before.grown)

        let written = rows.filter { $0.kind != .fold }
        let visible = written.compactMap { before.shown($0, section: section.id) }
        let byId = Dictionary(uniqueKeysWithValues: written.map { ($0.id, $0) })
        var out: [Entity] = []
        for (row, dy) in moves(visible, column: FoldSheet.column(of: section.data), shift: shift) {
            let target = PageOpening.moved(row, by: dy), kept = after.stored(target, section: section.id)
            guard let back = after.shown(kept, section: section.id), let a = PageOpening.boxes([back]).first, let b = PageOpening.boxes([target]).first,
                  abs(a.start - b.start) < 0.05 else { return nil }
            if kept != byId[row.id] { out.append(kept) }
        }
        for row in rows where row.kind == .fold {
            guard let f = opened.first(where: { $0.id == row.id }), f.data != row.data else { continue }
            var row = row
            row.data = f.data
            out.append(row)
        }
        out.append(grown(section))
        return Moved(rows: out, shift: shift)
    }

    /// The section with full-height rows. `false`, not nothing: it's been through this.
    public static func grown(_ section: Entity) -> Entity { with(section, compact: false) }

    /// Whether a page still has its small lines.
    public static func waits(_ section: Entity) -> Bool { section.data["compactRows"]?.bool == true }

    /// What `moved` is given: everything live on a page, wherever it shows.
    public static func rows(_ db: Database, section: String) throws -> [Entity] {
        try Entity.fetchAll(db, sql: """
            SELECT * FROM entity INDEXED BY entity_parent
            WHERE \(FoldRow.onPage) AND deleted = 0 AND kind IN ('stroke', 'textbox', 'image', 'fold')
            """, arguments: StatementArguments(FoldRow.onPage(section)))
    }

    /// The page changed after it was read: it's to be read and moved again.
    public struct Changed: Error {}

    /// Stores a move, all of it or nothing, if the page is still as it was read. The section as it's kept now.
    public static func save(_ moved: Moved, of section: Entity, read rows: [Entity], in db: AppDatabase) throws -> Entity {
        let stamps = { @Sendable (all: [Entity]) in Set(all.map { "\($0.id) \($0.hlc)" }) }, was = stamps(rows + [section])
        let saved = try db.save(moved.rows) { d in
            let now = try Entity.fetchOne(d, key: section.id)
            guard try stamps(Self.rows(d, section: section.id) + (now.map { [$0] } ?? [])) == was else { throw Changed() }
            if let left = try waiting(d) { try AppDatabase.setMeta(d, waiting, .array(left.subtracting([section.id]).map(JSONValue.string))) }
        }
        guard let kept = saved.first(where: { $0.id == section.id }) else { throw Changed() }
        return kept
    }

    private static func with(_ section: Entity, compact: Bool) -> Entity {
        var section = section
        var data = section.data.object ?? [:]
        data["compactRows"] = .bool(compact)
        section.data = .object(data)
        return section
    }

    /// Lines of handwriting, each with how far it goes: what's side by side, or touches, goes together.
    static func moves(_ rows: [Entity], column: Double, shift: (Double) -> Double) -> [(row: Entity, dy: Double)] {
        struct Line { var box: PageOpening.InkBox; var pad: Bool; var rows: [Entity] }
        var lines: [Line] = []
        for row in rows {
            guard let box = PageOpening.boxes([row]).first else { continue }
            var line = Line(box: box, pad: box.x0 >= column - 10, rows: [row])
            // Taking one in can bring it up against another.
            while let i = lines.firstIndex(where: { l in
                let near = l.box.x0 - 6 < line.box.x1 && line.box.x0 - 6 < l.box.x1 && l.box.y0 - 2 < line.box.y1 && line.box.y0 - 2 < l.box.y1
                return near || (l.pad == line.pad && l.box.y0 < line.box.y1 && line.box.y0 < l.box.y1)
            }) {
                let l = lines.remove(at: i)
                line.box.x0 = min(l.box.x0, line.box.x0); line.box.x1 = max(l.box.x1, line.box.x1)
                line.box.y0 = min(l.box.y0, line.box.y0); line.box.y1 = max(l.box.y1, line.box.y1)
                line.pad = l.pad || line.pad
                line.rows = l.rows + line.rows
            }
            lines.append(line)
        }
        return lines.flatMap { l in
            let dy = PageOpening.r2(shift(l.box.y0))
            return l.rows.map { ($0, dy) }
        }
    }

    // MARK: Which pages

    /// Before this, every line was small. Later, only on an iPad that hasn't had rows yet (markWritten).
    static let since = 1_798_588_800_000.0 // 30 December 2026, 00:00 UTC
    /// The pages still to move (meta). There once a store has been through markWritten.
    private static let waiting = "rowMove"

    private static func waiting(_ db: Database) throws -> Set<String>? {
        try AppDatabase.meta(db, waiting)?.array.map { Set($0.compactMap(\.string)) }
    }

    /// Marks the pages with drop-downs that had been written on when rows came, so they keep their layout until
    /// their ink is moved. Once a store, before it shows a page; it returns how many. On the iPad only: it has
    /// the ink, and what it wrote itself until now was beside small lines, whatever the day.
    @discardableResult
    public static func markWritten(_ db: AppDatabase) throws -> Int {
        guard try db.writer.read({ try waiting($0) }) == nil else { return 0 }
        return try db.writer.write { d in
            let ids = try String.fetchAll(d, sql: """
                SELECT id FROM entity WHERE kind = 'section' AND id IN (
                    SELECT DISTINCT CASE WHEN f.id IS NULL THEN e.parentId ELSE f.parentId END
                    FROM entity e LEFT JOIN entity f ON f.id = e.parentId AND f.kind = 'fold'
                    WHERE e.kind IN ('stroke', 'textbox', 'image') AND e.deleted = 0 AND (e.hlc < ? OR substr(e.hlc, 20) = ?))
                """, arguments: [String(format: "%013.0f", since), db.device])
            var marked: [String] = []
            for id in ids {
                guard let page = try Entity.fetchOne(d, key: id), page.data["compactRows"] == nil, LayoutRevision.hasDropDowns(page.data) else { continue }
                try mark(d, page, device: db.device)
                marked.append(id)
            }
            try AppDatabase.setMeta(d, waiting, .array(marked.map(JSONValue.string)))
            return marked.count
        }
    }

    /// A page still to move, edited elsewhere before its mark got there: the edit stands, and the mark goes on
    /// it before the page shows. What the store keeps of `arrived`. Inside the write that stored them.
    static func remark(_ db: Database, _ arrived: [Entity], device: String) throws -> [Entity] {
        guard arrived.contains(where: { $0.kind == .section }), let left = try waiting(db), !left.isEmpty else { return arrived }
        return try arrived.map { page in
            guard page.kind == .section, !page.deleted, left.contains(page.id), page.data["compactRows"] == nil, LayoutRevision.hasDropDowns(page.data) else { return page }
            return try mark(db, page, device: device)
        }
    }

    /// Stamped just after the page it's put on, not now: an edit made elsewhere that hasn't arrived is newer.
    @discardableResult
    private static func mark(_ db: Database, _ page: Entity, device: String) throws -> Entity {
        guard let (wall, counter) = HLC.decode(page.hlc) else { return page }
        var page = with(page, compact: true)
        page.hlc = counter < 9999 ? HLC.encode(wall: wall, counter: counter + 1, device: device) : HLC.encode(wall: wall + 1, counter: 0, device: device)
        page.dirty = true
        try page.update(db)
        return page
    }
}
