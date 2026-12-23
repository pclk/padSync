import GRDB
import SwiftUI

extension Color {
    /// System red on its own tinted background is too faint in both appearances.
    static let jobDestructive = Color(UIColor { $0.userInterfaceStyle == .dark
        ? UIColor(padHex: 0xFFA6A1) : UIColor(padHex: 0xB42318) })
}

struct PhoneJobsTab: View {
    @Environment(AppModel.self) private var app
    @Environment(\.scenePhase) private var scene
    let selected: Bool
    @State private var board = PhoneJobs()
    @State private var starting = false
    @State private var path: [String] = []
    @State private var filter = "all"
    @State private var search = ""

    private var signedIn: Bool { Account.shared.session != nil || Server.testSession != nil }
    private var visible: Bool { selected && signedIn && scene == .active }
    private var matching: [PhoneJob] {
        board.jobs.filter { job in
            (filter == "all" || (filter == "course" ? job.course : !job.course)) &&
            (search.isEmpty || [job.heading(app.library), job.question, job.state].contains { $0.localizedStandardContains(search) })
        }
    }

    var body: some View {
        NavigationStack(path: $path) {
            Group {
                if signedIn {
                    queue
                } else {
                    List {
                        Text("Sign in with the same account as your Mac to manage jobs.")
                        AccountSection()
                    }
                }
            }
            .navigationTitle("Jobs")
            .navigationDestination(for: String.self) { id in
                PhoneJobDetail(board: board, id: id) { path = [$0] }
            }
            .toolbar {
                if signedIn {
                    ToolbarItem(placement: .primaryAction) {
                        Button("New course job", systemImage: "plus") { starting = true }
                            .disabled(!board.available)
                    }
                }
            }
            .sheet(isPresented: $starting) {
                NewCourseJob(board: board) { id in
                    starting = false
                    path.append(id)
                }
            }
        }
        .tint(Color.brand)
        .task(id: visible) {
            guard visible else { return }
            app.visibleJobs = board
            await board.watch()
        }
    }

    private var queue: some View {
        let active = matching.filter(\.ongoing)
        let recent = matching.filter { !$0.ongoing }
        return List {
            JobConnection(board: board)
            if board.snapshot == nil && board.issue == nil {
                ProgressView("Loading jobs…")
            } else if board.snapshot != nil {
                if !board.jobs.isEmpty {
                    Picker("Show jobs", selection: $filter) {
                        Text("All").tag("all")
                        Text("Courses").tag("course")
                        Text("Chat & AI").tag("other")
                    }
                    .pickerStyle(.segmented)
                    .listRowInsets(EdgeInsets())
                    .listRowBackground(Color.clear)
                }
                if active.isEmpty && recent.isEmpty {
                    if !search.isEmpty || filter != "all" {
                        ContentUnavailableView.search(text: search.isEmpty ? "this category" : search)
                    } else {
                        ContentUnavailableView {
                            Label("No jobs yet", systemImage: "list.bullet.rectangle")
                        } actions: {
                            Button("Start a course job") { starting = true }.disabled(!board.available)
                        }
                    }
                }
                if !active.isEmpty {
                    Section("In progress") { jobRows(active) }
                }
                if !recent.isEmpty {
                    Section("Recent") { jobRows(recent) }
                }
            }
        }
        .searchable(text: $search, prompt: "Search jobs")
        .refreshable { await board.refresh() }
    }

    @ViewBuilder private func jobRows(_ jobs: [PhoneJob]) -> some View {
        ForEach(jobs) { job in
            NavigationLink(value: job.id) {
                HStack(alignment: .top, spacing: 12) {
                    JobIcon(job: job)
                    VStack(alignment: .leading, spacing: 4) {
                        Text(job.heading(app.library)).font(.headline).lineLimit(2)
                        JobState(job: job)
                        if let subtitle = job.subtitle {
                            Text(subtitle).font(.subheadline).foregroundStyle(Color.quiet).lineLimit(2)
                        }
                        JobProgress(job: job)
                    }
                }.padding(.vertical, 4)
            }
        }
    }
}

extension PhoneJob {
    @MainActor func heading(_ library: LibraryModel) -> String {
        if course, let code = library.folderMap[notebookId]?.courseCode { return code + " · " + title }
        if let notebook = library.notebook(notebookId) { return title + " · " + notebook.title }
        return course && kind == "pipeline" ? question : title
    }
    var subtitle: String? {
        if let error { return error }
        if !course { return question }
        return progress?.file ?? progress?.task ?? progress?.caption
    }
    var appearance: (symbol: String, tint: Color) {
        switch state {
        case "Failed": return ("exclamationmark.triangle.fill", .jobDestructive)
        case "Paused", "Pausing", "Usage paused", "Limit reached": return ("pause.fill", .warning)
        case "Running", "Helpers running": return ("play.fill", .brand)
        case "Finished": return ("checkmark", .quiet)
        case "Cancelled": return ("xmark", .quiet)
        default: return ("clock", .quiet)
        }
    }
}

struct JobIcon: View {
    let job: PhoneJob
    var body: some View {
        Image(systemName: job.appearance.symbol)
            .font(.subheadline.weight(.semibold)).foregroundStyle(job.appearance.tint)
            .frame(width: 34, height: 34).background(job.appearance.tint.opacity(0.11), in: Circle())
            .accessibilityHidden(true)
    }
}

struct JobState: View {
    let job: PhoneJob
    var body: some View {
        HStack(spacing: 6) {
            Text(job.state).fontWeight(.semibold).foregroundStyle(job.appearance.tint)
            if let position = job.progress?.position {
                Text("· " + position)
            } else if !job.ongoing {
                Text("· \(job.updatedAt.formatted(.dateTime.month().day().hour().minute()))")
            }
        }.font(.subheadline).foregroundStyle(Color.quiet)
    }
}

struct JobProgress: View {
    let job: PhoneJob
    var body: some View {
        if let done = job.progress?.done, let total = job.progress?.total, total > 0 {
            ProgressView(value: Double(done), total: Double(total))
                .tint(job.appearance.tint).padding(.top, 4)
                .accessibilityLabel("Current stage")
                .accessibilityValue("\(done) of \(total) finished")
        }
    }
}

struct JobConnection: View {
    let board: PhoneJobs
    var body: some View {
        if let issue = board.issue {
            Section {
                Label(issue, systemImage: "wifi.exclamationmark").foregroundStyle(Color.warning)
                Button("Retry") { Task { await board.refresh() } }
            }
        }
    }
}

struct NewCourseJob: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    let board: PhoneJobs
    let started: (String) -> Void
    @State private var courseID = ""
    @State private var target = "mac"
    @State private var action = "scan"
    @State private var error: String?
    @State private var requestID = UUID()

    init(board: PhoneJobs, retrying job: PhoneJob? = nil, started: @escaping (String) -> Void) {
        self.board = board
        self.started = started
        _courseID = State(initialValue: job?.notebookId ?? "")
        _target = State(initialValue: job?.target ?? "mac")
        _action = State(initialValue: job?.retryAction ?? "scan")
    }

    var body: some View {
        let library = app.library.snapshot
        let courses = library.folders.filter { $0.courseCode != nil && (!library.archivedIds.contains($0.id) || $0.id == courseID) }
            .sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
        let busy = board.jobs.contains { $0.course && $0.notebookId == courseID && $0.active }
        NavigationStack {
            Form {
                JobConnection(board: board)
                if courses.isEmpty {
                    ContentUnavailableView("No courses yet", systemImage: "graduationcap",
                        description: Text("Set up a course on your Mac and let both devices sync."))
                    Button("Sync now") { app.sync.wake(reason: "manual") }
                } else {
                    Section {
                        Picker("Course", selection: $courseID) {
                            Text("Choose a course").tag("")
                            ForEach(courses) { course in
                                Text(course.name).tag(course.id)
                            }
                        }
                        if busy { Text("This course already has a job in progress.").foregroundStyle(Color.warning) }
                        if !courseID.isEmpty, !courses.contains(where: { $0.id == courseID }) {
                            Text("Course unavailable. Sync your library or choose another course.").foregroundStyle(Color.warning)
                        }
                    }
                    Section {
                        Picker("Action", selection: $action) {
                            Label("Scan folder", systemImage: "folder").tag("scan")
                            Label("Process pending files", systemImage: "doc.text").tag("process")
                        }.pickerStyle(.inline).labelsHidden()
                        if action == "process", !courseID.isEmpty {
                            PendingFiles(courseID: courseID).id(courseID)
                        }
                    } footer: {
                        Text(action == "scan"
                             ? "Refresh the file list, linked downloads and automatic week assignments from your Mac."
                             : "Your desktop checks which files are eligible. Assisted mode prepares a plan for review in Sources.")
                    }
                    Section {
                        Picker("Use settings from", selection: $target) {
                            Text("Mac app").tag("mac")
                            Text("Desktop browser").tag("browser")
                        }
                        if board.issue != nil {
                            Label("Mac status unavailable", systemImage: "wifi.exclamationmark").foregroundStyle(Color.warning)
                        } else if let last = board.snapshot?.bridgeSeenAt {
                            if last.timeIntervalSinceNow > -120 {
                                Label("Mac active recently", systemImage: "desktopcomputer").foregroundStyle(Color.brand)
                            } else {
                                Label("Mac last seen \(last.formatted(.relative(presentation: .named)))", systemImage: "clock")
                                    .foregroundStyle(Color.warning)
                            }
                        } else {
                            Label("Waiting for Mac to connect", systemImage: "clock").foregroundStyle(Color.warning)
                        }
                    } footer: {
                        Text(target == "mac" ? "Jobs wait until your Mac is awake and signed in."
                             : "Keep the signed-in desktop tab open. Your Mac runs the job.")
                    }
                    if let error { Text(error).foregroundStyle(.red) }
                    Button {
                        Task { await start() }
                    } label: {
                        HStack {
                            Text(action == "scan" ? "Start scan" : "Start processing").bold()
                            if board.sending { ProgressView() }
                        }.frame(maxWidth: .infinity).foregroundStyle(Color(uiColor: .systemBackground))
                    }
                    .buttonStyle(.borderedProminent).controlSize(.large).tint(Color.brand)
                    .listRowBackground(Color.clear).listRowInsets(EdgeInsets())
                    .disabled(busy || !board.available || !courses.contains { $0.id == courseID })
                }
            }
            .disabled(board.sending)
            .navigationTitle("New course job").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(board.sending) } }
            .interactiveDismissDisabled(board.sending)
            .onChange(of: [courseID, action, target]) { requestID = UUID(); error = nil }
        }
    }

    private func start() async {
        let id = requestID.uuidString.lowercased()
        error = nil
        do {
            try await board.send("/api/jobs/course-requests", ["courseId": courseID, "target": target, "action": action, "requestId": id])
            started("job_" + id)
        } catch {
            self.error = error.localizedDescription
        }
    }
}

/// Mirrors pendingFiles in sources.ts. The desktop applies its own week and
/// file filters, so a stale or empty local count must never block a request.
private struct PendingFiles: View {
    @Environment(AppModel.self) private var app
    let courseID: String
    @State private var counts: [String: Int]?
    @State private var failed = false

    var body: some View {
        Group {
            if let counts {
                let total = counts.values.reduce(0, +)
                VStack(alignment: .leading, spacing: 4) {
                    Text(total == 1 ? "1 pending file" : "\(total) pending files").font(.headline)
                    if total > 0 {
                        Text(["new", "changed", "failed"].compactMap { state in
                            counts[state].map { "\($0) \(state)" }
                        }.joined(separator: " · ")).font(.subheadline).foregroundStyle(Color.quiet)
                    } else {
                        Text("No pending files synced. Scan the folder to look for changes.").font(.footnote)
                    }
                }
            } else if failed {
                Text("File count unavailable. Check Sources on your Mac.").foregroundStyle(Color.warning)
            } else {
                ProgressView("Checking synced files…")
            }
        }
        .task(id: app.sync.lastSyncedAt) {
            let id = courseID
            do {
                let result = try await app.database.writer.read { db in
                    let rows = try Row.fetchAll(db, sql: """
                        SELECT json_extract(data, '$.state') AS state, count(*) AS n FROM entity
                        WHERE kind = 'source' AND notebookId = ? AND deleted = 0
                        GROUP BY state HAVING state IN ('new', 'changed', 'failed')
                        """, arguments: [id])
                    return Dictionary(uniqueKeysWithValues: rows.map { ($0["state"] as String, $0["n"] as Int) })
                }
                if !Task.isCancelled { counts = result }
            } catch {
                if !Task.isCancelled { counts = nil; failed = true }
            }
        }
    }
}
