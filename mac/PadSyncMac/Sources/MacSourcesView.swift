import AppKit
import AVKit
import PDFKit
import SwiftUI

/// A course's page (owner's answer P-38): pick the course once, then tabs for its Files, Study
/// pages and Setup. A file's preview opens only when one is selected; the course chat is a pane you
/// show when you want it. Files preview natively from ~/padSync/Courses/<code>/.
struct MacSourcesView: View {
    @Bindable var model: MacSourcesModel
    let onOpenWebSources: (String) -> Void
    var onBack: () -> Void = {}
    /// Makes a course: the empty page's one action (P-17).
    var onNewCourse: () -> Void = {}

    enum Tab: String, CaseIterable {
        case files = "Files"
        case pages = "Study pages"
        case setup = "Setup"
    }

    @State private var tab: Tab?
    @State private var showChat = false

    var body: some View {
        Group {
            if model.courses.isEmpty {
                PadEmpty(icon: "graduationcap", title: "No courses yet", message: "A course is a folder with its files.") {
                    Button("New Course…", action: onNewCourse).buttonStyle(.pad(.primary, small: true))
                }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                let files = model.sourcesByCourse[model.selectedCourseId] ?? []
                let current = tab ?? (files.isEmpty ? .setup : .files)
                VStack(spacing: 0) {
                    header(current)
                    HStack(spacing: 0) {
                        switch current {
                        case .files:
                            fileList(files).frame(width: model.selectedSource == nil ? nil : 320)
                                .frame(maxWidth: model.selectedSource == nil ? .infinity : 320)
                            if model.selectedSource != nil {
                                Rectangle().fill(Pad.cardBorder).frame(width: 1)
                                previewPane.frame(maxWidth: .infinity, maxHeight: .infinity)
                            }
                        case .pages:
                            ScrollView { pipelinePane.frame(maxWidth: 680).padding(24).frame(maxWidth: .infinity) }
                        case .setup:
                            ScrollView { setUpCard.frame(maxWidth: .infinity) }
                        }
                        if showChat {
                            Rectangle().fill(Pad.cardBorder).frame(width: 1)
                            MacChatView(model: model.chat).frame(width: 400)
                        }
                    }
                }
            }
        }
        .background(Pad.chrome)
        .onChange(of: model.selectedCourseId) { _, _ in tab = nil }
    }

    private func header(_ current: Tab) -> some View {
        let course = model.selectedCourse
        return HStack(spacing: 12) {
            Menu {
                ForEach(model.courses) { c in
                    Button { model.selectedCourseId = c.id } label: {
                        if c.id == model.selectedCourseId { Label(c.name, systemImage: "checkmark") } else { Text(c.name) }
                    }
                }
            } label: {
                HStack(spacing: 6) {
                    Text(course?.name ?? "Course").font(Pad.font(Pad.title, .semibold)).foregroundStyle(Pad.text).lineLimit(1)
                    Image(systemName: "chevron.down").font(Pad.font(10, .semibold)).foregroundStyle(Pad.textMuted)
                }
                .contentShape(Rectangle())
            }
            .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden)
            .help("Choose the course")
            if let code = course?.courseCode {
                Label(code, systemImage: "graduationcap").labelStyle(PadLabelStyle(spacing: 4))
                    .font(Pad.font(12, .semibold)).foregroundStyle(Pad.textMuted)
                    .padding(.horizontal, 7).padding(.vertical, 2)
                    .background(Pad.slate100, in: RoundedRectangle(cornerRadius: 6))
            }
            Spacer()
            PadSegmented(selection: Binding(get: { current }, set: { tab = $0 }), items: Tab.allCases.map { .init(value: $0, label: $0.rawValue, icon: nil, help: $0.rawValue) })
            Spacer()
            Button { showChat.toggle() } label: { Label("Chat", systemImage: "bubble.left") }
                .buttonStyle(.pad(.ghost, small: true, pressed: showChat))
                .help("Course chat")
        }
        .padding(.horizontal, 16)
        .frame(height: 56)
        .background { WindowDragArea() }
        .background(Pad.surface)
        .overlay(alignment: .bottom) { Rectangle().fill(Pad.cardBorder).frame(height: 1) }
    }

    // MARK: - Files

    private func fileList(_ files: [MacSourcesModel.SourceItem]) -> some View {
        let code = model.selectedCourse?.courseCode ?? ""
        return VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Button { Task { await model.startJob(kind: "scan") } } label: { Label("Scan folder", systemImage: "arrow.triangle.2.circlepath") }
                    .buttonStyle(.pad(.secondary, small: true))
                    .disabled(model.activeJob?.running == true)
                    .help("Look for new, changed and removed files in ~/padSync/Courses/\(code)/")
                Button {
                    let url = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("padSync/Courses/\(code)")
                    try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
                    NSWorkspace.shared.open(url)
                } label: { Label("Open folder", systemImage: "folder") }
                    .buttonStyle(.pad(.ghost, small: true))
                    .help("~/padSync/Courses/\(code)/")
                Spacer()
                if !files.isEmpty {
                    PadSelect(selection: $model.stateFilter, options: [("all", "All"), ("new", "New"), ("changed", "Changed"), ("processed", "Processed"), ("failed", "Failed")], small: true)
                }
            }
            .padding(.horizontal, 12)
            .padding(.top, 12)
            if !files.isEmpty {
                PadField(placeholder: "Filter files…", text: $model.searchQuery, icon: "magnifyingglass").padding(.horizontal, 12).padding(.top, 8)
            }
            if let job = model.activeJob, job.running, job.courseId == model.selectedCourse?.id { jobCard(job).padding(12) }
            if files.isEmpty {
                PadEmpty(icon: "folder", title: "No files yet", message: "Put files in ~/padSync/Courses/\(code)/, then Scan folder.") { EmptyView() }
                Spacer()
            } else {
                ScrollView {
                    LazyVStack(spacing: 1) {
                        ForEach(model.filteredSources) { item in
                            SourceRow(item: item, icon: icon(for: item), selected: model.selectedSourceId == item.id) {
                                model.selectedSourceId = model.selectedSourceId == item.id ? nil : item.id
                            }
                            .contextMenu {
                                if let url = model.localURL(for: item) {
                                    Button("Reveal in Finder") { NSWorkspace.shared.activateFileViewerSelecting([url]) }
                                    Button("Open with Default App") { NSWorkspace.shared.open(url) }
                                }
                            }
                        }
                    }
                    .padding(8)
                }
            }
        }
        .frame(maxHeight: .infinity, alignment: .top)
    }

    // MARK: - Middle: the file, or how to set the course up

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
                    Button { model.selectedSourceId = nil } label: { Image(systemName: "xmark") }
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

    /// "Set up CS2040S": the four steps from files to weekly study notebooks.
    private var setUpCard: some View {
        let code = model.selectedCourse?.courseCode ?? "the course"
        let steps: [(String, String)] = [
            ("Put files in the Mac folder", "Drop the syllabus, slides and readings into ~/padSync/Courses/\(code)/."),
            ("Scan folder", "So padSync lists every file."),
            ("Propose concepts", "Build and approve the concept tree from the syllabus in Study pages."),
            ("Process files", "Turn new and changed files into each week's Overview and Reference notebooks."),
        ]
        return VStack(alignment: .leading, spacing: 0) {
            Text("Set up \(code)").font(Pad.font(Pad.title, .semibold)).foregroundStyle(Pad.text)
            Text("Four steps from course files to weekly study notebooks.").font(Pad.sm).foregroundStyle(Pad.textMuted).padding(.top, 4)
            VStack(alignment: .leading, spacing: 14) {
                ForEach(steps.indices, id: \.self) { i in
                    HStack(alignment: .top, spacing: 12) {
                        Text("\(i + 1)").font(Pad.numbers(12, .medium)).foregroundStyle(Pad.textMuted)
                            .frame(width: 24, height: 24).background(Pad.slate100, in: Circle())
                        VStack(alignment: .leading, spacing: 2) {
                            Text(steps[i].0).font(Pad.smMedium).foregroundStyle(Pad.text)
                            Text(steps[i].1).font(Pad.xs).foregroundStyle(Pad.slate500)
                        }
                    }
                }
            }
            .padding(.top, 20)
            // The two notebook names, introduced with an example (L-398).
            DisclosureGroup {
                VStack(alignment: .leading, spacing: 6) {
                    (Text("Overview").fontWeight(.semibold) + Text(": read before the lecture. The week's ideas in order, e.g. “Week 3 · Hashing: why tables, how collisions are handled.”"))
                    (Text("Reference").fontWeight(.semibold) + Text(": read after. Every definition and result, each quote checked against your files."))
                }
                .font(Pad.xs).foregroundStyle(Pad.textMuted).padding(.top, 6)
            } label: {
                Text("What are Overview and Reference?").font(Pad.xs).foregroundStyle(Pad.textMuted)
            }
            .padding(.top, 16)
        }
        .padding(24)
        .frame(maxWidth: 512, alignment: .leading)
        .padCard()
        .padding(24)
    }

    // MARK: - Study pages

    private var pipelinePane: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                if let err = model.statusError {
                    PadInlineError(message: err)
                }
                VStack(alignment: .leading, spacing: 0) {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack(spacing: 8) {
                            Button { Task { await model.startJob(kind: "process") } } label: { Label("Process files", systemImage: "arrow.triangle.2.circlepath") }
                                .buttonStyle(.pad(.primary, small: true))
                            Button("Propose concepts") { Task { await model.startJob(kind: "concepts") } }.buttonStyle(.pad(.secondary, small: true))
                                .help("Build the concept tree from the syllabus")
                            Button("Update page layout") { Task { await model.startJob(kind: "pages") } }.buttonStyle(.pad(.secondary, small: true))
                        }
                    }
                    .padding(14)
                    Rectangle().fill(Pad.border).frame(height: 1)
                    Text("Everything is filed under the course's concepts, proposed from the syllabus.")
                        .font(Pad.sm).foregroundStyle(Pad.textMuted).padding(14)
                }
                .padCard()
                .disabled(model.activeJob?.running == true)
                if let job = model.activeJob { jobCard(job) }
            }
            .padding(12)
        }
    }

    private func jobCard(_ job: MacSourcesModel.ActiveJob) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                if job.running { ActivityLabel(text: job.runningLabel + "…", font: Pad.smMedium) } else {
                    // Sentence case with a result verb (L-400); a failure names the action (L-039).
                    Text(job.resultLabel).font(Pad.smMedium).foregroundStyle(job.status == "error" ? Pad.rose700 : Pad.text)
                }
                Spacer()
                if job.running {
                    Button("Cancel") { Task { await model.cancelActiveJob() } }.buttonStyle(.pad(.ghost, small: true))
                }
            }
            if let done = job.progressDone, let total = job.progressTotal, total > 0 {
                ProgressView(value: Double(done), total: Double(total)).tint(Pad.accent)
                Text("\(done) of \(total) \(job.progressStage ?? "items")").font(Pad.numbers(11, .regular)).foregroundStyle(Pad.textMuted)
            }
            if let err = job.error, !err.isEmpty { PadInlineError(message: err.components(separatedBy: "\n").first ?? err, detail: err) }
            // The raw log is diagnostics: folded away (P-06).
            if !job.output.isEmpty { DisclosureGroup("Log") {
                ScrollView {
                    Text(job.output).font(Pad.font(11).monospaced()).foregroundStyle(Pad.textMuted).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(maxHeight: 220)
                .padding(8)
                .background(Pad.slate50, in: RoundedRectangle(cornerRadius: 8))
            }.font(Pad.xs).foregroundStyle(Pad.textMuted) }
        }
        .padding(14)
        .padCard(radius: 12)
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
                    Text(item.path).font(Pad.font(11)).foregroundStyle(Pad.slate500).lineLimit(1).truncationMode(.middle)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                let (fg, bg): (Color, Color) = switch item.state {
                case "processed": (Pad.emerald700, Pad.emerald50)
                case "new": (Pad.brand700, Pad.brand50)
                case "changed": (Pad.amber700, Pad.amber50)
                case "failed": (Pad.rose700, Pad.rose50)
                default: (Pad.slate500, Pad.slate100)
                }
                PadChip(text: item.state.capitalized, capsule: false, color: fg, fill: bg)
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
