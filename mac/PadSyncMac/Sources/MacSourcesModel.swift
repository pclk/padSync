import CryptoKit
import Foundation
import GRDB
import Observation
import PadData
import PadModel
import PDFKit

/// Native macOS Course Sources & Pipeline model:
/// - Reads course folders and `source` rows directly from GRDB SQLite
/// - Resolves local course files at `~/padSync/Courses/<code>/<path>` for instant disk-backed
///   PDFKit / Markdown / AVKit previews (zero `pdf.js`, zero bridge HTTP round-trips)
/// - Mirrors jobs owned by the shared course workflow, which applies results even after the sheet closes.
@MainActor @Observable
final class MacSourcesModel {
    struct SourceItem: Identifiable, Equatable, Sendable {
        let id: String
        let courseId: String
        let name: String
        let path: String
        let state: String
        let sourceClass: String
        let sizeBytes: Int64
        let raw: Entity

        /// A textbook, by the Mac's reckoning unless you said: on every week it covers, with nothing to process.
        var textbook: Bool { raw.data["isBook"]?.bool ?? (!fingerprint.isEmpty && raw.data["textbook"]?.string == fingerprint) }
        /// You marked it supplementary: never processed, and kept out of the lessons.
        var supplementary: Bool { raw.data["supplementary"]?.bool == true }
        /// What it shows as, and is filtered by (`sourceStatus` in src/lib/supplementary.ts).
        var status: String { state != "deleted" && (supplementary || textbook) ? "supplementary" : state }
        var needsProcessing: Bool { ["new", "changed", "failed"].contains(status) }
        /// Can be ticked: to process, or to read again.
        var selectable: Bool { needsProcessing || status == "processed" }
        var statusLabel: String {
            if status == "supplementary" { return textbook ? "Textbook" : "Supplementary" }
            return noMatches ? "No matches" : state == "deleted" ? "Missing" : state.capitalized
        }

        var fingerprint: String { raw.data["fingerprint"]?.string ?? "" }
        var noMatches: Bool {
            status == "processed" && sourceClass != "admin" && raw.data["processed"]?["units"]?.int == 0
        }
        var readingIssue: String? {
            // The badge beside it says that nothing matched.
            if noMatches { return "Reprocess with the current topics" }
            return state == "failed" ? raw.data["error"]?.string : nil
        }

        var fileExtension: String {
            (name as NSString).pathExtension.lowercased()
        }

        var previewKind: PreviewKind {
            switch fileExtension {
            case "pdf": .pdf
            case "md", "markdown": .markdown
            case "txt", "tex", "py", "ts", "tsx", "js", "swift", "json", "csv", "yaml", "yml", "html", "css": .text
            case "png", "jpg", "jpeg", "webp", "gif", "heic": .image
            case "mp4", "mov", "m4v", "webm": .video
            case "mp3", "m4a", "wav", "aac", "ogg": .audio
            default: .other
            }
        }
    }

    enum PreviewKind: Sendable {
        case pdf, markdown, text, image, video, audio, other
    }

    struct ActiveJob: Equatable, Sendable {
        let id: String
        let kind: String
        /// "revise", "rewrite" or "activities" when it changes a saved lesson.
        var change: String?
        var status: String
        var progressDone: Int?
        var progressTotal: Int?
        var progressStage: String?
        var routing: String?
        var activity: JSONValue = .null
        var courseId: String = ""

        var running: Bool { !["done", "error", "cancelled"].contains(status) }
        /// "Updating sources", "Processing sources"… (course-jobs.ts `LABELS`).
        var runningLabel: String {
            switch kind {
            case "scan": "Scanning folder"
            case "concepts": "Proposing concepts"
            case "assign": "Assigning source weeks"
            case "plan": "Planning source reading"
            case "process": "Processing files"
            case "pages" where change == "activities": "Updating Activities"
            case "pages": change == "revise" ? "Revising the lesson" : change == "rewrite" ? "Rewriting the lesson" : "Updating page layout"
            default: "Working"
            }
        }
    }

    struct Topic: Identifiable, Sendable {
        let id: String
        let label: String
        let week: Int64?
    }

    struct Materials: Sendable {
        var weeks: [MacTeachingWeek] = []
        var documents: [String: MacWeekPage] = [:]
        var topics: [Topic] = []
        var notebooks: [LibraryNotebook] = []
        var exams: [Exam] = []
    }

    /// An exam, quiz or deadline the course's files give a date for (`course.assessments`).
    struct Exam: Equatable, Sendable {
        let courseId: String
        let title: String
        let date: Date

        var when: String { date.formatted(.dateTime.weekday(.abbreviated).day().month(.abbreviated).hour().minute()) }

        /// "Midterm in 6 days", counted in calendar days.
        func countdown(from now: Date, calendar: Calendar = .current) -> String {
            let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: now), to: calendar.startOfDay(for: date)).day ?? 0
            return title + (days <= 0 ? " today" : days == 1 ? " tomorrow" : " in \(days) days")
        }
    }

    func nextExams(from now: Date) -> [Exam] {
        materials.values.flatMap(\.exams).filter { $0.date > now }.sorted { $0.date != $1.date ? $0.date < $1.date : $0.title < $1.title }
    }

    /// The course and week page each course notebook is, so "week 5 lesson" finds it by any title.
    var weekDocuments: [String: (course: LibraryFolder, page: MacWeekPage)] {
        var out: [String: (course: LibraryFolder, page: MacWeekPage)] = [:]
        for course in courses {
            for (id, page) in materials[course.id]?.documents ?? [:] { out[id] = (course, page) }
        }
        return out
    }

    private(set) var materials: [String: Materials] = [:]
    #if DEBUG
    @ObservationIgnored var updatePagesCourse: String?
    #endif
    private(set) var jobs: [ActiveJob] = []
    var activeJob: ActiveJob? { jobs.first }
    var currentMaterials: Materials { materials[selectedCourseId] ?? Materials() }

    private(set) var courses: [LibraryFolder] = []
    private(set) var sourcesByCourse: [String: [SourceItem]] = [:]
    private(set) var statusError: String?
    /// Updates waiting for review by course, as its workspace last reported them.
    private(set) var reviewCounts: [String: Int] = [:]

    var selectedCourseId: String = "" {
        didSet {
            guard oldValue != selectedCourseId else { return }
            rewriteTarget = nil
            workspaceReady = false
            recoveryJob = nil
            workspaceContext = ""
            selectedSourceId = nil
            followOriginal = true
            stateFilter = "all"
            searchQuery = ""
        }
    }
    var requestedChat: String?
    /// Asked for from ⌘K; the course page answers when it's shown.
    enum Request: Equatable { case chat, file(String), week(Int) }
    var request: Request?
    var workspaceTab = "Pipeline"
    var followOriginal = true
    var sourceSelection = 0
    #if DEBUG
    var previewReading = JSONValue.null
    var activitySteps: [String] = []
    var previewPage: Int?
    #endif
    var materialsRevision = 0
    var recoveryJob: String?
    var rewriteTarget: [String: String]?
    var courseSetup: LibraryFolder?
    var workspaceContext = ""
    var workspaceReady = false
    var selectedSourceId: String? { didSet { previewedTextContext = nil } }
    var stateFilter: String = "all"
    var searchQuery: String = ""
    var previewedTextContext: String?

    let chat: MacChatModel

    @ObservationIgnored private let database: AppDatabase
    @ObservationIgnored private let client: MacChatClient
    @ObservationIgnored private var observation: Task<Void, Never>?
    @ObservationIgnored var onFilesChanged: (() -> Void)?

    init(database: AppDatabase, client: MacChatClient = MacChatClient()) {
        self.database = database
        self.client = client
        self.chat = MacChatModel(scopeId: "sources")
        self.chat.contextProvider = { [weak self] scope in
            guard let self, scope != .none else { return .init() }
            let built = self.buildSourceChatContext()
            return .init(files: built.files, label: built.label, scope: "sources")
        }
        observeSources()
    }

    deinit {
        observation?.cancel()
    }

    private func observeSources() {
        let db = database
        observation = Task { [weak self] in
            let stamps = ValueObservation.tracking { raw -> String in
                let row = try Row.fetchOne(
                    raw,
                    sql: "SELECT count(*) AS c, coalesce(max(hlc), '') AS m, coalesce(sum(deleted), 0) AS d FROM entity WHERE kind IN ('folder', 'source', 'notebook')"
                )
                let c: Int = row?["c"] ?? 0
                let m: String = row?["m"] ?? ""
                let d: Int = row?["d"] ?? 0
                return "\(c)|\(m)|\(d)"
            }.removeDuplicates().values(in: db.writer, bufferingPolicy: .bufferingNewest(1))
            do {
                for try await _ in stamps {
                    let (courseList, grouped, materials) = try await db.writer.read { try Self.read($0) }
                    guard let self else { break }
                    if self.courses != courseList || self.sourcesByCourse != grouped { self.onFilesChanged?() }
                    self.courses = courseList
                    self.sourcesByCourse = grouped
                    self.materials = materials
                    if self.selectedCourseId.isEmpty { self.selectedCourseId = courseList.first?.id ?? "" }
                    if self.selectedSource == nil { self.selectedSourceId = nil }
                }
            } catch { self?.statusError = error.localizedDescription }
        }
    }

    nonisolated static func read(_ db: Database) throws -> ([LibraryFolder], [String: [SourceItem]], [String: Materials]) {
        let folderRows = try Entity.fetchAll(db, sql: "SELECT * FROM entity WHERE kind = 'folder' AND deleted = 0")
        let folders = Dictionary(folderRows.map { ($0.id, LibraryFolder(id: $0.id, data: $0.data)) }, uniquingKeysWith: { a, _ in a })
        // Archived courses go last, so the first course is one in use.
        let archived = Library.archivedFolders(folders)
        let all = Library.sortFolders(folders.values.filter { $0.courseCode != nil })
        let courses = all.filter { !archived.contains($0.id) } + all.filter { archived.contains($0.id) }

        let sourceRows = try Entity.fetchAll(db, sql: "SELECT * FROM entity WHERE kind = 'source' AND deleted = 0")
        var grouped: [String: [SourceItem]] = [:]
        for row in sourceRows {
            let cid = row.parentId.isEmpty ? row.notebookId : row.parentId
            let path = row.data["path"]?.string ?? row.data["name"]?.string ?? ""
            let name = row.data["name"]?.string ?? ((path as NSString).lastPathComponent)
            let item = SourceItem(
                id: row.id,
                courseId: cid,
                name: name.isEmpty ? row.id : name,
                path: path,
                state: row.data["state"]?.string ?? "new",
                sourceClass: row.data["class"]?.string ?? "readable",
                sizeBytes: row.data["size"]?.int ?? 0,
                raw: row
            )
            grouped[cid, default: []].append(item)
        }
        for (k, list) in grouped {
            grouped[k] = list.sorted { $0.path.localizedStandardCompare($1.path) == .orderedAscending }
        }
        var materials: [String: Materials] = [:]
        var parents: [String: String] = [:]
        for folder in folderRows {
            parents[folder.id] = folder.data["folderId"]?.string
            guard let course = folder.data["course"], course["code"]?.string != nil else { continue }
            let topics = (course["concepts"]?.array ?? []).compactMap { value -> Topic? in
                guard let id = value["id"]?.string, let label = value["label"]?.string else { return nil }
                return Topic(id: id, label: label, week: value["week"]?.int)
            }
            let weeks = (course["weeks"]?.array ?? []).compactMap { value -> MacTeachingWeek? in
                guard let n = value["n"]?.int, n > 0 else { return nil }
                return MacTeachingWeek(id: Int(n), label: value["label"]?.string ?? "", from: value["from"]?.string ?? "")
            }
            let exams = (course["assessments"]?.array ?? []).compactMap { value -> Exam? in
                guard let start = value["start"]?.string, let at = StudySession.parseDate(start) else { return nil }
                return Exam(courseId: folder.id, title: value["title"]?.string ?? "Exam", date: Date(timeIntervalSince1970: Double(at) / 1000))
            }
            materials[folder.id] = Materials(weeks: weeks, topics: topics, exams: exams)
        }
        for row in try Entity.fetchAll(db, sql: "SELECT * FROM entity WHERE kind = 'notebook' AND deleted = 0") {
            guard let doc = row.data["doc"]?.string, let page = MacWeekPage(doc: doc) else { continue }
            var notebook = LibraryNotebook(id: row.id, data: row.data)
            notebook.title = MacWeekPage.title(row.data)
            guard !notebook.onShelf else { continue }
            var parent = notebook.folderId
            var seen = Set<String>()
            while let id = parent, seen.insert(id).inserted {
                if materials[id] != nil {
                    materials[id]?.notebooks.append(notebook)
                    materials[id]?.documents[notebook.id] = page
                    break
                }
                parent = parents[id]
            }
        }
        for id in materials.keys {
            materials[id]?.notebooks.sort { $0.title.localizedStandardCompare($1.title) == .orderedAscending }
        }
        return (courses, grouped, materials)
    }

    /// Files waiting for you: how many, and why ("2 new", "1 failed"). The sidebar and the course
    /// banner share it (`pendingFiles` in src/lib/sources.ts).
    nonisolated static func pendingFiles(_ files: [SourceItem]) -> (count: Int, reasons: [String]) {
        let states = ["new", "changed", "failed"].map { state in (state, files.filter { $0.status == state }.count) }.filter { $0.1 > 0 }
        return (states.reduce(0) { $0 + $1.1 }, states.map { "\($0.1) \($0.0)" })
    }

    /// The running job on a course, for its card, sidebar row and banner.
    func runningJob(courseId: String) -> ActiveJob? {
        jobs.first { $0.courseId == courseId }
    }

    /// A run its AI activity shows as it happens. Scans have no activity of their own.
    func liveRun(courseId: String) -> Bool {
        jobs.contains { $0.courseId == courseId && $0.kind != "scan" }
    }

    func setReviews(_ count: Int, courseId: String) {
        if reviewCounts[courseId] != count { reviewCounts[courseId] = count }
    }

    var selectedCourse: LibraryFolder? {
        courses.first { $0.id == selectedCourseId }
    }

    var filteredSources: [SourceItem] {
        let all = sourcesByCourse[selectedCourseId] ?? []
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return all.filter { item in
            let stateOK = stateFilter == "all" || item.status == stateFilter
            let queryOK = q.isEmpty || item.name.lowercased().contains(q) || item.path.lowercased().contains(q)
            return stateOK && queryOK
        }
    }

    var selectedSource: SourceItem? {
        guard let id = selectedSourceId else { return nil }
        return (sourcesByCourse[selectedCourseId] ?? []).first { $0.id == id }
    }

    /// Resolves the course source's real file on this Mac at `~/padSync/Courses/<code>/<path>`.
    nonisolated static func localFileURL(courseCode: String, relativePath: String, homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser) -> URL {
        homeDirectory
            .appendingPathComponent("padSync", isDirectory: true)
            .appendingPathComponent("Courses", isDirectory: true)
            .appendingPathComponent(courseCode, isDirectory: true)
            .appendingPathComponent(relativePath)
    }

    func localURL(for item: SourceItem) -> URL? {
        guard let code = selectedCourse?.courseCode, !code.isEmpty else { return nil }
        let url = Self.localFileURL(courseCode: code, relativePath: item.path)
        return FileManager.default.fileExists(atPath: url.path) ? url : nil
    }

    func updateJobs(_ rows: [[String: Any]]) {
        jobs = rows.compactMap { row in
            guard let id = row["id"] as? String, let course = row["courseId"] as? String,
                  let kind = row["kind"] as? String, let status = row["status"] as? String else { return nil }
            return ActiveJob(id: id, kind: kind, change: row["change"] as? String, status: status,
                             progressDone: row["done"] as? Int, progressTotal: row["total"] as? Int,
                             progressStage: row["stage"] as? String, routing: row["routing"] as? String,
                             activity: row["activity"].map(JSONValue.init(any:)) ?? .null, courseId: course)
        }
    }

    func cancelActiveJob() async {
        guard let job = activeJob else { return }
        do { try await client.cancelJob(jobId: job.id) }
        catch { statusError = error.localizedDescription }
    }

    nonisolated static func courseDirectory(_ code: String, home: URL = FileManager.default.homeDirectoryForCurrentUser) throws -> URL {
        guard code.range(of: #"^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$"#, options: .regularExpression) != nil else {
            throw CocoaError(.fileWriteInvalidFileName)
        }
        let folder = localFileURL(courseCode: code, relativePath: "", homeDirectory: home)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        return folder
    }

    /// Copy only. Replacing a same-named original is an explicit Finder operation.
    nonisolated static func importFiles(_ urls: [URL], into folder: URL) -> (copied: [URL], errors: [String]) {
        var copied: [URL] = []
        let errors = urls.compactMap { url -> String? in
            do {
                let info = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
                guard info.isRegularFile == true, info.isSymbolicLink != true else { return "\(url.lastPathComponent) is not a regular file." }
                let destination = folder.appendingPathComponent(url.lastPathComponent)
                try FileManager.default.copyItem(at: url, to: destination)
                copied.append(destination)
                return nil
            } catch CocoaError.fileWriteFileExists {
                return "\(url.lastPathComponent) already exists. Replace it in Finder to update it."
            } catch { return "\(url.lastPathComponent) — \(error.localizedDescription)" }
        }
        return (copied, errors)
    }

    /// A full scan shares the bridge's course slot with the pipeline and can also download
    /// files. During a run only look for additions to the local folder. The job owner checks
    /// the paths again against its own store before registering them.
    func scanFolder(courseId: String, code: String, web: WebController, imported: [URL]? = nil,
                    home: URL = FileManager.default.homeDirectoryForCurrentUser) async throws -> Int? {
        guard liveRun(courseId: courseId) else {
            _ = try await web.materials(["action": "scan", "courseId": courseId])
            return nil
        }
        let known = Set((sourcesByCourse[courseId] ?? []).filter { $0.state != "deleted" }.map(\.path))
        let imports = try await Task.detached(priority: .userInitiated) {
            let folder = try Self.courseDirectory(code, home: home)
            return try Self.newFiles(in: folder, imported: imported, excluding: known)
        }.value
        let json = try await web.materials(["action": "importSources", "courseId": courseId, "code": code, "imports": imports.any])
        return try JSONDecoder().decode(Int.self, from: Data(json.utf8))
    }

    nonisolated private static func newFiles(in folder: URL, imported: [URL]?, excluding known: Set<String>) throws -> JSONValue {
        let keys: Set<URLResourceKey> = [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey, .contentModificationDateKey]
        let root = folder.resolvingSymlinksInPath()
        let depth = root.pathComponents.count
        var files: [JSONValue] = []
        func read(_ url: URL) throws {
            let path = url.pathComponents.dropFirst(depth).joined(separator: "/")
            guard !known.contains(path), !url.lastPathComponent.hasPrefix(".") else { return }
            let info = try url.resourceValues(forKeys: keys)
            guard info.isRegularFile == true, info.isSymbolicLink != true,
                  let size = info.fileSize, let date = info.contentModificationDate else { return }
            guard files.count < 1000 else { throw MacChatClient.Failure.server("A course can have up to 1,000 files.") }
            // Recordings can be several GB. Read one chunk at a time off the main actor.
            let file = try FileHandle(forReadingFrom: url)
            defer { try? file.close() }
            var hash = SHA256()
            while let chunk = try file.read(upToCount: 4 * 1024 * 1024), !chunk.isEmpty { hash.update(data: chunk) }
            let fingerprint = hash.finalize().map { String(format: "%02x", $0) }.joined()
            files.append(.object(["path": .string(path), "size": .int(Int64(size)), "sha256": .string(fingerprint),
                                  "mtime": .int(Int64((date.timeIntervalSince1970 * 1000).rounded()))]))
        }
        if let imported {
            // Read only the destination copies. An unrelated, unreadable file cannot block an import.
            for copy in imported { try read(root.appendingPathComponent(copy.lastPathComponent)) }
        } else {
            guard let walk = FileManager.default.enumerator(at: root, includingPropertiesForKeys: Array(keys),
                                                           options: [.skipsHiddenFiles]) else { throw CocoaError(.fileReadUnknown) }
            for case let url as URL in walk { try read(url) }
        }
        return .array(files)
    }

    private func buildSourceChatContext() -> (files: [JSONValue], label: String) {
        var files: [JSONValue] = []
        if !workspaceContext.isEmpty {
            files.append(.object(["path": .string("source/live-page.txt"), "mime": .string("text/plain"),
                                  "text": .string(String(workspaceContext.prefix(40000)))]))
        }
        if let job = runningJob(courseId: selectedCourseId) {
            let line = [job.runningLabel, job.progressStage, job.routing].compactMap { $0 }.joined(separator: " · ")
            files.append(.object([
                "path": .string("source/pipeline.txt"), "mime": .string("text/plain"),
                "text": .string("Current activity: " + line + ". The user can run /pause, /resume, /next WEEK, /skip WEEK, /direct INSTRUCTIONS, /revise WEEK CHANGES or /repair WEEK. Use available tools on /course requests. Otherwise suggest commands. Report only confirmed actions."),
            ]))
        }
        if let src = selectedSource, let text = previewedTextContext, !text.isEmpty {
            files.append(.object([
                "path": .string("source/preview.txt"),
                "mime": .string("text/plain"),
                "text": .string(String(text.prefix(40_000))),
            ]))
            return (files, src.name)
        }
        let names = filteredSources.prefix(50).map { "- \($0.path) [\($0.state)]" }.joined(separator: "\n")
        if !names.isEmpty {
            files.append(.object([
                "path": .string("course-files.md"),
                "mime": .string("text/markdown"),
                "text": .string("# Course files\n\n\(names)"),
            ]))
        }
        return (files, "\(filteredSources.count) course files")
    }
}

/// Pending files start checked. A reread is opt-in and applies only to the version shown.
struct MacSourceSelection: Equatable {
    typealias Item = MacSourcesModel.SourceItem
    var excluded = Set<String>()
    var reprocess = [String: String]()
    // A pending file can be checked explicitly even when the automatic
    // update would leave it out, e.g. it has no week in its name.
    var requested = [String: String]()

    func checked(_ item: Item, row: SourceInspectionData.Row?) -> Bool {
        includes(item) && (row?.included != false || requested[item.id] == item.fingerprint || item.state == "processed")
    }

    func batch(_ rows: [SourceInspectionData.Row]) -> [SourceInspectionData.Row] {
        rows.filter { row in
            guard row.reason != "Not selected", !excluded.contains(row.id) else { return false }
            return row.included || requested[row.id] == row.fingerprint || reprocess[row.id] == row.fingerprint
        }
    }

    func includes(_ item: Item) -> Bool {
        if item.needsProcessing { return !excluded.contains(item.id) }
        return item.state == "processed" && reprocess[item.id] == item.fingerprint
    }

    /// Whether a review is about these files: the same ones wait, and the rest it lists are the rereads
    /// you ticked. Textbooks and supplementary files are listed too, though nothing reads them.
    func matches(pending: [String], rows: [SourceInspectionData.Row], files: [Item]) -> Bool {
        let waiting = Set(pending), extra = Set(files.filter { $0.status == "supplementary" }.map(\.id))
        guard waiting == Set(files.filter(\.needsProcessing).map(\.id)) else { return false }
        let rereads = rows.filter { !waiting.contains($0.id) && !extra.contains($0.id) }
        return rereads.count == reprocess.count && rereads.allSatisfy { reprocess[$0.id] == $0.fingerprint }
    }

    func reviewRequest(course: String, files: [Item], refreshCatalog: Bool) -> [String: Any] {
        var request: [String: Any] = ["action": "review", "courseId": course, "refreshCatalog": refreshCatalog]
        if !excluded.isEmpty || !reprocess.isEmpty { request["picked"] = files.filter(includes).map(\.id) }
        if !reprocess.isEmpty { request["reprocess"] = reprocess }
        return request
    }

    mutating func set(_ item: Item, selected: Bool) {
        if item.state == "processed" {
            reprocess[item.id] = selected ? item.fingerprint : nil
        } else if item.needsProcessing {
            requested[item.id] = selected ? item.fingerprint : nil
            if selected { excluded.remove(item.id) } else { excluded.insert(item.id) }
        }
    }

    /// Select all, for the files shown: pending and processed alike. One refused file stops a whole run,
    /// so those are left unticked.
    mutating func set(_ items: [Item], selected: Bool, refused: [String: String]) {
        for item in items where item.selectable { set(item, selected: selected && refused[item.id] == nil) }
    }

    mutating func reconcile(_ files: [Item]) {
        excluded.formIntersection(files.filter(\.needsProcessing).map(\.id))
        requested = requested.filter { id, fingerprint in
            files.contains { $0.id == id && $0.needsProcessing && $0.fingerprint == fingerprint }
        }
        let current = Set(files.filter { $0.state == "processed" && includes($0) }.map(\.id))
        reprocess = reprocess.filter { current.contains($0.key) }
    }
}
