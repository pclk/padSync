import Foundation
import GRDB
import PadModel

/// One page's slide put at another size with everything written on it (PadModel.SlideLayout), stored in one
/// go: a page is always wholly at one size. Applying one gives the step that takes it back.
public struct SlideStep: Sendable {
    public var id: String
    /// Whether the slide goes on the left half of the page.
    public var half: Bool
    /// What of the section's data is set as it is here (a missing field is taken out), over the layout's own.
    private var fields: [String: JSONValue?]
    /// Where things went, for the way back. Anything not in it, written since, goes by the layout's rules.
    private var moves: [String: SlideLayout.Move] = [:]

    /// `paper`: the section's data on the paper chosen with the size, of which the paper's fields count.
    public init(_ section: Entity, half: Bool, paper: JSONValue) {
        id = section.id
        self.half = half
        fields = Self.pick(Self.paperKeys, from: paper)
    }

    private static let paperKeys = ["template", "paperColor", "lineWeight"]

    private static func pick(_ keys: [String], from data: JSONValue) -> [String: JSONValue?] {
        Dictionary(uniqueKeysWithValues: keys.map { ($0, data[$0]) })
    }

    private struct Changed: Error {}

    /// Stores the page at its new size. Nil when it's that size already, or gone.
    public func apply(in db: AppDatabase) throws -> (section: Entity, back: SlideStep)? {
        for _ in 0..<5 {
            let (section, rows) = try db.writer.read { d in (try Entity.fetchOne(d, key: id), try RowMove.rows(d, section: id)) }
            guard let section, !section.deleted, let change = SlideLayout.change(section.data, rows: rows, half: half), case .object(var data) = change.data else { return nil }
            for (key, value) in fields { data[key] = value }
            let moves = change.moves.merging(moves) { _, exact in exact }
            var page = section
            page.data = .object(data)
            let still = SlideLayout.Move(k: 1, dx: 0, dy: 0)
            let moved = rows.compactMap { r in moves[r.id].flatMap { $0 == still ? nil : SlideLayout.moved(r, by: $0) } }
            let stamps = { @Sendable (all: [Entity]) in Set(all.map { "\($0.id) \($0.hlc)" }) }, was = stamps(rows + [section])
            do {
                let saved = try db.save([page] + moved) { d in
                    guard let now = try Entity.fetchOne(d, key: id), try stamps(RowMove.rows(d, section: id) + [now]) == was else { throw Changed() }
                }
                var back = self
                back.half.toggle()
                back.fields = Self.pick(Self.paperKeys + ["pdf", "minHeight"], from: section.data)
                back.moves = moves.filter { change.moves[$0.key] != nil }.mapValues(\.inverse)
                return (saved[0], back)
            } catch is Changed { continue } // written on or synced meanwhile: read it again
        }
        throw Changed()
    }
}
