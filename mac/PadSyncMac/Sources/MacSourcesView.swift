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
    @State private var selectedWeek: Int?
    @State private var showFileTools = false
    @State private var showStudyMenu = false
    @State private var selection = MacSourceSelection()
    @State private var outputs = MacRunOutputs()
    @State private var importing = false
    @State private var scanning = false
    @State private var startingFile: String?
    @State private var message: String?
    @State private var needsScan = Set<String>()
    @State private var showTopics = false
    @State private var showAllPages = false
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
                                         original: AnyView(preview), selectedWeek: selectedTeachingWeek,
                                         sourceFiles: AnyView(sourceTable), updatePlan: updatePanel,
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
            }
        }
        .background(Pad.chrome)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        .onChange(of: model.selectedCourseId) { _, _ in
            selectedWeek = nil
            materials = nil
            citationPage = nil
            seconds = nil
            selection = MacSourceSelection()
            outputs = MacRunOutputs()
            showEstimate = false
            showTopics = false
            showAllPages = false
        }
        .onChange(of: materials?.writesExplanations) { _, enabled in
            if let enabled, outputs.lesson && outputs.overview { outputs.practice = enabled }
        }
        .onChange(of: files) { _, files in selection.reconcile(files) }
        .onChange(of: weeks.map(\.id)) { _, ids in
            if let selectedWeek, !ids.contains(selectedWeek), materials != nil { self.selectedWeek = nil }
        }
        .onChange(of: model.jobs) { _, jobs in
            for job in jobs where job.kind == "scan" { needsScan.remove(job.courseId) }
        }
        .onChange(of: model.selectedSourceId) { _, id in
            if id == nil && panel == .preview { panel = nil }
        }
        .onChange(of: active) {
            if !active {
                panel = nil
                showWeeks = false
                showFileTools = false
                showStudyMenu = false
            }
        }
        .onChange(of: model.request, initial: true) { _, request in
            guard let request else { return }
            model.request = nil
            switch request {
            case .chat: panel = .chat
            case .week(let week): browse(week)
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
                    Text(receipt.isEmpty ? "Pipeline commands · /pause · /resume · /next 5 · /skip 5 · /direct instructions · /repair 5 · /revise 5 changes · /create 5 description · /rewrite instructions" : receipt)
                        .font(Pad.xs).foregroundStyle(Pad.textMuted).padding(8)
                    MacChatView(model: model.chat)
                        .onAppear {
                            receipt = ""
                            model.chat.sourceCommand = { command in
                                if command.lowercased().hasPrefix("/rewrite") {
                                    let note = String(command.dropFirst(8)).trimmingCharacters(in: .whitespacesAndNewlines)
                                    guard var args = model.rewriteTarget, !note.isEmpty else {
                                        throw NSError(domain: "Sources", code: 1, userInfo: [NSLocalizedDescriptionKey: "Select a published section in Pipeline and enter /rewrite followed by instructions."])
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

    @State private var showWeeks = false
    @State private var showEstimate = false

    private func updatePanel(manual: Bool?) -> MacMaterialsView {
        MacMaterialsView(model: model, web: web, active: active, showEstimate: $showEstimate,
                         selection: $selection, outputs: $outputs, needsScan: needsScan.contains(model.selectedCourseId),
                         showSettings: { app.showCourse(model.selectedCourseId, panel: "Settings") }, manual: manual,
                         review: $materials, browsingWeek: selectedWeek)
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

    private var selectedTeachingWeek: MacTeachingWeek? {
        weeks.first { $0.id == selectedWeek }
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

    private func browse(_ n: Int?) {
        selectedWeek = n
        model.searchQuery = ""
        model.stateFilter = "all"
        model.workspaceTab = "Pipeline"
        showWeeks = false
    }

    private var weekRail: some View {
        let assignments = fileWeeks
        let counts = Dictionary(grouping: files.filter(\.needsProcessing), by: { assignments[$0.id] ?? 0 }).mapValues(\.count)
        return VStack(alignment: .leading, spacing: 0) {
            PadMenu {
                ForEach(app.library.snapshot.courses) { c in
                    Button((c.courseCode ?? "") + " · " + c.name) { model.selectedCourseId = c.id; browse(nil) }
                }
                Divider()
                Button("New course…") { panel = .course }
            } label: {
                HStack(spacing: 12) {
                    Image(systemName: "graduationcap").font(.title2).foregroundStyle(Pad.brand700)
                        .frame(width: 38, height: 38).background(Pad.current, in: RoundedRectangle(cornerRadius: 10))
                    VStack(alignment: .leading, spacing: 4) {
                        Text(code).font(Pad.baseMedium)
                        Text(model.selectedCourse?.name ?? "").font(Pad.xs).foregroundStyle(Pad.textMuted)
                    }.lineLimit(1)
                    Spacer()
                    Image(systemName: "chevron.up.chevron.down").font(Pad.xs)
                }
            }.buttonStyle(.plain).padding(18)
            Divider().padding(.horizontal, 14)
            HStack {
                Text("TEACHING WEEKS").font(Pad.font(11, .semibold)).tracking(1.2)
                Spacer()
                Image(systemName: "calendar")
            }.foregroundStyle(Pad.textFaint).padding(20)
            ScrollView {
                LazyVStack(spacing: 3) {
                    ForEach(weeks) { w in
                        let chosen = w.id == selectedWeek
                        Button { browse(w.id) } label: {
                            HStack(spacing: 11) {
                                Text(String(format: "%02d", w.id)).font(Pad.numbers(12, .medium))
                                    .frame(width: 26, height: 26).foregroundStyle(chosen ? Pad.onAccent : Pad.textMuted)
                                    .background(chosen ? Pad.brand600 : Pad.surface, in: RoundedRectangle(cornerRadius: 7))
                                Text(w.label).lineLimit(1).font(chosen ? Pad.smMedium : Pad.sm)
                                Spacer(minLength: 2)
                                if let count = counts[w.id] { PadChip(text: "\(count)") }
                                else if model.currentMaterials.documents.values.contains(where: { $0.week == w.id }) {
                                    Image(systemName: "checkmark").font(Pad.xs).foregroundStyle(Pad.textFaint)
                                }
                            }.padding(.horizontal, 10).frame(height: 42).contentShape(Rectangle())
                                .foregroundStyle(chosen ? Pad.brand700 : Pad.textBody)
                                .background(chosen ? Pad.current : .clear, in: RoundedRectangle(cornerRadius: 10))
                        }.buttonStyle(.plain).help("Week \(w.id) · \(w.label) \(w.dates)")
                    }
                    if weeks.isEmpty {
                        Text("Scan course files or approve topics to find teaching weeks.")
                            .font(Pad.sm).foregroundStyle(Pad.textMuted).padding(12)
                    }
                }.padding(.horizontal, 12)
            }
            Divider().padding(.horizontal, 14)
            VStack(alignment: .leading, spacing: 0) {
                Button { browse(nil) } label: { Label("All course files", systemImage: "folder") }
                Button { app.showCourse(model.selectedCourseId, panel: "Activity"); showWeeks = false } label: { Label("Run history", systemImage: "clock.arrow.circlepath") }
                Button { app.showCourse(model.selectedCourseId, panel: "Settings"); showWeeks = false } label: { Label("Course settings", systemImage: "slider.horizontal.3") }
            }.buttonStyle(.padGhost).padding(10)
        }.frame(width: 248).background(Pad.rail).overlay(alignment: .trailing) { Divider() }
    }

    private var sourceTable: some View {
        let assignments = fileWeeks
        let shown = model.filteredSources.filter { selectedWeek == nil || assignments[$0.id] == selectedWeek }
        let rows = Dictionary((materials?.inspection?.rows ?? []).map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        let refused = materials?.inspection?.refused ?? [:]
        let selectable = shown.filter { $0.selectable && refused[$0.id] == nil }
        let ticked = selectable.filter { selection.checked($0, row: rows[$0.id]) }.count
        let all = ticked > 0 && ticked == selectable.count
        return VStack(alignment: .leading, spacing: 18) {
            HStack {
                Text("Source files").font(Pad.font(20, .semibold))
                PadChip(text: "\(shown.count)")
                Spacer()
                Button { showFileTools.toggle() } label: { Image(systemName: "slider.horizontal.3") }
                    .buttonStyle(.padIcon).help("Manage all course files")
                Button(action: chooseFiles) { Label(importing ? "Copying…" : "Add files", systemImage: "plus") }
                    .buttonStyle(.padSecondary).disabled(importing)
            }
            HStack {
                PadField(placeholder: "Find a file", text: $model.searchQuery, icon: "magnifyingglass").frame(maxWidth: 264)
                Spacer()
                PadSelect(selection: $model.stateFilter, options: filters.map { ($0.value, $0.label) }, small: true)
            }
            HStack(spacing: 12) {
                Toggle("Select all files shown", isOn: Binding(get: { all }, set: { selected in
                    selection.set(shown, selected: selected, refused: refused)
                })).toggleStyle(PadToggleStyle(iconOnly: true, mixed: ticked > 0 && !all))
                    .disabled(selectable.isEmpty || model.runningJob(courseId: model.selectedCourseId) != nil)
                    .help(all ? "Deselect all files shown" : "Select all files shown. Processed files will be read again.")
                Text("File").frame(maxWidth: .infinity, alignment: .leading)
                Text("Status").frame(width: 106, alignment: .leading)
                Color.clear.frame(width: 32, height: 1)
            }.font(Pad.xs).foregroundStyle(Pad.textMuted).padding(.horizontal, 10).padding(.vertical, 5).background(Pad.surface, in: RoundedRectangle(cornerRadius: 8))
            ScrollView {
                LazyVStack(spacing: 0) {
                    ForEach(shown) { file in
                        fileRow(file, row: rows[file.id])
                        Divider()
                    }
                    if shown.isEmpty {
                        PadEmpty(icon: "doc.on.doc", title: files.isEmpty ? "Add your course files" : "No matching files",
                                 message: files.isEmpty ? "Choose lectures, notes or a syllabus to start your course." : "Check the file filters and week assignments.") {
                            if files.isEmpty {
                                Button("Open course folder", action: openFolder).buttonStyle(.padSecondary)
                            } else { Button("All course files") { browse(nil) }.buttonStyle(.padSecondary) }
                        }.padding()
                    }
                }
            }
            HStack {
                Label(code, systemImage: "folder")
                if let selectedWeek { Text("›  Week \(selectedWeek)") }
                Spacer()
                if needsScan.contains(model.selectedCourseId) { Text("Scan needed").foregroundStyle(Pad.amber700) }
                else if !files.isEmpty {
                    Button { Task { await scanFolder(model.selectedCourseId) } } label: {
                        Label("Scan folder", systemImage: "arrow.clockwise")
                    }.buttonStyle(PadRowStyle(link: true))
                        .disabled(scanning || importing || model.runningJob(courseId: model.selectedCourseId) != nil)
                }
            }.font(Pad.xs).foregroundStyle(Pad.textMuted)
        }
    }

    private func fileToggle(_ item: MacSourcesModel.SourceItem) -> some View {
        let reread = item.state == "processed"
        return Toggle((reread ? "Reprocess " : "Include ") + item.name, isOn: Binding(
            get: { selection.checked(item, row: materials?.inspection?.rows.first { $0.id == item.id }) },
            set: { selection.set(item, selected: $0) }
        )).toggleStyle(PadToggleStyle(iconOnly: true))
            .disabled(model.runningJob(courseId: model.selectedCourseId) != nil)
            .help(reread ? "Reprocess this file in the next update" : "Include this file in the next update")
    }

    private func fileRow(_ item: MacSourcesModel.SourceItem, row: SourceInspectionData.Row?) -> some View {
        let checked = selection.checked(item, row: row)
        let planOnly = materials?.orchestration?.config.mode == "assisted"
        let label = item.status == "changed" ? "Revised" : item.statusLabel
        let color = item.status == "supplementary" ? Pad.slate500 : item.state == "failed" ? Pad.rose700 : item.state == "processed" && !item.noMatches ? Pad.emerald700 : item.state == "new" ? Pad.brand500 : Pad.amber700
        return HStack(spacing: 12) {
            if item.state == "deleted" { Image(systemName: "minus").frame(width: 30) }
            else if item.status == "supplementary" { Color.clear.frame(width: 30, height: 1) }
            else { fileToggle(item) }
            Button { selectFile(item.id, inspect: false); panel = .preview } label: {
                HStack(spacing: 12) {
                    Image(systemName: icon(for: item)).font(.title2).foregroundStyle(Pad.brand700)
                        .frame(width: 38, height: 48).background(Pad.current, in: RoundedRectangle(cornerRadius: 5))
                    VStack(alignment: .leading, spacing: 6) {
                        Text(item.name).font(Pad.font(14, .medium)).lineLimit(1).truncationMode(.middle)
                        let reason = materials?.inspection?.refused?[item.id] ?? (row?.reason == "Assign a week" || row?.reason == "Check uncertain week match"
                            ? "Outside the automatic update. Process this file directly." : row?.reason ?? "")
                        let detail = !reason.isEmpty && reason != "Not selected" && !checked ? reason : item.readingIssue ?? ByteCountFormatter.string(fromByteCount: item.sizeBytes, countStyle: .file)
                        Text(detail).font(Pad.xs).foregroundStyle(Pad.textMuted).lineLimit(2).help(detail)
                    }
                }.frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
            }.buttonStyle(.plain).help(item.path)
            HStack(spacing: 7) {
                Circle().fill(color).frame(width: 7, height: 7)
                Text(label).lineLimit(1)
            }.font(Pad.xs).frame(width: 106, alignment: .leading)
            if startingFile == item.id { ProgressView() }
            MoreMenu {
                if item.state != "deleted" {
                    // A textbook has nothing to process, unless you chose pages of it to read like any other file.
                    if item.status != "supplementary" || (item.textbook && row?.choice.pages?.isEmpty == false) {
                        Button(planOnly ? "Plan this file…" : item.state == "processed" ? "Reprocess this file" : "Process this file") {
                            processFile(item)
                        }.disabled(startingFile != nil || model.runningJob(courseId: item.courseId) != nil ||
                            materials == nil || needsScan.contains(item.courseId) || materials?.topics == 0)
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
        }.padding(.horizontal, 10).frame(minHeight: 82)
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
        showFileTools = false
        showWeeks = false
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
                Button { showWeeks.toggle() } label: {
                    Label(selectedWeek.map { "Week \($0)" } ?? "All weeks", systemImage: "calendar")
                }.buttonStyle(LibraryPill()).fixedSize()
                    .popover(isPresented: $showWeeks) { weekRail.frame(height: 440) }
                Button { panel = .chat } label: { Label("Course chat", systemImage: "bubble.left") }
                    .buttonStyle(LibraryPill()).fixedSize()
                MoreMenu {
                    Button("Study notebooks…") { showStudyMenu = true }
                    Divider()
                    Button("Manage course files…") { showFileTools = true }
                    Button("New course…") { panel = .course }
                    Button("Search and commands…") { app.paletteOpen = true }
                }
                .popover(isPresented: $showStudyMenu) { ScrollView { studyMaterials }.frame(width: 390, height: 460) }
                .popover(isPresented: $showFileTools) {
                    ScrollView { VStack(spacing: 14) { courseHeading; fileList }.padding() }.frame(width: 442, height: 540)
                }
            }
        }
    }

    private var courseHeading: some View {
        HStack(spacing: 12) {
            Text(model.selectedCourse?.name ?? "").font(Pad.font(16, .semibold)).foregroundStyle(Pad.text)
                .lineLimit(2).frame(maxWidth: .infinity, alignment: .leading)
            Button { model.courseSetup = model.selectedCourse } label: { Image(systemName: "pencil") }
                .buttonStyle(.padIcon).help("Change the linked course directory")
            Button(action: openFolder) { Image(systemName: "folder") }
                .buttonStyle(.padIcon).help("Open ~/padSync/Courses/\(code) in Finder")
            Button(action: chooseFiles) {
                Label(importing ? "Copying…" : "Import files…", systemImage: "square.and.arrow.down")
            }.buttonStyle(.pad(files.isEmpty ? .primary : .secondary, small: true)).disabled(importing)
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
        guard picker.runModal() == .OK else { return }
        let id = model.selectedCourseId
        let urls = picker.urls
        do {
            let folder = try MacSourcesModel.courseDirectory(code)
            importing = true
            Task {
                let errors = await Task.detached(priority: .userInitiated) {
                    MacSourcesModel.importFiles(urls, into: folder)
                }.value
                importing = false
                if !errors.isEmpty { message = errors.joined(separator: "\n") }
                if errors.count < urls.count {
                    needsScan.insert(id)
                    guard model.runningJob(courseId: id) == nil else { return }
                    await scanFolder(id)
                }
            }
        } catch { message = error.localizedDescription }
    }

    private func scanFolder(_ id: String) async {
        guard !scanning else { return }
        scanning = true
        defer { scanning = false }
        do {
            _ = try await web.materials(["action": "scan", "courseId": id])
            needsScan.remove(id)
        } catch { message = error.localizedDescription }
    }

    private var studyMaterials: some View {
        let materials = model.currentMaterials
        return VStack(alignment: .leading, spacing: 14) {
            if materials.notebooks.isEmpty {
                materialHint("Overview", "A reading guide before each lecture.", "sunrise")
                materialHint("Lesson", "Read from top to bottom after class, with worked examples.", "books.vertical")
            } else {
                ForEach(materials.notebooks.prefix(showAllPages ? materials.notebooks.count : 6)) { notebook in
                    Button { openNotebook(notebook.id) } label: {
                        HStack {
                            Image(systemName: "book.closed").foregroundStyle(Pad.brand700)
                            Text(notebook.title).font(Pad.smMedium).lineLimit(2)
                            Spacer()
                            Image(systemName: "arrow.up.right").foregroundStyle(Pad.textMuted)
                        }.contentShape(Rectangle())
                    }.buttonStyle(.plain)
                }
                if materials.notebooks.count > 6 {
                    Button(showAllPages ? "Show fewer" : "Show all \(materials.notebooks.count) notebooks") {
                        showAllPages.toggle()
                    }.buttonStyle(.pad(.ghost, small: true))
                }
            }
            Divider()
            if materials.topics.isEmpty {
                materialHint("Topics", "Approve the outline before generating pages.", "list.bullet.indent")
            } else {
                DisclosureGroup(isExpanded: $showTopics) {
                    ForEach(materials.topics) { topic in
                        HStack(alignment: .firstTextBaseline) {
                            Text(topic.id).foregroundStyle(Pad.textMuted)
                            Text(topic.label).frame(maxWidth: .infinity, alignment: .leading)
                            if let week = topic.week { Text("W\(week)").foregroundStyle(Pad.textMuted) }
                        }.font(Pad.xs).padding(.top, 6)
                    }
                } label: { Text("\(plural(materials.topics.count, "approved topic"))").font(Pad.smMedium) }
            }
        }
        .foregroundStyle(Pad.text).padding(16).frame(maxWidth: .infinity, alignment: .leading).padCard()
    }

    private func materialHint(_ name: String, _ detail: String, _ icon: String) -> some View {
        HStack(alignment: .top, spacing: 10) {
            PadIconTile(icon: icon, size: 32)
            VStack(alignment: .leading, spacing: 3) {
                Text(name).font(Pad.smMedium)
                Text(detail).font(Pad.xs).foregroundStyle(Pad.textMuted).fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private var processingFiles: Bool { model.runningJob(courseId: model.selectedCourseId)?.kind == "process" }

    private var filters: [(value: String, label: String, count: Int)] {
        let counts = Dictionary(grouping: files, by: \.status).mapValues(\.count)
        let states = ["new", "changed", "failed", "processed", "supplementary", "deleted"]
        return [("all", "All", files.count)] + states.compactMap { state in
            guard let count = counts[state] ?? (model.stateFilter == state ? 0 : nil) else { return nil }
            let label = state == "deleted" ? "Missing" : state.capitalized
            return (state, processingFiles && state == "failed" ? "Previously failed" : label, count)
        }
    }

    private var fileList: some View {
        let pending = files.filter(\.needsProcessing)
        let shown = model.filteredSources
        return VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("Course files").font(Pad.font(16, .semibold)).foregroundStyle(Pad.text)
                PadChip(text: String(files.filter { $0.state != "deleted" }.count))
                Spacer()
            }
            if processingFiles {
                Text("Saved file results update when this run is applied. See live progress above.")
                    .font(Pad.xs).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            } else if !pending.isEmpty || !selection.reprocess.isEmpty {
                HStack {
                    Text("\(pending.count) awaiting processing")
                        .font(Pad.xs).foregroundStyle(Pad.textMuted)
                    Spacer()
                    Button("Select pending") { selection = MacSourceSelection() }
                    Button("Clear") { selection = MacSourceSelection(excluded: Set(pending.map(\.id))) }
                }.buttonStyle(PadRowStyle(link: true)).disabled(model.runningJob(courseId: model.selectedCourseId) != nil)
                let failed = pending.filter { $0.status == "failed" }
                if !failed.isEmpty && model.runningJob(courseId: model.selectedCourseId) == nil {
                    Button("Select only failed files (\(failed.count))") {
                        selection = MacSourceSelection(excluded: Set(pending.filter { $0.state != "failed" }.map(\.id)))
                        showEstimate = true
                    }.buttonStyle(PadRowStyle(link: true))
                }
            }
            if files.isEmpty {
                VStack(spacing: 10) {
                    Image(systemName: "folder.badge.plus").font(Pad.font(28)).foregroundStyle(Pad.brand500)
                    Text("No files scanned yet").font(Pad.smMedium)
                    Text("~/padSync/Courses/\(code)").font(Pad.xs).foregroundStyle(Pad.textMuted).textSelection(.enabled)
                }.padding(.vertical, 34).frame(maxWidth: .infinity)
            } else {
                PadField(placeholder: "Search files…", text: $model.searchQuery, icon: "magnifyingglass")
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 5) {
                        ForEach(filters, id: \.value) { option in
                            PadFilterChip(label: option.label, count: option.count, on: model.stateFilter == option.value) {
                                model.stateFilter = option.value
                            }
                        }
                    }.fixedSize()
                    PadSelect(selection: $model.stateFilter, options: filters.map { ($0.value, "\($0.label) · \($0.count)") }, small: true)
                }
                if shown.isEmpty {
                    Text("No matching files").font(Pad.sm).foregroundStyle(Pad.textMuted).padding()
                }
                LazyVStack(spacing: 2) {
                    ForEach(shown) { item in
                        HStack(spacing: 6) {
                            if item.state != "deleted" && !processingFiles { fileToggle(item) }
                            SourceRow(item: item, icon: icon(for: item), previous: processingFiles, selected: model.selectedSourceId == item.id) {
                                selectFile(item.id)
                            }
                        }
                        .padContextMenu {
                            Button("Open larger preview") {
                                selectFile(item.id, inspect: false)
                                panel = .preview
                            }
                            if let url = model.localURL(for: item) {
                                Button("Reveal in Finder") { NSWorkspace.shared.activateFileViewerSelecting([url]) }
                                Button("Open with Default App") { NSWorkspace.shared.open(url) }
                            }
                        }
                    }
                }
            }
        }.padding(16).frame(maxWidth: .infinity, alignment: .leading).padCard()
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
                    Button("Rescan folder") {
                        let course = model.selectedCourseId
                        Task {
                            do {
                                _ = try await web.materials(["action": "scan", "courseId": course])
                                needsScan.remove(course)
                                receipt = "Scanning the course folder…"
                            } catch { message = error.localizedDescription }
                        }
                    }.buttonStyle(.padSecondary).disabled(model.runningJob(courseId: model.selectedCourseId) != nil)
                }
                .frame(maxWidth: 480)
            }
        }
    }

    private func icon(for item: MacSourcesModel.SourceItem) -> String {
        switch item.previewKind {
        case .pdf: "doc.richtext"
        case .markdown, .text: "doc.text"
        case .image: "photo"
        case .video: "video"
        case .audio: "waveform"
        case .other: "doc"
        }
    }
}

private struct SourceRow: View {
    let item: MacSourcesModel.SourceItem
    let icon: String
    let previous: Bool
    let selected: Bool
    let action: () -> Void
    @State private var hovering = false
    var body: some View {
        Button(action: action) {
            HStack(spacing: 10) {
                Image(systemName: icon).font(Pad.font(13)).foregroundStyle(selected ? Pad.brand700 : Pad.textFaint).frame(width: 16)
                VStack(alignment: .leading, spacing: 1) {
                    Text(item.name).font(Pad.font(13, .medium)).foregroundStyle(selected ? Pad.brand800 : Pad.text).lineLimit(1)
                    if let error = item.readingIssue {
                        Text(error).font(Pad.xs).foregroundStyle(Pad.rose700).lineLimit(2).help(error)
                    } else {
                        Text(item.name == item.path ? ByteCountFormatter.string(fromByteCount: item.sizeBytes, countStyle: .file) : item.path)
                            .font(Pad.font(11)).foregroundStyle(Pad.slate500).lineLimit(1).truncationMode(.middle)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                let (fg, bg): (Color, Color) = switch item.status {
                case "processed" where !item.noMatches: (Pad.emerald700, Pad.emerald50)
                case "new": (Pad.brand700, Pad.brand50)
                case "changed", "processed": (Pad.amber700, Pad.amber50)
                case "failed": (Pad.rose700, Pad.rose50)
                default: (Pad.slate500, Pad.slate100)
                }
                PadChip(text: previous && item.status == "failed" ? "Prior failure" : item.statusLabel, capsule: false, color: fg, fill: bg)
            }
            .padding(.horizontal, 10).padding(.vertical, 7)
            .background(selected ? Pad.brand50 : hovering ? Pad.slate100 : .clear, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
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
