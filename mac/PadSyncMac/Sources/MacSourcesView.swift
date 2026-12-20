import AppKit
import AVKit
import PDFKit
import SwiftUI

/// The course board stays in place while the user previews a file or reviews a proposed update.
struct MacSourcesView: View {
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
    private enum Anchor { case processing, files }
    @State private var excluded = Set<String>()
    @State private var importing = false
    @State private var message: String?
    @State private var needsScan = Set<String>()
    @State private var showTopics = false
    @State private var showAllPages = false

    private var files: [MacSourcesModel.SourceItem] { model.sourcesByCourse[model.selectedCourseId] ?? [] }
    private var code: String { model.selectedCourse?.courseCode ?? "" }

    var body: some View {
        VStack(spacing: 0) {
            header
            if let error = model.statusError { PadInlineError(message: error).padding() }
            if let folder = model.courseSetup {
                VStack(alignment: .leading, spacing: 14) {
                    Text(folder.name).font(.title2)
                    TextField("Course folder name", text: $folderCode)
                    Text("~/padSync/Courses/" + folderCode + "/").textSelection(.enabled)
                    Text("This links the course to that directory. Files already on disk stay where they are.").foregroundStyle(.secondary)
                    HStack {
                        Button("Cancel") { model.courseSetup = nil }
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
                PadEmpty(icon: "graduationcap", title: "Prepare your first course",
                         message: "Create a course, add your syllabus and lectures, then make weekly study pages.") {
                    Button("New course…") { panel = .course }.buttonStyle(.pad(.primary))
                }.frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                HSplitView {
                    if inlineSidebar { courseSidebar
                        .frame(minWidth: 308, idealWidth: 348, maxWidth: 410)
                    }
                    MacPipelineWorkspace(model: model, web: web, active: active, openNotebook: openNotebook, original: AnyView(preview)) { id, page, time in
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
        .onGeometryChange(for: Bool.self) { $0.size.width < 830 } action: { narrow = $0; showSidebar = !$0 }
        .popover(isPresented: Binding(get: { narrow && showSidebar }, set: { if narrow { showSidebar = $0 } })) {
            courseSidebar.frame(width: 350, height: 495)
        }
        .onChange(of: model.selectedCourseId) { _, _ in
            citationPage = nil
            seconds = nil
            excluded = []
            showStudy = false
            showEstimate = false
            showTopics = false
            showAllPages = false
        }
        .onChange(of: model.jobs) { _, jobs in
            for job in jobs where job.kind == "scan" { needsScan.remove(job.courseId) }
        }
        .onChange(of: model.selectedSourceId) { _, id in
            if id == nil && panel == .preview { panel = nil }
        }
        .onChange(of: active) { if !active { panel = nil } }
        .onChange(of: model.requestedChat, initial: true) { _, id in
            guard let id else { return }
            model.requestedChat = nil
            panel = .chat
            Task { await model.chat.selectThread(id) }
        }
        .sheet(item: $panel) { item in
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
                    Text(receipt.isEmpty ? "Pipeline commands · /pause · /resume · /next 5 · /skip 5 · /direct instructions · /repair 5 · /create 5 description · /rewrite instructions" : receipt)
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
        .alert("Course files", isPresented: Binding(get: { message != nil }, set: { if !$0 { message = nil } })) {
            Button("OK") { message = nil }
        } message: { Text(message ?? "") }
    }

    private func sheetHeader(_ title: String) -> some View {
        PadTopBar(height: 48) {
            Text(title).font(Pad.smMedium)
            Spacer()
            Button("Done") { panel = nil }.buttonStyle(.pad(.secondary, small: true)).keyboardShortcut(.cancelAction)
        }
    }

    @State private var showSidebar = true
    @State private var narrow = false
    private var inlineSidebar: Bool { showSidebar && !narrow }
    @State private var showStudy = false
    @State private var showEstimate = false

    private var courseSidebar: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    courseHeading.id(Anchor.processing)
                    MacMaterialsView(
                        model: model, web: web, active: active, showEstimate: $showEstimate,
                        excluded: $excluded, needsScan: needsScan.contains(model.selectedCourseId),
                        showFiles: { withAnimation { proxy.scrollTo(Anchor.files, anchor: .top) } },
                        advanced: { model.workspaceTab = "Review" }
                    )
                    Divider()
                    DisclosureGroup("Study pages (\(model.currentMaterials.notebooks.count))", isExpanded: $showStudy) {
                        studyMaterials.padding(.top, 8)
                    }.font(Pad.smMedium)
                    Divider()
                    fileList.id(Anchor.files)
                }.padding(14)
            }
        }.id(model.selectedCourseId)
    }

    private func selectFile(_ id: String) {
        if narrow { showSidebar = false }
        citationPage = nil
        seconds = nil
        model.selectedSourceId = id
        model.followOriginal = false
        model.sourceSelection += 1
        model.workspaceTab = "Pipeline"
    }

    private var header: some View {
        PadTopBar {
            Text("Sources").font(Pad.font(16, .semibold)).foregroundStyle(Pad.text)
            if model.selectedCourse != nil && model.courseSetup == nil {
                Image(systemName: "chevron.right").foregroundStyle(Pad.textFaint)
                PadDropdown(items: model.courses.map { course in
                    PadDropdownItem(id: course.id, title: course.name, detail: course.courseCode,
                                    selected: course.id == model.selectedCourseId) { model.selectedCourseId = course.id }
                }, width: 280) {
                    HStack(spacing: 6) {
                        Text(code).font(Pad.smMedium).lineLimit(1)
                        Image(systemName: "chevron.down").font(Pad.font(10, .semibold))
                    }.foregroundStyle(Pad.brand700).contentShape(Rectangle())
                }.help("Switch course")
            }
            Spacer()
            if model.selectedCourse != nil && model.courseSetup == nil {
                Button { showSidebar.toggle() } label: { Image(systemName: "sidebar.left") }
                    .buttonStyle(.padIcon).help(showSidebar ? "Hide course files" : "Show course files")
                Button { panel = .chat } label: { Image(systemName: "bubble.left") }
                    .buttonStyle(.padIcon).help("Course chat")
                Button { panel = .course } label: { Label("New course", systemImage: "plus") }
                    .buttonStyle(.pad(.ghost, small: true))
            }
        }
    }

    private var courseHeading: some View {
        HStack(spacing: 12) {
            Text(model.selectedCourse?.name ?? "").font(Pad.font(16, .semibold)).foregroundStyle(Pad.text)
                .lineLimit(2).frame(maxWidth: .infinity, alignment: .leading)
            Button { model.courseSetup = model.selectedCourse } label: { Image(systemName: "pencil") }
                .buttonStyle(.padIcon).help("Change the linked course directory")
            Button {
                do { NSWorkspace.shared.open(try MacSourcesModel.courseDirectory(code)) }
                catch { message = error.localizedDescription }
            } label: { Image(systemName: "folder") }
                .buttonStyle(.padIcon).help("Open ~/padSync/Courses/\(code) in Finder")
            Button(action: chooseFiles) {
                Label(importing ? "Copying…" : "Import files…", systemImage: "square.and.arrow.down")
            }.buttonStyle(.pad(files.isEmpty ? .primary : .secondary, small: true)).disabled(importing)
        }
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
                if errors.count < urls.count { needsScan.insert(id) }
            }
        } catch { message = error.localizedDescription }
    }

    private var studyMaterials: some View {
        let materials = model.currentMaterials
        return VStack(alignment: .leading, spacing: 14) {
            if materials.notebooks.isEmpty {
                materialHint("Overview", "A reading guide before each lecture.", "sunrise")
                materialHint("Reference", "Definitions and results to revisit after class.", "books.vertical")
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
        let counts = Dictionary(grouping: files, by: \.state).mapValues(\.count)
        let states = ["new", "changed", "failed", "processed", "deleted"]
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
            } else if !pending.isEmpty {
                HStack {
                    Text("\(pending.count) awaiting processing")
                        .font(Pad.xs).foregroundStyle(Pad.textMuted)
                    Spacer()
                    Button("Select all") { excluded = [] }
                    Button("Clear") { excluded = Set(pending.map(\.id)) }
                }.buttonStyle(.link).disabled(model.runningJob(courseId: model.selectedCourseId) != nil)
                let failed = pending.filter { $0.state == "failed" }
                if !failed.isEmpty && model.runningJob(courseId: model.selectedCourseId) == nil {
                    Button("Select only failed files (\(failed.count))") {
                        excluded = Set(pending.filter { $0.state != "failed" }.map(\.id))
                        showEstimate = true
                    }.buttonStyle(.link)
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
                            if item.needsProcessing && !processingFiles {
                                Toggle("Process \(item.name)", isOn: Binding(get: { !excluded.contains(item.id) }, set: { on in
                                    if on { excluded.remove(item.id) } else { excluded.insert(item.id) }
                                })).labelsHidden().toggleStyle(.checkbox)
                                    .disabled(model.runningJob(courseId: model.selectedCourseId) != nil)
                            }
                            SourceRow(item: item, icon: icon(for: item), previous: processingFiles, selected: model.selectedSourceId == item.id) {
                                selectFile(item.id)
                            }
                        }
                        .contextMenu {
                            Button("Open larger preview") {
                                selectFile(item.id)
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
                    if let error = item.raw.data["error"]?.string, item.state == "failed" {
                        Text(error).font(Pad.xs).foregroundStyle(Pad.rose700).lineLimit(2).help(error)
                    } else {
                        Text(item.name == item.path ? ByteCountFormatter.string(fromByteCount: item.sizeBytes, countStyle: .file) : item.path)
                            .font(Pad.font(11)).foregroundStyle(Pad.slate500).lineLimit(1).truncationMode(.middle)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                let (fg, bg): (Color, Color) = switch item.state {
                case "processed": (Pad.emerald700, Pad.emerald50)
                case "new": (Pad.brand700, Pad.brand50)
                case "changed": (Pad.amber700, Pad.amber50)
                case "failed": (Pad.rose700, Pad.rose50)
                default: (Pad.slate500, Pad.slate100)
                }
                let label = previous && item.state == "failed" ? "Prior failure" : item.state.capitalized
                PadChip(text: item.state == "deleted" ? "Missing" : label, capsule: false, color: fg, fill: bg)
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

private struct NativeAVFilePreview: NSViewRepresentable {
    let url: URL

    let seconds: Double?
    func makeNSView(context: Context) -> AVPlayerView {
        let view = AVPlayerView()
        view.controlsStyle = .inline
        view.player = AVPlayer(url: url)
        if let seconds { view.player?.seek(to: CMTime(seconds: seconds, preferredTimescale: 600)) }
        context.coordinator.lastURL = url
        context.coordinator.lastSeconds = seconds
        return view
    }

    func updateNSView(_ view: AVPlayerView, context: Context) {
        if context.coordinator.lastURL != url {
            context.coordinator.lastURL = url
            context.coordinator.lastSeconds = seconds
            view.player?.pause()
            view.player = AVPlayer(url: url)
            if let seconds { view.player?.seek(to: CMTime(seconds: seconds, preferredTimescale: 600)) }
        } else if context.coordinator.lastSeconds != seconds {
            context.coordinator.lastSeconds = seconds
            if let seconds { view.player?.seek(to: CMTime(seconds: seconds, preferredTimescale: 600)) }
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator() }
    final class Coordinator { var lastURL: URL?; var lastSeconds: Double? }
}
