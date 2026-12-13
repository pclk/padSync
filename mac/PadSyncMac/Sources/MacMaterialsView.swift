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
    struct Account: Decodable, Identifiable {
        struct Model: Decodable, Identifiable { let id, label: String }
        let id, label, quota: String
        let detail: String?
        let models: [Model]
    }
    struct Run: Decodable, Identifiable {
        struct Usage: Decodable {
            let input, output, calls, reported: Int
            let cached, reasoning: Int?
        }
        let id, kind: String
        let model, effort: String?
        let at: Double
        let usage: Usage
    }
    struct Preset: Decodable, Identifiable {
        struct Estimate: Decodable {
            struct Maths: Decodable { let input, output: Int }
            let minutes, calls, inputTokens, outputTokens: [Int]
            let sourceTokens, writingCalls: Int
            let reasoningTokens: Int?
            let mathsTokens: Maths
        }
        let id, label, model, effort: String
        let account, modelId, cost, suggestion: String?
        let efforts: [String]
        let commentary, fullBooks, smallParts, plainFirst: Bool
        let custom, followsPipeline, recommended: Bool
        let estimate: Estimate
    }
    let accounts: [Account]
    let recent: [Run]
    let fallback: Bool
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
    @State private var excluded = Set<String>()
    @State private var refreshing = false
    @State private var refreshCatalog = true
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

    private var picked: [String] { pending.map(\.id).filter { !excluded.contains($0) } }
    private var busy: Bool { submitting || refreshing }
    private func matches(_ data: MaterialsReview) -> Bool {
        Set(data.pending) == Set(pending.map(\.id)) && data.topics >= model.currentMaterials.topics.count
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                HStack {
                    Text(model.selectedCourse?.courseCode ?? "").font(Pad.font(18, .semibold))
                    Spacer()
                    Button("Scan folder") { send("scan") }.disabled(job != nil || busy || review == nil)
                }
                DisclosureGroup("\(picked.count) of \(pending.count) files selected") {
                    if !pending.isEmpty {
                        HStack {
                            Button("Select all") { excluded = [] }
                            Button("Clear selection") { excluded = Set(pending.map(\.id)) }
                            Spacer()
                        }.padding(.vertical, 4)
                    }
                    ForEach(pending) { file in
                        HStack {
                            Toggle(isOn: Binding(get: { !excluded.contains(file.id) }, set: { on in
                                if on { excluded.remove(file.id) } else { excluded.insert(file.id) }
                            })) { Text(file.path).lineLimit(2) }
                            Spacer()
                            Text(file.state.capitalized).foregroundStyle(Pad.textMuted)
                        }.font(Pad.xs).padding(.top, 4)
                    }
                }.disabled(job != nil || submitting)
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
                    controls(review).disabled(busy || error != nil)
                } else if error == nil {
                    HStack { ProgressView().controlSize(.small); Text("Checking course jobs…") }
                }
            }.frame(maxWidth: .infinity, alignment: .leading).padding(22)
        }
        Divider()
        HStack {
            Button("Reload") { refreshCatalog = true; revision += 1 }
            if busy { ProgressView().controlSize(.small) }
            Spacer()
            if let data = review, job == nil, !data.refresh, data.proposal == nil,
               data.topics > 0, !pending.isEmpty, matches(data) {
                Button(picked.count == 1 ? "Update pages from 1 file" : "Update pages from \(picked.count) files") {
                    send("process", ["preset": data.selected, "pending": data.pending, "picked": picked])
                }.buttonStyle(.pad(.primary)).disabled(picked.isEmpty || error != nil)
            }
        }.disabled(busy).padding(14)
        .task(id: "\(revision)-\(job?.id ?? "")") { await load() }
        .onChange(of: pending.map(\.id)) { _, ids in
            excluded.formIntersection(ids)
            revision += 1
        }
        .onChange(of: excluded) { _, _ in revision += 1 }
        .onChange(of: model.currentMaterials.topics.map(\.id)) { _, _ in revision += 1 }
    }

    @ViewBuilder private func controls(_ data: MaterialsReview) -> some View {
        if let notes = data.notes { PadInlineError(message: notes) }
        MacProcessingView(data: data, count: picked.count) { preset, change in
            send("configure", ["preset": preset, "change": change, "picked": picked])
        }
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
            if !matches(data) {
                Text("The course is still syncing. Reload when the files and topics are up to date.")
            } else if pending.isEmpty && !data.weeks.isEmpty {
                Button("Render all pages again") { send("pages") }
            }
        }
        if let last = data.last { Text(last).font(Pad.xs) }
        if let scan = data.scan { Text(scan).font(Pad.xs).foregroundStyle(Pad.textMuted) }
    }

    private func load() async {
        error = nil
        refreshing = true
        defer { if !Task.isCancelled { refreshing = false } }
        do {
            var request: [String: Any] = ["action": "review", "courseId": course, "refreshCatalog": refreshCatalog]
            if !excluded.isEmpty { request["picked"] = picked }
            let json = try await web.materials(request)
            try Task.checkCancellation()
            let data = try JSONDecoder().decode(MaterialsReview.self, from: Data(json.utf8))
            if data.proposal?.id != review?.proposal?.id {
                keep = Set(data.proposal?.added ?? [])
                note = ""
            }
            refreshCatalog = false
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
                let json = try await web.materials(request)
                if action == "configure" {
                    review = try JSONDecoder().decode(MaterialsReview.self, from: Data(json.utf8))
                } else {
                    if action == "process" { excluded = [] }
                    revision += 1
                }
            } catch { self.error = error.localizedDescription }
        }
    }
}
