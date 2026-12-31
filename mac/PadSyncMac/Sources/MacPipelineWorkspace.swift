import AppKit
import PadModel
import SwiftUI

extension JSONValue {
    var rowID: String { str("id") }
    func str(_ key: String) -> String { self[key]?.string ?? "" }
    func num(_ key: String) -> Int { Int(self[key]?.int ?? 0) }
    func yes(_ key: String) -> Bool { self[key]?.bool == true }
    func rows(_ key: String) -> [JSONValue] { self[key]?.array ?? [] }
    var pretty: String {
        if let string { return string }
        let data = try? JSONSerialization.data(withJSONObject: any, options: [.prettyPrinted, .sortedKeys, .fragmentsAllowed])
        return String(decoding: data ?? serialized(), as: UTF8.self)
    }
}

/// What the workspace adds to a week's heading in the file list: its pages, and the changes to them.
struct MacWeekTools {
    let links: (Int) -> AnyView
    let menu: (Int) -> AnyView
}

struct MacPipelineWorkspace: View {
    let app: MacAppModel
    @Bindable var model: MacSourcesModel
    let web: WebController
    let active: Bool
    let openNotebook: (String) -> Void
    let original: AnyView
    let sourceFiles: (MacWeekTools) -> AnyView
    /// Beside the title in Sources, where the Overview has its sort menu.
    let sourceActions: AnyView
    let updatePlan: (Bool?) -> MacMaterialsView
    @Binding var topicWeek: Int?
    let canPlanTopics: (Int) -> Bool
    let showFile: (String) -> Void
    let cite: (String, Int?, Double?) -> Void

    @State private var data = JSONValue.null
    @State private var issue = ""
    @State private var refreshIssue = ""
    @State private var receipt = ""
    @State private var busy = false
    @State private var generation = 0
    @State private var pendingPreview: [String]?
    @State private var previewIssue = ""
    @State private var run = ""
    @State private var doc = ""
    @State private var book = ""
    @State private var step = ""
    @State private var section = ""
    @State private var compare = false
    @State private var compactDetail = false
    @State private var compactPlan = false
    @State private var follow = true
    @State private var sheet: Detail?
    @State private var detail = JSONValue.null
    @State private var confirm = ""
    @State private var deleting: (id: String, page: MacWeekPage)?
    @State private var note = ""
    /// The lesson a Revise or Rewrite sheet is about, and the one topic to revise ("" for all of it).
    @State private var lessonWeek = 0
    @State private var prices: JSONValue?
    @State private var topic = ""
    @State private var textbook = false
    @State private var week = 1
    @State private var instructions = ""
    @State private var adaptive = false
    @State private var mechanicalModel = "auto"
    @State private var manual = false
    @State private var separate = false
    @State private var writers = 0
    @State private var budget = 0
    @State private var tokenBudget = 0
    @State private var tokenLimit = 0
    @State private var time = ""
    @State private var assessment = ""
    @State private var initialized = false
    @State private var review = ""
    @State private var plan = JSONValue.null
    @State private var loadedProposal = ""
    @State private var previewRevision = 0
    @State private var previewFailed = false
    @State private var discardID = ""
    @State private var insights = JSONValue.null
    @State private var previewIndex = 0
    @State private var filter = ""
    @State private var showOriginal = true
    @State private var originalTab = true
    /// Whether you opened or closed the run's details yourself. Nil until you do.
    @State private var detailsChoice: Bool?
    /// The model's raw output stays folded under the step's title until you ask for it.
    @State private var showsOutput = false
    @State private var workspaceWidth: CGFloat = 600
    @State private var workspaceHeight: CGFloat = .infinity
    @State private var paneHeight: CGFloat = .infinity
    private var singlePane: Bool { workspaceWidth < 740 }
    private var needsAttention: Bool { live || !data.str("warning").isEmpty || !data.rows("queue").isEmpty }
    private var showsDetails: Bool {
        Self.showsDetails(detailsChoice, live: live, warning: !data.str("warning").isEmpty, queued: !data.rows("queue").isEmpty, height: paneHeight)
    }

    /// What the page and original need on their own, with a run's strip above them.
    static func panesHeight(live: Bool) -> CGFloat { 400 + (live ? 56 : 0) }

    /// The run's details open by themselves while it needs attention. In a window too short for the page and original
    /// they would take all the room, so there they wait for you, unless there's a warning to read.
    static func showsDetails(_ choice: Bool?, live: Bool, warning: Bool, queued: Bool, height: CGFloat) -> Bool {
        choice ?? (warning || ((live || queued) && height >= panesHeight(live: live)))
    }
    @State private var grouping = "Week"
    @State private var pageFilter = ""
    @State private var highlightSource = ""

    private enum Detail: String, Identifiable {
        case file = "Source details", inputs = "Model inputs", activity = "Study activity"
        case revise = "Edit specific parts", scratch = "Rewrite the entire lesson", rebuild = "Rebuild both pages", activities = "Update Activities"
        case rewrite = "Rewrite section", edit = "Edit section", create = "Create a page", direct = "Direct this run"
        var id: String { rawValue }
    }

    private var course: String { model.selectedCourseId }
    private var tab: String { model.workspaceTab }
    private var current: JSONValue { data["selected"] ?? .null }
    private var control: JSONValue { data["control"] ?? .null }
    private var activity: JSONValue { data["activity"] ?? .null }
    private var live: Bool { ["running", "queued"].contains(data.str("status")) }
    private var reading: JSONValue { data["reading"] ?? .null }
    private struct Original: Equatable {
        let id: String
        var page: Int?
        var seconds: Double?
    }
    private var autoTarget: Original? {
        guard model.followOriginal else { return nil }
        if let citation = current["citation"], let id = citation["id"]?.string, files.contains(where: { $0.id == id }) {
            return Original(id: id, page: citation["page"]?.int.map(Int.init), seconds: citation["seconds"]?.double)
        }
        if reading != .null {
            let name = reading.str("file")
            let id = reading.str("sourceId")
            let matches = files.filter { $0.state != "deleted" && (id.isEmpty ? ($0.name == name || $0.path == name) : $0.id == id) }
            if matches.count == 1 {
                return Original(id: matches[0].id, page: reading["page"]?.int.map(Int.init))
            }
            return nil
        }
        guard !live, let first = files.first else { return nil }
        return Original(id: first.id)
    }
    private var files: [MacSourcesModel.SourceItem] { model.sourcesByCourse[course] ?? [] }
    private var part: JSONValue {
        current.rows("sections").first { $0.str("id") == section } ?? current.rows("sections").first ?? .null
    }
    private var key: [String] { [course, run, book, doc] }
    private var pollKey: [String] {
        // Activity already has the full text of every visible event.
        key + [String(active), tab == "Activity" ? "" : step, tab == "Activity" || tab == "Run log" ? tab : ""]
    }
    private var previewTarget: [String]? {
        guard active, tab == "Activity", step.isEmpty, !singlePane || compactDetail,
              pendingPreview == key + [data.str("jobId")] else { return nil }
        return pendingPreview
    }

    var body: some View {
        VStack(spacing: 0) {
            courseHeader
            if !issue.isEmpty {
                HStack { PadInlineError(message: issue); Button("Dismiss") { issue = "" } }.padding(8)
            } else if !refreshIssue.isEmpty {
                HStack {
                    PadInlineError(message: refreshIssue)
                    Button("Retry") { Task { await refresh() } }
                }.padding(8)
            } else if !receipt.isEmpty {
                HStack { Text(receipt); Spacer(); Button("Dismiss") { receipt = "" } }.padding(8)
            }
            switch tab {
            case "Pipeline": dashboard
            case "Activity":
                if !initialized {
                    let task = model.runningJob(courseId: course)?.activity.str("task") ?? ""
                    ProgressView(task.isEmpty ? "Loading activity…" : task).frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if noRuns {
                    courseEmpty("waveform", "No activity yet", "Process files in Sources to see progress, generated pages and run history here.")
                } else {
                    workspacePanes(minHeight: singlePane ? 480 : 420) { activityWorkspace }
                }
            case "Review": reviews
            case "Study", "Topics":
                MacCourseTools(course: course, web: web, active: active, openNotebook: openNotebook, topics: AnyView(topics),
                               showsTopics: Binding(get: { tab == "Topics" }, set: { model.workspaceTab = $0 ? "Topics" : "Study" }))
            case "Run log":
                if noRuns {
                    courseEmpty("list.bullet", "No runs yet", "After you process files, each run’s steps and usage will appear here.")
                } else { logView }
            case "Settings": settings
            default:
                workspacePanes(minHeight: Self.panesHeight(live: live && !shortWindow) + (showsDetails ? (outputOpen ? 250 : 140) : 0)) {
                    VStack(spacing: 0) {
                        toolbar
                        if live && !shortWindow { HStack(spacing: 14) { recovery }.padding(.horizontal, 14).padding(.bottom, 10) }
                        Divider()
                        inspector
                    }
                }
            }
        }
        .padding(.horizontal, LibraryGridMetrics.courseInset(workspaceWidth)).padding(.bottom, tab == "Pipeline" ? 0 : 22)
        .foregroundStyle(Pad.text)
        .onGeometryChange(for: CGSize.self) { $0.size } action: { (workspaceWidth, workspaceHeight) = ($0.width, $0.height) }
        .onChange(of: needsAttention) { detailsChoice = nil }
        .onChange(of: autoTarget, initial: true) { _, target in
            guard model.followOriginal else { return }
            if let target {
                highlightSource = ""
                cite(target.id, target.page, target.seconds)
            } else if live && reading != .null {
                model.selectedSourceId = nil
            }
        }
        .onChange(of: model.workspaceTab) { _, newTab in
            if newTab != "Activity" { compactDetail = false }
            if newTab == "Pipeline" { run = ""; followLive() }
        }
        .onChange(of: model.sourceSelection) { _, _ in
            model.followOriginal = false
            highlightSource = model.selectedSourceId ?? ""
            showOriginal = true
            originalTab = true
        }
        .onChange(of: [current.str("book"), current.str("state"), part.rowID], initial: true) { _, _ in
            model.rewriteTarget = current.str("book").isEmpty || current.str("state") == "draft" || part.rowID.isEmpty ? nil :
                ["courseId": course, "action": "workspace", "op": "rewrite", "book": current.str("book"), "section": part.rowID]
        }
        .task(id: priceKey) {
            prices = nil
            guard let n = priceWeek else { return }
            do {
                try await Task.sleep(for: .milliseconds(180))
                guard let location = AppDelegate.shared?.bridge?.location else { prices = .null; return }
                let input = try await request("weekEstimate", ["week": n])
                let result = await MacWeekPrice.load(input, location: location)
                guard !Task.isCancelled else { return }
                prices = result["week"]?.int == Int64(n) ? result : .null
            } catch {
                if !Task.isCancelled { prices = .null }
            }
        }
        .task(id: pollKey) {
            guard active else { return }
            while !Task.isCancelled {
                await refresh()
                try? await Task.sleep(for: .seconds(live ? 2 : 6))
            }
        }
        .task(id: previewTarget) {
            guard let target = previewTarget else { return }
            await loadPreview(target)
        }
        .task(id: [tab, review, String(active), String(previewRevision)]) {
            guard active else { return }
            await reloadTab()
        }
        .onChange(of: model.recoveryJob) { _, id in
            if let id, id != data.str("jobId") { run = id }
        }
        .padSheet(isPresented: Binding(get: { model.recoveryJob != nil }, set: { if !$0 { model.recoveryJob = nil } })) {
            if let id = model.recoveryJob, id == data.str("jobId"), live {
                MacRunRecovery(data: data, reload: {
                    try await request("reloadModels").array ?? []
                }, save: { change in
                    _ = try await request("control", ["jobId": id, "control": change])
                    receipt = "Run controls saved."
                    await refresh()
                })
            } else {
                VStack(spacing: 16) {
                    Text(!issue.isEmpty ? issue : data.str("jobId") == model.recoveryJob ? "This run has finished." : "Loading run…")
                    Button("Close") { model.recoveryJob = nil }
                }.padding(28)
            }
        }
        .padSheet(item: $sheet) { item in detailView(item) }
        .padDialog("Delete \(deleting?.page.name ?? "notebook")?", isPresented: Binding(
            get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
            message: "This notebook and its annotations move to Recently Deleted. Your course files and other notebooks stay in place. Publishing this week again can create a new copy.",
            action: "Delete notebook", cancel: "Cancel", destructive: true) {
                guard let deleting else { return }
                deletePage(deleting.id, page: deleting.page)
            }
        .padDialog(confirm, isPresented: Binding(get: { !confirm.isEmpty }, set: { if !$0 { confirm = "" } }),
                   action: confirm == "Cancel this run?" ? "Cancel run" : "Discard", cancel: "Keep", destructive: true) {
            if confirm == "Discard this proposed update?" { perform("discard", ["jobId": discardID]) }
            else if confirm == "Cancel this run?" { perform("cancel") }
        }
    }

    private func request(_ op: String, _ args: [String: Any] = [:]) async throws -> JSONValue {
        var request: [String: Any] = ["action": "workspace", "courseId": course, "op": op,
                                      "jobId": run, "doc": doc, "book": book]
        request.merge(args) { _, new in new }
        // The run card sends this one too, so it's an action of its own rather than one of the workspace's.
        if op == "activities" { request = ["action": op, "courseId": course, "week": args["week"] ?? 0] }
        let json = try await web.materials(request)
        try Task.checkCancellation()
        if op == "activityPreview" {
            let page = try await Task.detached(priority: .userInitiated) {
                try JSONValue.parse(Data(json.utf8))
            }.value
            try Task.checkCancellation()
            return page
        }
        return try JSONValue.parse(Data(json.utf8))
    }

    private func refresh() async {
        let before = key
        generation += 1
        let version = generation
        do {
            var result = try await request("status", ["step": step, "fullSteps": tab == "Run log" || tab == "Activity",
                                                      "activityFeed": tab == "Activity", "stepsVersion": data.str("stepsVersion"),
                                                      "showing": current.str("showing")])
            guard version == generation, before == key else { return }
            if result.yes("sameSteps") {
                result["steps"] = data["steps"]
            } else if result.rows("steps").contains(where: { $0.string != nil }) {
                let previous = Dictionary(uniqueKeysWithValues: data.rows("steps").map { ($0.rowID, $0) })
                result["steps"] = .array(result.rows("steps").map { row in
                    row.string.flatMap { previous[$0] } ?? row
                })
            }
            if result.str("jobId") != data.str("jobId") { step = "" }
            if result.yes("previewPending") {
                // Polls for this selection leave an in-flight preview alone.
                let job = result.str("jobId")
                if job == data.str("jobId") {
                    for field in ["pages", "selected", "reading", "early"] { result[field] = data[field] }
                } else {
                    previewIssue = ""
                    section = ""
                    compare = false
                }
                pendingPreview = before + [job]
            } else {
                pendingPreview = nil
                previewIssue = ""
                preparePage(&result)
            }
            refreshIssue = ""
            data = result
            model.workspaceReady = true
            model.setReviews(result.rows("queue").count, courseId: course)
            if !initialized {
                let policy = data["policy"] ?? .null
                adaptive = policy.yes("adaptive")
                separate = policy.yes("separateReview")
                let mech = policy.str("mechanicalModel")
                mechanicalModel = mech.isEmpty ? "auto" : mech
                instructions = policy.str("instructions")
                writers = policy.num("writers")
                budget = policy.num("maxCalls")
                tokenBudget = policy.num("maxTokens")
                time = data.str("time")
                assessment = data.str("assessment")
                manual = data.yes("manual")
                initialized = true
            }
            if !data.rows("queue").contains(where: { $0.str("id") == review }) {
                review = data.rows("queue").first?.str("id") ?? ""
                plan = .null
            }
            updateContext()
        } catch {
            if !Task.isCancelled && version == generation && before == key { refreshIssue = error.localizedDescription }
        }
    }

    private func loadPreview(_ target: [String]) async {
        let job = data.str("jobId")
        defer { if !Task.isCancelled && target == previewTarget { pendingPreview = nil } }
        do {
            var page = try await request("activityPreview", ["jobId": job, "showing": current.str("showing")])
            guard target == previewTarget, page.str("jobId") == job else { return }
            preparePage(&page)
            // The feed may have moved on while the pictures were downloading.
            for field in ["pages", "selected", "reading", "early"] { data[field] = page[field] }
            previewIssue = page.str("warning")
            updateContext()
        } catch {
            if !Task.isCancelled && target == previewTarget { previewIssue = error.localizedDescription }
        }
    }

    private func preparePage(_ result: inout JSONValue) {
        // The page on screen is unchanged: it wasn't sent again.
        if var selected = result["selected"], selected.yes("same") {
            for key in ["sections", "comparison", "citation"] { selected[key] = current[key] }
            result["selected"] = selected
        }
        if result["selected"]?.str("doc") != current.str("doc") {
            section = ""
            compare = false
            if let n = result["selected"]?.num("week"), n > 0 { week = n }
        }
    }

    private func updateContext() {
        #if DEBUG
        model.previewReading = reading
        model.activitySteps = data.rows("steps").map(\.rowID)
        #endif
        model.workspaceContext = ([current.str("title"), current.str("state"), reading.str("file"), reading.str("title"), String(stream.suffix(5000))]
            + current.rows("sections").map { $0.str("text") }).joined(separator: "\n")
    }

    private func reloadTab() async {
        do {
            if tab == "Review" {
                plan = .null
                previewIndex = 0
                previewFailed = false
                loadedProposal = ""
                let id = review
                if !id.isEmpty {
                    let response = try await request("reviewPlan", ["jobId": id])
                    guard !Task.isCancelled, id == review, tab == "Review" else { return }
                    plan = response
                    loadedProposal = id
                }
            } else if tab == "Topics" { insights = try await request("insights") }
        } catch {
            if !Task.isCancelled {
                if tab == "Review" { previewFailed = true }
                issue = error.localizedDescription
            }
        }
    }

    private func perform(_ op: String, _ args: [String: Any] = [:], show: Detail? = nil) {
        guard !busy else { return }
        busy = true
        issue = ""
        receipt = ""
        let id = course
        var params = args
        if !params.keys.contains("jobId") { params["jobId"] = data.str("jobId") }
        params["book"] = book
        params["doc"] = current.str("doc")
        Task {
            defer { busy = false }
            guard id == course else { return }
            do {
                let response = try await request(op, params)
                guard id == course else { return }
                if let show { detail = response; sheet = show; return }
                sheet = nil
                if ["settings", "apply", "discard", "remove", "revision", "reject"].contains(op) { model.materialsRevision += 1 }
                if op == "revision" {
                    review = response.string ?? ""
                    model.workspaceTab = "Review"
                } else if ["create", "rewrite", "revise", "scratch", "render", "processFile", "improve", "activities"].contains(op) {
                    run = ""; book = ""; doc = ""; model.workspaceTab = "Activity"
                    receipt = "Submitted for processing."
                } else if op == "settings" {
                    if let saved = params["manual"] as? Bool { manual = saved }
                    receipt = "Course settings saved."
                }
                else if op == "apply" { receipt = "Changes applied." }
                else if op == "discard" { receipt = "Proposal discarded. Your pages are unchanged." }
                else if op == "remove" { model.followOriginal = true; receipt = "Removed from this course. The original file is still on disk." }
                await refresh()
                // The review has no tab to leave by: with the last proposal dealt with, go back to Sources.
                if ["apply", "discard"].contains(op), tab == "Review", data.rows("queue").isEmpty { model.workspaceTab = "Pipeline" }
                if tab == "Topics" { await reloadTab() }
            } catch {
                if op == "apply" { loadedProposal = ""; previewFailed = true }
                issue = error.localizedDescription
            }
        }
    }

    private var priceWeek: Int? {
        guard active else { return nil }
        return sheet == .revise || sheet == .scratch || sheet == .rebuild ? lessonWeek : nil
    }

    private var priceKey: [String] {
        [course, String(priceWeek ?? -1), data.str("jobId"), data.str("status"), String(model.materialsRevision),
         sheet?.rawValue ?? "", String(data.rows("queue").count)]
    }

    private func price(_ item: Detail, topic: String = "", textbook: Bool = false) -> MacWeekPrice {
        guard let prices else { return MacWeekPrice(live ? .null : nil) }
        if item == .revise && !topic.isEmpty {
            return MacWeekPrice(prices.rows("topics").first { $0.rowID == topic } ?? prices["otherTopic"] ?? .null)
        }
        let key = item == .revise ? "revise" : item == .rebuild ? "rebuild" : textbook ? "reselect" : "rewrite"
        return MacWeekPrice(prices[key] ?? .null)
    }

    private func lesson(_ n: Int) -> JSONValue? { data.rows("lessons").first { $0.num("week") == n } }
    private var custom: Bool { current.str("doc").contains("/custom-") }
    private func change(_ sheet: Detail, week n: Int) {
        prices = nil
        lessonWeek = n
        topic = ""
        note = ""
        textbook = false
        issue = ""
        self.sheet = sheet
    }

    private func patch(_ change: [String: Any]) { perform("control", ["control": change]) }

    /// The split view needs room for both sets of controls. In a short window let the
    /// panes scroll together below the course navigation instead of overlapping it.
    private func workspacePanes(minHeight: CGFloat, @ViewBuilder content: () -> some View) -> some View {
        let panes = content()
        return GeometryReader { viewport in
            ScrollView {
                panes
                    .frame(maxWidth: .infinity)
                    .frame(height: max(minHeight, viewport.size.height), alignment: .top)
            }
            .scrollBounceBehavior(.basedOnSize)
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { paneHeight = $0 }
    }

    @ViewBuilder private var recovery: some View {
        if activity != .null {
            MacRunProgress(activity: activity, compact: false)
        } else {
            Text(control.yes("paused") ? "Manually paused" : "Waiting for your Mac")
                .foregroundStyle(Pad.textMuted)
            Spacer()
        }
        Button("Models & recovery…") { model.recoveryJob = data.str("jobId") }
            .buttonStyle(.pad(.secondary, small: true))
    }

    private var toolbar: some View {
        HStack(spacing: 10) {
            if live && shortWindow { recovery }
            else {
                Text("Page and original inspector").font(Pad.baseMedium)
                Spacer()
                if !data.str("status").isEmpty && (!singlePane || live) {
                    let status = activity["status"]?.string ?? (live && control.yes("paused") ? "Paused" : MacRunWords.status(data.str("status")))
                    Circle().fill(status == "Running" ? Color.green : live ? Color.orange : Color.secondary).frame(width: 7, height: 7)
                    Text(status).font(Pad.smMedium)
                }
            }
            Button { Task { await refresh(); await reloadTab() } } label: { Image(systemName: "arrow.clockwise") }
                .buttonStyle(.padIcon).help("Refresh")
            if shortWindow { detailsToggle }
            Button(singlePane ? "Create…" : "Create page…") { note = ""; sheet = .create }.disabled(busy || !initialized)
        }.padding(.horizontal, 14).padding(.vertical, 9)
    }

    /// A window too short for the page and original gives them the rows that Run details, a run's progress
    /// and Compare have to themselves.
    private var shortWindow: Bool { !singlePane && paneHeight < Self.panesHeight(live: live) }
    private var detailsToggle: some View {
        Button { detailsChoice = !showsDetails } label: {
            Label("Run details", systemImage: showsDetails ? "chevron.up" : "chevron.down")
        }.buttonStyle(PadRowStyle())
    }

    /// The chosen step, or the ones running now, or the last one.
    private var shownSteps: [JSONValue] {
        let steps = data.rows("steps")
        let list = steps.filter { step.isEmpty ? $0.str("status") == "running" : $0.str("id") == step }
        return list.isEmpty ? Array(steps.suffix(1)) : list
    }
    private var outputOpen: Bool { showsOutput && !stream.isEmpty }
    private var stream: String {
        let output = shownSteps.map { s in
            ["title", "model", "thinking", "progress", "output", "outcome"].map { s.str($0) }.filter { !$0.isEmpty }.joined(separator: "\n")
        }.joined(separator: "\n\n")
        return output.isEmpty ? data.str("output") : output
    }

    private var inspector: some View {
        VStack(spacing: 0) {
            if !shortWindow {
                HStack {
                    if singlePane {
                        PadSegmented(selection: $originalTab, items: [
                            .init(value: true, label: "Original", icon: nil, help: "Original"),
                            .init(value: false, label: "Page", icon: nil, help: "Page")
                        ]).accessibilityLabel("Preview").frame(maxWidth: 180)
                    }
                    Spacer()
                    detailsToggle
                }.padding(.horizontal, 12).padding(.vertical, 7)
                Divider()
            }
            // Folded, the details are as tall as their rows. Open output shares the height, with a divider to drag.
            if showsDetails && !outputOpen { runActivity; Divider() }
            VSplitView {
                if showsDetails && outputOpen { runActivity }
                Group {
                    if singlePane {
                        Group { if originalTab { originalPane } else { studyPage } }
                            .frame(minHeight: 0, maxHeight: .infinity, alignment: .top)
                    } else {
                        HSplitView {
                            if showOriginal { originalPane.frame(minWidth: 320, minHeight: 0, maxHeight: .infinity, alignment: .top) }
                            studyPage.frame(minWidth: 335, minHeight: 0, maxHeight: .infinity, alignment: .top)
                        }
                    }
                }
                // The panes keep their share under the run's details. On their own they take what the
                // window leaves, so a short one trims their foot and not their controls.
                .frame(maxWidth: .infinity, minHeight: showsDetails ? 195 : 0, maxHeight: .infinity, alignment: .top)
                .clipped()
            }
        }
    }

    private var runActivity: some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack {
                PadSelect(selection: $run,
                    options: [("", "Latest run")] + data.rows("jobs").map { ($0.rowID, MacRunWords.title($0)) },
                    small: true, expands: true, menuWidth: 380,
                    detail: { id in data.rows("jobs").first { $0.rowID == id }.flatMap(MacRunWords.exact) }).onChange(of: run) { _, _ in doc = ""; book = ""; step = "" }
                PadSelect(selection: $step,
                    options: [("", "Current step")] + data.rows("steps").map { call in
                        (call.rowID, "\(MacRunWords.status(call.str("status"))) · \(call.str("title"))")
                    }, small: true, expands: true, menuWidth: 380)
                Button("Inputs…") { perform("inspect", ["step": step], show: .inputs) }.disabled(step.isEmpty || busy)
            }
            if !data.str("warning").isEmpty { Text(data.str("warning")).foregroundStyle(.orange) }
            HStack {
                let summary = MacRunWords.summary(shownSteps, live: live)
                Text(summary).font(Pad.smMedium).lineLimit(1).truncationMode(.tail).help(summary)
                Spacer(minLength: 12)
                if outputOpen { Toggle("Follow", isOn: $follow) }
                Button { showsOutput.toggle() } label: {
                    Label("Output", systemImage: showsOutput ? "chevron.up" : "chevron.down")
                }.buttonStyle(PadRowStyle()).disabled(stream.isEmpty)
                    .help(showsOutput ? "Hide the model’s raw output" : "Show the model’s raw output")
                    .accessibilityValue(showsOutput ? "Expanded" : "Collapsed")
            }
            if outputOpen { ScrollViewReader { proxy in
                ScrollView {
                    Text(stream)
                        .font(.system(size: 12, design: .monospaced)).textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading).padding(10)
                    Color.clear.frame(height: 1).id("end")
                }.background(.background, in: RoundedRectangle(cornerRadius: 7))
                .onChange(of: stream, initial: true) { _, _ in if follow { proxy.scrollTo("end") } }
                .onChange(of: follow) { _, on in if on { proxy.scrollTo("end") } }
            } }
            controls
        }.padding(12)
            .frame(minHeight: outputOpen ? 250 : nil, idealHeight: outputOpen ? 280 : nil)
    }

    private var originalPane: some View {
        VStack(spacing: 0) {
            HStack {
                PadSelect(selection: Binding(get: { model.selectedSourceId ?? "" }, set: { id in
                    model.followOriginal = false; highlightSource = id; cite(id, nil, nil)
                }),
                    options: [("", "Choose file")] + files.map { ($0.id, $0.name) }, small: true, expands: true, menuWidth: 340)
                .accessibilityLabel("Original").help(model.selectedSource?.name ?? "Choose original")
                Toggle("Auto", isOn: $model.followOriginal).help("Follow the current file while reading and the first citation on each page")
                Button("Details…") { perform("trace", ["file": model.selectedSourceId ?? ""], show: .file) }
                    .disabled(model.selectedSource == nil || busy)
            }.padding(10)
            Divider()
            if model.selectedSource != nil { original.frame(maxWidth: .infinity, maxHeight: .infinity) }
            else if live && model.followOriginal {
                placeholder("Following original", reading != .null
                            ? "Unable to identify a single matching file. Choose one above."
                            : "The current source opens here as soon as it’s available.")
            } else { placeholder("No original selected", "Import a course file or choose one above.") }
        }
    }

    private var controls: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack {
                let usage = data["usage"] ?? .null
                let ceiling = Int(control["maxTokens"]?.int ?? usage["maxTokens"]?.int ?? 0)
                let used = usage.num("input") + usage.num("output")
                Button { model.workspaceTab = "Run log" } label: {
                    Text("\(usage.num("calls")) calls · \(used.formatted())" + (ceiling > 0 ? " / \(ceiling.formatted())" : "") + " tokens")
                        .foregroundStyle(ceiling > 0 && used >= ceiling ? Color.orange : Color.secondary)
                }.buttonStyle(.plain)
                    .help("Show usage by stage · \(usage.num("input")) input · \(usage.num("output")) output · \(usage.num("reported")) calls reported usage")
                if live {
                    Button(control.yes("paused") ? "Resume" : "Pause") { patch(["paused": !control.yes("paused")]) }
                    Button("Direct…") { run = data.str("jobId"); note = control.str("instructions"); sheet = .direct }
                    Button("Cancel…") { run = data.str("jobId"); confirm = "Cancel this run?" }
                }
                PadStepper("Week \(week)", value: $week, in: 0...999)
                if live {
                    let skip = control.rows("skip").compactMap { $0.int.map(Int.init) }
                    Button(control.num("priority") == week && control["priority"]?.int != nil ? "Clear priority" : "Write next") {
                        if control["priority"]?.int == Int64(week) { patch(["priority": NSNull()]) }
                        else { patch(["priority": week]) }
                    }
                    .help("Changes writing order. Choose weeks in Sources before starting to limit file reading.")
                    Button(skip.contains(week) ? "Unskip" : "Skip writing") { patch(["skip": skip.contains(week) ? skip.filter { $0 != week } : skip + [week]]) }
                }
                Button("Rebuild both pages…") { change(.rebuild, week: week) }.disabled(live)
                    .help("Make the week's pages again from its saved lesson, writing only what is missing")
            }.disabled(busy || !initialized)
        }
    }

    private var groupField: String { grouping == "Source" ? "sources" : "concepts" }
    private var groupValues: [String] {
        Set(data.rows("pages").flatMap { $0.rows(groupField).compactMap(\.string) }).sorted()
    }
    private var visiblePages: [JSONValue] {
        let pages = data.rows("pages")
        switch grouping {
        case "Week": return pages.sorted { $0.num("week") < $1.num("week") }
        case "Warnings": return pages.filter { $0.yes("flagged") || control["reviews"]?[$0.rowID]?.string == "hold" || doc == $0.rowID }
        case "Source", "Concept":
            return pages.filter { pageFilter.isEmpty || $0.rowID == doc || $0.rows(groupField).compactMap(\.string).contains(pageFilter) }
                .sorted { ($0.rows(groupField).first?.string ?? "") < ($1.rows(groupField).first?.string ?? "") }
        default: return pages
        }
    }
    private func pageLabel(_ p: JSONValue) -> String {
        var label = p.yes("flagged") ? "⚠ " : ""
        if grouping == "Week" { label += "W\(p.num("week")) · " }
        if ["Source", "Concept"].contains(grouping), let id = p.rows(groupField).first?.string {
            label += (files.first { $0.id == id }?.name ?? id) + " · "
        }
        return label + p.str("title") + " · " + p.str("state")
    }

    private var noRuns: Bool {
        !live && data.rows("jobs").isEmpty && data.rows("steps").isEmpty && data.str("jobId").isEmpty
    }

    private var logView: some View {
        PadForm {
            updatePlan(nil)
            PadFormSection("Run summary") {
                Text(data.str("output").isEmpty ? "Waiting for a summary" : data.str("output")).textSelection(.enabled)
                if let usage = data["usage"], usage.num("calls") > 0 {
                    Text("\(usage.num("reported")) of \(usage.num("calls")) calls reported usage · \(usage.num("input").formatted()) input · \(usage.num("output").formatted()) output")
                    if !data.rows("stageUsage").isEmpty {
                        Grid(alignment: .trailing, horizontalSpacing: 18, verticalSpacing: 7) {
                            GridRow {
                                Text("Stage").gridColumnAlignment(.leading)
                                Text("Calls")
                                Text("Input")
                                Text("Output")
                                Text("Total")
                            }.font(.headline)
                            ForEach(data.rows("stageUsage"), id: \.rowID) { stage in
                                GridRow {
                                    Text(stage.str("label"))
                                    Text(stage.num("calls").formatted())
                                    Text(stage.num("input").formatted())
                                    Text(stage.num("output").formatted())
                                    Text(stage.num("total").formatted()).bold()
                                }
                            }
                        }.monospacedDigit().textSelection(.enabled)
                    }
                    DisclosureGroup("Raw usage") {
                        Text(usage.pretty).font(.caption).textSelection(.enabled)
                    }
                }
            }
            PadFormSection("Steps") {
                ForEach(data.rows("steps"), id: \.rowID) { s in
                    DisclosureGroup {
                        Button("Inspect inputs…") { perform("inspect", ["step": s.rowID], show: .inputs) }
                        // What the pipeline calls the step, for matching it to a trace or a diagnostic report.
                        Text("Step").font(.headline)
                        Text([s.rowID, s.str("phase"), s.str("status")].filter { !$0.isEmpty }.joined(separator: " · ")).textSelection(.enabled)
                        ForEach(["account", "model", "effort", "thinking", "progress", "output", "outcome", "error"], id: \.self) { k in
                            if !s.str(k).isEmpty {
                                Text(k.capitalized).font(.headline)
                                Text(s.str(k)).textSelection(.enabled)
                            }
                        }
                    } label: {
                        Text((s.str("title").isEmpty ? s.rowID : s.str("title")) + " · " + MacRunWords.status(s.str("status")))
                    }
                }
            }
        }
    }

    private var liveLabel: String {
        if !doc.isEmpty || !book.isEmpty { return "Follow live preview" }
        if !current.str("title").isEmpty { return (live ? "Live · " : "") + current.str("title") }
        if reading != .null { return "Live extraction" }
        return live ? "Following run" : "Follow live preview"
    }

    private func followLive() {
        book = ""
        doc = ""
        step = ""
        compare = false
        showOriginal = true
        model.followOriginal = true
        follow = true
    }

    private var pageOptions: [(String, String)] {
        let drafts = visiblePages.map { ($0.rowID, pageLabel($0)) }
        let published = data.rows("books").map { ("book:" + $0.rowID, $0.str("title") + " · Published") }
        return [("", liveLabel)] + drafts + published
    }

    private var compareToggle: some View { Toggle("Compare", isOn: $compare) }

    private var studyPage: some View {
        let canCompare = !current.rows("comparison").isEmpty
        return VStack(alignment: .leading, spacing: 0) {
            HStack {
                if !singlePane {
                    Button { showOriginal.toggle() } label: { Image(systemName: "sidebar.left") }.buttonStyle(.padIcon).help("Show or hide original")
                }
                PadOptions(title: grouping, width: 290) {
                    PadSelect(selection: $grouping, options: ["Week", "Run order", "Source", "Concept", "Warnings"].map { ($0, $0) },
                              title: "Group by", expands: true)
                    if grouping == "Source" || grouping == "Concept" {
                        PadSelect(selection: $pageFilter, options: [("", "All")] + groupValues.map { value in
                            (value, files.first { $0.id == value }?.name ?? value)
                        }, title: "Filter", expands: true)
                    }
                }.onChange(of: grouping) { _, _ in pageFilter = "" }
                PadSelect(selection: Binding(get: { book.isEmpty ? doc : "book:" + book }, set: { id in
                    if id.isEmpty { followLive(); return }
                    book = id.hasPrefix("book:") ? String(id.dropFirst(5)) : ""
                    doc = book.isEmpty ? id : ""
                }),
                    options: pageOptions, small: true, expands: true, menuWidth: 340)
                    .accessibilityLabel("Page")
                if canCompare && shortWindow { compareToggle }
            }.padding(10)
            let early = data["early"].flatMap { $0.str("doc").isEmpty ? nil : $0 }
            let canFollow = live && (!model.followOriginal || !book.isEmpty || !doc.isEmpty || compare)
            if early != nil || canFollow || canCompare && !shortWindow {
                PadActions {
                    if let early {
                        Button("Week \(early.num("week")) draft") { doc = early.str("doc") }
                            .help("Read this week's verified excerpts while other files are processing")
                    }
                    if canFollow {
                        Button("Follow live", action: followLive).help("Follow the current file and live preview")
                    }
                    if canCompare && !shortWindow { compareToggle }
                }.padding(.horizontal, 10).padding(.bottom, 10)
            }
            Divider()
            if tab == "Activity" && !previewIssue.isEmpty {
                PadInlineError(message: previewIssue).padding(10)
            }
            if current.str("title").isEmpty {
                if reading != .null {
                    MacReadingPreview(reading: reading, sourceText: model.followOriginal && autoTarget != nil ? model.previewedTextContext : nil)
                } else if previewTarget != nil && current == .null {
                    ProgressView("Loading page…").frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if live {
                    placeholder(activity["caption"]?.string ?? "Preparing preview",
                                activity["task"]?.string ?? "The first draft will open automatically.")
                } else {
                    placeholder("Page preview", "Choose a run or a published notebook above.")
                }
            } else {
                pageHeader.padding(10)
                if current.yes("provisional") {
                    Text("Verified excerpts so far. This draft updates as more files are read.")
                        .font(Pad.xs).foregroundStyle(.secondary).padding(.horizontal, 10).padding(.bottom, 6)
                }
                let html = current.rows("sections").map { $0.str("markup") }.joined()
                HSplitView {
                    if compare {
                        VStack {
                            Text("Published").font(Pad.smMedium)
                            preview(current.rows("comparison").map { $0.str("markup") }.joined())
                        }
                    }
                    if html.isEmpty { placeholder("Waiting for content", "The first section will appear here.") }
                    else { preview(html) }
                }
            }
        }
    }

    private func preview(_ html: String) -> some View {
        MacStudyPreview(markup: html, highlight: model.followOriginal ? "" : highlightSource) { id, page, time in
            guard files.contains(where: { $0.id == id }) else { issue = "This citation’s source is no longer in the course."; return }
            model.followOriginal = false
            highlightSource = ""
            cite(id, page, time)
            if tab != "Inspector" { model.workspaceTab = "Inspector"; showOriginal = true; originalTab = true }
        }.frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var pageHeader: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(current.str("title")).font(Pad.smMedium).lineLimit(1)
                Spacer()
                Text(current.yes("provisional") ? "Early draft" : current.str("state").capitalized).foregroundStyle(.secondary)
                if !current.str("book").isEmpty { Button("Open") { openNotebook(current.str("book")) } }
                if live && book.isEmpty && !current.yes("provisional") {
                    let id = current.str("doc")
                    PadMenu(control["reviews"]?[id]?.string?.capitalized ?? "Decision") {
                        ForEach(["approve", "hold", "reject"], id: \.self) { decision in
                            Button(decision.capitalized) { patch(["reviews": [id: decision]]) }
                        }
                    }.fixedSize()
                }
            }
            if !current.rows("warnings").isEmpty {
                ScrollView { MacCourseNotes(current) }.frame(maxHeight: 110)
            }
            if !current.rows("sections").isEmpty {
                HStack {
                    PadSelect(selection: Binding(get: { part.rowID }, set: { section = $0 }),
                        options: current.rows("sections").map { ($0.rowID, $0.rowID + " · " + String($0.str("text").prefix(48))) }, small: true, expands: true, menuWidth: 340)
                    if !part.str("tool").isEmpty {
                        Button(part.str("tool").hasPrefix("<!--padsync-practice-v1:") ? "Code practice" : "Activity") {
                            detail = part; sheet = .activity
                        }
                    }
                    PadMenu("Actions") {
                        if current.str("state") == "ready" {
                            Button("Review this version") { perform("revision") }
                            Button("Edit text…") { pin(); note = part.str("text"); sheet = .edit }
                        }
                        if !current.str("book").isEmpty && current.str("state") != "draft" {
                            Button(custom ? "Rewrite section…" : "Revise section…") { pin(); note = ""; sheet = .rewrite }
                        }
                        if !custom, lesson(current.num("week")) != nil {
                            Button("Revise Week \(current.num("week"))…") { change(.revise, week: current.num("week")) }
                            Button("Rewrite Week \(current.num("week")) from scratch…") { change(.scratch, week: current.num("week")) }
                        }
                        Button("Repair week \(current.num("week"))") { perform("render", ["week": current.num("week")]) }
                    }.fixedSize()
                }
            }
        }.disabled(busy || (!run.isEmpty && run != data.str("jobId")) ||
                   (!doc.isEmpty && doc != current.str("doc")) || (!book.isEmpty && book != current.str("book")))
    }

    private func pin() {
        if book.isEmpty { run = data.str("jobId"); doc = current.str("doc") }
        section = part.rowID
    }

    private func impact(_ row: JSONValue, _ name: String) -> String {
        switch name {
        case "annotations":
            let destination = row.str("destination") == "stays" ? "remain in place" : "move to the orphan tray"
            return "\(row.str("sectionTitle")) · \(row.num("ink")) strokes \(destination)"
        case "cards": return row.str("front") + "\n" + row.str("reason")
        case "sources": return [row.str("name"), row.str("state"), row.str("error")].filter { !$0.isEmpty }.joined(separator: " · ")
        case "evidence": return [row.str("affectedClaim"), "Before\n" + row.str("oldPassage"), "After\n" + row.str("newPassage")].joined(separator: "\n")
        default: return row.pretty
        }
    }

    private func courseEmpty(_ icon: String, _ title: String, _ message: String) -> some View {
        PadEmpty(icon: icon, title: title, message: message) {
            Button("View sources") { app.showCourse(course, panel: "Pipeline") }.buttonStyle(.padSecondary)
        }.frame(maxWidth: .infinity, maxHeight: .infinity).padCard(radius: 14)
    }

    private var reviews: some View {
        Group {
            if review.isEmpty {
                courseEmpty("checkmark.circle", "Nothing needs approval", data.yes("manual")
                    ? "New pages and changes to existing work will appear here for review."
                    : "Changes to existing work wait here. New pages publish automatically.")
            } else {
                HStack(alignment: .top, spacing: 18) {
                    if !singlePane || compactDetail {
                        proposalPreview.frame(maxWidth: .infinity, maxHeight: .infinity).padCard(radius: 14)
                    }
                    if !singlePane || !compactDetail {
                        impactPanel.frame(width: singlePane ? nil : min(432, workspaceWidth * 0.36)).padCard(radius: 14)
                    }
                }
            }
        }.frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var proposalPreview: some View {
        let pages = plan.rows("preview")
        return VStack(spacing: 0) {
            HStack {
                if !singlePane { Label("Draft", systemImage: "book.closed").font(Pad.baseMedium) }
                if !pages.isEmpty {
                    PadSelect(selection: $previewIndex,
                        options: pages.enumerated().map { ($0.offset, "\($0.offset + 1) · \($0.element.str("title"))") }, expands: true)
                }
                Spacer()
                if singlePane { Button("Review changes") { compactDetail = false } }
            }.padding(.horizontal, 20).frame(height: 58)
            Divider()
            if loadedProposal != review {
                if previewFailed { Text("Refresh the preview to try again.").padding() }
                else { ProgressView().padding() }
            } else if pages.indices.contains(previewIndex) {
                preview(pages[previewIndex].str("markup"))
            } else {
                placeholder("Changes only", "Check the affected records before applying this update.")
            }
        }
    }

    private var impactPanel: some View {
        let queue = data.rows("queue")
        let ready = loadedProposal == review && !plan.str("signature").isEmpty
        let pages = plan.rows("pages")
        return VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text("Review changes").font(Pad.font(17, .semibold))
                Spacer()
                Button { issue = ""; previewRevision += 1 } label: {
                    Image(systemName: "arrow.clockwise")
                }.buttonStyle(.padIcon).help("Refresh preview").disabled(busy || (!ready && !previewFailed))
            }.padding(.horizontal, 18).frame(height: 58)
            Divider()
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if queue.count > 1 {
                        PadSelect(selection: $review, options: queue.map { ($0.rowID, $0.str("title")) },
                                  title: "Proposal", expands: true).disabled(busy)
                    }
                    if ready {
                        if !plan.rows("scanWarnings").isEmpty || !plan.rows("warnings").isEmpty { MacCourseNotes(plan) }
                        ForEach(MacReviewImpact.attention(plan), id: \.self) { warning in
                            Label(warning, systemImage: "exclamationmark.triangle")
                                .font(Pad.sm).foregroundStyle(Pad.amber700)
                        }
                        if !pages.isEmpty {
                            Text("Proposed pages · \(pages.count)").font(Pad.smMedium)
                            ForEach(Array(pages.enumerated()), id: \.offset) { i, page in
                                reviewPage(page, index: i)
                            }
                        }
                        reviewRecords
                    } else if previewFailed {
                        Button("Refresh preview") { issue = ""; previewRevision += 1 }
                    } else {
                        HStack { ProgressView(); Text("Checking what will change…") }.font(Pad.sm)
                    }
                }.frame(maxWidth: .infinity, alignment: .leading).padding(16)
            }.id(review)
            Divider()
            VStack(spacing: 10) {
                Text("Applies the entire proposal · 0 AI tokens")
                    .font(Pad.xs).foregroundStyle(Pad.textMuted).multilineTextAlignment(.center)
                Button { perform("apply", ["jobId": review, "signature": plan.str("signature")]) } label: {
                    Label("Apply proposal", systemImage: "checkmark.circle").frame(maxWidth: .infinity)
                }.buttonStyle(.padPrimary).disabled(!ready)
                Button("Discard proposal…") {
                    discardID = review
                    confirm = "Discard this proposed update?"
                }.buttonStyle(PadRowStyle(link: true))
            }.padding(16).disabled(busy)
        }
    }

    private func reviewPage(_ page: JSONValue, index: Int) -> some View {
        let chosen = !singlePane && previewIndex == index
        return VStack(alignment: .leading, spacing: 8) {
            Button {
                previewIndex = index
                if singlePane { compactDetail = true }
            } label: {
                HStack(spacing: 10) {
                    Image(systemName: chosen ? "book.fill" : "book").foregroundStyle(Pad.brand700)
                    VStack(alignment: .leading, spacing: 5) {
                        Text(page.str("title")).font(Pad.smMedium)
                        Text(MacReviewImpact.summary(page)).font(Pad.xs).foregroundStyle(Pad.textBody)
                    }.multilineTextAlignment(.leading).frame(maxWidth: .infinity, alignment: .leading)
                    Image(systemName: "chevron.right").font(Pad.xs).foregroundStyle(Pad.textMuted)
                }.contentShape(Rectangle())
            }.buttonStyle(.plain).help("Preview this page")
            DisclosureGroup("Section details") {
                ForEach(Array(page.rows("sections").enumerated()), id: \.offset) { _, section in
                    VStack(alignment: .leading, spacing: 3) {
                        Text(section.str("title")).font(Pad.sm)
                        let ink = section.num("ink")
                        Text(MacReviewImpact.label(section) + (ink > 0 ? " · " + plural(ink, "ink stroke") : ""))
                            .font(Pad.xs).foregroundStyle(Pad.textMuted)
                    }.textSelection(.enabled).padding(.vertical, 3)
                }
            }
        }.padding(12).background(chosen ? Pad.current : Pad.slate50, in: RoundedRectangle(cornerRadius: 10))
    }

    @ViewBuilder private var reviewRecords: some View {
        let labels = ["annotations": "Handwriting", "cards": "Affected cards", "sources": "Source files", "evidence": "Notes to review"]
        ForEach(["annotations", "cards", "sources", "evidence"], id: \.self) { name in
            let rows = plan.rows(name)
            if !rows.isEmpty {
                DisclosureGroup("\(labels[name] ?? name) (\(rows.count))") {
                    ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                        Text(impact(row, name)).font(Pad.sm).textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 6)
                    }
                }
            }
        }
    }

    private var settings: some View {
        PadForm {
            PadFormSection("Sources and processing") {
                updatePlan(nil)
            }
            PadFormSection("Other models for the pipeline") {
                if let error = app.settings.error { PadInlineError(message: error) }
                if app.settings.prefsLoaded {
                    MacConsultationSettings(model: app.settings, scope: .pipeline)
                } else if app.settings.loading {
                    ProgressView("Loading model permissions…")
                } else {
                    Button("Reload model permissions") { Task { await app.settings.refresh(modelsOnly: true) } }
                        .buttonStyle(.padSecondary)
                }
            }.task { await app.settings.refresh(modelsOnly: true) }
            PadFormSection("Publication") {
                Toggle("Require my approval before publishing new pages", isOn: $manual)
                Text("Existing work always gets an impact review. Checked new pages can open while the run continues.")
            }
            PadFormSection("Workflow for new runs") {
                Toggle("Let the model plan the order and add activities", isOn: $adaptive)
                VStack(alignment: .leading, spacing: 6) {
                    Text("Course instructions")
                    TextField("Course instructions", text: $instructions, prompt: .padHint("Instructions for new runs"), axis: .vertical).padInput().lineLimit(3...8)
                }
                VStack(alignment: .leading, spacing: 6) {
                    Text("How you're assessed")
                    TextField("How you're assessed", text: $assessment, prompt: .padHint("For example, midterm and final on paper, with MATLAB as a calculator"), axis: .vertical).padInput().lineLimit(2...6)
                    Text("Worked examples and practice lean towards this the next time a page is written.").font(Pad.xs).foregroundStyle(Pad.textMuted)
                }
                PadSelect(selection: $writers, options: [(0, "Automatic")] + (1...4).map { ($0, String($0)) }, title: "Parallel writers")
                LabeledContent("Model calls per job") {
                    TextField("Model call limit", value: $budget, format: .number).padInput().frame(width: 150)
                }
                LabeledContent("Tokens per job") {
                    TextField("Token limit", value: $tokenBudget, format: .number).padInput().frame(width: 150)
                }
                Text("Use 0 for no limit.").foregroundStyle(Pad.textMuted)
                Text("Pauses new calls when reported input and output reach the limit, including cached input. In-flight calls finish. Providers may omit usage.").foregroundStyle(.secondary)
            }
            PadFormSection("Daily processing") {
                LabeledContent("Local time") {
                    TextField("Time", text: $time, prompt: .padHint("08:30")).padInput().frame(width: 150)
                }
                Text("Use 24-hour time or leave blank to turn scheduling off. Keep this Mac signed in. Missed scans catch up on wake.")
                Button("Save settings") {
                    let policy: [String: Any] = ["adaptive": adaptive, "instructions": instructions, "writers": writers,
                                                  "separateReview": separate, "maxCalls": budget, "maxTokens": tokenBudget,
                                                  "mechanicalModel": mechanicalModel]
                    perform("settings", ["policy": policy, "manual": manual, "time": time, "assessment": assessment])
                }.buttonStyle(.pad(.primary)).disabled(!(0...10000).contains(budget) || !(0...1_000_000_000).contains(tokenBudget))
            }
        }.disabled(!initialized || busy)
    }

    private var topics: some View {
        PadForm {
            updatePlan(nil)
            if !insights.rows("orphans").isEmpty {
                PadFormSection("Orphan tray") {
                    ForEach(insights.rows("orphans"), id: \.rowID) { o in
                        HStack {
                            Text("\(o.str("title")) · \(o.str("book")) · \(o.str("source")) · \(o.num("ink")) ink strokes")
                            Spacer()
                            Button("Restore") { perform("restore", ["section": o.rowID]) }
                        }
                    }
                }
            }
            PadFormSection("Study priorities") {
                PadField(placeholder: "Search topics", text: $filter, icon: "magnifyingglass")
                if insights.rows("priorities").isEmpty {
                    Text("Process course files to build a list of topics to study.").foregroundStyle(Pad.textMuted)
                } else if !filter.isEmpty && !insights.rows("priorities").contains(where: { $0.str("label").localizedCaseInsensitiveContains(filter) }) {
                    Button("No matches · Clear search") { filter = "" }.buttonStyle(PadRowStyle(link: true))
                }
                ForEach(insights.rows("priorities").filter { filter.isEmpty || $0.str("label").localizedCaseInsensitiveContains(filter) }, id: \.rowID) { p in
                    DisclosureGroup("\(p.str("label")) · \(p.str("level")) · \(p.num("cards")) cards · \(p.num("open")) open questions") {
                        if let t = insights.rows("topics").first(where: { $0.rowID == p.rowID }) {
                            Text(t.rowID + (t["week"]?.int == nil ? "" : " · Week \(t.num("week"))"))
                            if !t.str("parent").isEmpty { Text("Parent · " + t.str("parent")) }
                            let links = t.rows("related").compactMap(\.string)
                            if !links.isEmpty { Text("Related · " + links.joined(separator: ", ")) }
                        }
                        if let next = p["next"] { Text("\(next.str("title")) in \(next.num("days")) days") }
                        DisclosureGroup("Ranking details") { Text(p.pretty).font(.caption).textSelection(.enabled) }
                    }
                }
            }
            if !insights.rows("links").isEmpty {
                PadFormSection("Suggested connections") {
                    ForEach(Array(insights.rows("links").enumerated()), id: \.offset) { _, l in
                        HStack {
                            let args = ["from": l.str("from"), "to": l.str("to")]
                            Text("\(l.str("from")) ↔ \(l.str("to")) · \(l.num("count")) references")
                            Spacer()
                            Button("Connect") { perform("link", args) }
                            Button("Dismiss") { perform("dismissLink", args) }
                        }
                    }
                }
            }
            if !insights.rows("struggles").isEmpty {
                PadFormSection("Topics to revisit") {
                    ForEach(Array(insights.rows("struggles").enumerated()), id: \.offset) { _, s in
                        HStack {
                            Text(s.str("label") + " · " + s.str("line"))
                            Spacer()
                            Button("Improve") { perform("improve", ["section": s.str("concept")]) }
                            if s.num("rewritten") > 0 {
                                Button("Undo") { perform("improve", ["section": s.str("concept"), "note": "undo"]) }
                                    .help("Go back to the section as it was before it was improved")
                            }
                        }
                    }
                }
            }
            PadMenu("Export…") {
                Button("Export study signals…") { export(insights.str("signal"), name: "study-signals.json") }
                Button("Export office hours notes…") { export(insights.str("office"), name: "office-hours.md") }
            }
        }.disabled(busy)
    }

    private func export(_ text: String, name: String) {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = name
        guard panel.runModal() == .OK, let url = panel.url else { return }
        do { try text.write(to: url, atomically: true, encoding: .utf8) }
        catch { issue = error.localizedDescription }
    }

    @State private var removing = false
    @State private var limit = 0

    private func detailView(_ item: Detail) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text(item == .rewrite && !custom ? "Revise section" : [.revise, .scratch, .rebuild, .activities].contains(item) ? "\(item.rawValue) · Week \(lessonWeek)" : item.rawValue).font(.headline)
                Spacer()
                Button("Close") { sheet = nil }.keyboardShortcut(.cancelAction)
            }
            if !issue.isEmpty { PadInlineError(message: issue) }
            Divider()
            switch item {
            case .inputs:
                ScrollView { Text(detail.str("text")).font(.system(.caption, design: .monospaced)).textSelection(.enabled) }
            case .activity:
                if let practice = CodePractice(detail.str("tool"), concept: detail.rowID) {
                    CodePracticeView(practice: practice, courseId: course, database: app.store.database, sync: app.store.sync)
                        .frame(minWidth: 780, idealWidth: 1000, minHeight: 550, idealHeight: 700)
                } else {
                    MacStudyPreview(markup: detail.str("tool"), activity: true).frame(minWidth: 650, minHeight: 465)
                }
            case .file: fileDetails
            case .revise, .scratch, .rebuild: lessonChange(item)
            case .activities: activitiesChange
            default: editor(item)
            }
        }.padding(18).frame(minWidth: 510, idealWidth: 680, minHeight: item == .activities ? nil : 335, idealHeight: item == .activities ? nil : 480)
    }

    private var fileDetails: some View {
        VStack(alignment: .leading) {
            let file = detail.str("file")
            Text(detail["details"]?.str("name") ?? "").font(.headline)
            ScrollView {
                VStack(alignment: .leading) {
                    ForEach(Array(detail.rows("trace").enumerated()), id: \.offset) { _, t in
                        Text("\(t.str("notebookTitle")) · \(t.str("sectionTitle")) · \(t.num("pieces")) excerpts")
                    }
                    if let info = detail["details"] {
                        Text(info.str("path")).textSelection(.enabled)
                        Text(info.str("state").capitalized + " · " + ByteCountFormatter.string(fromByteCount: Int64(info.num("size")), countStyle: .file))
                        if !info.str("error").isEmpty { Text(info.str("error")).foregroundStyle(.orange) }
                        DisclosureGroup("File metadata") { Text(info.pretty).font(.caption).textSelection(.enabled) }
                    }
                }.frame(maxWidth: .infinity, alignment: .leading)
            }
            Text(detail.str("summary")).foregroundStyle(.secondary)
            HStack {
                Button("Process file") { perform("processFile", ["file": file]) }
                Button(detail["details"]?.str("state") == "processed" ? "Mark unprocessed" : "Mark processed") { perform("mark", ["file": file]) }
                Spacer()
                Button("Remove…", role: .destructive) { removing = true }
            }.disabled(busy)
        }.padDialog("Remove from this course?", isPresented: $removing,
                    message: "\(detail.str("summary")) The disk file stays in place.",
                    action: "Remove", cancel: "Cancel", destructive: true) {
            perform("remove", ["file": detail.str("file"), "signature": detail.str("signature")])
        }
    }

    /// Opening an action never starts a job. The scope and any extra book work are visible first.
    private func lessonChange(_ item: Detail) -> some View {
        let saved = lesson(lessonWeek) ?? .null
        let estimate = price(item, topic: topic, textbook: textbook)
        let editing = item == .revise
        let rebuilding = item == .rebuild
        return VStack(alignment: .leading, spacing: 14) {
            if editing {
                Text("AI reads the saved lesson and relevant slides, then edits and checks only the parts you ask about.")
                    .foregroundStyle(Pad.textBody)
                PadSelect(selection: $topic, options: [("", "All of Week \(lessonWeek)")] + saved.rows("topics").map {
                    ($0.rowID, $0.rowID + " · " + $0.str("label"))
                }, title: "Part of the lesson", expands: true)
                Text("What should change?").font(Pad.smMedium)
                PadTextArea(placeholder: "Add a worked example showing how to tell if two vectors are perpendicular…", text: $note)
            } else if rebuilding {
                Text("Rebuild the Overview and Lesson from saved material. AI fills gaps and checks any textbook images that still need it. This won’t reread your files.")
                    .foregroundStyle(Pad.textBody)
            } else {
                Text("AI writes and checks every section again from the slides. Earlier edits won’t carry over. The current textbook excerpts stay unless you choose new ones.")
                    .foregroundStyle(Pad.textBody)
                Toggle("Choose new textbook excerpts too", isOn: $textbook)
            }
            VStack(alignment: .leading, spacing: 6) {
                Label(estimate.label, systemImage: "cpu").font(Pad.baseMedium).foregroundStyle(Pad.brand700)
                Text(estimate.detail).foregroundStyle(Pad.textBody)
                Text("Estimates include input and output. Actual usage can vary.").font(Pad.xs).foregroundStyle(Pad.textMuted)
            }.font(Pad.sm).frame(maxWidth: .infinity, alignment: .leading)
                .padding(14).background(Pad.brand50, in: RoundedRectangle(cornerRadius: 10))
            if !editing { Spacer(minLength: 0) }
            Text(rebuilding && !data.yes("manual")
                 ? "Pages may publish automatically. Changes that need your approval go to Review."
                 : "You’ll review the changes before they replace your pages.")
                .font(Pad.sm).foregroundStyle(Pad.textMuted)
            Button {
                if editing { perform("revise", ["week": lessonWeek, "section": topic, "note": note]) }
                else if rebuilding { perform("render", ["week": lessonWeek]) }
                else { perform("scratch", ["week": lessonWeek, "textbook": textbook]) }
            } label: {
                Text(editing ? "Draft changes for review" : rebuilding ? "Rebuild both pages" : "Draft a new lesson")
                    .frame(maxWidth: .infinity)
            }.buttonStyle(.padPrimary)
                .disabled(busy || live || prices == nil || model.runningJob(courseId: course) != nil ||
                          (editing && note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty))
        }
    }

    private var activitiesChange: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("AI reads the saved Lesson and picks the sections that would benefit from practice. This won’t reread your files.")
                .foregroundStyle(Pad.textBody).fixedSize(horizontal: false, vertical: true)
            Text("You’ll review all the activities together before they’re added.").font(Pad.sm).foregroundStyle(Pad.textMuted)
            Button { perform("activities", ["week": lessonWeek]) } label: {
                Text(Detail.activities.rawValue).frame(maxWidth: .infinity)
            }.buttonStyle(.padPrimary).disabled(busy || live || model.runningJob(courseId: course) != nil)
        }
    }

    private func editor(_ item: Detail) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            if item == .create { PadStepper("Week \(week)", value: $week, in: 0...999) }
            if item == .edit { Text("Plain text replaces this section’s formatting, answer and citations. Review the result before applying.") }
            if item == .direct {
                TextField("Model call limit (0 for unlimited)", value: $limit, format: .number).padInput()
                TextField("Token limit (0 for unlimited)", value: $tokenLimit, format: .number).padInput()
                    .onAppear {
                        limit = Int(control["maxCalls"]?.int ?? data["usage"]?["maxCalls"]?.int ?? Int64(budget))
                        tokenLimit = Int(control["maxTokens"]?.int ?? data["usage"]?["maxTokens"]?.int ?? Int64(tokenBudget))
                    }
            }
            Text(item == .edit ? part.rowID : "Instructions").font(Pad.smMedium)
            PadTextArea(placeholder: "Enter text…", text: $note)
            Button(item == .edit ? "Preview changes" : "Submit") {
                switch item {
                case .create: perform("create", ["week": week, "note": note])
                case .direct: patch(["instructions": note, "maxCalls": limit, "maxTokens": tokenLimit])
                default: perform(item == .edit ? "revision" : "rewrite", ["section": section, "note": note])
                }
            }.buttonStyle(.pad(.primary)).disabled(busy || (item != .direct && note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty) || (item == .direct && (!(0...10000).contains(limit) || !(0...1_000_000_000).contains(tokenLimit))))
        }
    }

    private func placeholder(_ title: String, _ message: String) -> some View {
        PadEmpty(icon: "doc.text", title: title, message: message) { EmptyView() }.frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

private extension MacPipelineWorkspace {
    @ViewBuilder var courseHeader: some View {
        if let folder = model.selectedCourse {
            CourseHeader(app: app, course: folder, selection: tab, titled: tab != "Inspector" || workspaceHeight >= 440, onSelect: { id in
                compactDetail = false
                if id == "Activity" || id == "Pipeline" { run = ""; followLive() }
            }) {
                if busy { ProgressView() }
                if tab == "Pipeline" { sourceActions }
            }
        }
    }

    var dashboard: some View {
        VStack(spacing: 12) {
            if singlePane {
                PadSegmented(selection: $compactPlan, items: [
                    .init(value: false, label: "Files", icon: "folder", help: "Source files"),
                    .init(value: true, label: "Next run", icon: "checklist", help: "Choose files and outputs")
                ])
            }
            if live {
                Button { run = ""; followLive(); model.workspaceTab = "Activity" } label: {
                    HStack {
                        Image(systemName: "waveform")
                        Text(activity.str("task").isEmpty ? "View AI activity" : activity.str("task")).lineLimit(1)
                        Spacer()
                        Text(activity.str("position"))
                        Image(systemName: "chevron.right")
                    }.padding(12).background(Pad.current, in: RoundedRectangle(cornerRadius: 10))
                }.buttonStyle(.plain)
            }
            HStack(alignment: .top, spacing: workspaceWidth > 960 ? 26 : 14) {
                if !singlePane || !compactPlan {
                    sourceFiles(MacWeekTools(links: { AnyView(weekLinks($0)) }, menu: { AnyView(weekMenu($0)) })).frame(maxWidth: .infinity)
                }
                ScrollView {
                    updateCard.padding(2)
                }.frame(width: singlePane ? (compactPlan ? nil : 0) : min(410, max(340, workspaceWidth * 0.32)))
                    .clipped().allowsHitTesting(!singlePane || compactPlan).accessibilityHidden(singlePane && !compactPlan)
            }
        }.frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func preview(_ proposal: JSONValue) {
        review = proposal.rowID
        model.workspaceTab = "Review"
    }

    private var updateCard: some View {
        VStack(alignment: .leading, spacing: 16) {
            if let pending = data.rows("queue").first {
                MacWeekAction(title: "Preview changes", icon: "doc.text.magnifyingglass",
                              summary: "\(MacReviewImpact.scope(pending)) · Check the proposed update and its impact on handwriting and cards before applying it.",
                              price: MacWeekPrice(label: "0 AI tokens", detail: "Preview, apply and discard use the saved proposal. Opening it changes nothing.")) {
                    preview(pending)
                }.padding(.horizontal, 12).background(Pad.brand50, in: RoundedRectangle(cornerRadius: 12))
                    .disabled(busy)
            }
            updatePlan(initialized ? data.yes("manual") : nil).disabled(busy)
        }
    }

    private func published(_ n: Int, _ kind: MacWeekPage.Kind) -> (id: String, page: MacWeekPage)? {
        model.currentMaterials.documents.first { $0.value.week == n && $0.value.kind == kind }.map { ($0.key, $0.value) }
    }

    /// The sheets say what each change costs before it starts.
    @ViewBuilder private func weekMenu(_ n: Int) -> some View {
        let locked = busy || live || model.runningJob(courseId: course) != nil
        if lesson(n) != nil {
            Button(Detail.revise.rawValue + "…") { change(.revise, week: n) }.disabled(locked)
            Button(Detail.activities.rawValue + "…") { change(.activities, week: n) }.disabled(locked)
            Button(Detail.rebuild.rawValue + "…") { change(.rebuild, week: n) }.disabled(locked)
            Button(Detail.scratch.rawValue + "…") { change(.scratch, week: n) }.disabled(locked)
        }
        Button(model.currentMaterials.topics.contains { $0.week == Int64(n) } ? "Work out topics again…" : "Work out topics…") { topicWeek = n }
            .disabled(locked || !canPlanTopics(n))
        let pages = MacWeekPage.Kind.allCases.compactMap { published(n, $0) }
        if !pages.isEmpty {
            Divider()
            ForEach(pages, id: \.id) { entry in
                Button("Delete \(entry.page.kind.label)…", role: .destructive) { deleting = entry }.disabled(locked)
            }
        }
    }

    private func deletePage(_ id: String, page: MacWeekPage) {
        do {
            guard model.currentMaterials.documents[id] == page, let row = try app.library.fetchEntity(id),
                  row.kind == .notebook, !row.deleted, MacWeekPage(doc: row.data.str("doc")) == page else {
                issue = "That notebook has changed. Check this week again."
                return
            }
            try app.library.setDeleted(id: id, deleted: true)
            receipt = "\(page.name) moved to Recently Deleted."
        } catch { issue = error.localizedDescription }
    }

    /// The week's pages, open in one click. One that isn't written yet takes no room.
    @ViewBuilder func weekLinks(_ n: Int) -> some View {
        ForEach(MacWeekPage.Kind.allCases, id: \.self) { kind in
            // A completed run can outlive its notebook. Keep those snapshots in Activity.
            let previewing = live || data.rows("queue").contains { $0.rowID == data.str("jobId") }
            if let page = published(n, kind) {
                Button(kind.label) { openNotebook(page.id) }.help("Open " + page.page.name)
            } else if previewing, let draft = data.rows("pages").first(where: {
                MacWeekPage(doc: $0.rowID).map { $0.week == n && $0.kind == kind } == true
            }) {
                Button(kind.label + " draft") {
                    book = ""; doc = draft.rowID; model.workspaceTab = "Activity"; compactDetail = true; step = ""
                }.help("See this run’s draft")
            }
        }
    }

    var activityWorkspace: some View {
        VStack(spacing: 18) {
            HStack(spacing: 18) {
                Image(systemName: "waveform").font(.title2).foregroundStyle(Pad.brand700)
                    .frame(width: 44, height: 44).background(Pad.surface, in: RoundedRectangle(cornerRadius: 12))
                VStack(alignment: .leading, spacing: 6) {
                    Text(activity.str("task").isEmpty ? (live ? "Processing course" : "Run history") : activity.str("task"))
                        .font(Pad.font(16, .semibold)).lineLimit(2)
                    Text([activity.str("file"), activity.str("position"), activity.str("caption"), activity.str("message"), data.str("warning")]
                        .filter { !$0.isEmpty }.joined(separator: " · "))
                        .font(Pad.sm).foregroundStyle(Pad.textMuted).lineLimit(2)
                }.frame(maxWidth: .infinity, alignment: .leading)
                if workspaceWidth > 950 {
                    MacStageProgress(steps: data.rows("steps"), pending: !data.rows("queue").isEmpty)
                        .frame(width: min(422, workspaceWidth * 0.38))
                }
                if let pending = data.rows("queue").first {
                    Button("Preview changes") { preview(pending) }.buttonStyle(.padPrimary).fixedSize().disabled(busy)
                }
                if live {
                    Button(control.yes("paused") ? "Resume" : "Pause") { patch(["paused": !control.yes("paused")]) }
                        .buttonStyle(.padSecondary).disabled(busy || (!run.isEmpty && run != data.str("jobId")))
                }
                MoreMenu {
                    if live {
                        Button("Models and recovery…") { model.recoveryJob = data.str("jobId") }
                        Button("Direct…") { run = data.str("jobId"); note = control.str("instructions"); sheet = .direct }
                        Button("Cancel run…") { run = data.str("jobId"); confirm = "Cancel this run?" }
                    }
                    Button("Original and page inspector") { model.workspaceTab = "Inspector" }
                    Button("Full run log and usage") { model.workspaceTab = "Run log" }
                }
            }.padding(20).background(LinearGradient(colors: [Pad.current, Pad.brand50], startPoint: .leading,
                                                      endPoint: .trailing), in: RoundedRectangle(cornerRadius: 14))
                .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(Pad.brand500.opacity(0.34)))
            if singlePane {
                Button(compactDetail ? "Back to activity" : "View page or event") { compactDetail.toggle() }
            }
            HStack(spacing: 18) {
                if !singlePane || !compactDetail {
                    MacActivityFeed(data: data, live: live, run: $run, step: $step,
                                    reset: { followLive() }, showLog: { model.workspaceTab = "Run log" })
                        .frame(width: singlePane ? nil : max(355, workspaceWidth * 0.40))
                }
                if !singlePane || compactDetail {
                    if let event = data.rows("steps").first(where: { $0.rowID == step }) {
                        MacEventInspector(event: event, inspect: { perform("inspect", ["step": event["consultedBy"]?.string ?? step], show: .inputs) },
                                          settings: { model.workspaceTab = "Settings" },
                                          showDraft: { step = "" }, showFile: showFile)
                    } else {
                        studyPage.padCard(radius: 14)
                    }
                }
            }.frame(maxWidth: .infinity, maxHeight: .infinity)
        }.onChange(of: step) { _, id in if !id.isEmpty { compactDetail = true } }
    }
}
