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

struct MacPipelineWorkspace: View {
    @Bindable var model: MacSourcesModel
    let web: WebController
    let active: Bool
    let openNotebook: (String) -> Void
    let original: AnyView
    let cite: (String, Int?, Double?) -> Void

    @State private var data = JSONValue.null
    @State private var issue = ""
    @State private var receipt = ""
    @State private var busy = false
    @State private var generation = 0
    @State private var run = ""
    @State private var doc = ""
    @State private var book = ""
    @State private var step = ""
    @State private var section = ""
    @State private var compare = false
    @State private var follow = true
    @State private var sheet: Detail?
    @State private var detail = JSONValue.null
    @State private var confirm = ""
    @State private var note = ""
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
    @State private var initialized = false
    @State private var review = ""
    @State private var plan = JSONValue.null
    @State private var insights = JSONValue.null
    @State private var previewIndex = 0
    @State private var filter = ""
    @State private var showOriginal = true
    @State private var originalTab = true
    @State private var activityExpanded = false
    @State private var workspaceWidth: CGFloat = 600
    private var singlePane: Bool { workspaceWidth < 740 }
    private var needsAttention: Bool { live || !data.str("warning").isEmpty || !data.rows("queue").isEmpty }
    @State private var grouping = "Week"
    @State private var pageFilter = ""
    @State private var highlightSource = ""

    private enum Detail: String, Identifiable {
        case file = "Source details", inputs = "Model inputs", activity = "Study activity"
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

    var body: some View {
        VStack(spacing: 0) {
            toolbar
            if live { recoveryBar }
            Divider()
            if !issue.isEmpty {
                HStack { PadInlineError(message: issue); Button("Dismiss") { issue = "" } }.padding(8)
            } else if !receipt.isEmpty {
                HStack { Text(receipt); Spacer(); Button("Dismiss") { receipt = "" } }.padding(8)
            }
            switch tab {
            case "Review": reviews
            case "Study": MacCourseTools(course: course, web: web, active: active, openNotebook: openNotebook)
            case "Run log": logView
            case "Topics": topics
            case "Settings": settings
            default: inspector
            }
        }
        .controlSize(.small)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { workspaceWidth = $0 }
        .onChange(of: needsAttention, initial: true) { _, shown in activityExpanded = shown }
        .onChange(of: autoTarget, initial: true) { _, target in
            guard model.followOriginal else { return }
            if let target {
                highlightSource = ""
                cite(target.id, target.page, target.seconds)
            } else if live && reading != .null {
                model.selectedSourceId = nil
            }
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
        .task(id: key + [String(active), step, String(tab == "Run log")]) {
            guard active else { return }
            while !Task.isCancelled {
                await refresh()
                try? await Task.sleep(for: .seconds(live ? 2 : 6))
            }
        }
        .task(id: [tab, review, String(active)]) {
            guard active else { return }
            await reloadTab()
        }
        .onChange(of: model.recoveryJob) { _, id in
            if let id, id != data.str("jobId") { run = id }
        }
        .sheet(isPresented: Binding(get: { model.recoveryJob != nil }, set: { if !$0 { model.recoveryJob = nil } })) {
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
        .sheet(item: $sheet) { item in detailView(item) }
        .confirmationDialog(confirm, isPresented: Binding(get: { !confirm.isEmpty }, set: { if !$0 { confirm = "" } }), titleVisibility: .visible) {
            if confirm == "Discard this proposed update?" {
                Button("Discard", role: .destructive) { perform("discard", ["jobId": review]) }
            } else if confirm == "Cancel this run?" {
                Button("Cancel run", role: .destructive) { perform("cancel") }
            }
            Button("Keep", role: .cancel) {}
        }
    }

    private func request(_ op: String, _ args: [String: Any] = [:]) async throws -> JSONValue {
        var request: [String: Any] = ["action": "workspace", "courseId": course, "op": op,
                                      "jobId": run, "doc": doc, "book": book]
        request.merge(args) { _, new in new }
        let json = try await web.materials(request)
        try Task.checkCancellation()
        return try JSONValue.parse(Data(json.utf8))
    }

    private func refresh() async {
        let before = key
        generation += 1
        let version = generation
        do {
            let result = try await request("status", ["step": step, "fullSteps": tab == "Run log"])
            guard version == generation, before == key else { return }
            if result.str("jobId") != data.str("jobId") { step = "" }
            if result["selected"]?.str("doc") != current.str("doc") {
                section = ""
                compare = false
                if let n = result["selected"]?.num("week"), n > 0 { week = n }
            }
            data = result
            model.workspaceReady = true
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
                manual = data.yes("manual")
                initialized = true
            }
            if !data.rows("queue").contains(where: { $0.str("id") == review }) {
                review = data.rows("queue").first?.str("id") ?? ""
                plan = .null
            }
            #if DEBUG
            model.previewReading = reading
            #endif
            model.workspaceContext = ([current.str("title"), current.str("state"), reading.str("file"), reading.str("title"), String(stream.suffix(5000))]
                + current.rows("sections").map { $0.str("text") }).joined(separator: "\n")
        } catch { if !Task.isCancelled && before == key { issue = error.localizedDescription } }
    }

    private func reloadTab() async {
        do {
            if tab == "Review" {
                plan = .null
                previewIndex = 0
                if !review.isEmpty { plan = try await request("reviewPlan", ["jobId": review]) }
            } else if tab == "Topics" { insights = try await request("insights") }
        } catch { if !Task.isCancelled { issue = error.localizedDescription } }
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
                if ["settings", "apply", "remove", "revision", "reject"].contains(op) { model.materialsRevision += 1 }
                if op == "revision" {
                    review = response.string ?? ""
                    model.workspaceTab = "Review"
                } else if ["create", "rewrite", "render", "processFile", "improve"].contains(op) {
                    run = ""; book = ""; doc = ""; model.workspaceTab = "Pipeline"
                    receipt = "Submitted for processing."
                } else if op == "settings" { receipt = "Course settings saved." }
                else if op == "apply" { receipt = "Changes applied." }
                else if op == "remove" { model.followOriginal = true; receipt = "Removed from this course. The original file is still on disk." }
                await refresh()
                if tab == "Topics" { await reloadTab() }
            } catch { issue = error.localizedDescription }
        }
    }

    private func patch(_ change: [String: Any]) { perform("control", ["control": change]) }

    private var sections: some View {
            Picker("View", selection: Binding(get: { tab }, set: { model.workspaceTab = $0 })) {
                Text("Pipeline").tag("Pipeline")
                Text("Review (\(data.rows("queue").count))").tag("Review")
                Text("Run log").tag("Run log")
                Text("Topics").tag("Topics")
                Text("Study").tag("Study")
                Text("Settings").tag("Settings")
            }.labelsHidden()
    }

    private var recoveryBar: some View {
        HStack(spacing: 14) {
            if activity != .null {
                MacRunProgress(activity: activity, compact: false)
            } else {
                Text(control.yes("paused") ? "Manually paused" : "Waiting for the Mac bridge")
                    .foregroundStyle(.secondary)
                Spacer()
            }
            Button("Models & recovery…") { model.recoveryJob = data.str("jobId") }
                .buttonStyle(.pad(.secondary, small: true))
        }.padding(.horizontal, 14).padding(.bottom, 10)
    }

    private var toolbar: some View {
        HStack(spacing: 10) {
            ViewThatFits(in: .horizontal) {
                sections.pickerStyle(.segmented).fixedSize()
                sections.pickerStyle(.menu).fixedSize()
            }
            Spacer()
            if busy { ProgressView().controlSize(.small) }
            if !data.str("status").isEmpty && (!singlePane || live) {
                let status = activity["status"]?.string ?? (live && control.yes("paused") ? "Paused" : data.str("status").capitalized)
                Circle().fill(status == "Running" ? Color.green : live ? Color.orange : Color.secondary).frame(width: 7, height: 7)
                Text(status).font(Pad.smMedium)
            }
            Button { Task { await refresh(); await reloadTab() } } label: { Image(systemName: "arrow.clockwise") }.help("Refresh")
            Button(singlePane ? "Create…" : "Create page…") { note = ""; sheet = .create }.disabled(busy || !initialized)
        }.padding(.horizontal, 14).padding(.vertical, 9)
    }

    private var stream: String {
        let steps = data.rows("steps")
        let list = steps.filter { step.isEmpty ? $0.str("status") == "running" : $0.str("id") == step }
        let shown = list.isEmpty ? Array(steps.suffix(1)) : list
        let output = shown.map { s in
            ["title", "model", "thinking", "progress", "output", "outcome"].map { s.str($0) }.filter { !$0.isEmpty }.joined(separator: "\n")
        }.joined(separator: "\n\n")
        return output.isEmpty ? data.str("output") : output
    }

    private var inspector: some View {
        VStack(spacing: 0) {
            HStack {
                if singlePane {
                    Picker("Preview", selection: $originalTab) {
                        Text("Original").tag(true)
                        Text("Page").tag(false)
                    }.labelsHidden().pickerStyle(.segmented).frame(maxWidth: 180)
                }
                Spacer()
                Button { activityExpanded.toggle() } label: {
                    Label(live ? "Live activity" : "Run details", systemImage: activityExpanded ? "chevron.up" : "chevron.down")
                }.buttonStyle(.plain)
            }.padding(.horizontal, 12).padding(.vertical, 7)
            Divider()
            VSplitView {
                if activityExpanded { runActivity }
                Group {
                    if singlePane {
                        if originalTab { originalPane } else { studyPage }
                    } else {
                        HSplitView {
                            if showOriginal { originalPane.frame(minWidth: 320) }
                            studyPage.frame(minWidth: 335)
                        }
                    }
                }.frame(maxWidth: .infinity, minHeight: 195, maxHeight: .infinity)
            }
        }
    }

    private var runActivity: some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack {
                Picker("Run", selection: $run) {
                    Text("Latest run").tag("")
                    ForEach(data.rows("jobs"), id: \.rowID) { j in
                        Text("\(j.str("time").prefix(16)) · \(j.str("status")) · \(j.str("title"))").tag(j.rowID)
                    }
                }.onChange(of: run) { _, _ in doc = ""; book = ""; step = "" }
                Picker("Call", selection: $step) {
                    Text("Live output").tag("")
                    ForEach(data.rows("steps"), id: \.rowID) { s in
                        Text("\(s.rowID) · \(s.str("status")) · \(s.str("title"))").tag(s.rowID)
                    }
                }
                Button("Inputs…") { perform("inspect", ["step": step], show: .inputs) }.disabled(step.isEmpty || busy)
                Toggle("Follow", isOn: $follow)
            }
            if !data.str("warning").isEmpty { Text(data.str("warning")).foregroundStyle(.orange) }
            ScrollViewReader { proxy in
                ScrollView {
                    Text(stream.isEmpty ? "Waiting for model activity" : stream)
                        .font(.system(size: 12, design: .monospaced)).textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading).padding(10)
                    Color.clear.frame(height: 1).id("end")
                }.background(.background, in: RoundedRectangle(cornerRadius: 7))
                .onChange(of: stream, initial: true) { _, _ in if follow { proxy.scrollTo("end") } }
                .onChange(of: follow) { _, on in if on { proxy.scrollTo("end") } }
            }
            controls
        }.padding(12).frame(minHeight: 135, idealHeight: 220)
    }

    private var originalPane: some View {
        VStack(spacing: 0) {
            HStack {
                Picker("Original", selection: Binding(get: { model.selectedSourceId ?? "" }, set: { id in
                    model.followOriginal = false; highlightSource = id; cite(id, nil, nil)
                })) {
                    Text("Choose file").tag("")
                    ForEach(files) { f in Text(f.name).tag(f.id) }
                }
                .labelsHidden().help(model.selectedSource?.name ?? "Choose original")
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
                Stepper("Week \(week)", value: $week, in: 0...999)
                if live {
                    let skip = control.rows("skip").compactMap { $0.int.map(Int.init) }
                    Button(control.num("priority") == week && control["priority"]?.int != nil ? "Clear priority" : "Write next") {
                        if control["priority"]?.int == Int64(week) { patch(["priority": NSNull()]) }
                        else { patch(["priority": week]) }
                    }
                    .help("Changes writing order. Choose weeks in Sources before starting to limit file reading.")
                    Button(skip.contains(week) ? "Unskip" : "Skip writing") { patch(["skip": skip.contains(week) ? skip.filter { $0 != week } : skip + [week]]) }
                }
                Button("Regenerate week") { perform("render", ["week": week]) }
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

    private var logView: some View {
        List {
            Section("Run summary") {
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
            Section("Execution sequence") {
                ForEach(data.rows("steps"), id: \.rowID) { s in
                    DisclosureGroup {
                        Button("Inspect inputs…") { perform("inspect", ["step": s.rowID], show: .inputs) }
                        ForEach(["account", "model", "effort", "thinking", "progress", "output", "outcome", "error"], id: \.self) { k in
                            if !s.str(k).isEmpty {
                                Text(k.capitalized).font(.headline)
                                Text(s.str(k)).textSelection(.enabled)
                            }
                        }
                    } label: {
                        Text([s.rowID, s.str("phase"), s.str("title"), s.str("status")].joined(separator: " · "))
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

    private var studyPage: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                if !singlePane {
                    Button { showOriginal.toggle() } label: { Image(systemName: "sidebar.left") }.help("Show or hide original")
                }
                Menu {
                    Picker("Group by", selection: $grouping) {
                        ForEach(["Week", "Run order", "Source", "Concept", "Warnings"], id: \.self) { Text($0) }
                    }.pickerStyle(.inline)
                    if grouping == "Source" || grouping == "Concept" {
                        Divider()
                        Picker("Filter", selection: $pageFilter) {
                            Text("All").tag("")
                            ForEach(groupValues, id: \.self) { value in
                                Text(files.first { $0.id == value }?.name ?? value).tag(value)
                            }
                        }
                    }
                } label: { Label(grouping, systemImage: "line.3.horizontal.decrease.circle") }
                    .fixedSize().onChange(of: grouping) { _, _ in pageFilter = "" }
                Picker("Page", selection: Binding(get: { book.isEmpty ? doc : "book:" + book }, set: { id in
                    if id.isEmpty { followLive(); return }
                    book = id.hasPrefix("book:") ? String(id.dropFirst(5)) : ""
                    doc = book.isEmpty ? id : ""
                })) {
                    Text(liveLabel).tag("")
                    ForEach(visiblePages, id: \.rowID) { p in
                        Text(pageLabel(p)).tag(p.rowID)
                    }
                    Divider()
                    ForEach(data.rows("books"), id: \.rowID) { b in Text(b.str("title") + " · Published").tag("book:" + b.rowID) }
                }
                if let early = data["early"], !early.str("doc").isEmpty {
                    Button("Week \(early.num("week")) draft") { doc = early.str("doc") }
                        .help("Read this week's verified excerpts while other files are processing")
                }
                if live && (!model.followOriginal || !book.isEmpty || !doc.isEmpty || compare) {
                    Button("Follow live", action: followLive).help("Follow the current file and live preview")
                }
                if !current.rows("comparison").isEmpty { Toggle("Compare", isOn: $compare) }
            }.padding(10)
            Divider()
            if current.str("title").isEmpty {
                if reading != .null {
                    MacReadingPreview(reading: reading, sourceText: model.followOriginal && autoTarget != nil ? model.previewedTextContext : nil)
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
                }.id(current.str("doc"))
            }
        }
    }

    private func preview(_ html: String) -> some View {
        MacStudyPreview(markup: html, highlight: model.followOriginal ? "" : highlightSource) { id, page, time in
            guard files.contains(where: { $0.id == id }) else { issue = "This citation’s source is no longer in the course."; return }
            model.followOriginal = false
            highlightSource = ""
            cite(id, page, time)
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
                    Menu(control["reviews"]?[id]?.string?.capitalized ?? "Decision") {
                        ForEach(["approve", "hold", "reject"], id: \.self) { decision in
                            Button(decision.capitalized) { patch(["reviews": [id: decision]]) }
                        }
                    }.fixedSize()
                }
            }
            if !current.rows("warnings").isEmpty {
                ScrollView { Text(current.rows("warnings").compactMap(\.string).joined(separator: "\n")).foregroundStyle(.orange).textSelection(.enabled) }.frame(maxHeight: 55)
            }
            if !current.rows("sections").isEmpty {
                HStack {
                    Picker("Section", selection: Binding(get: { part.rowID }, set: { section = $0 })) {
                        ForEach(current.rows("sections"), id: \.rowID) { s in
                            Text(s.rowID + " · " + String(s.str("text").prefix(48))).tag(s.rowID)
                        }
                    }.labelsHidden()
                    if !part.str("tool").isEmpty { Button("Activity") { detail = part; sheet = .activity } }
                    Menu("Actions") {
                        if current.str("state") == "ready" {
                            Button("Review this version") { perform("revision") }
                            Button("Edit text…") { pin(); note = part.str("text"); sheet = .edit }
                        }
                        if !current.str("book").isEmpty && current.str("state") != "draft" {
                            Button("Rewrite section…") { pin(); note = ""; sheet = .rewrite }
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

    private var reviews: some View {
        VStack(spacing: 0) {
            if review.isEmpty { placeholder("No pending changes", "Checked updates appear here before they replace existing work.") }
            else {
                HStack {
                    Picker("Proposal", selection: $review) {
                        ForEach(data.rows("queue"), id: \.rowID) { q in Text(q.str("title")).tag(q.rowID) }
                    }
                    Button("Discard…") { confirm = "Discard this proposed update?" }
                    Button("Apply changes") { perform("apply", ["jobId": review, "signature": plan.str("signature")]) }
                        .buttonStyle(.pad(.primary, small: true)).disabled(plan.str("signature").isEmpty)
                }.disabled(busy).padding(12)
                Divider()
                HSplitView {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 12) {
                            Text("Impact").font(.headline)
                            if let warning = plan.rows("warnings").first?.string {
                                Label(warning, systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
                            }
                            ForEach(Array(plan.rows("pages").enumerated()), id: \.offset) { i, p in
                                Button(p.str("title")) { previewIndex = i }
                                ForEach(Array(p.rows("sections").enumerated()), id: \.offset) { _, s in
                                    Text("\(s.str("action").capitalized) · \(s.str("title")) · \(s.num("ink")) ink strokes")
                                }
                                Divider()
                            }
                            ForEach(["annotations", "cards", "sources", "evidence", "scanWarnings", "warnings"], id: \.self) { name in
                                let rows = plan.rows(name)
                                if !rows.isEmpty {
                                    DisclosureGroup("\(name.capitalized) (\(rows.count))") {
                                        ForEach(Array(rows.enumerated()), id: \.offset) { _, r in
                                            Text(impact(r, name)).font(.caption).textSelection(.enabled)
                                        }
                                    }
                                }
                            }
                        }.frame(maxWidth: .infinity, alignment: .leading).padding(16)
                    }.frame(minWidth: 195, idealWidth: 265)
                    VStack {
                        let pages = plan.rows("preview")
                        if pages.indices.contains(previewIndex) {
                            Picker("Preview", selection: $previewIndex) {
                                ForEach(Array(pages.enumerated()), id: \.offset) { i, page in Text(page.str("title")).tag(i) }
                            }.padding(10)
                            MacStudyPreview(markup: pages[previewIndex].str("markup")).id(previewIndex)
                        } else { placeholder("Changes only", "Check the affected records on the left.") }
                    }.frame(minWidth: 280)
                }
            }
        }.frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var settings: some View {
        Form {
            Section("Publication") {
                Toggle("Require my approval before publishing new pages", isOn: $manual)
                Text("Existing work always gets an impact review. Checked new pages can open while the run continues.")
            }
            Section("Workflow for new runs") {
                Toggle("Let the model plan the order and add activities", isOn: $adaptive)
                TextField("Course instructions", text: $instructions, axis: .vertical).lineLimit(3...8)
                Picker("Parallel writers", selection: $writers) {
                    Text("Automatic").tag(0)
                    ForEach(1...4, id: \.self) { n in Text(String(n)).tag(n) }
                }
                Picker("OCR & extraction model", selection: $mechanicalModel) {
                    Text("Auto (Sonnet for Opus)").tag("auto")
                    Text("Same as primary model").tag("primary")
                    ForEach(data.rows("models"), id: \.rowID) { m in
                        Text(m.str("label")).tag(m.rowID)
                    }
                }
                Toggle("Prefer the first fallback model for citation review", isOn: $separate)
                TextField("Model call limit (0 for unlimited)", value: $budget, format: .number)
                TextField("Token limit per job (0 for unlimited)", value: $tokenBudget, format: .number)
                Text("Pauses new calls when reported input and output reach the limit, including cached input. In-flight calls finish. Providers may omit usage.").foregroundStyle(.secondary)
            }
            Section("Daily processing") {
                TextField("Local time", text: $time, prompt: Text("08:30"))
                Text("Use 24-hour time or leave blank to turn scheduling off. Keep this Mac signed in. Missed scans catch up on wake.")
                Button("Save settings") {
                    let policy: [String: Any] = ["adaptive": adaptive, "instructions": instructions, "writers": writers,
                                                  "separateReview": separate, "maxCalls": budget, "maxTokens": tokenBudget,
                                                  "mechanicalModel": mechanicalModel]
                    perform("settings", ["policy": policy, "manual": manual, "time": time])
                }.buttonStyle(.pad(.primary)).disabled(!(0...10000).contains(budget) || !(0...1_000_000_000).contains(tokenBudget))
            }
        }.formStyle(.grouped).disabled(!initialized || busy)
    }

    private var topics: some View {
        Form {
            if !insights.rows("orphans").isEmpty {
                Section("Orphan tray") {
                    ForEach(insights.rows("orphans"), id: \.rowID) { o in
                        HStack {
                            Text("\(o.str("title")) · \(o.str("book")) · \(o.str("source")) · \(o.num("ink")) ink strokes")
                            Spacer()
                            Button("Restore") { perform("restore", ["section": o.rowID]) }
                        }
                    }
                }
            }
            Section("Study priorities") {
                TextField("Search topics", text: $filter)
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
            Section("Suggested connections") {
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
            Section("Topics to revisit") {
                ForEach(Array(insights.rows("struggles").enumerated()), id: \.offset) { _, s in
                    HStack {
                        Text(s.str("label") + " · " + s.str("line"))
                        Spacer()
                        Button("Improve") { perform("improve", ["section": s.str("concept")]) }
                        Button("Remove guidance") { perform("improve", ["section": s.str("concept"), "note": "undo"]) }
                    }
                }
                Button("Export study signals…") { export(insights.str("signal"), name: "study-signals.json") }
                Button("Export office hours notes…") { export(insights.str("office"), name: "office-hours.md") }
            }
        }.formStyle(.grouped).disabled(busy)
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
                Text(item.rawValue).font(.headline)
                Spacer()
                Button("Close") { sheet = nil }.keyboardShortcut(.cancelAction)
            }
            if !issue.isEmpty { PadInlineError(message: issue) }
            Divider()
            switch item {
            case .inputs:
                ScrollView { Text(detail.str("text")).font(.system(.caption, design: .monospaced)).textSelection(.enabled) }
            case .activity:
                MacStudyPreview(markup: detail.str("tool"), activity: true).frame(minWidth: 650, minHeight: 465)
            case .file: fileDetails
            default: editor(item)
            }
        }.padding(18).frame(minWidth: 510, idealWidth: 680, minHeight: 335, idealHeight: 480)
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
        }.confirmationDialog("Remove from this course? \(detail.str("summary")) The disk file stays in place.", isPresented: $removing, titleVisibility: .visible) {
            Button("Remove", role: .destructive) { perform("remove", ["file": detail.str("file"), "signature": detail.str("signature")]) }
        }
    }

    private func editor(_ item: Detail) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            if item == .create { Stepper("Week \(week)", value: $week, in: 0...999) }
            if item == .edit { Text("Plain text replaces this section’s formatting, answer and citations. Review the result before applying.") }
            if item == .direct {
                TextField("Model call limit (0 for unlimited)", value: $limit, format: .number)
                TextField("Token limit (0 for unlimited)", value: $tokenLimit, format: .number)
                    .onAppear {
                        limit = Int(control["maxCalls"]?.int ?? data["usage"]?["maxCalls"]?.int ?? Int64(budget))
                        tokenLimit = Int(control["maxTokens"]?.int ?? data["usage"]?["maxTokens"]?.int ?? Int64(tokenBudget))
                    }
            }
            Text(item == .edit ? part.rowID : "Instructions").font(Pad.smMedium)
            TextEditor(text: $note).font(.body).border(.secondary.opacity(0.25))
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
