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
/// - Starts and watches Mac bridge jobs (scan, concepts, process, pages) with `{t: "job"}` socket hints.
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
        var status: String
        var output: String
        var error: String?
        var progressDone: Int?
        var progressTotal: Int?
        var progressStage: String?
        var courseId: String = ""

        var running: Bool { !["done", "error", "cancelled"].contains(status) }
        /// "Updating sources", "Processing sources"… (course-jobs.ts `LABELS`).
        var runningLabel: String {
            switch kind {
            case "scan": "Scanning folder"
            case "concepts": "Proposing concepts"
            case "process": "Processing files"
            case "pages": "Updating page layout"
            default: "Working"
            }
        }
        /// When it has ended: "Folder scanned", or "Could not scan the folder" (L-400, L-039).
        var resultLabel: String {
            let verbs: [String: (String, String)] = [
                "scan": ("Folder scanned", "scan the folder"), "concepts": ("Concepts proposed", "propose concepts"),
                "process": ("Files processed", "process the files"), "pages": ("Page layout updated", "update the page layout"),
            ]
            let v = verbs[kind] ?? ("Finished", "finish")
            switch status {
            case "error": return "Could not \(v.1)"
            case "cancelled": return "Stopped"
            default: return v.0
            }
        }
    }

    private(set) var courses: [LibraryFolder] = []
    private(set) var sourcesByCourse: [String: [SourceItem]] = [:]
    private(set) var activeJob: ActiveJob?
    private(set) var statusError: String?

    var selectedCourseId: String = ""
    var selectedSourceId: String?
    var stateFilter: String = "all"
    var searchQuery: String = ""
    var previewedTextContext: String?

    let chat: MacChatModel

    @ObservationIgnored private let database: AppDatabase
    @ObservationIgnored private let client: MacChatClient
    @ObservationIgnored private var observation: Task<Void, Never>?
    @ObservationIgnored private var jobPollTask: Task<Void, Never>?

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
        jobPollTask?.cancel()
    }

    private func observeSources() {
        let db = database
        observation = Task { [weak self] in
            let stamps = ValueObservation.tracking { raw -> String in
                let row = try Row.fetchOne(
                    raw,
                    sql: "SELECT count(*) AS c, coalesce(max(hlc), '') AS m, coalesce(sum(deleted), 0) AS d FROM entity WHERE kind IN ('folder', 'source')"
                )
                let c: Int = row?["c"] ?? 0
                let m: String = row?["m"] ?? ""
                let d: Int = row?["d"] ?? 0
                return "\(c)|\(m)|\(d)"
            }.removeDuplicates().values(in: db.writer)
            do {
                for try await _ in stamps {
                    let (courseList, grouped) = try await db.writer.read { try Self.read($0) }
                    guard let self else { break }
                    self.courses = courseList
                    self.sourcesByCourse = grouped
                    if self.selectedCourseId.isEmpty, let first = courseList.first {
                        self.selectedCourseId = first.id
                    }
                    if self.selectedSourceId == nil, let firstSrc = self.filteredSources.first {
                        self.selectedSourceId = firstSrc.id
                    }
                }
            } catch {}
        }
    }

    nonisolated static func read(_ db: Database) throws -> ([LibraryFolder], [String: [SourceItem]]) {
        let folderRows = try Entity.fetchAll(db, sql: "SELECT * FROM entity WHERE kind = 'folder' AND deleted = 0")
        let courses = Library.sortFolders(
            folderRows.map { LibraryFolder(id: $0.id, data: $0.data) }.filter { $0.courseCode != nil }
        )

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
        return (courses, grouped)
    }

    /// The running job on a course, for its card, sidebar row and banner.
    func runningJob(courseId: String) -> ActiveJob? {
        guard let job = activeJob, job.running, job.courseId == courseId else { return nil }
        return job
    }

    var selectedCourse: LibraryFolder? {
        courses.first { $0.id == selectedCourseId }
    }

    var filteredSources: [SourceItem] {
        let all = sourcesByCourse[selectedCourseId] ?? []
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return all.filter { item in
            let stateOK = stateFilter == "all" || item.state == stateFilter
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

    /// Parses bridge progress lines like `(3/12) Week 2` or `(4/10) lecture3.pdf` matching `runFraction` in `src/lib/course-jobs.ts`.
    nonisolated static func parseProgress(_ output: String) -> (done: Int, total: Int, stage: String)? {
        let lines = output.components(separatedBy: .newlines)
        for line in lines.reversed() {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            guard trimmed.hasPrefix("("),
                  let slash = trimmed.firstIndex(of: "/"),
                  let close = trimmed.firstIndex(of: ")"),
                  slash < close else { continue }
            let a = trimmed[trimmed.index(after: trimmed.startIndex)..<slash]
            let b = trimmed[trimmed.index(after: slash)..<close]
            guard let idx = Int(a), let total = Int(b), total > 0 else { continue }
            let rest = trimmed[trimmed.index(after: close)...].trimmingCharacters(in: .whitespaces)
            let stage = rest.hasPrefix("Week ") ? "weeks" : "sources"
            return (min(total, max(0, idx - 1)), total, stage)
        }
        return nil
    }

    // MARK: - Pipeline Jobs

    func startJob(kind: String) async {
        guard let course = selectedCourse, let code = course.courseCode else { return }
        statusError = nil
        let body: JSONValue = .object([
            "kind": .string(kind),
            "courseId": .string(course.id),
            "course": .string(code),
            "input": .object([
                "courseId": .string(course.id),
                "course": .string(code),
            ]),
        ])
        do {
            let res = try await client.createJob(body: body)
            let job = res["job"] ?? res
            guard let id = job["id"]?.string else {
                statusError = "Server did not return a job id."
                return
            }
            activeJob = ActiveJob(id: id, kind: kind, status: job["status"]?.string ?? "queued", output: "", courseId: course.id)
            startJobPolling(jobId: id)
        } catch {
            statusError = error.localizedDescription
        }
    }

    func cancelActiveJob() async {
        guard let job = activeJob else { return }
        try? await client.cancelJob(jobId: job.id)
        await pollJob(jobId: job.id)
    }

    func handleJobHint(_ msg: [String: Any]) {
        guard let job = activeJob else { return }
        if let hintId = msg["jobId"] as? String, hintId != job.id { return }
        Task { await pollJob(jobId: job.id) }
    }

    private func startJobPolling(jobId: String) {
        jobPollTask?.cancel()
        jobPollTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { break }
                await self.pollJob(jobId: jobId)
                let st = self.activeJob?.status ?? ""
                if ["done", "error", "cancelled"].contains(st) { break }
                try? await Task.sleep(for: .seconds(3))
            }
        }
    }

    private func pollJob(jobId: String) async {
        guard let res = try? await client.getJob(id: jobId) else { return }
        let job = res["job"] ?? res
        let status = job["status"]?.string ?? "running"
        let output = job["output"]?.string ?? ""
        let err = job["error"]?.string
        let prog = Self.parseProgress(output)
        activeJob = ActiveJob(
            id: jobId,
            kind: activeJob?.kind ?? (job["kind"]?.string ?? "pipeline"),
            status: status,
            output: output,
            error: err,
            progressDone: prog?.done,
            progressTotal: prog?.total,
            progressStage: prog?.stage,
            courseId: activeJob?.courseId ?? (job["courseId"]?.string ?? "")
        )
    }

    private func buildSourceChatContext() -> (files: [JSONValue], label: String) {
        var files: [JSONValue] = []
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
