import CryptoKit
import Foundation
import Observation
import PDFKit
import UniformTypeIdentifiers

/// Importing files natively (plan 6.3, port of `importOne` in src/components/PdfImport.tsx and
/// `pdfSections` in src/lib/pdf-meta.ts): a PDF becomes a notebook with one page per PDF page,
/// uploaded to the Worker's PDF store (or kept on this device only, offline), with the app's own
/// copy saved first so the editor draws it at once. EPUBs become books (Epub.swift).
@MainActor @Observable
final class Importer {
    nonisolated static let maxPDFBytes = 100 * 1024 * 1024
    nonisolated static let partBytes = 8 * 1024 * 1024
    nonisolated static let maxPages = 2000
    /// `READING_MARGIN` in src/lib/epub.ts: the notes margin's share of a book page.
    nonisolated static let readingMargin = 0.32
    nonisolated static var contentTypes: [UTType] { [.pdf, UTType(filenameExtension: "epub") ?? .data] }

    /// What the import is doing, for the library's status line; nil when idle.
    private(set) var status: String?
    /// 0–1 while uploading.
    private(set) var progress: Double?
    /// Files that couldn't be imported, with why.
    private(set) var problems: [String] = []
    private(set) var busy = false
    @ObservationIgnored private var cancelled = false

    private let database: AppDatabase
    private let sync: SyncEngine

    init(database: AppDatabase, sync: SyncEngine) {
        self.database = database
        self.sync = sync
    }

    enum Failure: LocalizedError {
        case message(String)
        var errorDescription: String? { if case .message(let m) = self { m } else { nil } }
    }

    func cancel() { cancelled = true }
    func clearProblems() { problems = [] }
    /// Something worth knowing about a file that did import (an EPUB's equations as plain text).
    func note(_ message: String) { problems.append(message) }

    /// Imports each file in turn; returns the notebooks made. `afterEach` runs once a file's
    /// notebook is saved (the share inbox removes it then, never before). `slides`: how a PDF's go on
    /// the page (nil: across it); `title`: for a PDF imported alone.
    @discardableResult
    func run(_ files: [URL], folder: String?, asBook: Bool = false, localOnly: Bool = false, slides: SlidesChoice? = nil, title: String? = nil,
             afterEach: (URL) -> Void = { _ in }) async -> [String] {
        await each(files, name: \.lastPathComponent) { url, say in
            let name = url.lastPathComponent
            let access = url.startAccessingSecurityScopedResource()
            defer { if access { url.stopAccessingSecurityScopedResource() } }
            let id: String
            if url.pathExtension.lowercased() == "epub" {
                say("Reading book…")
                id = try await importEpub(url)
            } else {
                // A shared PDF's inbox name carries a time and id before its real name.
                let fromInbox = AppGroup.inbox.map { url.deletingLastPathComponent().standardizedFileURL == $0.standardizedFileURL } ?? false
                id = try await importPDF(url, name: fromInbox ? InboxNames.displayName(for: name) : name, folder: folder, asBook: asBook,
                                         localOnly: localOnly, slides: slides, title: files.count == 1 ? title : nil, say: say)
            }
            afterEach(url)
            return id
        }
    }

    /// A notebook from each course PDF, in the course's folder. `fetch` gets a file that isn't on
    /// this device yet.
    func run(_ files: [CourseSource], folder: String, slides: SlidesChoice? = nil, title: String? = nil, fetch: @MainActor (CourseSource) async throws -> Void) async -> [String] {
        await each(files, name: \.name) { file, say in
            say("Getting the file…")
            try await fetch(file)
            guard let url = file.localURL else { throw Failure.message("Scan the course folder on your Mac and sync again.") }
            let title = files.count == 1 ? title : nil
            guard let shared = file.documentId else {
                // Too large to be shared as a course file: the notebook has its own copy, as any import.
                return try await importPDF(url, name: file.name, folder: folder, asBook: false, localOnly: false, slides: slides, title: title, say: say)
            }
            return try await courseNotebook(file, documentId: shared, url: url, folder: folder, slides: slides, title: title, say: say)
        }
    }

    private func each<T>(_ items: [T], name: (T) -> String, make: @MainActor (T, @escaping (String) -> Void) async throws -> String) async -> [String] {
        guard !busy else { return [] }
        busy = true
        cancelled = false
        problems = []
        defer { busy = false; status = nil; progress = nil }
        var made: [String] = []
        for (n, item) in items.enumerated() {
            if cancelled { break }
            let prefix = items.count > 1 ? "\(name(item)) (\(n + 1) of \(items.count)): " : ""
            do {
                made.append(try await make(item) { self.status = prefix + $0 })
            } catch {
                if cancelled { break }
                problems.append("\(name(item)): \(error.localizedDescription)")
            }
        }
        sync.requestSync(reason: "import")
        return made
    }

    // MARK: Course PDFs

    /// The pages are drawn on the course's shared copy, already here: nothing is uploaded a second
    /// time, and it works offline. The server keeps that copy while a notebook uses it.
    private func courseNotebook(_ file: CourseSource, documentId: String, url: URL, folder: String, slides: SlidesChoice?, title: String?, say: (String) -> Void) async throws -> String {
        say("Reading PDF pages…")
        let pages = try await Task.detached(priority: .userInitiated) { try Self.readPages(url) }.value
        let sections = try Self.pdfSections(documentId: documentId, name: file.name, pages: pages, margin: nil, slides: slides)
        if cancelled { throw Failure.message("Cancelled.") }
        say("Saving notebook…")
        let id = newId()
        try createNotebook(id: id, title: title ?? Self.title(file.name), description: nil, folder: folder, reading: nil, sections: sections)
        Task { try? await Self.share(file, documentId: documentId, url: url, pages: pages.count) }
        return id
    }

    /// The Mac uploads each scanned PDF. One that came straight from the Mac may not be on the server
    /// yet, and a notebook has to open with the Mac off, so it's sent from here too.
    private static func share(_ file: CourseSource, documentId: String, url: URL, pages: Int) async throws {
        guard await Server.signedIn() else { return }
        let created = try await pdfAPI(["action": "create", "id": documentId, "notebookId": file.courseId, "name": file.name,
                                        "size": Int(file.size), "pageCount": pages, "sha256": file.fingerprint])
        guard let urls = created["urls"] as? [String], !urls.isEmpty else { return }
        try await upload(url, size: Int(file.size), to: urls)
        _ = try await pdfAPI(["action": "complete", "id": documentId])
    }

    static func title(_ name: String) -> String {
        name.replacingOccurrences(of: #"\.pdf$"#, with: "", options: [.regularExpression, .caseInsensitive])
    }

    // MARK: PDF

    struct PageInfo: Sendable { var width: Double; var height: Double; var text: String }

    /// Reads a PDF's pages: their size as pdf.js's scale-1 viewport has it (the crop box, turned
    /// with the page) and their text. One page at a time, off the main thread, so a long PDF
    /// doesn't hold its decoded pages in memory.
    nonisolated static func readPages(_ url: URL) throws -> [PageInfo] {
        guard let doc = PDFDocument(url: url) else { throw Failure.message("This file isn't a PDF padSync can read (it may be encrypted).") }
        if doc.isLocked { throw Failure.message("This PDF is password protected.") }
        guard doc.pageCount > 0 else { throw Failure.message("This PDF has no pages.") }
        guard doc.pageCount <= maxPages else { throw Failure.message("Maximum \(maxPages) pages.") }
        var pages: [PageInfo] = []
        pages.reserveCapacity(doc.pageCount)
        for i in 0..<doc.pageCount {
            try autoreleasepool {
                guard let page = doc.page(at: i) else { throw Failure.message("Page \(i + 1) couldn't be read.") }
                let box = page.bounds(for: .cropBox)
                let turned = page.rotation % 180 != 0
                let text = (page.string ?? "").replacingOccurrences(of: "\0", with: "")
                pages.append(PageInfo(width: turned ? box.height : box.width, height: turned ? box.width : box.height, text: text))
            }
        }
        return pages
    }

    /// `pdfSections` in pdf-meta.ts: one plain page per PDF page, scaled to the page width (narrower,
    /// with the notes margin, for a book), or on the left half of it.
    nonisolated static func pdfSections(documentId: String, name: String, pages: [PageInfo], margin: Double?, slides: SlidesChoice? = nil) throws -> [[String: JSONValue]] {
        let pageWidth = Double(Paper.pageWidth)
        guard !pages.isEmpty, pages.count <= maxPages,
              pages.allSatisfy({ $0.width.isFinite && $0.height.isFinite && $0.width > 0 && $0.height > 0 && $0.height / $0.width <= 8 }) else {
            throw Failure.message("Unsupported PDF page dimensions or count.")
        }
        let width = margin.map { pageWidth - jsRoundForApp(pageWidth * $0) } ?? pageWidth
        return pages.enumerated().map { i, p in
            if margin == nil, let slides, slides.half {
                let at = SlideLayout.frame(p.width, p.height, half: true)
                return ["title": .string(String(i + 1)), "blocks": .array([]), "template": .string(slides.paper), "minHeight": .number(at.minHeight),
                        "pdf": .object(["documentId": .string(documentId), "name": .string(name), "page": .int(Int64(i + 1)),
                                        "height": .number(at.height), "width": .number(at.width), "text": .string(p.text)])]
            }
            let height = (width * p.height / p.width).rounded(.up)
            var pdf: [String: JSONValue] = ["documentId": .string(documentId), "name": .string(name), "page": .int(Int64(i + 1)),
                                            "height": .number(height), "text": .string(p.text)]
            var section: [String: JSONValue] = ["title": .string(String(i + 1)), "blocks": .array([]), "template": .string("plain"), "minHeight": .number(height)]
            if let margin {
                pdf["width"] = .number(width)
                section["margin"] = .object(["side": .string("right"), "width": .number(margin)])
            }
            section["pdf"] = .object(pdf)
            return section
        }
    }

    private func importPDF(_ url: URL, name: String, folder: String?, asBook: Bool, localOnly: Bool, slides: SlidesChoice?, title: String?, say: @escaping (String) -> Void) async throws -> String {
        let size = (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
        guard size > 0, size <= Self.maxPDFBytes else { throw Failure.message("Choose a PDF up to 100 MiB.") }
        let handle = try FileHandle(forReadingFrom: url)
        let head = try handle.read(upToCount: 5) ?? Data()
        try handle.close()
        guard head == Data("%PDF-".utf8) else { throw Failure.message("This file isn't a PDF.") }
        say("Reading PDF pages…")
        let pages = try await Task.detached(priority: .userInitiated) { try Self.readPages(url) }.value
        let sha256 = try await Task.detached(priority: .userInitiated) { try Self.sha256Hex(url) }.value
        let notebookId = newId()
        var documentId = "local-\(newId())"
        let margin = asBook ? Self.readingMargin : nil
        _ = try Self.pdfSections(documentId: documentId, name: name, pages: pages, margin: margin)
        var remoteId: String?
        var committed = false
        defer {
            if let remoteId, !committed { Task { _ = try? await Self.pdfAPI(["action": "abort", "id": remoteId]) } }
        }
        let online = await Server.signedIn()
        let uploaded = !localOnly && online
        if uploaded {
            say("Uploading PDF…")
            let created = try await Self.pdfAPI(["action": "create", "notebookId": notebookId, "name": name, "size": size,
                                                 "pageCount": pages.count, "sha256": sha256])
            guard let id = created["id"] as? String, let urls = created["urls"] as? [String] else { throw Failure.message("The server didn't start the upload.") }
            remoteId = id
            documentId = id
            try await Self.upload(url, size: size, to: urls) { sent in
                self.progress = sent
                if self.cancelled { throw Failure.message("Cancelled.") }
            }
            _ = try await Self.pdfAPI(["action": "complete", "id": id])
        }
        say("Saving notebook…")
        // The editor draws from the app's own copy: saved before the notebook exists.
        guard let target = PDFFiles.fileURL(for: documentId) else { throw Failure.message("Invalid document id.") }
        try? FileManager.default.createDirectory(at: target.deletingLastPathComponent(), withIntermediateDirectories: true)
        if FileManager.default.fileExists(atPath: target.path) { try FileManager.default.removeItem(at: target) }
        try FileManager.default.copyItem(at: url, to: target)
        let sections = try Self.pdfSections(documentId: documentId, name: name, pages: pages, margin: margin, slides: slides)
        try createNotebook(id: notebookId, title: title ?? Self.title(name), description: uploaded ? nil : "PDF stored on this device only.", folder: asBook ? nil : folder,
                           reading: asBook ? .object(["format": .string("pdf"), "companion": .bool(true), "reached": .int(0), "shelf": .bool(true)]) : nil,
                           sections: sections)
        committed = true
        return notebookId
    }

    nonisolated static func sha256Hex(_ url: URL) throws -> String {
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        var hasher = SHA256()
        while let chunk = try handle.read(upToCount: 4 * 1024 * 1024), !chunk.isEmpty { hasher.update(data: chunk) }
        return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }

    /// Sends the file's 8 MiB parts, in order, to the signed part URLs.
    private static func upload(_ url: URL, size: Int, to urls: [String], sent: (Double) throws -> Void = { _ in }) async throws {
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        for (i, part) in urls.enumerated() {
            guard let target = URL(string: part) else { throw Failure.message("The server sent a bad upload address.") }
            try handle.seek(toOffset: UInt64(i * partBytes))
            let data = try handle.read(upToCount: partBytes) ?? Data()
            var req = URLRequest(url: target)
            req.httpMethod = "PUT"
            req.httpShouldHandleCookies = false
            req.timeoutInterval = 120
            let (_, res) = try await URLSession.shared.upload(for: req, from: data)
            guard let code = (res as? HTTPURLResponse)?.statusCode, (200..<300).contains(code) else {
                throw Failure.message("Upload failed. Check your connection and try again.")
            }
            try sent(Double(min(size, (i + 1) * partBytes)) / Double(size))
        }
    }

    static func pdfAPI(_ body: [String: Any]) async throws -> [String: Any] {
        var req = await Server.request("/api/pdfs")
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, res) = try await URLSession.shared.data(for: req)
        let json = (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
        guard (res as? HTTPURLResponse)?.statusCode == 200 else { throw Failure.message(json["error"] as? String ?? "PDF upload failed.") }
        return json
    }

    /// Dropped files, copied out of their providers (whose files vanish when the load ends).
    static func receive(_ providers: [NSItemProvider]) async -> [URL] {
        var out: [URL] = []
        for p in providers {
            guard let type = contentTypes.first(where: { p.hasItemConformingToTypeIdentifier($0.identifier) }) else { continue }
            let url: URL? = await withCheckedContinuation { done in
                _ = p.loadFileRepresentation(forTypeIdentifier: type.identifier) { file, _ in
                    guard let file else { return done.resume(returning: nil) }
                    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("drop-\(UUID().uuidString)")
                    try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
                    let copy = dir.appendingPathComponent(file.lastPathComponent)
                    done.resume(returning: (try? FileManager.default.copyItem(at: file, to: copy)) != nil ? copy : nil)
                }
            }
            if let url { out.append(url) }
        }
        return out
    }

    // MARK: Notebook

    /// `createNotebook` in store.ts: the notebook and its pages in one transaction, with its event.
    func createNotebook(id: String, title: String, description: String?, folder: String?, reading: JSONValue?, sections: [[String: JSONValue]]) throws {
        let now = Int64(Date.now.timeIntervalSince1970 * 1000)
        var data: [String: JSONValue] = ["title": .string(title), "createdAt": .int(now)]
        if let description { data["description"] = .string(description) }
        if let folder, !folder.isEmpty { data["folderId"] = .string(folder) }
        if let reading { data["reading"] = reading }
        var rows = [Entity(id: id, kind: .notebook, notebookId: id, parentId: "", data: .object(data), hlc: "", deleted: false, dirty: true)]
        for (i, var s) in sections.enumerated() {
            s["order"] = .int(Int64(i + 1))
            s["createdAt"] = .int(now)
            rows.append(Entity(id: newId(), kind: .section, notebookId: id, parentId: "", data: .object(s), hlc: "", deleted: false, dirty: true))
        }
        try database.save(rows)
        try? database.log(PadEvent(id: newId(), notebookId: id, sectionId: nil, type: "notebook_create", t: now, device: database.device,
                                   data: .object(["sections": .int(Int64(sections.count))]), synced: false))
    }

    // MARK: The share inbox

    /// PDFs shared to padSync wait in the App Group inbox; each leaves it only once its notebook is
    /// saved (PS-001). Returns the notebooks made.
    @discardableResult
    func drainInbox(folder: String? = nil) async -> [String] {
        let waiting = Inbox.files()
        guard !waiting.isEmpty else { return [] }
        // Sent from another app, so nothing is asked here: they go as the last ones did.
        return await run(waiting, folder: folder, slides: SlidesChoice.last) { url in Inbox.remove([url.lastPathComponent]) }
    }
}

/// JavaScript's Math.round for the app target (PadModel's jsRound is internal).
func jsRoundForApp(_ x: Double) -> Double {
    let floor = x.rounded(.down)
    return x - floor >= 0.5 ? floor + 1 : floor
}

extension Importer {
    /// EPUB → a book on the shelf (port of src/lib/epub.ts): see Epub.swift.
    func importEpub(_ url: URL) async throws -> String {
        try await EpubImport.importBook(url, into: self)
    }
}
