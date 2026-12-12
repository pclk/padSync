import GRDB
import PadData
import PadModel
import PencilKit
import SwiftUI

/// A notebook card's real first page (owner's answer H-077): its paper with the ink written on it,
/// rendered once per edit and cached, so the library looks like your notebooks rather than blank
/// paper swatches.
struct InkThumbnail: View {
    let notebook: LibraryNotebook
    /// Changes whenever the notebook does, so a fresh edit redraws its card.
    let stamp: Int64
    let database: AppDatabase
    @State private var image: UIImage?

    var body: some View {
        ZStack {
            PaperSwatch(paper: notebook.paper)
            if let image {
                Image(uiImage: image).resizable().scaledToFill()
            }
        }
        .task(id: "\(notebook.id):\(stamp)") { image = await Self.render(notebook.id, stamp: stamp, database: database) }
    }

    @MainActor private static let cache = NSCache<NSString, UIImage>()

    /// The top of the first page (a 3:4 crop, the card's shape), at a size that stays sharp on the iPad.
    @MainActor static func render(_ id: String, stamp: Int64, database: AppDatabase) async -> UIImage? {
        let key = "\(id):\(stamp)" as NSString
        if let hit = cache.object(forKey: key) { return hit }
        let width = SectionView.pageWidth
        let rect = CGRect(x: 0, y: 0, width: width, height: width * 4 / 3)
        // Decode strokes and rasterize PKDrawing off @MainActor so opening/scrolling the Library never hitches.
        let out: UIImage? = await Task.detached(priority: .utility) {
            let rows: [Entity]? = try? await database.writer.read { db in
                guard let first = try AppDatabase.liveSections(db, notebookId: id).first else { return [] }
                return try Entity.fetchAll(db, sql: "SELECT * FROM entity WHERE parentId = ? AND kind = 'stroke' AND deleted = 0", arguments: [first.id])
            }
            guard let rows, !rows.isEmpty else { return nil }
            let strokes = rows.compactMap { row -> PKStroke? in
                guard let s = StrokeCodec.stroke(id: row.id, data: row.data), s.renderBounds.intersects(rect) else { return nil }
                return s
            }
            guard !strokes.isEmpty else { return nil }
            let drawing = PKDrawing(strokes: strokes)
            let traits = UITraitCollection(userInterfaceStyle: .light)
            var rendered: UIImage?
            traits.performAsCurrent { rendered = drawing.image(from: rect, scale: 0.25) }
            return rendered
        }.value
        if let out { cache.setObject(out, forKey: key) }
        return out
    }
}
