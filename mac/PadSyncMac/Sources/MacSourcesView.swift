import AppKit
import AVKit
import PDFKit
import SwiftUI

/// The course board stays in place while the user previews a file or reviews a proposed update.
struct MacSourcesView: View {
    @Bindable var model: MacSourcesModel
    let web: WebController
    let openAdvanced: (String) -> Void
    let createCourse: (String, String) throws -> String
    let openNotebook: (String) -> Void

    private enum Panel: String, Identifiable {
        case course, materials, preview, chat
        var id: String { rawValue }
    }

    @State private var panel: Panel?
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
            if model.selectedCourse == nil {
                PadEmpty(icon: "graduationcap", title: "Prepare your first course",
                         message: "Create a course, add your syllabus and lectures, then make weekly study pages.") {
                    Button("New course…") { panel = .course }.buttonStyle(.pad(.primary))
                }.frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                GeometryReader { geometry in
                    ScrollView {
                        VStack(alignment: .leading, spacing: 20) {
                            courseHeading
                            nextStep
                            if geometry.size.width >= 790 {
                                HStack(alignment: .top, spacing: 18) {
                                    fileList
                                    studyMaterials.frame(width: min(360, geometry.size.width * 0.37))
                                }
                            } else {
                                studyMaterials
                                fileList
                            }
                        }
                        .frame(maxWidth: 1160)
                        .padding(24)
                        .frame(maxWidth: .infinity)
                    }.id(model.selectedCourseId)
                }
            }
        }
        .background(Pad.chrome)
        .onChange(of: model.selectedCourseId) { _, _ in
            showTopics = false
            showAllPages = false
        }
        .onChange(of: model.selectedSourceId) { _, id in
            if id == nil && panel == .preview { panel = nil }
        }
        .sheet(item: $panel, onDismiss: { model.selectedSourceId = nil }) { item in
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
                    MacChatView(model: model.chat)
                }.frame(minWidth: 460, idealWidth: 580, minHeight: 420, idealHeight: 650)
            case .materials:
                VStack(spacing: 0) {
                    sheetHeader("Update course materials")
                    MacMaterialsView(model: model, web: web) {
                        panel = nil
                        openAdvanced(model.selectedCourseId)
                    }.id(model.selectedCourseId)
                }.frame(width: 610, height: 570)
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

    private var header: some View {
        PadTopBar {
            Text("Sources").font(Pad.font(16, .semibold)).foregroundStyle(Pad.text)
            if model.selectedCourse != nil {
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
            if model.selectedCourse != nil {
                Button { panel = .chat } label: { Image(systemName: "bubble.left") }
                    .buttonStyle(.padIcon).help("Course chat")
                Button { panel = .course } label: { Label("New course", systemImage: "plus") }
                    .buttonStyle(.pad(.ghost, small: true))
            }
        }
    }

    private var courseHeading: some View {
        HStack(spacing: 12) {
            Text(model.selectedCourse?.name ?? "").font(Pad.font(24, .semibold)).foregroundStyle(Pad.text)
                .lineLimit(2).frame(maxWidth: .infinity, alignment: .leading)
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

    private var nextStep: some View {
        let live = files.filter { $0.state != "deleted" }
        let pending = live.filter { ["new", "changed", "failed"].contains($0.state) }.count
        let failed = live.filter { $0.state == "failed" }.count
        let approved = !model.currentMaterials.topics.isEmpty
        let job = model.runningJob(courseId: model.selectedCourseId)
        let title: String
        let detail: String
        let action: String
        if let job {
            title = job.runningLabel
            detail = job.status == "away" ? "Waiting for the Mac bridge." : "You can switch courses while this runs."
            action = "View progress"
        } else if needsScan.contains(model.selectedCourseId) {
            title = "Files copied to \(code)"
            detail = "Scan the folder to add the files to this course and check for changes."
            action = "Review import"
        } else if live.isEmpty {
            title = "Start with the syllabus"
            detail = "Import the syllabus, schedule and lecture files. If they’re already in the course folder, scan it now."
            action = "Scan folder…"
        } else if !approved {
            title = "Build your topic outline"
            detail = "Propose concepts from the syllabus, then approve the topics you want to study."
            action = "Review topics…"
        } else if pending > 0 {
            title = "\(plural(pending, "file")) to process"
            detail = failed > 0
                ? "\(failed) failed last time. Check the file errors below before retrying."
                : "Turn new and changed files into weekly Overview and Reference pages."
            action = "Update pages…"
        } else {
            title = "No files waiting to be processed"
            detail = "When lectures change, replace files in Finder or import new ones, then scan the folder again."
            action = "Check for updates…"
        }
        return HStack(spacing: 16) {
            PadIconTile(icon: job != nil ? "clock" : live.isEmpty ? "tray.and.arrow.down" : "book.pages",
                        tint: Pad.brand700, fill: Pad.surface)
            VStack(alignment: .leading, spacing: 4) {
                Text(title).font(Pad.font(16, .semibold)).foregroundStyle(Pad.brand800)
                Text(detail).font(Pad.sm).foregroundStyle(Pad.textMuted).fixedSize(horizontal: false, vertical: true)
                if let done = job?.progressDone, let total = job?.progressTotal, total > 0 {
                    ProgressView(value: Double(done), total: Double(total)).tint(Pad.accent)
                }
            }.frame(maxWidth: .infinity, alignment: .leading)
            Button(action) { panel = .materials }.buttonStyle(.pad(.primary, small: true))
        }
        .padding(18).background(Pad.brand50, in: RoundedRectangle(cornerRadius: 16))
        .onChange(of: job?.kind) { _, kind in
            if kind == "scan" { needsScan.remove(model.selectedCourseId) }
        }
    }

    private var studyMaterials: some View {
        let materials = model.currentMaterials
        return VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text("Study pages").font(Pad.font(16, .semibold))
                Spacer()
                Button("Manage…") { panel = .materials }.buttonStyle(.pad(.ghost, small: true))
            }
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

    private var filters: [(value: String, label: String, count: Int)] {
        let counts = Dictionary(grouping: files, by: \.state).mapValues(\.count)
        let states = ["new", "changed", "failed", "processed", "deleted"]
        return [("all", "All", files.count)] + states.compactMap { state in
            guard let count = counts[state] ?? (model.stateFilter == state ? 0 : nil) else { return nil }
            return (state, state == "deleted" ? "Missing" : state.capitalized, count)
        }
    }

    private var fileList: some View {
        let shown = model.filteredSources
        return VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("Course files").font(Pad.font(16, .semibold)).foregroundStyle(Pad.text)
                PadChip(text: String(files.filter { $0.state != "deleted" }.count))
                Spacer()
                Button { panel = .materials } label: { Label("Scan…", systemImage: "arrow.triangle.2.circlepath") }
                    .buttonStyle(.pad(.ghost, small: true))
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
                        SourceRow(item: item, icon: icon(for: item), selected: model.selectedSourceId == item.id) {
                            model.selectedSourceId = item.id
                            panel = .preview
                        }
                        .contextMenu {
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
                    NativePDFFilePreview(url: url) { model.previewedTextContext = $0 }
                case .markdown:
                    NativeTextFilePreview(url: url, isMarkdown: true) { model.previewedTextContext = $0 }.id(url)
                case .text:
                    NativeTextFilePreview(url: url, isMarkdown: false) { model.previewedTextContext = $0 }
                case .image:
                    if let img = NSImage(contentsOf: url) {
                        ScrollView([.horizontal, .vertical]) { Image(nsImage: img).resizable().scaledToFit().padding(20) }
                    } else {
                        PadEmpty(icon: "photo", title: "Can't show this image", message: src.path) { EmptyView() }.frame(maxWidth: 480)
                    }
                case .video, .audio:
                    NativeAVFilePreview(url: url)
                case .other:
                    PadEmpty(icon: "doc", title: "No preview for this file", message: src.path) {
                        Button("Open in its app") { NSWorkspace.shared.open(url) }.buttonStyle(.padSecondary)
                    }
                    .frame(maxWidth: 480)
                }
            } else {
                PadEmpty(icon: "doc.questionmark", title: "Not on this Mac",
                         message: "Expected at ~/padSync/Courses/\(model.selectedCourse?.courseCode ?? "")/\(src.path)") { EmptyView() }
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
                PadChip(text: item.state == "deleted" ? "Missing" : item.state.capitalized, capsule: false, color: fg, fill: bg)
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
private struct NativePDFFilePreview: NSViewRepresentable {
    let url: URL
    let onTextExtracted: (String?) -> Void

    func makeNSView(context: Context) -> PDFView {
        let view = PDFView()
        view.autoScales = true
        view.displayMode = .singlePageContinuous
        view.displayDirection = .vertical
        load(url, into: view, coordinator: context.coordinator)
        return view
    }

    func updateNSView(_ view: PDFView, context: Context) {
        if context.coordinator.lastURL != url {
            load(url, into: view, coordinator: context.coordinator)
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    private func load(_ url: URL, into view: PDFView, coordinator: Coordinator) {
        coordinator.lastURL = url
        Task {
            let box = await Task.detached(priority: .userInitiated) {
                PDFDocument(url: url).map(SendablePDFKitDoc.init)
            }.value
            view.document = box?.document
            let sampleText = box?.document.page(at: 0)?.string
            onTextExtracted(sampleText)
        }
    }

    final class Coordinator {
        var lastURL: URL?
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
            let loaded = await Task.detached(priority: .userInitiated) {
                try? String(contentsOf: url, encoding: .utf8)
            }.value
            guard !Task.isCancelled else { return }
            text = loaded
            onLoaded(loaded)
        }
    }
}

private struct NativeAVFilePreview: NSViewRepresentable {
    let url: URL

    func makeNSView(context: Context) -> AVPlayerView {
        let view = AVPlayerView()
        view.controlsStyle = .inline
        view.player = AVPlayer(url: url)
        context.coordinator.lastURL = url
        return view
    }

    func updateNSView(_ view: AVPlayerView, context: Context) {
        if context.coordinator.lastURL != url {
            context.coordinator.lastURL = url
            view.player?.pause()
            view.player = AVPlayer(url: url)
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator() }
    final class Coordinator { var lastURL: URL? }
}
