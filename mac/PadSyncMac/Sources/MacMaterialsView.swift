import PadModel
import SwiftUI
import WebKit

struct MacCourseNotes: Decodable, View {
    let issues, advice, details: [String]

    init(_ page: JSONValue) {
        let summary = page["warningSummary"]
        // Older services sent the review warnings twice, as warnings and scanWarnings.
        let fallback = page.rows("warnings").isEmpty ? page.rows("scanWarnings") : page.rows("warnings")
        issues = (summary?.rows("issues") ?? fallback).compactMap(\.string)
        advice = summary?.rows("advice").compactMap(\.string) ?? []
        details = summary?.rows("details").compactMap(\.string) ?? []
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if !issues.isEmpty { PadInlineError(message: issues.joined(separator: "\n")) }
            if !advice.isEmpty {
                Text(advice.joined(separator: "\n")).foregroundStyle(Pad.amber700)
                DisclosureGroup("View notes (\(details.count))") {
                    Text(details.joined(separator: "\n\n")).foregroundStyle(Pad.textBody)
                }
            }
        }.font(Pad.sm).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct MaterialsReview: Decodable {
    struct ProposalTokens: Decodable {
        let input, output: Int
        var total: String { (input + output).formatted() }
        var breakdown: String { "\(input.formatted()) input · \(output.formatted()) output" }
    }
    struct TopicEstimate: Decodable {
        let week: Int?
        let eligible: Int
        let previous: ProposalTokens?
    }
    let courseProposal: TopicEstimate?
    let weekProposals: [TopicEstimate]?
    struct Proposal: Decodable {
        let usage: ProposalTokens?
        struct Concept: Decodable, Identifiable {
            let id, label: String
            let parent: String?
            let week: Int?
        }
        let id: String
        let concepts: [Concept]
        let added: [String]
        struct WeekTopic: Decodable, Identifiable {
            let id, label: String
            let covers: String?
            let from: [String]
        }
        /// One week's topics worked out again (MacTopicReview), and slides none of them covers.
        let week: Int?
        let weekTopics: [WeekTopic]?
        let missing: [String]?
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
        struct Fallback: Decodable, Identifiable {
            let model, label, account, login, effort: String
            let efforts: [String]
            let available: Bool
            var id: String { account + "/" + model }
        }
        let fallbacks: [Fallback]?
        struct Estimate: Decodable {
            struct Maths: Decodable { let input, output: Int }
            let minutes, calls, inputTokens, outputTokens: [Int]
            let sourceTokens, writingCalls: Int
            let excludedBooks: Int?
            let reasoningTokens: Int?
            let mathsTokens: Maths
            var tokenRange: String? {
                guard inputTokens.count == 2, outputTokens.count == 2 else { return nil }
                let ends = zip(inputTokens, outputTokens).map { input, output in
                    (input + output).formatted(.number.notation(.compactName).precision(.significantDigits(1...2)))
                }
                return ends[0] == ends[1] ? ends[0] : ends.joined(separator: "–")
            }
        }
        let id, label, model, effort: String
        let account, modelId, cost: String?
        let efforts: [String]
        let commentary, fullBooks, smallParts, plainFirst: Bool
        let holdScans: Bool?
        let excludeBookPdfs: Bool?
        let maxMathsPages: Int?
        let mathsLimits: [Int]?
        let custom: Bool
        let estimate: Estimate
    }
    struct EstimateScope: Decodable {
        let label: String
        let ids: [String]
    }
    let estimateScope: EstimateScope?
    let courseModels: CourseModelReview
    let orchestration: MacWorkflowData?
    let inspection: SourceInspectionData?
    let accounts: [Account]
    let recent: [Run]
    let fallback: Bool
    let selected: String
    let presets: [Preset]
    let topics: Int
    let weeks: [Int]
    /// Weeks whose topics can be worked out, new ones without topics too (src/lib/week-topics.ts).
    var topicWeeks: [Int]?
    let pending: [String]
    let proposal: Proposal?
    let refresh: Bool
    struct RetryFile: Decodable {
        let id, fingerprint, path: String
    }
    let retry: [RetryFile]?
    let notes, last, scan: String?
    let warningSummary: MacCourseNotes?
    var writesExplanations: Bool { presets.first(where: { $0.id == selected })?.commentary ?? true }
}

extension WebController {
    /// Bring up the shared job service on a cold launch without attaching or navigating a visible view.
    func materials(_ request: [String: Any]) async throws -> String {
        if !hasStarted || (!web.isLoading && web.url == nil) { await start() }
        var refreshed = false
        for _ in 0..<400 {
            try Task.checkCancellation()
            if (!refreshed || !web.isLoading), let url = web.url, Server.isServer(url),
               (try? await web.evaluateJavaScript("typeof window.padsyncMaterials === 'function'") as? Bool) == true {
                let result = try await web.callAsyncJavaScript("""
                    // Check before dispatch so a submission is never replayed.
                    if ((request.action === "processFiles" || request.action === "review") &&
                        !window.padsyncMaterials.courseModels) return {outdated: "yes"};
                    if ((request.action === "activities" || (request.outputs?.practice && !request.outputs.lesson)) &&
                        !window.padsyncMaterials.lessonActivities) return {outdated: "yes"};
                    // An older collector cannot see phone requests with explicit file selections.
                    if (request.action === "courseRequests" && !window.padsyncMaterials.courseFileSelection)
                        return {outdated: "yes"};
                    // The previous build is still served until something activates the new one, and its
                    // runs come out as that build knew how to show them. Once: a slow download can't block it.
                    const sw = navigator.serviceWorker;
                    if (startsRun && !refreshed && sw?.controller) {
                      const newer = async () => {
                        const reg = await sw.getRegistration();
                        if (reg && !reg.waiting && !reg.installing) await reg.update();
                        return !!(reg?.waiting || reg?.installing);
                      };
                      if (await Promise.race([newer().catch(() => false), new Promise(done => setTimeout(() => done(false), 6000))]))
                        return {outdated: "yes"};
                    }
                    const duration = request.action === "inspect" || request.op === "revise" || ["tool:pdf", "tool:workbook"].includes(request.op) ? 300000 : 20000;
                    const timeout = new Promise((_, reject) => setTimeout(() =>
                      reject(new Error("No response. Reload to check the job before trying again.")), duration));
                    try {
                      const data = await Promise.race([window.padsyncMaterials(request), timeout]);
                      return {json: JSON.stringify(data ?? null)};
                    } catch (error) { return {error: String(error.message || error)}; }
                    """, arguments: ["request": request, "refreshed": refreshed, "startsRun": Self.startsRun(request)], in: nil, contentWorld: .page) as? [String: String]
                if let json = result?["json"] { return json }
                // The old offline page only accepts pending IDs. Native Sources can't see
                // its web update banner. Replay only this read, never a submission.
                let rereads = request["reprocess"] as? [String: String]
                if result?["outdated"] != nil || (request["action"] as? String == "review" &&
                   rereads?.isEmpty == false && result?["error"] == "The file list changed. Reload to review it.") {
                    guard !refreshed else {
                        throw MaterialsError(message: "Processing needs an updated course service. Connect to the internet and retry.")
                    }
                    refreshed = true
                    try await updateCourseService()
                    continue
                }
                throw MaterialsError(message: result?["error"] ?? "Couldn’t read the course response.")
            }
            try await Task.sleep(for: .milliseconds(25))
        }
        throw MaterialsError(message: "Course jobs are unavailable. Check your connection and sign-in, then retry.")
    }

    /// Requests that send the Mac a course run (src/lib/mac-materials.ts, src/lib/mac-sources.ts).
    static func startsRun(_ request: [String: Any]) -> Bool {
        let action = request["action"] as? String ?? ""
        if action == "workspace" {
            return ["processFile", "render", "create", "rewrite", "revise", "scratch", "improve"].contains(request["op"] as? String ?? "")
        }
        if action == "approve" { return request["rewrite"] as? Bool == true }
        return ["processFiles", "process", "pages", "activities", "renderInk", "concepts", "assign", "approveReading", "command", "weekTopics"].contains(action)
    }

    /// A plain reload can still be served by the old worker. Use the same activation
    /// as the web update banner, including when the new build is still downloading.
    private func updateCourseService() async throws {
        _ = try await web.callAsyncJavaScript("""
            const sw = navigator.serviceWorker;
            if (!sw) return;
            async function activate() {
              const reg = await sw.getRegistration();
              if (!reg) return;
              if (!reg.waiting && !reg.installing) await reg.update();
              const worker = reg.installing;
              if (worker) await new Promise(resolve => {
                worker.addEventListener("statechange", () => {
                  if (worker.state !== "installing") resolve();
                });
              });
              const next = reg.waiting;
              if (next) await new Promise(resolve => {
                sw.addEventListener("controllerchange", resolve, { once: true });
                next.postMessage({ type: "SKIP_WAITING" });
              });
            }
            await Promise.race([activate().catch(() => {}), new Promise(resolve => setTimeout(resolve, 10000))]);
            """, arguments: [:], in: nil, contentWorld: .page)
        try Task.checkCancellation()
        guard let url = web.url, Server.isServer(url) else { throw CancellationError() }
        web.reload()
    }

    private struct MaterialsError: LocalizedError {
        let message: String
        var errorDescription: String? { message }
    }
}

struct MacMaterialsView: View {
    let model: MacSourcesModel
    let web: WebController
    let active: Bool
    @Binding var showEstimate: Bool
    @Binding var selection: MacSourceSelection
    @Binding var outputs: MacRunOutputs
    let needsScan: Bool
    let showSettings: () -> Void
    let manual: Bool?
    @Binding var review: MaterialsReview?
    let browsingWeek: Int?
    @State private var refreshing = false
    @State private var refreshCatalog = true
    @State private var error: String?
    @State private var submitting = false
    @State private var revision = 0
    @State private var showScope = false
    @State private var inspecting = false
    @State private var handwriting = false
    @State private var planning = false
    @State private var reviewingPlan = false

    private var course: String { model.selectedCourseId }
    private var job: MacSourcesModel.ActiveJob? { model.runningJob(courseId: course) }
    private var pending: [MacSourcesModel.SourceItem] {
        (model.sourcesByCourse[course] ?? []).filter(\.needsProcessing)
    }

    private var picked: [String] { (model.sourcesByCourse[course] ?? []).filter(selection.includes).map(\.id) }
    private var hasFiles: Bool { !pending.isEmpty || !selection.reprocess.isEmpty }
    private var directBatch: Bool {
        browsingWeek != nil || !selection.requested.isEmpty || !selection.reprocess.isEmpty
    }
    // Send the same scope when an edit also returns a fresh estimate.
    private func pricing(_ request: [String: Any]) -> [String: Any] {
        guard directBatch else { return request }
        var result = request
        var draft: [String: Any] = ["explicit": selection.requested.merging(selection.reprocess) { _, last in last }]
        if let browsingWeek { draft["week"] = browsingWeek }
        result["draft"] = draft
        return result
    }

    private var busy: Bool { submitting || refreshing }
    private var scopeMismatch: Bool {
        guard let browsingWeek else { return false }
        return review?.inspection?.mode != "only" || review?.inspection?.week != browsingWeek
    }
    private func matches(_ data: MaterialsReview) -> Bool {
        data.topics >= model.currentMaterials.topics.count &&
            selection.matches(pending: data.pending, rows: data.inspection?.rows ?? [], files: model.sourcesByCourse[course] ?? [])
    }

    @State private var showTopics = false
    @State private var showHistory = false

    private var publishedWeeks: Set<Int> {
        Set(model.currentMaterials.documents.values.filter { $0.kind == .reference }.map(\.week))
    }

    private var hasLesson: Bool {
        guard let browsingWeek else { return false }
        return publishedWeeks.contains(browsingWeek)
    }

    var body: some View {
        // Keep the loader mounted even when the compact layout only shows Files.
        VStack(alignment: .leading, spacing: 12) {
            if let error { failure(error) }
            if model.workspaceTab == "Settings" {
                if let review {
                    defaults(review)
                    configuration
                    Button { refreshCatalog = true; revision += 1 } label: {
                        Label("Reload models and course details", systemImage: "arrow.clockwise")
                    }.buttonStyle(PadRowStyle(link: true)).disabled(busy)
                }
            } else if let job {
                VStack(alignment: .leading, spacing: 16) {
                    progress(job)
                    Divider()
                    if let review { defaults(review) }
                }.padding(18).padCard(radius: 14)
            } else if let data = review {
                nextStep(data)
                if data.topics > 0, data.proposal == nil, !data.refresh, !needsScan, data.orchestration?.pending == nil {
                    let canRender = !hasLesson && (!hasFiles || data.inspection?.count == 0) && !data.weeks.isEmpty && !scopeMismatch
                    DisclosureGroup(hasLesson ? "Topics and concepts" : "Topics and pages", isExpanded: $showTopics) {
                        MacTopicActions(data: data, week: browsingWeek, send: send).disabled(busy || error != nil || !matches(data))
                        if canRender {
                            Divider()
                            Button(data.inspection?.mode == "all" ? "Render all pages again" : "Render selected weeks again") { send("pages") }
                                .buttonStyle(PadRowStyle(link: true)).disabled(busy || error != nil || !matches(data))
                        }
                    }
                }
                if matches(data) { lastUpdate(data) }
            }
            if review == nil && job == nil && error == nil {
                HStack { ProgressView(); Text("Checking course files…") }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .onChange(of: browsingWeek) { _, _ in showTopics = false; showHistory = false; revision += 1 }
        .task(id: "\(active)-\(model.materialsRevision)-\(revision)-\(job?.id ?? "")-\(model.reviewCounts[course] ?? 0)") {
            guard active else { return }
            await load()
        }
        .onChange(of: pending.map(\.id)) { _, _ in revision += 1 }
        .onChange(of: selection) { _, _ in revision += 1 }
        .onChange(of: model.currentMaterials.topics.map(\.id)) { _, _ in revision += 1 }
        .padSheet(isPresented: $reviewingPlan) {
            if let flow = review?.orchestration, let plan = flow.pending ?? flow.report {
                MacReadingReview(plan: plan) { jobId, choices in
                    reviewingPlan = false
                    if let choices { send("approveReading", ["jobId":jobId, "changes":choices]) }
                    else { send("dismissReading", ["jobId":jobId]) }
                }
            }
        }
        .padSheet(isPresented: $inspecting) {
            if let data = review?.inspection {
                MacSourceInspection(data: data, model: model, web: web, course: course, busy: busy, error: error, change: planEdit) {
                    inspecting = false
                    send("assign", ["picked": picked])
                }
            }
        }
        .padSheet(isPresented: $showEstimate) {
            if let review { estimate(review) }
        }
    }

    /// Only the next actionable step belongs in the card. A pending page review
    /// already has its own Preview changes action in the workspace.
    @ViewBuilder private func nextStep(_ data: MaterialsReview) -> some View {
        if !data.refresh {
            if let proposal = data.proposal {
                if let summary = data.warningSummary { summary }
                else if let notes = data.notes { PadInlineError(message: notes) }
                MacTopicReview(proposal: proposal, send: send)
                    .padding(18).padCard(radius: 14).id(proposal.id).disabled(busy || error != nil || !matches(data))
            } else if data.orchestration?.pending != nil {
                Button("Review source plan…") { reviewingPlan = true }.buttonStyle(.padPrimary).disabled(busy)
            } else if needsScan || ((model.sourcesByCourse[course] ?? []).isEmpty && publishedWeeks.isEmpty) {
                VStack(alignment: .leading, spacing: 12) {
                    Text(needsScan ? "Scan the folder to include your imports." : "Have files in the course folder already?")
                    Button("Scan folder") { send("scan") }.buttonStyle(.padPrimary).disabled(busy)
                }.padding(18).frame(maxWidth: .infinity, alignment: .leading).padCard(radius: 14)
            } else if data.topics == 0 {
                VStack(alignment: .leading, spacing: 14) {
                    MacTopicActions(data: data, week: browsingWeek, send: send)
                        .disabled(busy || error != nil || !matches(data))
                    Divider()
                    defaults(data)
                }.padding(18).padCard(radius: 14)
            } else if let inspection = data.inspection {
                runPlan(data, inspection)
                if !outputs.activitiesOnly, let retry = data.retry, !retry.isEmpty {
                    VStack(alignment: .leading, spacing: 5) {
                        Button(data.orchestration?.config.mode == "assisted" ? "Plan retry…" : retry.count == 1 ? "Retry file" : "Retry \(retry.count) files") {
                            let files = Dictionary(retry.map { ($0.id, $0.fingerprint) }, uniquingKeysWith: { a, _ in a })
                            send("processFiles", ["files": files, "outputs": outputs.request()])
                        }.buttonStyle(.padSecondary).disabled(busy || !outputs.valid)
                        ForEach(retry, id: \.id) { file in
                            Text(file.path).lineLimit(1).truncationMode(.middle).font(Pad.xs).foregroundStyle(Pad.textMuted)
                        }
                    }
                }
            }
        }
    }

    private func runPlan(_ data: MaterialsReview, _ inspection: SourceInspectionData) -> some View {
        let draft = MacRunDraft(files: model.sourcesByCourse[course] ?? [], inspection: inspection,
                                week: browsingWeek, selection: selection)
        let blocked = (!outputs.activitiesOnly && !matches(data)) || busy || error != nil
        let lessonWeeks = publishedWeeks.filter { week in
            if let browsingWeek { return week == browsingWeek }
            return inspection.mode == "all" || week == inspection.week ||
                (inspection.mode == "through" && week < inspection.week)
        }.sorted()
        return MacRunChecklist(draft: draft, commentary: data.writesExplanations,
                               assisted: data.orchestration?.config.mode == "assisted", busy: blocked,
                               selection: $selection, outputs: $outputs, inspect: { inspecting = true },
                               lessonWeeks: lessonWeeks, start: {
            let requested = outputs.request()
            if directBatch {
                let ids = Dictionary(draft.rows.map { ($0.id, $0.fingerprint) }, uniquingKeysWith: { a, _ in a })
                var args: [String: Any] = ["files": ids, "outputs": requested]
                if let browsingWeek { args["week"] = browsingWeek }
                send("processFiles", args)
            } else {
                send("process", ["preset": data.selected, "pending": data.pending, "picked": picked,
                                 "reprocess": selection.reprocess, "outputs": requested])
            }
        }, updateActivities: { week in
            send("activities", ["week": week])
        }) { defaults(data) }
        .disabled(submitting)
        .padding(18).padCard(radius: 14)
        #if DEBUG
        .onChange(of: outputs.valid && !draft.rows.isEmpty && draft.ready && !blocked, initial: true) { _, on in
            model.updatePagesCourse = on ? course : nil
        }
        .onDisappear { if model.updatePagesCourse == course { model.updatePagesCourse = nil } }
        #endif
    }

    private func defaults(_ data: MaterialsReview) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            if model.workspaceTab != "Settings" {
                HStack {
                    Text(job == nil ? "Course defaults" : "For future runs").font(Pad.smMedium).foregroundStyle(Pad.textMuted)
                    Spacer()
                    if refreshing { ProgressView().controlSize(.small) }
                    Button("Settings", action: showSettings).buttonStyle(PadRowStyle(link: true))
                }
            }
            if let flow = data.orchestration {
                CourseModelPanel(route: data.courseModels, flow: flow, code: model.selectedCourse?.courseCode ?? "",
                                busy: busy) { edit in
                    guard !busy else { throw CocoaError(.userCancelled) }
                    submitting = true
                    defer { submitting = false }
                    let id = course
                    let json = try await web.materials(pricing(["action": "models", "courseId": id, "modelEdit": edit, "picked": picked]))
                    guard id == model.selectedCourseId else { return }
                    self.review = try JSONDecoder().decode(MaterialsReview.self, from: Data(json.utf8))
                }.id(course)
            }
            if !outputs.activitiesOnly || model.workspaceTab == "Settings", let preset = data.presets.first(where: { $0.id == data.selected }) {
                let hasEstimate = (data.estimateScope?.ids.count ?? data.inspection?.count ?? 0) > 0
                Button { showEstimate = true } label: {
                    HStack(spacing: 9) {
                        Image(systemName: "slider.horizontal.3").foregroundStyle(Pad.brand700).frame(width: 20)
                        Text(preset.label + (preset.custom ? " · Custom" : "")).font(Pad.smMedium).layoutPriority(1)
                        Spacer(minLength: 0)
                        ViewThatFits(in: .horizontal) {
                            if hasEstimate, let range = preset.estimate.tokenRange {
                                Text("Est. \(range) tokens").fixedSize()
                            }
                            Text(hasEstimate ? "Estimate" : "Change preset")
                        }.font(Pad.xs).foregroundStyle(Pad.textMuted)
                        Image(systemName: "chevron.right").font(Pad.font(10, .semibold))
                    }.frame(minHeight: 34).contentShape(Rectangle())
                }.buttonStyle(PadRowStyle()).help("Estimated input and output. Compare presets and see usage details.")
                    .accessibilityHint("Change preset and view the estimate").disabled(busy || !matches(data))
                if let excluded = preset.estimate.excludedBooks, excluded > 0 {
                    Text("Leaving out \(plural(excluded, "book PDF"))").font(Pad.xs).foregroundStyle(Pad.textMuted)
                }
            }
            if job == nil, model.workspaceTab != "Settings", let manual {
                Text(manual ? "Review before publishing" : "New pages can publish automatically")
                    .font(Pad.xs).foregroundStyle(Pad.textMuted)
            }
        }
    }

    private var configuration: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let inspection = review?.inspection, job == nil {
                VStack(alignment: .leading, spacing: 10) {
                    Button { showScope.toggle() } label: {
                        settingsRow("Source scope", detail: inspection.label, icon: "calendar",
                                    arrow: showScope ? "chevron.up" : "chevron.down")
                    }.buttonStyle(PadRowStyle()).accessibilityValue(showScope ? "Expanded" : "Collapsed")
                    if showScope {
                        MacScopePicker(data: inspection, change: planEdit)
                        Text("Applies to scheduled updates too.").font(Pad.xs).foregroundStyle(Pad.textMuted)
                    }
                    VStack(spacing: 4) {
                        Button { inspecting = true } label: {
                            settingsRow("Inspect sources", detail: "", icon: "doc.text.magnifyingglass")
                        }
                        Button { handwriting = true } label: {
                            settingsRow("Review handwriting", detail: "", icon: "pencil.and.list.clipboard")
                        }
                    }.buttonStyle(PadRowStyle())
                    .padSheet(isPresented: $handwriting) {
                        HandwritingReview(load: {
                            let data = try await web.materials(["action":"ink","courseId":course])
                            return try JSONDecoder().decode([HandwritingRecord].self, from: Data(data.utf8))
                        }, save: { row,d in
                            _ = try await web.materials(["action":"decideInk","courseId":course,"decision":d,"stamp":row.stamp])
                        }, render: { send("renderInk") })
                    }
                }.disabled(busy)
            }
            if let flow = review?.orchestration, job == nil {
                Button { planning = true } label: {
                    settingsRow("Edit strategy", detail: flow.config.modeLabel, icon: "list.bullet.clipboard")
                }.buttonStyle(PadRowStyle()).disabled(busy).padSheet(isPresented: $planning) {
                    MacCourseWorkflow(data: flow, config: flow.config) { value in
                        planning = false
                        send("workflow", ["workflow": value, "picked": picked])
                    }
                }
            }
        }
    }

    private func failure(_ error: String) -> some View {
        VStack(alignment: .leading) {
            PadInlineError(message: error)
            HStack {
                Button("Retry") {
                    if job == nil && review == nil { web.reload() }
                    revision += 1
                }
                if job == nil && !picked.isEmpty && selection != MacSourceSelection() {
                    Button("Clear selection") {
                        selection = MacSourceSelection(excluded: Set(pending.map(\.id)))
                    }
                }
            }.disabled(busy)
        }
    }

    private func progress(_ job: MacSourcesModel.ActiveJob) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(job.runningLabel).font(Pad.smMedium)
                Text(job.activity["status"]?.string ?? (job.status == "away" ? "Waiting for the Mac bridge" : job.status.capitalized))
                    .foregroundStyle(job.activity.yes("blocked") ? Color.orange : Color.secondary)
                Spacer()
                Button("Cancel job") { send("cancel", ["jobId": job.id]) }.disabled(submitting)
            }
            if job.activity != .null {
                MacRunProgress(activity: job.activity, compact: true)
            } else {
                if let routing = job.routing { Text(routing).font(Pad.smMedium).foregroundStyle(Pad.brand700) }
                if let total = job.progressTotal, total > 0 {
                    let done = job.progressDone ?? 0
                    Text("\(job.progressStage == "weeks" ? "Week" : "File") \(min(done + 1, total)) of \(total)").monospacedDigit()
                    ProgressView(value: Double(done), total: Double(total))
                }
            }
            if job.kind != "scan" {
                Button("Change model or recover…") {
                    model.workspaceTab = "Pipeline"
                    model.recoveryJob = job.id
                }.buttonStyle(.pad(.secondary, small: true))
            }
        }
    }

    private func settingsRow(_ title: String, detail: String, icon: String, arrow: String = "chevron.right") -> some View {
        HStack(spacing: 10) {
            Image(systemName: icon).foregroundStyle(Pad.brand700).frame(width: 20)
            Text(title).font(Pad.smMedium)
            Spacer(minLength: 0)
            if !detail.isEmpty {
                Text(detail).font(Pad.sm).foregroundStyle(Pad.textMuted).multilineTextAlignment(.trailing)
            }
            Image(systemName: arrow).font(Pad.xs).foregroundStyle(Pad.textMuted)
        }.padding(.horizontal, 5).frame(minHeight: 38).contentShape(Rectangle())
    }

    @ViewBuilder private func lastUpdate(_ data: MaterialsReview) -> some View {
        let summary = data.warningSummary
        let report = data.orchestration?.report != nil && data.orchestration?.pending == nil
        if data.proposal == nil {
            if let summary, !summary.issues.isEmpty { PadInlineError(message: summary.issues.joined(separator: "\n")) }
            else if summary == nil, let notes = data.notes { PadInlineError(message: notes) }
        }
        if report || data.last != nil || data.scan != nil || summary?.advice.isEmpty == false {
            DisclosureGroup(isExpanded: $showHistory) {
                VStack(alignment: .leading, spacing: 10) {
                    if let last = data.last { Text(last) }
                    if let scan = data.scan { Text("Folder scan · " + scan).foregroundStyle(Pad.textMuted) }
                    if let summary, !summary.advice.isEmpty {
                        Text(summary.advice.joined(separator: "\n"))
                        ForEach(Array(summary.details.enumerated()), id: \.offset) { _, note in Text(note) }
                    }
                    if report {
                        Button("Last source decisions…") { reviewingPlan = true }.buttonStyle(PadRowStyle(link: true))
                    }
                }.font(Pad.sm).textSelection(.enabled).padding(.leading, 30)
            } label: {
                Text("Last course update")
                if let summary, !summary.details.isEmpty {
                    Text(plural(summary.details.count, "note")).font(Pad.xs).foregroundStyle(Pad.textMuted)
                }
            }
        }
    }

    private func estimate(_ data: MaterialsReview) -> some View {
        VStack {
            HStack {
                Text(job == nil ? "Processing & estimate" : "Settings for future runs").font(.headline)
                Spacer()
                Button("Done") { showEstimate = false }.keyboardShortcut(.cancelAction)
            }
            if let error { PadInlineError(message: error) }
            let scope = data.estimateScope
            let count = scope?.ids.count ?? data.inspection?.count ?? picked.count
            if let inspection = data.inspection {
                // A previously cached course service may only return the saved scope.
                let ids = scope?.ids ?? inspection.rows.filter(\.included).map(\.id)
                let differs = (scope == nil && scopeMismatch) || Set(ids) != Set(selection.batch(inspection.rows, browsing: browsingWeek).map(\.id))
                Text((scope?.label ?? inspection.label) + " · " + plural(count, "file") +
                     (differs ? ". This estimate covers a different selection from the current run." : ""))
                    .font(Pad.sm).foregroundStyle(differs ? Pad.amber700 : Pad.textMuted)
            }
            ScrollView {
                MacProcessingView(data: data, count: count, width: 740) { preset, change in
                    send("configure", ["preset": preset, "change": change, "picked": picked])
                }.disabled(busy)
            }
        }.padding(18).frame(width: 780, height: 580)
    }

    private func load() async {
        error = nil
        refreshing = true
        defer { if !Task.isCancelled { refreshing = false } }
        do {
            var request = pricing(selection.reviewRequest(course: course, files: model.sourcesByCourse[course] ?? [],
                                                          refreshCatalog: refreshCatalog))
            // GRDB and the job store can receive a scan in either order. A later
            // job-store update alone doesn't invalidate this SwiftUI view.
            for attempt in 0...30 {
                let json = try await web.materials(request)
                try Task.checkCancellation()
                let data = try JSONDecoder().decode(MaterialsReview.self, from: Data(json.utf8))
                refreshCatalog = false
                request["refreshCatalog"] = false
                if matches(data) {
                    review = data
                    return
                }
                if attempt < 30 { try await Task.sleep(for: .milliseconds(120)) }
            }
            error = "Course files are still syncing. Retry to refresh the estimate."
        } catch { if !Task.isCancelled { self.error = error.localizedDescription } }
    }

    private func planEdit(_ edit: [String: Any]) {
        send("sourcePlan", ["edit": edit, "picked": picked])
    }

    private func send(_ action: String, _ arguments: [String: Any] = [:]) {
        guard !submitting else { return }
        submitting = true
        let course = self.course
        let request = arguments.merging(["action": action, "courseId": course]) { _, value in value }
        Task {
            defer { submitting = false }
            do {
                let returnsReview = ["configure", "sourcePlan", "workflow"].contains(action)
                let json = try await web.materials(returnsReview ? pricing(request) : request)
                guard course == model.selectedCourseId else { return }
                if returnsReview {
                    review = try JSONDecoder().decode(MaterialsReview.self, from: Data(json.utf8))
                } else {
                    if ["activities", "process", "processFiles", "approveReading"].contains(action) {
                        selection = MacSourceSelection()
                        outputs = MacRunOutputs(practice: review?.writesExplanations ?? true)
                    }
                    revision += 1
                }
            } catch { self.error = error.localizedDescription }
        }
    }
}
