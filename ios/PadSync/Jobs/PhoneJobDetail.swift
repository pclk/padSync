import GRDB
import SwiftUI

struct PhoneJobDetail: View {
    @Environment(AppModel.self) private var app
    let board: PhoneJobs
    let id: String
    let visible: Bool
    let started: (String) -> Void
    @State private var activity: PhoneJobActivity?
    @State private var activityError = false
    @State private var showingFiles = false
    @State private var retrying = false
    @State private var preview = false
    @State private var stop = false
    @State private var issue: String?

    private struct ActivityKey: Equatable {
        let status: String
        let updatedAt: Date
    }

    var body: some View {
        let current = board.jobs.first { $0.id == id }
        List {
            JobConnection(board: board)
            if let job = current {
                summary(job)
                if let issue { Text(issue).foregroundStyle(.red) }
                if board.sending { ProgressView("Sending…") }
                if job.course {
                    if activityError {
                        Button("Reload file and activity details", systemImage: "arrow.clockwise") {
                            Task { await loadActivity(job) }
                        }
                    }
                    if let activity, activity.status == job.status {
                        JobActivitySections(job: job, activity: activity, showingFiles: $showingFiles)
                    } else if !activityError {
                        ProgressView("Loading activity…")
                    }
                }
                if job.canDirect {
                    RunControls(job: job, board: board, update: { post("workspace", $0) })
                        .disabled(!board.available)
                }
                if job.writesPages && job.status != "uploading" {
                    Button("Preview study pages", systemImage: "doc.text.magnifyingglass") { preview = true }
                        .sheet(isPresented: $preview) {
                            CoursePipelinePreview(job: .init(id: id, kind: job.kind, status: job.status, updatedAt: job.updatedAt),
                                                  showWeekControls: false)
                        }
                }
                if !job.subtasks.isEmpty {
                    Section("Helpers") {
                        ForEach(job.subtasks) { helper in
                            VStack(alignment: .leading, spacing: 4) {
                                Text(helper.title)
                                Text(PhoneJob.displayName(helper.model) + " · " + (helper.stopping ? "Stopping…" : helper.status.capitalized))
                                    .font(.footnote).foregroundStyle(Color.quiet)
                                if !helper.stopping {
                                    Button("Stop helper", role: .destructive) { post("subtasks/\(helper.id)/cancel") }
                                        .tint(Color.jobDestructive)
                                        .accessibilityLabel("Stop \(helper.title)")
                                }
                            }
                        }
                    }.disabled(!board.available)
                }
            } else if board.issue == nil {
                ContentUnavailableView("Job no longer in the queue", systemImage: "clock",
                    description: Text("Pull down to check recent activity."))
            }
        }
        .refreshable { await board.refresh() }
        .navigationTitle("Job details").navigationBarTitleDisplayMode(.inline)
        .sheet(isPresented: $showingFiles) {
            NavigationStack {
                if let job = current, let files = activity?.files {
                    JobFilesView(job: job, files: files)
                        .toolbar { Button("Done") { showingFiles = false } }
                } else {
                    ContentUnavailableView("Job no longer available", systemImage: "clock")
                }
            }
        }
        .task(id: current.flatMap { visible && $0.course ? ActivityKey(status: $0.status, updatedAt: $0.updatedAt) : nil }) {
            guard visible, let job = current, job.course else { return }
            await loadActivity(job)
        }
    }

    private func loadActivity(_ job: PhoneJob) async {
        do {
            var detail = try await board.activity(id: job.id, includeFiles: activity?.status != job.status)
            guard !Task.isCancelled else { return }
            // A transition during the two reads needs the next overview and its new file snapshot.
            guard detail.status == job.status else { board.hinted = true; return }
            if detail.files == nil { detail.files = activity?.files }
            activity = detail
            activityError = false
        } catch {
            if !Task.isCancelled { activityError = true }
        }
    }

    private func post(_ action: String, _ body: [String: Any] = [:]) {
        issue = nil
        Task {
            do { try await board.send("/api/jobs/\(id)/" + action, body) }
            catch { issue = error.localizedDescription }
        }
    }

    @ViewBuilder private func summary(_ job: PhoneJob) -> some View {
        Section {
            VStack(alignment: .leading, spacing: 12) {
                HStack(spacing: 12) {
                    JobIcon(job: job)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(job.heading(app.library)).font(.headline)
                        JobState(job: job)
                    }
                }
                if !job.course {
                    Text(job.question).font(.callout).textSelection(.enabled)
                } else if let progress = job.progress {
                    VStack(alignment: .leading, spacing: 3) {
                        if let file = progress.file { Text(file).font(.callout.weight(.medium)) }
                        let task = progress.task ?? progress.caption
                        if task != progress.file { Text(task).font(.subheadline).foregroundStyle(Color.quiet) }
                    }
                }
                if let message = job.progress?.message, message != "Manually paused" {
                    Text(message).foregroundStyle(Color.warning)
                }
                if let error = job.error { Text(error).foregroundStyle(Color.jobDestructive).textSelection(.enabled) }
                if job.status == "error" {
                    Text(job.recoveryAdvice).font(.callout).foregroundStyle(Color.quiet)
                    if job.retryAction != nil {
                        Button { retrying = true } label: {
                            HStack {
                                Image(systemName: "arrow.clockwise")
                                Text("Retry").fontWeight(.semibold)
                            }.frame(maxWidth: .infinity).foregroundStyle(Color(uiColor: .systemBackground))
                        }
                        .buttonStyle(.borderedProminent).controlSize(.large)
                        .disabled(!board.available || (job.selectedCount != nil && activity == nil && !activityError))
                        .sheet(isPresented: $retrying) {
                            NewCourseJob(board: board, retrying: job, selection: job.selectedCount == nil ? [:] : activity?.selection ?? [:]) { newID in
                                retrying = false
                                started(newID)
                            }
                        }
                    }
                }
                if job.status == "uploading", let target = job.target {
                    Text(target == "mac" ? "Open padSync on your Mac if it doesn’t start automatically."
                         : "Open padSync in a signed-in desktop browser to prepare this request.")
                        .font(.callout).foregroundStyle(Color.quiet)
                } else if job.status == "queued", let last = board.snapshot?.bridgeSeenAt, last.timeIntervalSinceNow < -120 {
                    Text("Check that your Mac is awake and the bridge is running.").foregroundStyle(Color.warning)
                }
                JobProgress(job: job)
                if job.active {
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 12) { actions(job) }
                        VStack(spacing: 8) { actions(job) }
                    }
                    .controlSize(.large).disabled(!board.available)
                }
            }
            .padding(.vertical, 6)
            .alignmentGuide(.listRowSeparatorLeading) { _ in 0 }
            DisclosureGroup(job.summaryTitle) {
                if let model = job.modelName { LabeledContent("Model", value: model) }
                if let calls = job.calls { LabeledContent("Calls", value: calls.formatted()) }
                if job.input != nil || job.outputTokens != nil {
                    LabeledContent("Reported tokens", value: ((job.input ?? 0) + (job.outputTokens ?? 0)).formatted())
                }
                LabeledContent("Requested", value: job.createdAt.formatted())
                LabeledContent("Last update", value: job.updatedAt.formatted())
                if let last = board.snapshot?.bridgeSeenAt { LabeledContent("Mac last seen", value: last.formatted()) }
                if job.kind == "pipeline" { Text(job.question).font(.footnote).textSelection(.enabled) }
                Text(id).font(.caption.monospaced()).textSelection(.enabled)
            }
        }
        if job.course && job.status == "done" {
            Text(job.pipelineStep == "plan" ? "Review the source plan in Sources to continue."
                 : "Check Sources for results and any changes awaiting review. The desktop publishes them when connected.")
                .font(.callout).foregroundStyle(Color.quiet)
        }
    }

    @ViewBuilder private func actions(_ job: PhoneJob) -> some View {
        if job.canDirect {
            let paused = job.paused == true
            Button {
                post("workspace", ["paused": !paused])
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: paused ? "play.fill" : "pause.fill")
                    Text(paused ? "Resume" : "Pause").fontWeight(.semibold)
                }
                .fixedSize().frame(maxWidth: .infinity).foregroundStyle(Color(uiColor: .systemBackground))
            }
            .buttonStyle(.borderedProminent)
            .accessibilityHint(paused ? "Continue this run" : "Pause after current calls finish")
        }
        Button(role: .destructive) { stop = true } label: {
            Text("Cancel job").fixedSize().frame(maxWidth: .infinity).foregroundStyle(Color.jobDestructive)
        }
        .buttonStyle(.bordered).tint(.red)
        .confirmationDialog("Cancel this job?", isPresented: $stop, titleVisibility: .visible) {
            Button("Cancel job", role: .destructive) { post("cancel") }
            Button("Keep job", role: .cancel) {}
        } message: {
            Text("This stops the remaining work. Anything already published stays in your library.")
        }
    }
}

private struct RunControls: View {
    @Environment(AppModel.self) private var app
    let job: PhoneJob
    let board: PhoneJobs
    let update: ([String: Any]) -> Void
    @State private var weeks: [Int] = []
    @State private var week = 1
    @State private var note: String?
    @State private var calls = ""
    @State private var tokens = ""
    @State private var pickingModel = false

    var body: some View {
        Section {
            if let reason = job.reason, job.limit == nil {
                if reason != job.progress?.message { Text(reason).foregroundStyle(Color.warning) }
                Button("Retry now", systemImage: "arrow.clockwise") {
                    update(["paused": false, "retryToken": UUID().uuidString])
                }
            }
            if let failed = job.progress?.failed, failed > 0 {
                DisclosureGroup(failed == 1 ? "1 failed file" : "\(failed) failed files") {
                    ForEach(Array((job.failures ?? []).enumerated()), id: \.offset) { _, file in
                        VStack(alignment: .leading) {
                            Text(file.name)
                            Text(file.error).font(.footnote).foregroundStyle(Color.quiet)
                        }
                    }
                }
                if job.reading == true {
                    Toggle("Retry once after reading", isOn: Binding(
                        get: { job.retryFailed == true }, set: { update(["retryFailed": $0]) }))
                }
            }
            Button {
                pickingModel = true
            } label: {
                LabeledContent("Change model", value: job.modelName ?? "Auto")
            }
            .sheet(isPresented: $pickingModel) { RunModelPicker(board: board, id: job.id) }
        } header: {
            Text("This run")
        } footer: {
            if job.reason != nil && job.paused == true { Text("Retry now also lifts the manual pause.") }
        }
        limits
        if job.writesPages { writing }
    }

    @ViewBuilder private var limits: some View {
        let validCalls = calls.isEmpty || (0...10000).contains(Int(calls) ?? -1)
        let validTokens = tokens.isEmpty || (0...1000000000).contains(Int(tokens) ?? -1)
        Section {
            DisclosureGroup(job.limit == nil ? "Run limits" : "Change \(job.limit!) limit") {
                LabeledContent("Calls") {
                    TextField("Call limit", text: $calls, prompt: Text(limitText(job.maxCalls)))
                }
                LabeledContent("Tokens") {
                    TextField("Token limit", text: $tokens, prompt: Text(limitText(job.maxTokens)))
                }
                if !validCalls || !validTokens {
                    Text("Use 0–10,000 calls and 0–1,000,000,000 tokens.").foregroundStyle(Color.warning)
                }
                Text("Leave blank to keep the current limit. Enter 0 for unlimited. Active calls can finish.")
                    .font(.footnote).foregroundStyle(Color.quiet)
                Button("Apply limits") {
                    var changes: [String: Any] = [:]
                    changes["maxCalls"] = Int(calls)
                    changes["maxTokens"] = Int(tokens)
                    update(changes)
                    calls = ""
                    tokens = ""
                }
                .disabled(!validCalls || !validTokens || (calls.isEmpty && tokens.isEmpty))
            }
            .multilineTextAlignment(.trailing).keyboardType(.numberPad)
        }
    }

    private func limitText(_ value: Int?) -> String {
        guard let value else { return "Course setting" }
        return value == 0 ? "Unlimited" : value.formatted()
    }

    @ViewBuilder private var writing: some View {
        Section {
            if weeks.isEmpty {
                Stepper("Week \(max(1, week))", value: $week, in: 1...100)
            } else {
                Picker("Week", selection: $week) {
                    ForEach(weeks, id: \.self) { Text("Week \($0)").tag($0) }
                }
            }
            let skipped = job.skip?.contains(week) == true
            if skipped {
                Button("Restore week \(week)") { changeSkip(false) }
            } else {
                if job.priority == week {
                    Button("Clear priority for week \(week)") { update(["priority": NSNull()]) }
                } else {
                    Button("Write week \(week) next") { update(["priority": week]) }
                }
                Button("Skip writing week \(week)") { changeSkip(true) }
            }
            if let skip = job.skip, !skip.isEmpty {
                Text((skip.count == 1 ? "Skipping week " : "Skipping weeks ") + skip.sorted().map(String.init).joined(separator: ", ")).font(.footnote)
            }
            TextField("Instructions for upcoming weeks", text: Binding(
                get: { note ?? job.instructions ?? "" }, set: { note = $0 }), axis: .vertical)
                .lineLimit(2...6)
            if (note?.utf16.count ?? 0) > 4000 { Text("Use up to 4,000 characters.").foregroundStyle(Color.warning) }
            Button("Save instructions") {
                update(["instructions": note ?? ""])
                note = nil
            }.disabled(note == nil || (note?.utf16.count ?? 0) > 4000)
        } header: {
            Text("Upcoming pages")
        } footer: {
            Text("These choices affect weeks still waiting to be written. They leave the file selection unchanged.")
        }
        .task(id: job.notebookId) {
            let id = job.notebookId
            let values = try? await app.database.writer.read { db in
                try Entity.fetchOne(db, key: id)?.data["course"]?["concepts"]?.array?.compactMap { $0["week"]?.int }
            }
            weeks = Set((values ?? []).map(Int.init).filter { $0 > 0 } + (job.skip ?? [])).sorted()
            week = job.priority ?? weeks.first ?? 1
        }
    }

    private func changeSkip(_ skip: Bool) {
        update(["weekChange": ["week": week, "skip": skip] as [String: Any]])
    }
}

private struct RunModelPicker: View {
    @Environment(\.dismiss) private var dismiss
    let board: PhoneJobs
    let id: String
    @State private var models: [PhoneJobs.Model]?
    @State private var selected: PhoneJobs.Model?
    @State private var effort = ""
    @State private var error: String?
    @State private var search = ""

    var body: some View {
        NavigationStack {
            List {
                JobConnection(board: board)
                if let error { Text(error).foregroundStyle(.red) }
                if let selected {
                    Section {
                        Label(selected.label, systemImage: "checkmark.circle.fill").foregroundStyle(Color.brand)
                        if !selected.efforts.isEmpty {
                            Picker("Reasoning effort", selection: $effort) {
                                Text("Auto").tag("")
                                ForEach(selected.efforts, id: \.self) { Text($0.capitalized).tag($0) }
                            }
                        }
                        Button("Use for this run") {
                            var route: [String: Any] = ["primary": selected.id, "mechanical": "primary", "fallbacks": [], "separateReview": false]
                            if !effort.isEmpty { route["effort"] = effort }
                            apply(route)
                        }
                        Button("Choose another model") { self.selected = nil; effort = "" }
                    } footer: {
                        Text("Waiting and future calls use this model, including image reading. This clears fallback models for this run. Active calls finish as before.")
                    }
                } else {
                    if let models {
                        let job = board.jobs.first { $0.id == id }
                        let current = job.flatMap { PhoneJobs.selectedID(for: $0, in: models) }
                        let matches = models.filter { search.isEmpty || $0.label.localizedStandardContains(search) }
                        Section {
                            ForEach(matches) { model in
                                Button {
                                    selected = model
                                } label: {
                                    HStack {
                                        VStack(alignment: .leading, spacing: 3) {
                                            Text(model.name).font(.headline).foregroundStyle(Color.primary)
                                            Text(model.login).font(.subheadline).foregroundStyle(Color.quiet)
                                        }
                                        Spacer()
                                        if current == model.id {
                                            Image(systemName: "checkmark").fontWeight(.semibold)
                                        }
                                    }
                                }
                                .accessibilityAddTraits(current == model.id ? .isSelected : [])
                            }
                            if models.isEmpty { Text("Check the model logins on your Mac.") }
                            else if matches.isEmpty { ContentUnavailableView.search(text: search) }
                        }
                        if job?.primary != nil {
                            Button("Restore original models") { apply(NSNull()) }
                        }
                    } else if error == nil {
                        ProgressView("Loading models…")
                    } else {
                        Button("Reload models") { Task { await load() } }
                    }
                }
            }
            .disabled(board.sending)
            .navigationTitle("Model for this run").navigationBarTitleDisplayMode(.inline)
            .searchable(text: $search, prompt: "Find a model or login")
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() } } }
            .task { await load() }
        }
    }

    private func load() async {
        error = nil
        do { models = try await board.models() }
        catch { self.error = error.localizedDescription }
    }

    private func apply(_ routing: Any) {
        Task {
            do {
                try await board.send("/api/jobs/\(id)/workspace", ["routing": routing])
                dismiss()
            } catch { self.error = error.localizedDescription }
        }
    }
}
