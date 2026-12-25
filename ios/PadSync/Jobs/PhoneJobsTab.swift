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
                PhoneJobDetail(board: board, id: id, visible: visible) { path = [$0] }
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

    @State private var files: [PhoneCourseFile]?
    @State private var picked: [String: String]
    @State private var picking = false
    @State private var readFailed = false
    private var selection: PhoneCourseSelection {
        PhoneCourseSelection(files ?? [], picked: picked)
    }

    init(board: PhoneJobs, retrying job: PhoneJob? = nil, selection: [String: String] = [:], started: @escaping (String) -> Void) {
        self.board = board
        self.started = started
        _courseID = State(initialValue: job?.notebookId ?? "")
        _target = State(initialValue: job?.target ?? "mac")
        _action = State(initialValue: job?.selectedCount != nil ? "selected" : job?.retryAction ?? "scan")
        _picked = State(initialValue: selection)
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
                            Label("Process selected files", systemImage: "checklist").tag("selected")
                        }.pickerStyle(.inline).labelsHidden()
                        if action != "scan", !courseID.isEmpty { fileSummary }
                    } footer: {
                        Text(action == "scan"
                             ? "Refresh the file list, linked downloads and automatic week assignments from your Mac."
                             : action == "selected" ? "This run uses only your selection. The Mac checks holds and page ranges. Assisted mode prepares a plan for review."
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
                            Text(startTitle).bold()
                            if board.sending { ProgressView() }
                        }.frame(maxWidth: .infinity).foregroundStyle(Color(uiColor: .systemBackground))
                    }
                    .buttonStyle(.borderedProminent).controlSize(.large).tint(Color.brand)
                    .listRowBackground(Color.clear).listRowInsets(EdgeInsets())
                    .disabled((action == "selected" && !selection.valid) || busy || !board.available || !courses.contains { $0.id == courseID })
                }
            }
            .disabled(board.sending)
            .navigationTitle("New course job").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(board.sending) } }
            .interactiveDismissDisabled(board.sending)
            .onChange(of: [courseID, action, target]) { requestID = UUID(); error = nil }
            .onChange(of: courseID) { files = nil; picked = [:]; readFailed = false }
            .onChange(of: picked) { requestID = UUID(); error = nil }
            .task(id: FileQuery(course: courseID, sync: app.sync.lastSyncedAt)) { await loadFiles() }
            .sheet(isPresented: $picking) {
                PhoneCourseFilePicker(files: files ?? [], picked: $picked)
            }
        }
    }

    private struct FileQuery: Equatable { let course: String; let sync: Date? }

    private func loadFiles() async {
        let id = courseID
        guard !id.isEmpty else { return }
        do {
            let list = try await app.database.writer.read { db in try PhoneCourseFile.load(db, course: id) }
            guard !Task.isCancelled, courseID == id else { return }
            files = list
            readFailed = false
        } catch {
            guard !Task.isCancelled, courseID == id else { return }
            files = nil
            readFailed = true
        }
    }

    private var startTitle: String {
        if action == "scan" { return "Start scan" }
        if action == "selected" {
            guard selection.valid else { return "Process selected files" }
            return picked.count == 1 ? "Process 1 file" : "Process \(picked.count) files"
        }
        return "Start processing"
    }

    @ViewBuilder private var fileSummary: some View {
        if let files {
            if action == "selected" {
                if files.isEmpty && picked.isEmpty {
                    Text("No synced files available for processing. Check Sources on your Mac or scan the folder.").foregroundStyle(Color.quiet)
                } else {
                    let selection = self.selection
                    let chosen = selection.files
                    Button {
                        picking = true
                    } label: {
                        LabeledContent("Choose files", value: "\(chosen.count) selected")
                    }
                    if selection.stale {
                        Text("Some selected files changed or are unavailable. Open Choose files to review them.").foregroundStyle(Color.warning)
                    } else if picked.count > 1000 {
                        Text("Choose up to 1,000 files per run.").foregroundStyle(Color.warning)
                    }
                    if !chosen.isEmpty {
                        VStack(alignment: .leading, spacing: 5) {
                            ForEach(chosen.prefix(3)) { file in Text(file.path).lineLimit(2) }
                            if chosen.count > 3 { Text("And \(chosen.count - 3) more") }
                            if chosen.contains(where: { $0.state == "processed" }) {
                                Text("Previously processed files will be read again.").foregroundStyle(Color.warning)
                            }
                        }.font(.subheadline).foregroundStyle(Color.quiet)
                    }
                }
            } else {
                let counts = Dictionary(grouping: files.filter(\.needsProcessing), by: \.state).mapValues(\.count)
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
            }
        } else if readFailed {
            Button("Reload synced files") { Task { await loadFiles() } }
        } else {
            ProgressView("Checking synced files…")
        }
    }

    private func start() async {
        let id = requestID.uuidString.lowercased()
        error = nil
        do {
            var payload: [String: Any] = ["courseId": courseID, "target": target, "requestId": id,
                                          "action": action == "scan" ? "scan" : "process"]
            if action == "selected" {
                guard let files = selection.payload else { return }
                payload["files"] = files
            }
            try await board.send("/api/jobs/course-requests", payload)
            started("job_" + id)
        } catch {
            self.error = error.localizedDescription
        }
    }
}
