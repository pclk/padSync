import GRDB
import PencilKit
import UIKit
import Vision

/// Reads handwriting on the iPad with Vision, no server involved. Used to search ink from the
/// library and to send the words along with the picture when you Ask AI. Maths and diagrams read
/// poorly, so the picture stays the source of truth.
enum HandwritingReader {
    /// Lines of text in the ink, top to bottom, left to right.
    nonisolated static func read(_ drawing: PKDrawing) async -> [String] {
        guard let image = image(of: drawing) else { return [] }
        var request = RecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = true
        guard let found = try? await request.perform(on: image) else { return [] }
        return found
            .sorted { a, b in
                let ra = a.boundingBox.cgRect, rb = b.boundingBox.cgRect
                // Vision's origin is bottom left: higher y is higher on the page.
                return abs(ra.midY - rb.midY) > min(ra.height, rb.height) / 2 ? ra.midY > rb.midY : ra.minX < rb.minX
            }
            .compactMap { $0.topCandidates(1).first?.string.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
    }

    /// The most an OCR image is scaled up from page points: Vision reads handwriting reliably here.
    static let maxOCRScale: CGFloat = 1.5
    /// The most pixels an OCR image holds (3 MB as 8-bit grey), however long the section.
    static let maxOCRPixels: CGFloat = 3_000_000

    /// The scale an area of ink is read at: `maxScale`, or less so it fits `maxPixels`.
    static func ocrScale(for bounds: CGRect, maxScale: CGFloat = maxOCRScale, maxPixels: CGFloat = maxOCRPixels) -> CGFloat {
        let area = bounds.width * bounds.height
        guard area > 0 else { return maxScale }
        return min(maxScale, sqrt(maxPixels / area))
    }

    /// Dark ink on white as an 8-bit grey image, in light mode so dark-mode ink colours don't
    /// invert, within `maxOCRPixels`. Runs off the main actor: PencilKit renders a drawing on any
    /// thread, and the trait collection is per thread. The colour rendering is let go before the
    /// grey one is returned, so only one page-sized colour bitmap ever exists.
    nonisolated static func image(of drawing: PKDrawing) -> CGImage? {
        let bounds = drawing.bounds.insetBy(dx: -12, dy: -12)
        guard !drawing.strokes.isEmpty, bounds.width > 0, bounds.height > 0 else { return nil }
        let scale = ocrScale(for: bounds)
        let width = Int((bounds.width * scale).rounded(.down)), height = Int((bounds.height * scale).rounded(.down))
        guard width > 0, height > 0 else { return nil }
        return autoreleasepool { () -> CGImage? in
            var ink: CGImage?
            UITraitCollection(userInterfaceStyle: .light).performAsCurrent {
                ink = drawing.picture(from: bounds, scale: scale).cgImage
            }
            guard let ink, let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                                                   space: CGColorSpaceCreateDeviceGray(),
                                                   bitmapInfo: CGImageAlphaInfo.none.rawValue) else { return nil }
            context.setFillColor(gray: 1, alpha: 1)
            context.fill(CGRect(x: 0, y: 0, width: width, height: height))
            context.draw(ink, in: CGRect(x: 0, y: 0, width: width, height: height))
            return context.makeImage()
        }
    }

    /// Without the parent index SQLite can walk every stroke in the library for the
    /// two parent ranges (the page itself and its drop-downs). Same for PageVersions.
    static func rows(_ db: Database, sectionId: String) throws -> [Entity] {
        try Entity.fetchAll(db, sql: """
            SELECT * FROM entity INDEXED BY entity_parent
            WHERE \(FoldRow.onPage) AND kind = 'stroke' AND deleted = 0
            """, arguments: StatementArguments(FoldRow.onPage(sectionId)))
    }

    /// A section's live ink, rebuilt from the store: the page's, then what's written on each of its
    /// drop-downs, open or not, one under the other.
    static func drawing(_ db: Database, sectionId: String) throws -> PKDrawing {
        let rows = try rows(db, sectionId: sectionId)
        let on = Dictionary(grouping: rows, by: \.parentId)
        var out = PKDrawing()
        for parent in on.keys.sorted(by: { ($0 == sectionId ? 0 : 1, $0) < ($1 == sectionId ? 0 : 1, $1) }) {
            let ink = PKDrawing(strokes: on[parent]!.compactMap { StrokeCodec.stroke(id: $0.id, data: $0.data) })
            out.append(parent == sectionId ? ink : ink.transformed(using: .init(translationX: 0, y: out.strokes.isEmpty ? 0 : out.bounds.maxY + 80 - ink.bounds.minY)))
        }
        return out
    }

    /// The note that goes with a picture in an Ask AI bundle.
    static func file(_ lines: [String], about what: String) -> JSONValue? {
        guard !lines.isEmpty else { return nil }
        let text = "# Handwriting read on the iPad\n\nOn-device text recognition of \(what). It can misread, especially maths and diagrams; the picture is what was written.\n\n" + lines.joined(separator: "\n") + "\n"
        return .object(["path": .string("handwriting.md"), "mime": .string("text/markdown"), "text": .string(text)])
    }
}

/// Keeps the words in every section's ink, for search. Local to the iPad: a section is read again
/// when its newest stroke stamp changes (writing, erasing or a sync), one section at a time, in
/// the background.
@MainActor
final class HandwritingIndex {
    private let database: AppDatabase
    private var running = false
    private var again = false

    init(database: AppDatabase) {
        self.database = database
    }

    /// Reads whatever changed since the last pass. Safe to call often.
    func update() {
        guard !running else { again = true; return }
        running = true
        let database = database
        Task(priority: .utility) { [weak self] in
            await Self.pass(database)
            self?.finished()
        }
    }

    private func finished() {
        running = false
        if again { again = false; update() }
    }

    /// One pass, off the main actor at utility priority: words of deleted pages are dropped, then
    /// each changed section is drawn, read and stored, yielding between sections.
    nonisolated static func pass(_ database: AppDatabase) async {
        try? await database.writer.write { try pruneDeleted($0) }
        guard let stale = try? await database.writer.read({ try Self.stale($0) }) else { return }
        for (sectionId, notebookId, stamp) in stale {
            await Task.yield()
            guard let drawing = try? await database.writer.read({ try HandwritingReader.drawing($0, sectionId: sectionId) }) else { continue }
            let text = await HandwritingReader.read(drawing).joined(separator: "\n")
            try? await database.writer.write { db in
                try db.execute(sql: "INSERT OR REPLACE INTO inkText (sectionId, notebookId, text, stamp) VALUES (?, ?, ?, ?)",
                               arguments: [sectionId, notebookId, text, stamp])
            }
        }
    }

    /// Forgets the words of sections that were deleted or are gone. A restored section has no
    /// stamp then, so `stale` reads it again.
    nonisolated static func pruneDeleted(_ db: Database) throws {
        try db.execute(sql: """
            DELETE FROM inkText WHERE NOT EXISTS (
                SELECT 1 FROM entity s WHERE s.id = inkText.sectionId AND s.kind = 'section' AND s.deleted = 0
            )
            """)
    }

    /// Live sections whose ink changed since they were read: (section, notebook, newest stroke stamp).
    /// Erased strokes count (erasing restamps the row), and the newest stamp is one seek in the
    /// covering index `entity_parent_kind_hlc` per section.
    nonisolated static func stale(_ db: Database) throws -> [(String, String, String)] {
        try Row.fetchAll(db, sql: """
            SELECT * FROM (
                SELECT s.id, s.notebookId, t.stamp AS done,
                       max(coalesce((SELECT max(e.hlc) FROM entity e WHERE e.parentId = s.id AND e.kind = 'stroke'), ''),
                           coalesce((SELECT max(e.hlc) FROM entity e INDEXED BY entity_parent_kind_hlc WHERE e.parentId > 'fold-' || s.id || '-' AND e.parentId < 'fold-' || s.id || '.' AND e.kind = 'stroke'), '')) AS newest
                FROM entity s LEFT JOIN inkText t ON t.sectionId = s.id
                WHERE s.kind = 'section' AND s.deleted = 0
            ) WHERE done IS NULL OR done != newest
            """).map { ($0["id"], $0["notebookId"], $0["newest"]) }
    }

    /// Notebooks whose ink contains `query` (any case), with the line it was found on. Only pages
    /// the notebook shows count: live sections of live notebooks, outside the orphan tray.
    nonisolated static func search(_ db: Database, query: String) throws -> [(notebookId: String, sectionId: String, line: String)] {
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !term.isEmpty else { return [] }
        let rows = try Row.fetchAll(db, sql: """
            SELECT t.notebookId, t.sectionId, t.text FROM inkText t
            JOIN entity n ON n.id = t.notebookId AND n.kind = 'notebook' AND n.deleted = 0
            JOIN entity s ON s.id = t.sectionId AND s.kind = 'section' AND s.deleted = 0
            WHERE instr(lower(t.text), lower(?)) > 0
            """, arguments: [term])
        var seen = Set<String>()
        return try rows.compactMap { row in
            let notebookId: String = row["notebookId"]
            guard !seen.contains(notebookId) else { return nil }
            guard try Entity.filter(key: row["sectionId"] as String).fetchOne(db)?.isOrphaned != true else { return nil }
            seen.insert(notebookId)
            let text: String = row["text"]
            let line = text.split(separator: "\n").first { $0.localizedCaseInsensitiveContains(term) }.map(String.init) ?? ""
            return (notebookId, row["sectionId"], line)
        }
    }

    /// The stored words of these sections, in the order given (sections never read are skipped).
    nonisolated static func text(_ db: Database, sectionIds: [String]) throws -> [String: String] {
        guard !sectionIds.isEmpty else { return [:] }
        let marks = sectionIds.map { _ in "?" }.joined(separator: ",")
        let rows = try Row.fetchAll(db, sql: "SELECT sectionId, text FROM inkText WHERE sectionId IN (\(marks))",
                                    arguments: StatementArguments(sectionIds))
        return Dictionary(uniqueKeysWithValues: rows.map { ($0["sectionId"] as String, $0["text"] as String) })
    }
}
