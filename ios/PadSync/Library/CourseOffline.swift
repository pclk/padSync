import Foundation
import GRDB
import Observation
import PadModel
import SwiftUI
import WebKit

/// A course for offline study on this device (plan 6.4, port of src/lib/course-offline.ts): its
/// notebooks, pages, cards, PDF backgrounds and small course originals. Readiness comes from what this
/// device holds, so a PDF added later, or one the download couldn't get, is named. The record is
/// kept in this device's meta under the web's key; nothing here syncs. The iPhone’s Jobs tab controls the Mac queue.
@MainActor @Observable
final class CourseOffline: Identifiable {
    struct MissingPdf: Sendable, Equatable, Identifiable {
        var documentId: String
        var name: String
        var notebookId: String
        var notebookTitle: String
        var reason: String?
        var id: String { documentId }
    }

    struct Readiness: Sendable, Equatable {
        enum Status: String, Sendable { case notDownloaded = "not_downloaded", downloading, partial, ready }
        var status: Status
        var notebooksTotal = 0, notebooksReady = 0
        var pdfsTotal = 0, pdfsReady = 0
        var missing: [MissingPdf] = []
        var cardsTotal = 0, cardsReady = 0
        var downloadedAt: Date?
    }

    struct Job: Sendable, Equatable, Identifiable {
        var id: String
        var kind: String
        var status: String
        var updatedAt: Date?
    }

    let courseId: String
    private(set) var sources: [CourseSource] = []
    private(set) var readiness: Readiness?
    private(set) var progress: (done: Int, total: Int, current: String?)?
    private(set) var jobs: [Job] = []
    struct Activity: Identifiable, Sendable {
        let id: String
        let title: String
        let code: String
    }
    private(set) var activities: [Activity] = []
    @ObservationIgnored private var task: Task<Void, Never>?
    @ObservationIgnored private let database: AppDatabase
    @ObservationIgnored private let sync: SyncEngine
    @ObservationIgnored var fetchPdf: (String) async throws -> Void
    @ObservationIgnored var hasPdf: (String) -> Bool

    init(courseId: String, database: AppDatabase, sync: SyncEngine) {
        self.courseId = courseId
        self.database = database
        self.sync = sync
        fetchPdf = { id in try await PDFStore.shared.prefetch(id) }
        hasPdf = { id in PDFFiles.hasLocalFile(id) }
    }

    nonisolated static func recordKey(_ courseId: String) -> String { "course-offline:\(courseId)" }

    /// The course's notebooks (any depth, books aside), their live pages' PDFs, its cards and states.
    nonisolated static func contents(_ db: Database, courseId: String) throws -> (notebooks: [(id: String, title: String)], withPages: Set<String>, anyPages: Bool,
                                                                                pdfs: [(documentId: String, name: String, notebookId: String)], cards: [String], stateParents: Set<String>) {
        var parents: [String: String] = [:]
        for row in try Row.fetchAll(db, sql: "SELECT id, json_extract(data, '$.folderId') AS parent FROM entity WHERE kind = 'folder' AND deleted = 0") {
            parents[row["id"]] = (row["parent"] as String?) ?? ""
        }
        func inside(_ id: String?) -> Bool {
            var seen = Set<String>(), at = id
            while let x = at, !x.isEmpty, !seen.contains(x) {
                if x == courseId { return true }
                seen.insert(x)
                at = parents[x]
            }
            return false
        }
        var notebooks: [(String, String)] = []
        for row in try Row.fetchAll(db, sql: "SELECT id, data FROM entity WHERE kind = 'notebook' AND deleted = 0") {
            let nb = LibraryNotebook(id: row["id"], data: (try? JSONValue.parse(row["data"] as Data)) ?? .null)
            if !nb.onShelf && inside(nb.folderId) { notebooks.append((nb.id, nb.title)) }
        }
        let ids = Set(notebooks.map(\.0))
        var withPages = Set<String>()
        var pdfs: [(String, String, String)] = []
        var seenPdf = Set<String>()
        var anyPages = false
        for row in try Row.fetchAll(db, sql: """
            SELECT notebookId, json_extract(data, '$.pdf.documentId') AS doc, json_extract(data, '$.pdf.name') AS name FROM entity
            WHERE kind = 'section' AND deleted = 0 AND coalesce(json_extract(data, '$.orphaned'), 0) = 0
            """) {
            let nb: String = row["notebookId"]
            guard ids.contains(nb) else { continue }
            anyPages = true
            withPages.insert(nb)
            if let doc = row["doc"] as String?, !seenPdf.contains(doc) {
                seenPdf.insert(doc)
                pdfs.append((doc, (row["name"] as String?) ?? doc, nb))
            }
        }
        var cards: [String] = []
        var states = Set<String>()
        for row in try Row.fetchAll(db, sql: "SELECT id, kind, notebookId, parentId FROM entity WHERE kind IN ('card', 'cardstate') AND deleted = 0") {
            let nb: String = row["notebookId"]
            guard ids.contains(nb) || nb == courseId else { continue }
            if row["kind"] as String == "card" { cards.append(row["id"]) } else { states.insert(row["parentId"]) }
        }
        return (notebooks, withPages, anyPages, pdfs, cards, states)
    }

    /// The layout revisions of every printed page in these notebooks, as the editor numbers them.
    nonisolated static func printedRevisions(_ db: Database, notebookIds: [String]) throws -> [String] {
        var out: [String] = []
        for id in notebookIds {
            for (i, s) in try AppDatabase.liveSections(db, notebookId: id).enumerated() where LayoutRevision.hasPrintedContent(s.data) {
                out.append(LayoutRevision.revision(s.data, index: i))
            }
        }
        return out
    }

    nonisolated static func originals(_ db: Database, courseId: String) throws -> [CourseSource] {
        guard let course = try Entity.fetchOne(db, key: courseId), course.kind == .folder, !course.deleted,
              let code = course.data["course"]?["code"]?.string else { return [] }
        return try Entity.fetchAll(db, sql: "SELECT * FROM entity WHERE kind = 'source' AND notebookId = ? AND deleted = 0",
                                   arguments: [courseId])
            .compactMap { CourseSource($0, code: code) }
            .sorted { $0.path.localizedStandardCompare($1.path) == .orderedAscending }
    }

    /// `inspectCourseReadiness`.
    func inspect() async {
        let courseId = courseId
        guard let (c, record, files) = try? await database.writer.read({ db in
            (try Self.contents(db, courseId: courseId), try AppDatabase.meta(db, Self.recordKey(courseId)),
             try Self.originals(db, courseId: courseId))
        }) else { return }
        sources = files
        let titles = Dictionary(c.notebooks.map { ($0.id, $0.title) }, uniquingKeysWith: { a, _ in a })
        activities = (try? await database.writer.read { db in
            try Row.fetchAll(db, sql: """
                SELECT id, notebookId, json_extract(data, '$.title') AS title, json_extract(data, '$.html.tool') AS code
                FROM entity WHERE kind = 'section' AND deleted = 0 AND json_extract(data, '$.html.tool') IS NOT NULL
                AND json_extract(data, '$.orphaned') IS NULL ORDER BY notebookId, json_extract(data, '$.order')
                """).compactMap { row -> Activity? in
                    guard let book = titles[row["notebookId"] as String], let code = row["code"] as String? else { return nil }
                    return Activity(id: row["id"], title: book + " · " + ((row["title"] as String?) ?? "Activity"), code: code)
                }
        }) ?? []
        var all = c.pdfs.map { MissingPdf(documentId: $0.documentId, name: $0.name, notebookId: $0.notebookId, notebookTitle: titles[$0.notebookId] ?? "Untitled") }
            .sorted { Library.localeCompare($0.notebookTitle, $1.notebookTitle) != 0 ? Library.localeCompare($0.notebookTitle, $1.notebookTitle) < 0 : Library.localeCompare($0.name, $1.name) < 0 }
        var seen = Set(all.map(\.documentId))
        for file in files {
            guard let id = file.documentId, seen.insert(id).inserted else { continue }
            all.append(MissingPdf(documentId: id, name: file.path, notebookId: courseId, notebookTitle: "Sources"))
        }
        let failures = record?["failures"]?.object ?? [:]
        let missing = all.filter { !hasPdf($0.documentId) }.map { p -> MissingPdf in
            var p = p
            p.reason = failures[p.documentId]?.string
            return p
        }
        let status: Readiness.Status = record == nil ? .notDownloaded : record?["state"]?.string == "downloading" && task != nil ? .downloading : missing.isEmpty ? .ready : .partial
        readiness = Readiness(status: status, notebooksTotal: c.notebooks.count,
                              notebooksReady: c.notebooks.filter { c.withPages.contains($0.id) || !c.anyPages }.count,
                              pdfsTotal: all.count, pdfsReady: all.count - missing.count, missing: missing,
                              cardsTotal: c.cards.count, cardsReady: c.cards.filter { c.stateParents.contains($0) }.count,
                              downloadedAt: record?["downloadedAt"]?.double.map { Date(timeIntervalSince1970: $0 / 1000) })
    }

    /// `downloadCourseOffline`: rows first (a sync), then each PDF not here yet, one at a time.
    /// Cancelling keeps what's done; a failure is named; full storage stops the rest. Retrying
    /// fetches only what's still missing.
    func download() {
        guard task == nil else { return }
        let key = Self.recordKey(courseId)
        let now: @Sendable () -> Int64 = { Int64(Date.now.timeIntervalSince1970 * 1000) }
        task = Task {
            let previous = try? await database.writer.read { try AppDatabase.meta($0, key) }
            try? await database.writer.write { try AppDatabase.setMeta($0, key, .object(["state": "downloading", "startedAt": .int(now())])) }
            readiness?.status = .downloading
            var failures: [String: JSONValue] = [:]
            sync.requestSync(after: 0, reason: "course download")
            await inspect()
            let todo = readiness?.missing ?? []
            progress = (0, todo.count, nil)
            var done = 0
            for (i, p) in todo.enumerated() {
                if Task.isCancelled { break }
                progress = (done, todo.count, p.name)
                do {
                    try await fetchPdf(p.documentId)
                    done += 1
                } catch {
                    if Task.isCancelled { break }
                    let full = (error as NSError).code == NSFileWriteOutOfSpaceError || error.localizedDescription.localizedCaseInsensitiveContains("space")
                    if full {
                        for rest in todo[i...] { failures[rest.documentId] = "This device's storage is full" }
                        break
                    }
                    failures[p.documentId] = .string(error.localizedDescription)
                }
                progress = (done, todo.count, nil)
            }
            // The printed pages' canonical layouts (plan 4.3), so an offline page draws exactly as
            // the Mac laid it out, not this iPad's fallback layout.
            if !Task.isCancelled, let ids = try? await database.writer.read({ db in try Self.contents(db, courseId: self.courseId).notebooks.map(\.id) }) {
                let revs = (try? await database.writer.read { db in try Self.printedRevisions(db, notebookIds: ids) }) ?? []
                let wanted = revs.filter { LayoutArtifacts.cached($0) == nil }
                if !wanted.isEmpty, let have = await LayoutArtifacts.have(wanted, transport: HTTPTransport()) {
                    let fetch = wanted.filter { have[$0] != nil }
                    progress = (0, fetch.count, "Page layouts")
                    for (k, rev) in fetch.enumerated() where !Task.isCancelled {
                        _ = await LayoutArtifacts.load(rev, transport: HTTPTransport())
                        progress = (k + 1, fetch.count, "Page layouts")
                    }
                }
            }
            let record: JSONValue = .object(["state": "done", "startedAt": previous?["startedAt"] ?? .int(now()), "downloadedAt": .int(now()), "failures": .object(failures)])
            try? await database.writer.write { try AppDatabase.setMeta($0, key, record) }
            progress = nil
            task = nil
            await inspect()
        }
    }

    func cancel() { task?.cancel() }
    var busy: Bool { task != nil }

    /// `forgetCourseOffline`: no longer counted as downloaded (its PDFs stay until evicted).
    func forget() async {
        let key = Self.recordKey(courseId)
        try? await database.writer.write { try $0.execute(sql: "DELETE FROM meta WHERE key = ?", arguments: [key]) }
        await inspect()
    }

    /// The course's recent jobs on the Mac (read-only, plan 6.4): what's queued or running.
    func loadJobs() async {
        var comps = URLComponents()
        comps.path = "/api/jobs"
        comps.queryItems = [URLQueryItem(name: "notebookId", value: courseId)]
        guard let (data, res) = try? await URLSession.shared.data(for: await Server.request(comps.string!)),
              (res as? HTTPURLResponse)?.statusCode == 200, let json = try? JSONValue.parse(data) else { return }
        jobs = (json["jobs"]?.array ?? []).compactMap { j in
            guard let id = j["id"]?.string, let status = j["status"]?.string else { return nil }
            return Job(id: id, kind: j["kind"]?.string ?? "job", status: status, updatedAt: j["updatedAt"]?.string.flatMap(ISO8601DateFormatter.flexible))
        }
    }
}

/// On a course folder: offline readiness, Download for offline with progress, what's missing and
/// why, and recent Mac jobs for the course.
struct CourseBar: View {
    @Environment(AppModel.self) private var model
    let courseId: String
    @State private var course: CourseOffline?
    @State private var activity: CourseOffline.Activity?
    @State private var previewJob: CourseOffline.Job?
    @State private var showMissing = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let course, let r = course.readiness {
                HStack(spacing: 12) {
                    Image(systemName: icon(r.status)).foregroundStyle(r.status == .ready ? .green : .secondary).font(.title3)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(title(r)).font(.headline)
                        Text("\(r.notebooksReady)/\(r.notebooksTotal) notebooks · \(r.pdfsReady)/\(r.pdfsTotal) PDFs · \(r.cardsTotal) cards")
                            .font(.footnote).foregroundStyle(.secondary).monospacedDigit()
                    }
                    Spacer()
                    if let p = course.progress {
                        ProgressView(value: Double(p.done), total: Double(max(1, p.total))).frame(width: 120)
                        Button("Cancel") { course.cancel() }
                    } else if r.status == .notDownloaded {
                        Button("Download for offline", systemImage: "arrow.down.circle") { course.download() }.buttonStyle(.borderedProminent)
                    } else if !r.missing.isEmpty {
                        Button("Get missing", systemImage: "arrow.clockwise") { course.download() }.buttonStyle(.bordered)
                    }
                    Menu {
                        if !r.missing.isEmpty { Button("What's missing", systemImage: "list.bullet") { showMissing = true } }
                        if r.status != .notDownloaded { Button("Don't keep offline", systemImage: "xmark.circle") { Task { await course.forget() } } }
                        Text(model.isPhone ? "Start and manage course work in Jobs." : "Manage course jobs on your Mac or iPhone.")
                    } label: { Image(systemName: "ellipsis.circle").font(.title3) }
                    .accessibilityLabel("Course options")
                }
                if let current = course.progress?.current { Text("Downloading \(current)…").font(.caption).foregroundStyle(.secondary) }
                Button("Sources (\(course.sources.count))", systemImage: "doc.on.doc") { model.sourceCourse = course }
                    .buttonStyle(.bordered)
                    .accessibilityIdentifier("course-sources")
                if !course.activities.isEmpty {
                    Menu {
                        ForEach(course.activities) { item in
                            Button(item.title) { activity = item }
                        }
                    } label: { Label("Study activities (\(course.activities.count))", systemImage: "slider.horizontal.3") }
                }
                if let pipeline = course.jobs.first(where: { $0.kind == "pipeline" }) {
                    Button("Preview study pages", systemImage: "doc.text.magnifyingglass") { previewJob = pipeline }
                }
                let active = course.jobs.filter { ["queued", "running"].contains($0.status) }
                ForEach(active) { j in
                    Label("On your Mac: \(j.kind) \(j.status == "running" ? "running" : "waiting")", systemImage: "desktopcomputer")
                        .font(.footnote).foregroundStyle(.secondary)
                }
            } else {
                ProgressView()
            }
        }
        .padding(14)
        .background(Color(uiColor: .secondarySystemGroupedBackground), in: .rect(cornerRadius: 16))
        .sheet(item: $activity) { item in
            NavigationStack {
                CourseDraftView(html: item.code, activity: true)
                    .navigationTitle(item.title)
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar { Button("Done") { activity = nil } }
            }
        }
        .sheet(item: $previewJob) { job in
            CoursePipelinePreview(job: job)
        }
        .sheet(isPresented: $showMissing) {
            NavigationStack {
                List(course?.readiness?.missing ?? []) { p in
                    VStack(alignment: .leading) {
                        Text(p.name)
                        Text("\(p.notebookTitle)\(p.reason.map { " · \($0)" } ?? "")").font(.footnote).foregroundStyle(.secondary)
                    }
                }
                .navigationTitle("Not on this iPad")
                .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { showMissing = false } } }
            }
        }
        .task(id: courseId) {
            let c = CourseOffline(courseId: courseId, database: model.database, sync: model.sync)
            course = c
            await c.inspect()
            while !Task.isCancelled {
                await c.loadJobs()
                try? await Task.sleep(for: .seconds(30))
            }
        }
        .task(id: model.sync.lastSyncedAt) { await course?.inspect() }
    }

    private func icon(_ s: CourseOffline.Readiness.Status) -> String {
        switch s {
        case .ready: "checkmark.icloud"
        case .partial: "exclamationmark.icloud"
        case .downloading: "arrow.down.circle"
        case .notDownloaded: "icloud"
        }
    }

    private func title(_ r: CourseOffline.Readiness) -> String {
        switch r.status {
        case .ready: "Available offline"
        case .partial: "\(r.missing.count) PDF\(r.missing.count == 1 ? "" : "s") not on this iPad"
        case .downloading: "Downloading…"
        case .notDownloaded: "Not downloaded for offline"
        }
    }
}

struct CoursePipelinePreview: View {
    struct Delta: Decodable {
        struct Row: Decodable { let key: String; let data: String; let revision: Int }
        let rows: [Row]
    }
    struct Snapshot: Decodable {
        struct Page: Decodable { let doc: String; let week: Int; let title: String; let html: String; let provisional: Bool? }
        let page: Page
        let warnings: [String]
        let state: String
        var ready: Bool { state == "ready" && page.provisional != true }
    }
    struct Controls: Codable {
        var paused = false
        var priority: Int?
        var skip: [Int] = []
        var instructions = ""
    }
    @Environment(\.dismiss) private var dismiss
    let job: CourseOffline.Job
    var showWeekControls = true
    @State private var pages: [String: Snapshot] = [:]
    @State private var selection: String?
    @State private var controls = Controls()
    @State private var week = 1
    @State private var note = ""
    @State private var message = ""
    @State private var sendingReview = false
    @State private var cursor = 0
    /// Pictures of the pages looked at so far, by the name the page gives them.
    @State private var pictures: [String: String] = [:]
    private var path: String { "/api/jobs/\(job.id)/workspace" }

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading) {
                if showWeekControls && ["queued", "running"].contains(job.status) {
                    HStack {
                        Stepper("Week \(week)", value: $week, in: 1...100)
                        Button("Write next") { Task { await direct() } }.buttonStyle(.bordered)
                    }
                    TextField("Optional instructions for upcoming weeks", text: $note).textFieldStyle(.roundedBorder)
                }
                if !message.isEmpty { Text(message).font(.footnote) }
                if let item = selection.flatMap({ pages[$0] }) ?? pages.values.sorted(by: { $0.page.doc < $1.page.doc }).first {
                    Menu {
                        ForEach(pages.keys.sorted(), id: \.self) { doc in
                            Button(pages[doc]?.page.title ?? doc) { selection = doc }
                        }
                    } label: { Label(item.page.title, systemImage: "chevron.down") }
                    Text(!item.ready ? "Draft · awaiting checks" : "Checked · open the notebook to study once synced")
                        .font(.footnote).foregroundStyle(.secondary)
                    ForEach(item.warnings, id: \.self) { Text($0).font(.footnote).foregroundStyle(.orange) }
                    let canReview = ["queued", "running"].contains(job.status) && item.ready
                    if showWeekControls && canReview {
                        ViewThatFits(in: .horizontal) {
                            HStack { reviewButtons(item.page.doc) }
                            VStack { reviewButtons(item.page.doc) }
                        }.buttonStyle(.bordered).disabled(sendingReview)
                    }
                    CourseDraftView(html: RunPictures.page(item.page.html, with: pictures))
                        .task(id: item.page.html) { await loadPictures(item.page.html) }
                    if !showWeekControls && canReview {
                        Divider()
                        ViewThatFits(in: .horizontal) {
                            HStack(spacing: 8) { phoneActions(item.page.doc) }
                            VStack(spacing: 8) { phoneActions(item.page.doc) }
                        }
                        .controlSize(.large).disabled(sendingReview)
                    }
                } else {
                    ContentUnavailableView("No pages yet", systemImage: "doc.text", description: Text("Pages appear as the Mac writes them."))
                }
            }
            .padding().navigationTitle("Study pages").navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("Done") { dismiss() } }
            .task(id: job.status) {
                repeat {
                    await refresh()
                    if !["queued", "running"].contains(job.status) { break }
                    try? await Task.sleep(for: .seconds(4))
                } while !Task.isCancelled
            }
        }
    }

    @ViewBuilder private func reviewButtons(_ doc: String) -> some View {
        Button("Approve page") { Task { await review(doc, "approve") } }
        Button("Hold for review") { Task { await review(doc, "hold") } }
    }

    @ViewBuilder private func phoneActions(_ doc: String) -> some View {
        Button(role: .destructive) { Task { await review(doc, "reject") } } label: {
            Text("Reject").fixedSize().frame(maxWidth: .infinity).foregroundStyle(Color.jobDestructive)
        }.buttonStyle(.bordered).tint(.red).accessibilityLabel("Reject revision")
        Button { Task { await review(doc, "hold") } } label: {
            Text("Hold").fixedSize().frame(maxWidth: .infinity)
        }.buttonStyle(.bordered).tint(Color.quiet).accessibilityLabel("Hold for review")
        Button { Task { await review(doc, "approve") } } label: {
            Label("Approve", systemImage: "checkmark").fixedSize().frame(maxWidth: .infinity)
                .foregroundStyle(Color(uiColor: .systemBackground))
        }.buttonStyle(.borderedProminent).tint(Color.brand).accessibilityLabel("Approve page")
    }

    private func refresh() async {
        do {
            let (data, response) = try await URLSession.shared.data(for: await Server.request(path + "?since=\(cursor)"))
            guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
            let decoder = JSONDecoder()
            for row in try decoder.decode(Delta.self, from: data).rows {
                let bytes = Data(row.data.utf8)
                if row.key == "control" { controls = try decoder.decode(Controls.self, from: bytes) }
                else if row.key.hasPrefix("page/") {
                    let item = try decoder.decode(Snapshot.self, from: bytes)
                    pages[item.page.doc] = item
                }
                cursor = row.revision
            }
        } catch { message = "Unable to refresh previews. Check your connection." }
    }

    /// A run's page names its pictures; the server has them apart from it.
    private func loadPictures(_ html: String) async {
        var missing = RunPictures.names(in: html).filter { pictures[$0] == nil }
        while !missing.isEmpty, !Task.isCancelled {
            let names = missing.prefix(RunPictures.batch).joined(separator: ",")
            guard let (data, response) = try? await URLSession.shared.data(for: await Server.request("/api/jobs/\(job.id)/pictures?ids=\(names)")),
                  (response as? HTTPURLResponse)?.statusCode == 200,
                  let answer = try? JSONDecoder().decode(RunPictures.Answer.self, from: data), !answer.pictures.isEmpty
            else {
                if !Task.isCancelled { message = "Some of this page's pictures couldn't be loaded." }
                return
            }
            pictures.merge(answer.pictures.mapValues(\.url)) { _, new in new }
            missing.removeAll { pictures[$0] != nil }
        }
    }

    private func review(_ doc: String, _ decision: String) async {
        guard !sendingReview else { return }
        sendingReview = true
        defer { sendingReview = false }
        var request = await Server.request(path)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONEncoder().encode(["reviews": [doc: decision]])
        if let (_, response) = try? await URLSession.shared.data(for: request), (response as? HTTPURLResponse)?.statusCode == 200 {
            message = "Decision sent. Changes to existing notebooks require review in Sources."
        } else { message = "Run unavailable. Review changes in Sources." }
    }

    private func direct() async {
        var request = await Server.request(path)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var patch: [String: Any] = ["priority": week]
        if !note.isEmpty { patch["instructions"] = note }
        request.httpBody = try? JSONSerialization.data(withJSONObject: patch)
        if let (_, response) = try? await URLSession.shared.data(for: request), (response as? HTTPURLResponse)?.statusCode == 200 {
            message = "Requested week \(week) next if still queued."
            note = ""
        } else { message = "Could not change this run. It may have finished." }
    }
}

/// Draft markup has not passed publication checks. Keep it isolated from signed-in pages.
private struct CourseDraftView: UIViewRepresentable {
    let html: String
    var activity = false
    final class Coordinator: NSObject, WKNavigationDelegate {
        var last = ""
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                     decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
            decisionHandler(action.request.url?.scheme == "about" ? .allow : .cancel)
        }
    }
    func makeCoordinator() -> Coordinator { Coordinator() }
    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.defaultWebpagePreferences.allowsContentJavaScript = activity
        let view = WKWebView(frame: .zero, configuration: config)
        view.navigationDelegate = context.coordinator
        return view
    }
    func updateUIView(_ view: WKWebView, context: Context) {
        guard context.coordinator.last != html else { return }
        context.coordinator.last = html
        // Run only explicitly opened, published activities. No cookies, message handlers,
        // external resources, frames or navigation into the signed-in app.
        let scripts = activity ? "script-src 'unsafe-inline';" : ""
        view.loadHTMLString("""
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; \(scripts) img-src data: blob:; media-src data: blob:; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        \(html)
        """, baseURL: nil)
    }
}
