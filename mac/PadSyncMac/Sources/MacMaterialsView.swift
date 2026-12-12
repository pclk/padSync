import SwiftUI
import WebKit

struct MaterialsReview: Decodable {
    struct Proposal: Decodable {
        struct Concept: Decodable, Identifiable {
            let id, label: String
            let week: Int?
        }
        let id: String
        let concepts: [Concept]
        let added: [String]
    }
    struct Preset: Decodable, Identifiable {
        struct Estimate: Decodable {
            let minutes, calls, inputTokens, outputTokens: [Int]
        }
        let id, label, model: String
        let commentary, fullBooks: Bool
        let estimate: Estimate
    }
    let selected: String
    let presets: [Preset]
    let topics: Int
    let weeks: [Int]
    let pending: [String]
    let proposal: Proposal?
    let refresh: Bool
    let notes, last, scan: String?
}

extension WebController {
    /// Bring up the shared job service on a cold launch without attaching or navigating a visible view.
    func materials(_ request: [String: Any]) async throws -> String {
        if !hasStarted || (!web.isLoading && web.url == nil) { await start() }
        for _ in 0..<50 {
            try Task.checkCancellation()
            if let url = web.url, Server.isServer(url),
               (try? await web.evaluateJavaScript("typeof window.padsyncMaterials === 'function'") as? Bool) == true {
                let result = try await web.callAsyncJavaScript("""
                    const timeout = new Promise((_, reject) => setTimeout(() =>
                      reject(new Error("No response. Reload to check the job before trying again.")), 20000));
                    try {
                      const data = await Promise.race([window.padsyncMaterials(request), timeout]);
                      return {json: JSON.stringify(data ?? null)};
                    } catch (error) { return {error: String(error.message || error)}; }
                    """, arguments: ["request": request], in: nil, contentWorld: .page) as? [String: String]
                if let json = result?["json"] { return json }
                throw MaterialsError(message: result?["error"] ?? "Couldn’t read the course response.")
            }
            try await Task.sleep(for: .milliseconds(200))
        }
        throw MaterialsError(message: "Course jobs are unavailable. Check your connection and sign-in, then retry.")
    }

    private struct MaterialsError: LocalizedError {
        let message: String
        var errorDescription: String? { message }
    }
}

struct MacMaterialsView: View {
    let model: MacSourcesModel
    let web: WebController
    let advanced: () -> Void
    @State private var review: MaterialsReview?
    @State private var selected = ""
    @State private var keep = Set<String>()
    @State private var note = ""
    @State private var error: String?
    @State private var submitting = false
    @State private var revision = 0

    private var course: String { model.selectedCourseId }
    private var job: MacSourcesModel.ActiveJob? { model.runningJob(courseId: course) }
    private var pending: [MacSourcesModel.SourceItem] {
        (model.sourcesByCourse[course] ?? []).filter { ["new", "changed", "failed"].contains($0.state) }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                HStack {
                    Text(model.selectedCourse?.courseCode ?? "").font(Pad.font(18, .semibold))
                    Spacer()
                    Button("Scan folder") { send("scan") }.disabled(job != nil || submitting || review == nil)
                }
                DisclosureGroup(pending.count == 1 ? "1 file to process" : "\(pending.count) files to process") {
                    ForEach(pending) { file in
                        HStack {
                            Text(file.path).lineLimit(2)
                            Spacer()
                            Text(file.state.capitalized).foregroundStyle(Pad.textMuted)
                        }.font(Pad.xs).padding(.top, 4)
                    }
                }
                if let error {
                    PadInlineError(message: error)
                    Button("Retry") {
                        if job == nil && review == nil { web.reload() }
                        revision += 1
                    }.disabled(submitting)
                }
                if let job {
                    HStack {
                        Text(job.runningLabel).font(Pad.smMedium)
                        Text(job.status == "away" ? "Waiting for the Mac bridge" : job.status.capitalized)
                        Spacer()
                        Button("Cancel job") { send("cancel", ["jobId": job.id]) }.disabled(submitting)
                    }
                    if let total = job.progressTotal, total > 0 {
                        ProgressView(value: Double(job.progressDone ?? 0), total: Double(total))
                    }
                    Text("You can close this window while the job runs.").foregroundStyle(Pad.textMuted)
                } else if let review {
                    controls(review).disabled(submitting || error != nil)
                } else if error == nil {
                    HStack { ProgressView().controlSize(.small); Text("Checking course jobs…") }
                }
            }.frame(maxWidth: .infinity, alignment: .leading).padding(22)
        }
        Divider()
        HStack {
            Button("Advanced options in web view", action: advanced)
            Spacer()
            if submitting { ProgressView().controlSize(.small) }
            Button("Reload") { revision += 1 }
        }.disabled(submitting).padding(14)
        .task(id: "\(revision)-\(job?.id ?? "")") { await load() }
        .onChange(of: pending.map(\.id)) { _, _ in revision += 1 }
        .onChange(of: model.currentMaterials.topics.map(\.id)) { _, _ in revision += 1 }
    }

    @ViewBuilder private func controls(_ data: MaterialsReview) -> some View {
        if let notes = data.notes { PadInlineError(message: notes) }
        if data.refresh {
            Text("Review changes to existing pages, handwriting or cards before continuing.")
            Button("Preview changes in web view", action: advanced).buttonStyle(.pad(.primary))
        } else if let proposal = data.proposal {
            Text("\(proposal.added.count) new concepts").font(Pad.smMedium)
            List(proposal.concepts) { concept in
                let label = "\(concept.id)   \(concept.label)" + (concept.week.map { " · Week \($0)" } ?? "")
                if proposal.added.contains(concept.id) {
                    Toggle(label, isOn: Binding(get: { keep.contains(concept.id) }, set: { on in
                        if on { keep.insert(concept.id) } else { keep.remove(concept.id) }
                    }))
                } else { Text(label).foregroundStyle(Pad.textMuted) }
            }.frame(height: 180).listStyle(.inset)
            HStack {
                TextField("What should change?", text: $note)
                Button("Ask again") { send("concepts", ["note": note, "jobId": proposal.id]) }
                    .disabled(note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                Button("Dismiss") { send("dismiss", ["jobId": proposal.id]) }
                Button("Approve \(keep.count)") { send("approve", ["jobId": proposal.id, "keep": Array(keep)]) }
                    .buttonStyle(.pad(.primary, small: true))
            }
        } else {
            HStack {
                Text("\(data.topics) approved topics").font(Pad.smMedium)
                Spacer()
                Button(data.topics == 0 ? "Propose concepts" : "Look for new concepts") { send("concepts") }
            }
            if Set(data.pending) != Set(pending.map(\.id)) || data.topics < model.currentMaterials.topics.count {
                Text("The course is still syncing. Reload when the files and topics are up to date.")
            } else if data.topics > 0 && !pending.isEmpty {
                Picker("Processing preset", selection: $selected) {
                    ForEach(data.presets) { preset in Text(preset.label).tag(preset.id) }
                }.pickerStyle(.segmented)
                if let preset = data.presets.first(where: { $0.id == selected }) {
                    let estimate = preset.estimate
                    VStack(alignment: .leading, spacing: 8) {
                        Text(preset.model).font(Pad.smMedium)
                        Text((preset.commentary ? "Include explanations and summaries." : "Source passages only.") +
                             (preset.fullBooks ? " Read full textbooks." : " Read relevant book sections."))
                        Text("About \(range(estimate.minutes)) min · \(range(estimate.calls)) calls")
                        Text("Estimated tokens · \(range(estimate.inputTokens)) input · \(range(estimate.outputTokens)) output")
                            .font(Pad.xs).foregroundStyle(Pad.textMuted)
                    }.padding(14).frame(maxWidth: .infinity, alignment: .leading).padCard()
                    Button(pending.count == 1 ? "Update pages from 1 file" : "Update pages from \(pending.count) files") {
                        send("process", ["preset": selected, "pending": data.pending])
                    }.buttonStyle(.pad(.primary))
                }
            } else if !data.weeks.isEmpty {
                Button("Render all pages again") { send("pages") }
            }
        }
        if let last = data.last { Text(last).font(Pad.xs) }
        if let scan = data.scan { Text(scan).font(Pad.xs).foregroundStyle(Pad.textMuted) }
    }

    private func range(_ values: [Int]) -> String {
        values.first == values.last ? (values.first?.formatted() ?? "—") : values.map { $0.formatted() }.joined(separator: "–")
    }

    private func load() async {
        error = nil
        do {
            let json = try await web.materials(["action": "review", "courseId": course])
            try Task.checkCancellation()
            let data = try JSONDecoder().decode(MaterialsReview.self, from: Data(json.utf8))
            if data.proposal?.id != review?.proposal?.id {
                keep = Set(data.proposal?.added ?? [])
                note = ""
            }
            selected = data.selected
            review = data
        } catch { if !Task.isCancelled { self.error = error.localizedDescription } }
    }

    private func send(_ action: String, _ arguments: [String: Any] = [:]) {
        guard !submitting else { return }
        submitting = true
        let request = arguments.merging(["action": action, "courseId": course]) { _, value in value }
        Task {
            defer { submitting = false }
            do {
                _ = try await web.materials(request)
                revision += 1
            } catch { self.error = error.localizedDescription }
        }
    }
}
