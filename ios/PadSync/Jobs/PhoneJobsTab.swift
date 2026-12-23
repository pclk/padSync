import SwiftUI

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
                PhoneJobDetail(board: board, id: id)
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
                HStack(alignment: .firstTextBaseline, spacing: 12) {
                    Image(systemName: job.symbol).foregroundStyle(job.tint).frame(width: 22)
                    VStack(alignment: .leading, spacing: 4) {
                        Text(job.heading(app.library)).font(.headline).lineLimit(2)
                        Text(job.subtitle).font(.subheadline).foregroundStyle(Color.quiet).lineLimit(2)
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
    var subtitle: String {
        if let error { return state + " · " + error }
        if !course { return state + " · " + question }
        return ongoing ? detail : state + " · " + updatedAt.formatted(date: .abbreviated, time: .shortened)
    }
    var symbol: String {
        if status == "error" { return "exclamationmark.circle" }
        if paused == true { return "pause.circle" }
        switch kind {
        case "sources": return "folder"
        case "pipeline": return "graduationcap"
        case "chat": return "bubble.left.and.bubble.right"
        default: return "sparkles"
        }
    }
    var tint: Color {
        if status == "error" { return .red }
        if paused == true || reason != nil || limit != nil { return .warning }
        return ongoing ? .brand : .quiet
    }
}

struct JobProgress: View {
    let job: PhoneJob
    var body: some View {
        if let done = job.progress?.done, let total = job.progress?.total, total > 0 {
            ProgressView(value: Double(done), total: Double(total))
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

private struct NewCourseJob: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    let board: PhoneJobs
    let started: (String) -> Void
    @State private var courseID = ""
    @State private var target = "mac"
    @State private var action = "scan"
    @State private var error: String?
    @State private var requestID = UUID()

    var body: some View {
        let courses = app.library.snapshot.folders.filter { $0.courseCode != nil }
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
                    }
                    Section {
                        Picker("Action", selection: $action) {
                            Label("Scan folder", systemImage: "folder").tag("scan")
                            Label("Process pending files", systemImage: "doc.text").tag("process")
                        }.pickerStyle(.inline).labelsHidden()
                    } footer: {
                        Text(action == "scan"
                             ? "Update the file list from your Mac, including linked downloads and any automatic week assignments."
                             : "Use the selected desktop’s settings for eligible new, changed and failed files. Assisted mode prepares a plan for review in Sources.")
                    }
                    Section {
                        Picker("Use settings from", selection: $target) {
                            Text("Mac app").tag("mac")
                            Text("Desktop browser").tag("browser")
                        }
                    } footer: {
                        Text(target == "mac" ? "The Mac needs to be awake and signed in. The bridge can open padSync in the background."
                             : "Keep padSync open in the signed-in desktop browser that should publish the results. The Mac still runs the job.")
                    }
                    if let error { Text(error).foregroundStyle(.red) }
                    Button {
                        Task { await start() }
                    } label: {
                        HStack {
                            Text(action == "scan" ? "Start scan" : "Start processing").bold()
                            if board.sending { ProgressView() }
                        }.frame(maxWidth: .infinity)
                    }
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
