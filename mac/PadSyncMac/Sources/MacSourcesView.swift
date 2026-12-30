import AppKit
import AVKit
import PDFKit
import PadModel
import SwiftUI

/// The course board stays in place while the user previews a file or reviews a proposed update.
struct MacSourcesView: View {
    let app: MacAppModel
    @Bindable var model: MacSourcesModel
    let active: Bool
    let web: WebController
    @State private var citationPage: Int?
    @State private var seconds: Double?
    let setCourseCode: (String, String) throws -> Void
    let createCourse: (String, String) throws -> String
    let openNotebook: (String) -> Void

    private enum Panel: String, Identifiable {
        case course, preview, chat
        var id: String { rawValue }
    }

    @State private var folderCode = ""
    @State private var receipt = ""
    @State private var panel: Panel?
    @State private var materials: MaterialsReview?
    /// The week the file list goes to, and whether it has settled on one since the course opened.
    @State private var target: Int?
    @State private var placed = false
    /// The week whose topics are about to be planned.
    @State private var topicWeek: Int?
    @State private var selection = MacSourceSelection()
    @State private var outputs = MacRunOutputs()
    @State private var importing = false
    @State private var scanning = false
    @State private var sorting = false
    @State private var startingFile: String?
    @State private var message: String?
    @State private var needsScan = Set<String>()
    @State private var dropping = false
    @State private var width: CGFloat = 1100

    private var files: [MacSourcesModel.SourceItem] { model.sourcesByCourse[model.selectedCourseId] ?? [] }
    private var code: String { model.selectedCourse?.courseCode ?? "" }

    var body: some View {
        VStack(spacing: 0) {
            if model.selectedCourse == nil || model.courseSetup != nil { header }
            if let error = model.statusError { PadInlineError(message: error).padding() }
            if let folder = model.courseSetup {
                VStack(alignment: .leading, spacing: 14) {
                    Text(folder.name).font(.title2)
                    PadField(placeholder: "Course folder name", text: $folderCode)
                    Text("~/padSync/Courses/" + folderCode + "/").textSelection(.enabled)
                    Text("This links the course to that directory. Files already on disk stay where they are.").foregroundStyle(.secondary)
                    HStack {
                        Button("Cancel") {
                            model.courseSetup = nil
                            if folder.courseCode == nil { app.goBack() } // not a course, so it has no page to show
                        }
                        Button(folder.courseCode == nil ? "Make this a course" : "Save folder name") {
                            do {
                                try setCourseCode(folderCode, folder.id)
                                model.selectedCourseId = folder.id
                                model.courseSetup = nil
                            } catch { message = error.localizedDescription }
                        }.buttonStyle(.pad(.primary)).disabled(!NewCourseDialog.codeOK(folderCode))
                    }
                }.frame(maxWidth: 420).frame(maxWidth: .infinity, maxHeight: .infinity)
                    .onChange(of: folder.id, initial: true) { _, _ in folderCode = folder.courseCode ?? NewCourseDialog.suggestCode(folder.name) }
            } else if model.selectedCourse == nil {
                Spacer() // the course is still being read; one that's missing opens the Library (settleCourse)
            } else {
                VStack(spacing: 0) {
                    header
                    MacPipelineWorkspace(app: app, model: model, web: web, active: active, openNotebook: openNotebook,
                                         original: AnyView(preview), sourceFiles: { AnyView(sourceList($0)) }, sourceActions: AnyView(listActions),
                                         updatePlan: updatePanel, topicWeek: $topicWeek, canPlanTopics: canPlanTopics,
                                         showFile: { id in selectFile(id, inspect: false); panel = .preview }) { id, page, time in
                        if model.selectedSourceId != id { model.selectedSourceId = id }
                        if citationPage != page { model.previewedTextContext = nil }
                        citationPage = page
                        #if DEBUG
                        model.previewPage = page
                        #endif
                        seconds = time
                    }.id(model.selectedCourseId)
                }
                .overlay {
                    if dropping {
                        RoundedRectangle(cornerRadius: 16).strokeBorder(Pad.brand500, style: StrokeStyle(lineWidth: 2, dash: [8]))
                            .background(Pad.brand500.opacity(0.06), in: RoundedRectangle(cornerRadius: 16)).allowsHitTesting(false)
                    }
                }
                .dropDestination(for: URL.self) { urls, _ in
                    let dropped = urls.filter(\.isFileURL)
                    guard canImport, !dropped.isEmpty, !importing, !scanning else { return false }
                    add(dropped)
                    return true
                } isTargeted: { dropping = canImport && $0 }
            }
        }
        .background(Pad.chrome)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        .onChange(of: model.selectedCourseId) { _, _ in
            target = nil
            placed = false
            topicWeek = nil
            materials = nil
            citationPage = nil
            seconds = nil
            selection = MacSourceSelection()
            outputs = MacRunOutputs()
            showEstimate = false
        }
        .onChange(of: materials?.writesExplanations) { _, enabled in
            if let enabled, outputs.lesson && outputs.overview { outputs.practice = enabled }
        }
        .onChange(of: files) { _, files in selection.reconcile(files) }
        .onChange(of: materials == nil) { _, loading in
            // Open at the first week the next run reads, which can be far down a long course.
            guard !loading, !placed else { return }
            placed = true
            let next = groups.first { $0.files.contains { selection.checked($0, row: rows[$0.id]) } }
            if case .week(let n) = next?.id { target = n }
        }
        .onChange(of: model.jobs) { _, jobs in
            for job in jobs where job.kind == "scan" { needsScan.remove(job.courseId) }
        }
        .onChange(of: model.selectedSourceId) { _, id in
            if id == nil && panel == .preview { panel = nil }
        }
        .onChange(of: active) {
            if !active { panel = nil }
        }
        .onChange(of: model.request, initial: true) { _, request in
            guard let request else { return }
            model.request = nil
            switch request {
            case .chat: panel = .chat
            case .week(let week):
                showAll()
                placed = true
                target = week
            case .file(let id):
                selectFile(id, inspect: false)
                panel = .preview
            }
        }
        .onChange(of: model.requestedChat, initial: true) { _, id in
            guard let id else { return }
            model.requestedChat = nil
            panel = .chat
            Task { await model.chat.selectThread(id) }
        }
        .padSheet(item: $panel) { item in
            switch item {
            case .course:
                NewCourseDialog(onCancel: { panel = nil }) { name, code in
                    panel = nil
                    do { model.selectedCourseId = try createCourse(name, code) }
                    catch { message = error.localizedDescription }
                }
            case .preview:
                previewPane.frame(minWidth: 540, idealWidth: 840, minHeight: 400, idealHeight: 680)
            case .chat:
                VStack(spacing: 0) {
                    sheetHeader("Course chat")
                    Text(receipt.isEmpty ? "Ask AI to act with /course · /pause · /resume · /next 5 · /skip 5 · /direct instructions · /repair 5 · /revise 5 changes · /create 5 description · /rewrite instructions" : receipt)
                        .font(Pad.xs).foregroundStyle(Pad.textMuted).padding(8)
                    MacChatView(model: model.chat)
                        .onAppear {
                            receipt = ""
                            model.chat.sourceCommand = { command in
                                if command.lowercased().hasPrefix("/rewrite") {
                                    let note = String(command.dropFirst(8)).trimmingCharacters(in: .whitespacesAndNewlines)
                                    guard var args = model.rewriteTarget, !note.isEmpty else {
                                        throw NSError(domain: "Sources", code: 1, userInfo: [NSLocalizedDescriptionKey: "Select a published section in Sources and enter /rewrite followed by instructions."])
                                    }
                                    args["note"] = note
                                    _ = try await web.materials(args)
                                } else {
                                    _ = try await web.materials(["action": "command", "courseId": model.selectedCourseId, "note": command])
                                }
                                receipt = "Requested · " + command
                            }
                        }
                        .onDisappear { model.chat.sourceCommand = nil }
                }.frame(minWidth: 460, idealWidth: 580, minHeight: 420, idealHeight: 650)
            }
        }
        .padDialog("Course files", isPresented: Binding(get: { message != nil }, set: { if !$0 { message = nil } }),
                   message: message ?? "")
    }

    private func sheetHeader(_ title: String) -> some View {
        PadTopBar(height: 48) {
            Text(title).font(Pad.smMedium)
            Spacer()
            Button("Done") { panel = nil }.buttonStyle(.pad(.secondary, small: true)).keyboardShortcut(.cancelAction)
        }
    }

    @State private var showEstimate = false

    private func updatePanel(manual: Bool?) -> MacMaterialsView {
        MacMaterialsView(model: model, web: web, active: active, showEstimate: $showEstimate,
                         selection: $selection, outputs: $outputs, topicWeek: $topicWeek, needsScan: needsScan.contains(model.selectedCourseId),
                         showSettings: { app.showCourse(model.selectedCourseId, panel: "Settings") }, manual: manual,
                         review: $materials)
    }

    private var weeks: [MacTeachingWeek] {
        let content = model.currentMaterials
        var ids = Set(content.weeks.map(\.id))
        ids.formUnion(content.documents.values.map(\.week))
        ids.formUnion(content.topics.compactMap { $0.week.map(Int.init) })
        ids.formUnion(materials?.inspection?.available ?? [])
        return ids.filter { $0 > 0 }.sorted().map { n in
            let known = content.weeks.first { $0.id == n }
            let topic = content.topics.first { $0.week == Int64(n) }?.label
            let title = known?.label ?? ""
            return MacTeachingWeek(id: n, label: title.isEmpty ? topic ?? "Week \(n)" : title, from: known?.from ?? "")
        }
    }

    private var fileWeeks: [String: Int] {
        var assignments: [String: Int] = [:]
        for file in materials?.inspection?.runFiles ?? [] { assignments[file.id] = file.week }
        for row in materials?.inspection?.rows ?? [] { assignments[row.id] = row.week }
        for file in files where assignments[file.id] == nil {
            assignments[file.id] = MacTeachingWeek.fileWeek(file.path, lectures: materials?.inspection?.lectures ?? false)
        }
        return assignments
    }

    private var rows: [String: SourceInspectionData.Row] {
        Dictionary((materials?.inspection?.rows ?? []).map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
    }
    private var refused: [String: String] { materials?.inspection?.refused ?? [:] }
    private var filtering: Bool { model.stateFilter != "all" || !model.searchQuery.trimmingCharacters(in: .whitespaces).isEmpty }
    private var groups: [MacSourceGroup] {
        MacSourceGroup.all(model.filteredSources, weeks: weeks, assigned: fileWeeks,
                           pages: filtering ? [] : Set(model.currentMaterials.documents.values.map(\.week)))
    }
    private var running: Bool { model.runningJob(courseId: model.selectedCourseId) != nil }
    private var browsing: Bool { model.workspaceTab == "Pipeline" }
    private var canImport: Bool { browsing || model.workspaceTab == "Activity" || model.workspaceTab == "Run log" }

    private func showAll() {
        model.searchQuery = ""
        model.stateFilter = "all"
        model.workspaceTab = "Pipeline"
    }

    private func canPlanTopics(_ week: Int) -> Bool {
        guard let data = materials, !running, !needsScan.contains(model.selectedCourseId) else { return false }
        return data.topics > 0 && data.proposal == nil && !data.refresh && data.orchestration?.pending == nil &&
            (data.topicWeeks ?? data.weeks).contains(week)
    }

    private func sourceList(_ tools: MacWeekTools) -> some View {
        let groups = groups, filters = filters
        let inspection = materials?.inspection
        let scanFirst = needsScan.contains(model.selectedCourseId)
        let sortable = scanFirst ? [] : groups.first { $0.id == .unsorted }?.sortable(inspection) ?? []
        let sortHelp = scanFirst ? "Scan the new files first." : inspection?.ready == false ? "Approve topics with teaching weeks first." :
            sortable.isEmpty ? "No eligible files. Check manual week choices, holds and lecture groups." :
            "Sort the files shown here using course schedules, filenames and short excerpts when needed. This leaves your processing selection alone."
        let runFiles = Dictionary((inspection?.runFiles ?? []).map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        return VStack(alignment: .leading, spacing: 10) {
            if filters.count > 1 {
                HStack(spacing: 6) {
                    ForEach(filters, id: \.value) { option in
                        PadFilterChip(label: option.label, count: option.value == "all" ? nil : option.count, on: model.stateFilter == option.value) {
                            model.stateFilter = option.value
                        }
                    }
                }.padding(.leading, 12)
            }
            if groups.isEmpty {
                PadEmpty(icon: "doc.on.doc", title: files.isEmpty ? "No files yet" : "No matching files",
                         message: files.isEmpty ? "Drop lectures, notes or a syllabus here." : "") {
                    if files.isEmpty {
                        Button(action: chooseFiles) { Label("Import…", systemImage: "tray.and.arrow.down") }.buttonStyle(.padPrimary).disabled(importing || scanning)
                        Button("Open course folder", action: openFolder).buttonStyle(.padSecondary)
                    } else { Button("Show all files", action: showAll).buttonStyle(.padSecondary) }
                }.padding(.top, 58)
                Spacer(minLength: 0)
            } else {
                MacSourceList(groups: groups, selection: $selection, rows: rows, refused: refused, locked: running || sorting, starting: startingFile,
                              target: $target, url: { model.localURL(for: $0) },
                              open: { selectFile($0.id, inspect: false); panel = .preview },
                              sortable: sortable, sortHelp: sortHelp, sort: { sortWeeks(sortable) },
                              links: tools.links, weekMenu: tools.menu) { fileMenu($0, row: rows[$0.id], runFile: runFiles[$0.id]) }
                    // Other files start at the top: scrolled past the end of a shorter list, it draws nothing.
                    .id(model.stateFilter + "\n" + model.searchQuery)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
    }

    /// What acts on the whole list.
    private var listActions: some View {
        let shown = model.filteredSources.filter { $0.selectable && refused[$0.id] == nil }
        let all = shown.allSatisfy { selection.checked($0, row: rows[$0.id]) }
        return HStack(spacing: 18) {
            if needsScan.contains(model.selectedCourseId) { Text("New files to scan").font(Pad.sm).foregroundStyle(Pad.amber700) }
            if !shown.isEmpty {
                Button(all ? "Clear selection" : filtering ? "Select these files" : "Select all files") {
                    selection.set(shown, selected: !all, refused: refused)
                }.disabled(running)
            }
            scanButton
        }.buttonStyle(PadRowStyle(link: true)).fixedSize()
    }

    private var scanButton: some View {
        let id = model.selectedCourseId, code = self.code
        let live = model.liveRun(courseId: id)
        return Button { Task { await scanFolder(id, code: code) } } label: {
            Label(scanning ? "Scanning…" : live ? "Find new files" : "Scan folder", systemImage: "arrow.clockwise")
        }.disabled(scanning || importing || model.runningJob(courseId: id)?.kind == "scan")
            .help(live ? "Add new local files for the next run. Scan again after this run for changes and downloads." :
                    "Look for new and changed files in ~/padSync/Courses/\(code)")
    }

    @ViewBuilder
    private func fileMenu(_ item: MacSourcesModel.SourceItem, row: SourceInspectionData.Row?, runFile: SourceInspectionData.RunFile?) -> some View {
        let planOnly = materials?.orchestration?.config.mode == "assisted"
        if item.state != "deleted" {
            // A textbook has nothing to process, unless you chose pages of it to read like any other file.
            if item.status != "supplementary" || (item.textbook && row?.choice.pages?.isEmpty == false) {
                Button(planOnly ? "Plan this file…" : item.state == "processed" ? "Reprocess this file" : "Process this file") {
                    processFile(item)
                }.disabled(startingFile != nil || model.runningJob(courseId: item.courseId) != nil ||
                    materials == nil || needsScan.contains(item.courseId) || materials?.topics == 0)
            }
            if item.sourceClass != "admin", item.status != "supplementary", let choice = runFile?.choice {
                DisclosureGroup("Set week") {
                    if let why = runFile?.assignment { Text(why).font(Pad.xs).fixedSize(horizontal: false, vertical: true) }
                    Button("Automatic") { setWeek(-1, for: item, choice: choice) }
                    Button("Leave unassigned") { setWeek(0, for: item, choice: choice) }
                    ForEach(weeks) { week in
                        Button("Week \(week.id)") { setWeek(week.id, for: item, choice: choice) }
                    }
                }.disabled(running || sorting)
            }
            if item.textbook {
                Button("Not a textbook") { use(item, as: "lessons") }.help("Process this file like the week's other files")
            } else {
                if item.supplementary {
                    Button("Use in lessons") { use(item, as: "lessons") }.help("Process this file with the course again")
                }
                if item.previewKind == .pdf {
                    Button("Mark as textbook") { use(item, as: "textbook") }
                        .help("Parts of it join every week they match, without processing it")
                }
                if !item.supplementary {
                    Button("Mark as supplementary") { use(item, as: "supplementary") }
                        .help("Keep this file with the course without ever processing it. Nothing in it goes into the lessons.")
                }
            }
            Divider()
        }
        Button("Preview") { selectFile(item.id, inspect: false); panel = .preview }
        Button("Inspect with study page") { selectFile(item.id) }
        if let url = model.localURL(for: item) {
            Button("Reveal in Finder") { NSWorkspace.shared.activateFileViewerSelecting([url]) }
            Button("Open with Default App") { NSWorkspace.shared.open(url) }
        }
    }

    private func sortWeeks(_ ids: [String]) {
        guard !sorting, !running, !ids.isEmpty else { return }
        let course = model.selectedCourseId
        sorting = true
        Task {
            defer { sorting = false }
            do {
                _ = try await web.materials(["action": "assign", "courseId": course, "picked": ids])
                model.materialsRevision += 1
            } catch { message = error.localizedDescription }
        }
    }

    private func setWeek(_ week: Int, for item: MacSourcesModel.SourceItem, choice: SourceInspectionData.Choice) {
        let edit = choice.edit(id: item.id, fingerprint: item.fingerprint, week: week)
        Task {
            do {
                _ = try await web.materials(["action": "sourcePlan", "courseId": item.courseId, "edit": edit])
                model.materialsRevision += 1
            } catch { message = error.localizedDescription }
        }
    }

    /// "lessons", "textbook" or "supplementary" (`setFileUse` in src/lib/sources.ts).
    private func use(_ item: MacSourcesModel.SourceItem, as use: String) {
        Task {
            do {
                _ = try await web.materials(["action": "workspace", "op": "use", "courseId": item.courseId, "file": item.id, "use": use])
                model.materialsRevision += 1
            } catch { message = error.localizedDescription }
        }
    }

    private func processFile(_ item: MacSourcesModel.SourceItem) {
        guard startingFile == nil, item.courseId == model.selectedCourseId else { return }
        guard outputs.valid else { message = "Choose what to update in Next run."; return }
        guard !outputs.activitiesOnly else { message = "Use Update Activities in Next run to work from a saved Lesson."; return }
        let requested = outputs.request()
        startingFile = item.id
        Task {
            defer { startingFile = nil }
            do {
                _ = try await web.materials(["action": "processFiles", "courseId": item.courseId,
                                             "outputs": requested, "files": [item.id: item.fingerprint]])
                if item.courseId == model.selectedCourseId { outputs = MacRunOutputs(practice: materials?.writesExplanations ?? true) }
                model.materialsRevision += 1
            } catch { message = error.localizedDescription }
        }
    }

    private func selectFile(_ id: String, inspect: Bool = true) {
        citationPage = nil
        seconds = nil
        model.selectedSourceId = id
        model.followOriginal = false
        model.sourceSelection += 1
        if inspect { app.showCourse(model.selectedCourseId, panel: "Inspector") }
    }

    private var header: some View {
        let course = model.courseSetup == nil ? model.selectedCourse : nil
        let compact = LibraryGridMetrics.compactBar(width)
        return LibraryBar(app: app, compact: compact, path: course.map { app.library.breadcrumb(for: $0.id) } ?? [],
                          openCurrent: { app.showCourse(model.selectedCourseId, panel: "Overview") }) { id, name in
            Button(name) { app.currentFolderId = id; app.route = .library }.buttonStyle(CrumbStyle(drop: false))
        } actions: {
            if course != nil {
                if browsing {
                    LibrarySearch(prompt: "Search files", text: $model.searchQuery).frame(width: compact ? 161 : 194)
                    Divider().frame(height: 21)
                }
                if canImport {
                    Button(action: chooseFiles) {
                        HStack(spacing: 7) {
                            Image(systemName: "tray.and.arrow.down")
                            if !compact { Text(importing ? "Copying…" : "Import") }
                        }
                    }.buttonStyle(LibraryPill()).fixedSize().disabled(importing || scanning)
                        .accessibilityLabel("Import course files").help("Copy files into this course’s folder")
                }
                Button { panel = .chat } label: {
                    HStack(spacing: 7) {
                        Image(systemName: "bubble.left")
                        if !compact { Text("Course chat") }
                    }
                }.buttonStyle(LibraryPill()).fixedSize().help("Course chat").accessibilityLabel("Course chat")
                MoreMenu {
                    Button("Open course folder", action: openFolder)
                    Button("Change course folder…") { model.courseSetup = model.selectedCourse }
                    Divider()
                    Button("New course…") { panel = .course }
                    Button("Search and commands…") { app.paletteOpen = true }
                }
            }
        }
    }

    private func openFolder() {
        do { NSWorkspace.shared.open(try MacSourcesModel.courseDirectory(code)) }
        catch { message = error.localizedDescription }
    }

    private func chooseFiles() {
        let picker = NSOpenPanel()
        picker.allowsMultipleSelection = true
        picker.canChooseDirectories = false
        picker.prompt = "Copy to \(code)"
        picker.message = "Copies files to ~/padSync/Courses/\(code). To replace a file, use Finder."
        if picker.runModal() == .OK { add(picker.urls) }
    }

    /// Copies files to the course's folder, then scans it.
    private func add(_ urls: [URL]) {
        let id = model.selectedCourseId, code = self.code
        do {
            let folder = try MacSourcesModel.courseDirectory(code)
            importing = true
            Task {
                let (copied, errors) = await Task.detached(priority: .userInitiated) {
                    MacSourcesModel.importFiles(urls, into: folder)
                }.value
                importing = false
                if !errors.isEmpty { message = errors.joined(separator: "\n") }
                if !copied.isEmpty {
                    needsScan.insert(id)
                    guard model.runningJob(courseId: id)?.kind != "scan" else { return }
                    await scanFolder(id, code: code, imported: copied)
                }
            }
        } catch { message = error.localizedDescription }
    }

    private func scanFolder(_ id: String, code: String, imported: [URL]? = nil) async {
        guard !scanning else { return }
        scanning = true
        defer { scanning = false }
        do {
            if let added = try await model.scanFolder(courseId: id, code: code, web: web, imported: imported) {
                app.tell(added == 0 ? "No new files in \(code)" : "Added \(plural(added, "file")) to \(code) for the next run")
            }
            needsScan.remove(id)
        } catch { message = error.localizedDescription }
    }

    private var processingFiles: Bool { model.runningJob(courseId: model.selectedCourseId)?.kind == "process" }

    /// What waits or went wrong. A course with neither shows no filters.
    private var filters: [(value: String, label: String, count: Int)] {
        let counts = Dictionary(grouping: files, by: \.status).mapValues(\.count)
        let states = ["new", "changed", "failed", "deleted"]
        return [("all", "All", files.count)] + states.compactMap { state in
            guard let count = counts[state] ?? (model.stateFilter == state ? 0 : nil) else { return nil }
            let label = state == "deleted" ? "Missing" : state.capitalized
            return (state, processingFiles && state == "failed" ? "Previously failed" : label, count)
        }
    }

    @ViewBuilder
    private var previewPane: some View {
        VStack(spacing: 0) {
            PadTopBar(height: 56) {
                if let src = model.selectedSource {
                    Text(src.name).font(Pad.smMedium).foregroundStyle(Pad.text).lineLimit(1)
                    Spacer()
                    Text(ByteCountFormatter.string(fromByteCount: src.sizeBytes, countStyle: .file)).font(Pad.xs).foregroundStyle(Pad.slate500)
                    if let url = model.localURL(for: src) {
                        Button { NSWorkspace.shared.activateFileViewerSelecting([url]) } label: { Image(systemName: "folder") }
                            .buttonStyle(.padIcon).help("Reveal in Finder")
                    }
                    Button { panel = .chat } label: { Image(systemName: "bubble.left") }
                        .buttonStyle(.padIcon).help("Ask about this file")
                    Button { panel = nil } label: { Image(systemName: "xmark") }
                        .buttonStyle(.padIcon).help("Close the preview")
                } else {
                    Text("Preview").font(Pad.smMedium).foregroundStyle(Pad.text)
                    Spacer()
                }
            }
            ZStack {
                Pad.chrome
                preview
            }
        }
    }

    @ViewBuilder
    private var preview: some View {
        if let src = model.selectedSource {
            if let url = model.localURL(for: src) {
                switch src.previewKind {
                case .pdf:
                    NativePDFFilePreview(url: url, page: citationPage) { text in
                        if model.selectedSourceId == src.id { model.previewedTextContext = text }
                    }
                case .markdown:
                    NativeTextFilePreview(url: url, isMarkdown: true) { model.previewedTextContext = $0 }
                case .text:
                    NativeTextFilePreview(url: url, isMarkdown: false) { model.previewedTextContext = $0 }
                case .image:
                    NativeImageFilePreview(url: url, path: src.path)
                case .video, .audio:
                    NativeAVFilePreview(url: url, seconds: seconds)
                case .other:
                    PadEmpty(icon: "doc", title: "No preview for this file", message: src.path) {
                        Button("Open in its app") { NSWorkspace.shared.open(url) }.buttonStyle(.padSecondary)
                    }
                    .frame(maxWidth: 480)
                }
            } else {
                PadEmpty(icon: "doc.questionmark", title: "Not on this Mac",
                         message: "Expected at ~/padSync/Courses/\(model.selectedCourse?.courseCode ?? "")/\(src.path)") {
                    scanButton.buttonStyle(.padSecondary)
                }
                .frame(maxWidth: 480)
            }
        }
    }
}

private final class SendablePDFKitDoc: @unchecked Sendable {
    let document: PDFDocument
    init(_ document: PDFDocument) { self.document = document }
}

/// Direct-from-disk native `PDFKit.PDFView` (vector zoom, hardware-accelerated, zero `pdf.js`).
struct NativePDFFilePreview: NSViewRepresentable {
    let url: URL
    let page: Int?
    let onTextExtracted: (String?) -> Void

    func makeNSView(context: Context) -> PDFView {
        let view = PDFView()
        view.autoScales = true
        view.displayMode = .singlePageContinuous
        view.displayDirection = .vertical
        return view
    }

    func updateNSView(_ view: PDFView, context: Context) {
        let coordinator = context.coordinator
        let changed = coordinator.lastURL != url
        guard changed || coordinator.page != page else { return }
        coordinator.page = page
        coordinator.onText = onTextExtracted
        if changed {
            coordinator.lastURL = url
            coordinator.loading?.cancel()
            view.document = nil
            coordinator.loading = Task {
                let box = await Task.detached(priority: .userInitiated) {
                    PDFDocument(url: url).map(SendablePDFKitDoc.init)
                }.value
                guard !Task.isCancelled, coordinator.lastURL == url else { return }
                view.document = box?.document
                coordinator.showPage(in: view)
            }
        } else if view.document != nil {
            Task { @MainActor in coordinator.showPage(in: view) }
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator() }
    static func dismantleNSView(_ view: PDFView, coordinator: Coordinator) {
        coordinator.loading?.cancel()
        coordinator.onText = nil
    }

    @MainActor final class Coordinator {
        var lastURL: URL?
        var page: Int?
        var onText: ((String?) -> Void)?
        var loading: Task<Void, Never>?
        func showPage(in view: PDFView) {
            guard let document = view.document else { return }
            let index = max(0, min(document.pageCount, page ?? 1) - 1)
            if let target = document.page(at: index) {
                view.go(to: target)
                onText?(target.string)
            }
        }
    }
}

private struct NativeTextFilePreview: View {
    let url: URL
    let isMarkdown: Bool
    let onLoaded: (String?) -> Void

    @State private var text: String?

    @State private var readerFailed = false

    var body: some View {
        Group {
            if let text {
                if isMarkdown && !readerFailed {
                    SourceMarkdownView(text: text) { readerFailed = true }
                } else {
                    ScrollView {
                        Text(text)
                            .font(.system(size: 12.5, design: .monospaced))
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(16)
                    }
                }
            } else {
                ProgressView().padding(40)
            }
        }
        .task(id: url) {
            readerFailed = false
            let loaded = await Task.detached(priority: .userInitiated) {
                try? String(contentsOf: url, encoding: .utf8)
            }.value
            guard !Task.isCancelled else { return }
            text = loaded
            onLoaded(loaded)
        }
    }
}

private struct NativeImageFilePreview: View {
    let url: URL
    let path: String
    @State private var image: NSImage?
    @State private var loaded = false

    var body: some View {
        Group {
            if let image {
                ScrollView([.horizontal, .vertical]) { Image(nsImage: image).resizable().scaledToFit().padding(20) }
            } else if loaded {
                PadEmpty(icon: "photo", title: "Can't show this image", message: path) { EmptyView() }.frame(maxWidth: 480)
            } else {
                ProgressView().padding(40)
            }
        }
        .task(id: url) {
            loaded = false
            let decoded = await Task.detached(priority: .userInitiated) {
                NSImage(contentsOf: url)
            }.value
            guard !Task.isCancelled else { return }
            image = decoded
            loaded = true
        }
    }
}

private struct NativeAVFilePreview: View {
    let url: URL
    let seconds: Double?
    @State private var player: AVPlayer?

    var body: some View {
        Group {
            if let player { PadPlayer(player: player) }
        }
        .onChange(of: url, initial: true) { _, url in
            player?.pause()
            player = AVPlayer(url: url)
            seek()
        }
        .onChange(of: seconds) { seek() }
        .onDisappear { player?.pause() }
    }

    private func seek() {
        if let seconds { player?.seek(to: CMTime(seconds: seconds, preferredTimescale: 600)) }
    }
}
