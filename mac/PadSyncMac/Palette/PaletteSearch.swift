import Foundation
import GRDB
import PadData
import PadModel
import Vision

/// The words on every page, for ⌘K: titles, printed and typed text, and handwriting read on this Mac.
/// A cache beside the store (`~/Library/Caches/padSync/search.sqlite`), made again from the store
/// whenever it's missing. Nothing in it is synced or sent anywhere.
actor PaletteSearch {
    struct Page: Sendable, Equatable {
        let sectionId: String
        let notebookId: String
        let title: String
        /// The line the words were found on, when they weren't in the title.
        let line: String?
        let handwritten: Bool
    }

    private let database: AppDatabase
    private let file: URL?
    private var opened: DatabaseQueue?
    private var updating: Task<Void, Never>?
    private var reading: Task<Void, Never>?

    /// Pages longer than this are found by their first part.
    static let longest = 60_000
    private static let version = 1

    init(database: AppDatabase, file: URL? = nil) {
        self.database = database
        self.file = file
    }

    /// None under test: the index is then in memory.
    @MainActor static let defaultFile: URL? = {
        guard !AppDelegate.underTest, Server.testBase == nil,
              let caches = try? FileManager.default.url(for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: true) else { return nil }
        let folder = caches.appendingPathComponent("padSync", isDirectory: true)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        return folder.appendingPathComponent("search.sqlite")
    }()

    private func index() throws -> DatabaseQueue {
        if let opened { return opened }
        func open() throws -> DatabaseQueue {
            let queue = try file.map { try DatabaseQueue(path: $0.path) } ?? DatabaseQueue()
            try queue.write { db in
                guard try Int.fetchOne(db, sql: "PRAGMA user_version") != Self.version else { return }
                try db.execute(sql: """
                    DROP TABLE IF EXISTS page;
                    DROP TABLE IF EXISTS words;
                    CREATE TABLE page (row INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, notebook TEXT NOT NULL, stamp TEXT NOT NULL, ink TEXT NOT NULL DEFAULT '');
                    CREATE VIRTUAL TABLE words USING fts5(title, body, ink, tokenize = 'trigram');
                    PRAGMA user_version = \(Self.version);
                    """)
            }
            return queue
        }
        do {
            let queue = try open()
            opened = queue
            return queue
        } catch {
            // A cache that can't be read is made again.
            guard let file else { throw error }
            for suffix in ["", "-wal", "-shm", "-journal"] { try? FileManager.default.removeItem(atPath: file.path + suffix) }
            let queue = try open()
            opened = queue
            return queue
        }
    }

    /// Brings the index up to date in the background, then reads new handwriting.
    nonisolated func prepare() {
        Task(priority: .utility) { await self.keepUp() }
    }

    private func keepUp() async {
        if updating == nil {
            updating = Task(priority: .utility) { try? await self.update() }
        }
        await updating?.value
        updating = nil
        guard reading == nil else { return }
        reading = Task(priority: .utility) { await self.readHandwriting() }
        await reading?.value
        reading = nil
    }

    // MARK: Text

    /// Reads the pages that changed since last time; forgets the ones that are gone.
    func update() async throws {
        let index = try index()
        let live = try await database.writer.read { db in
            try Row.fetchAll(db, sql: """
                SELECT s.id, s.notebookId, s.hlc || '|' || coalesce((SELECT max(t.hlc) FROM entity t WHERE t.parentId = s.id AND t.kind = 'textbox'), '') AS stamp
                FROM entity s JOIN entity n ON n.id = s.notebookId AND n.kind = 'notebook' AND n.deleted = 0
                WHERE s.kind = 'section' AND s.deleted = 0
                """).map { (id: $0["id"] as String, stamp: $0["stamp"] as String) }
        }
        let known = try await index.read { db in
            try Row.fetchAll(db, sql: "SELECT id, stamp FROM page").reduce(into: [String: String]()) { $0[$1["id"]] = $1["stamp"] }
        }
        let alive = Set(live.map(\.id))
        let gone = known.keys.filter { !alive.contains($0) }
        if !gone.isEmpty {
            try await index.write { db in
                for id in gone {
                    try db.execute(sql: "DELETE FROM words WHERE rowid = (SELECT row FROM page WHERE id = ?)", arguments: [id])
                    try db.execute(sql: "DELETE FROM page WHERE id = ?", arguments: [id])
                }
            }
        }
        let stale = live.filter { known[$0.id] != $0.stamp }
        var start = 0
        while start < stale.count {
            try Task.checkCancellation()
            let batch = Array(stale[start..<min(start + 60, stale.count)])
            start += batch.count
            let ids = batch.map(\.id)
            let marks = databaseQuestionMarks(count: ids.count)
            let (pages, typed) = try await database.writer.read { db in
                (try Entity.fetchAll(db, keys: ids),
                 try Entity.fetchAll(db, sql: "SELECT * FROM entity WHERE parentId IN (\(marks)) AND kind = 'textbox' AND deleted = 0", arguments: StatementArguments(ids)))
            }
            let notes = Dictionary(grouping: typed, by: \.parentId)
            let stamps = Dictionary(batch.map { ($0.id, $0.stamp) }, uniquingKeysWith: { a, _ in a })
            let rows = pages.map { page -> (id: String, notebook: String, stamp: String, title: String, body: String) in
                // Pages in a course's orphan tray are dealt with in Sources, so they aren't found here.
                let hidden = page.isOrphaned
                let words = [MacNotebookModel.pageText(page.data)] + (notes[page.id] ?? []).map { $0.data.str("text") }
                return (page.id, page.notebookId, stamps[page.id] ?? "", hidden ? "" : page.data.str("title"),
                        hidden ? "" : String(words.filter { !$0.isEmpty }.joined(separator: "\n").prefix(Self.longest)))
            }
            try await index.write { db in
                for row in rows {
                    try db.execute(sql: """
                        INSERT INTO page (id, notebook, stamp) VALUES (?, ?, ?)
                        ON CONFLICT (id) DO UPDATE SET notebook = excluded.notebook, stamp = excluded.stamp
                        """, arguments: [row.id, row.notebook, row.stamp])
                    let at = try Int64.fetchOne(db, sql: "SELECT row FROM page WHERE id = ?", arguments: [row.id])
                    let ink = try String.fetchOne(db, sql: "SELECT ink FROM words WHERE rowid = ?", arguments: [at]) ?? ""
                    try db.execute(sql: "INSERT OR REPLACE INTO words (rowid, title, body, ink) VALUES (?, ?, ?, ?)", arguments: [at, row.title, row.body, ink])
                }
            }
        }
    }

    /// Pages with every word of `query` somewhere in them: titles first, `notebooks` alone if given.
    func pages(_ query: String, in notebooks: Set<String> = [], except hidden: Set<String> = [], limit: Int = 40) async throws -> [Page] {
        let words = query.split(whereSeparator: \.isWhitespace).map(String.init).filter { !$0.isEmpty }
        guard !words.isEmpty else { return [] }
        let index = try index()
        // The index holds runs of three letters; shorter words are looked for one page at a time.
        let long = words.filter { $0.count >= 3 }, short = words.filter { $0.count < 3 }
        var clauses: [String] = [], arguments: [any DatabaseValueConvertible] = []
        if !long.isEmpty {
            clauses.append("words MATCH ?")
            arguments.append(long.map { "\"" + $0.replacingOccurrences(of: "\"", with: "\"\"") + "\"" }.joined(separator: " "))
        }
        for word in short {
            clauses.append("(w.title LIKE ? ESCAPE '\\' OR w.body LIKE ? ESCAPE '\\' OR w.ink LIKE ? ESCAPE '\\')")
            let like = "%" + word.replacingOccurrences(of: #"([\\%_])"#, with: #"\\$1"#, options: .regularExpression) + "%"
            arguments += [like, like, like]
        }
        if !notebooks.isEmpty {
            clauses.append("p.notebook IN (\(databaseQuestionMarks(count: notebooks.count)))")
            arguments += notebooks.sorted()
        }
        if !hidden.isEmpty {
            clauses.append("p.notebook NOT IN (\(databaseQuestionMarks(count: hidden.count)))")
            arguments += hidden.sorted()
        }
        let sql = """
            SELECT p.id, p.notebook, w.title, w.body, w.ink FROM words w JOIN page p ON p.row = w.rowid
            WHERE \(clauses.joined(separator: " AND ")) ORDER BY \(long.isEmpty ? "w.rowid DESC" : "bm25(words, 12, 1, 1)") LIMIT \(limit)
            """
        let given = StatementArguments(arguments.map(\.databaseValue))
        return try await index.read { db in
            try Row.fetchAll(db, sql: sql, arguments: given).map { row in
                let title: String = row["title"], body: String = row["body"], ink: String = row["ink"]
                let named = words.allSatisfy { title.localizedStandardContains($0) }
                let printed = named ? nil : PaletteMatcher.line(in: body, matching: query)
                let written = named || printed != nil ? nil : PaletteMatcher.line(in: ink, matching: query)
                return Page(sectionId: row["id"], notebookId: row["notebook"], title: title, line: printed ?? written, handwritten: written != nil)
            }
        }
    }

    // MARK: Handwriting

    /// Reads pages whose ink changed, one at a time, and stops when the Mac should rest.
    func readHandwriting() async {
        guard let index = try? index(), let stale = try? await staleInk(index) else { return }
        for page in stale {
            if Task.isCancelled || ProcessInfo.processInfo.isLowPowerModeEnabled || ProcessInfo.processInfo.thermalState.rawValue >= ProcessInfo.ThermalState.serious.rawValue { return }
            guard let strokes = try? await database.writer.read({ db in
                try Entity.fetchAll(db, sql: "SELECT * FROM entity WHERE parentId = ? AND kind = 'stroke' AND deleted = 0", arguments: [page.id])
            }) else { continue }
            let text = await Handwriting.read(strokes).joined(separator: "\n")
            try? await index.write { db in
                guard let at = try Int64.fetchOne(db, sql: "SELECT row FROM page WHERE id = ?", arguments: [page.id]) else { return }
                try db.execute(sql: "UPDATE page SET ink = ? WHERE row = ?", arguments: [page.stamp, at])
                guard let row = try Row.fetchOne(db, sql: "SELECT title, body, ink FROM words WHERE rowid = ?", arguments: [at]), row["ink"] as String != text else { return }
                try db.execute(sql: "INSERT OR REPLACE INTO words (rowid, title, body, ink) VALUES (?, ?, ?, ?)",
                               arguments: [at, row["title"] as String, row["body"] as String, text])
            }
            try? await Task.sleep(for: .milliseconds(40))
        }
    }

    /// Pages whose ink changed since it was read, the ones written on last first. Ink from the last few
    /// seconds waits: the page is probably still being written.
    private func staleInk(_ index: DatabaseQueue) async throws -> [(id: String, stamp: String)] {
        let read = try await index.read { db in
            try Row.fetchAll(db, sql: "SELECT id, ink FROM page").reduce(into: [String: String]()) { $0[$1["id"]] = $1["ink"] }
        }
        let now = Int64(Date.now.timeIntervalSince1970 * 1000)
        return try await database.writer.read { db in
            try Row.fetchAll(db, sql: """
                SELECT s.id, (SELECT max(e.hlc) FROM entity e WHERE e.parentId = s.id AND e.kind = 'stroke') AS stamp
                FROM entity s WHERE s.kind = 'section' AND s.deleted = 0 ORDER BY stamp DESC
                """).compactMap { row -> (id: String, stamp: String)? in
                let id: String = row["id"]
                guard let stamp = row["stamp"] as String?, let done = read[id], done != stamp, now - (HLC.wall(stamp) ?? 0) > 5000 else { return nil }
                return (id, stamp)
            }
        }
    }

    /// Reads ink with Vision, as the iPad does (ios/PadSync/Notebook/Handwriting.swift). Maths and
    /// diagrams read poorly; this only helps find the page.
    enum Handwriting {
        static func read(_ strokes: [Entity]) async -> [String] {
            var lines: [String] = []
            for image in images(strokes) {
                var request = RecognizeTextRequest()
                request.recognitionLevel = .accurate
                request.usesLanguageCorrection = true
                guard let found = try? await request.perform(on: image) else { continue }
                lines += found.sorted { a, b in
                    let ra = a.boundingBox.cgRect, rb = b.boundingBox.cgRect
                    return abs(ra.midY - rb.midY) > min(ra.height, rb.height) / 2 ? ra.midY > rb.midY : ra.minX < rb.minX
                }.compactMap { $0.topCandidates(1).first?.string.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
            }
            return lines
        }

        /// Black ink on white in grey, a long page in bands that overlap by a line.
        static func images(_ strokes: [Entity], band: CGFloat = 2600, scale: CGFloat = 1.5) -> [CGImage] {
            let pen = strokes.filter { $0.data["tool"]?.string != "highlighter" }.compactMap { row -> QuartzRenderer.CompiledStroke? in
                let points = row.data["pts"]?.array?.compactMap(\.double) ?? []
                guard points.count >= 4 else { return nil }
                return QuartzRenderer.compileStroke(.init(tool: "pen", color: "#000000", size: row.data["size"]?.double ?? 3.2, opacity: 1,
                                                          pts: points, stride: points.count % 6 == 0 ? 6 : 4))
            }
            let bounds = pen.reduce(CGRect.null) { $0.union($1.path.boundingBox) }.insetBy(dx: -14, dy: -14)
            guard !pen.isEmpty, !bounds.isNull, bounds.width > 0, bounds.height > 0, bounds.width < 20_000 else { return [] }
            var out: [CGImage] = []
            var top = bounds.minY
            while top < bounds.maxY {
                let height = min(band, bounds.maxY - top)
                let area = CGRect(x: bounds.minX, y: top, width: bounds.width, height: height)
                let inside = pen.filter { $0.path.boundingBox.insetBy(dx: -4, dy: -4).intersects(area) }
                if !inside.isEmpty,
                   let context = CGContext(data: nil, width: Int(area.width * scale), height: max(1, Int(area.height * scale)), bitsPerComponent: 8, bytesPerRow: 0,
                                           space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue) {
                    context.setFillColor(gray: 1, alpha: 1)
                    context.fill(CGRect(x: 0, y: 0, width: context.width, height: context.height))
                    context.translateBy(x: 0, y: CGFloat(context.height))
                    context.scaleBy(x: scale, y: -scale)
                    context.translateBy(x: -area.minX, y: -area.minY)
                    QuartzRenderer.drawCompiledStrokes(inside, in: context)
                    if let image = context.makeImage() { out.append(image) }
                }
                if top + height >= bounds.maxY { break }
                top += height - 90
            }
            return out
        }
    }
}
