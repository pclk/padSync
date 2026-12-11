import AppKit
import AVKit
import PDFKit
import SwiftUI

/// A course's sources (src/app/sources): the course and its files on the left, the file (or the
/// course's set-up steps) in the middle, and its chat and study-page pipeline on the right. Files
/// preview natively from ~/padSync/Courses/<code>/ (PDFKit, AVKit, rich text), with no pdf.js.
struct MacSourcesView: View {
    @Bindable var model: MacSourcesModel
    let onOpenWebSources: (String) -> Void
    var onBack: () -> Void = {}

    @State private var rightTab: RightTab = .pipeline

    enum RightTab: String, CaseIterable {
        case chat = "Chat"
        case pipeline = "Study pages"
    }

    var body: some View {
        Group {
            if model.courses.isEmpty {
                PadEmpty(icon: "graduationcap", title: "No courses yet",
                         message: "A course keeps a class's notebooks with its files from the Mac. Make one with New › Course in the library.",
                         tint: Pad.emerald700, fill: Pad.emerald50)
                    .padCard()
                    .frame(maxWidth: 520)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                HStack(spacing: 0) {
                    leftPane.frame(width: 320)
                    Rectangle().fill(Pad.border).frame(width: 1)
                    previewPane.frame(maxWidth: .infinity, maxHeight: .infinity)
                    Rectangle().fill(Pad.border).frame(width: 1)
                    rightPane.frame(width: 400)
                }
            }
        }
        .background(Pad.chrome)
    }

    // MARK: - Left: the course and its files

    private var leftPane: some View {
        let course = model.selectedCourse
        let code = course?.courseCode ?? ""
        let files = model.sourcesByCourse[course?.id ?? ""] ?? []
        return VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Menu {
                    ForEach(model.courses) { c in
                        Button { model.selectedCourseId = c.id } label: {
                            if c.id == model.selectedCourseId { Label(c.name, systemImage: "checkmark") } else { Text(c.name) }
                        }
                    }
                } label: {
                    VStack(alignment: .leading, spacing: 1) {
                        HStack(spacing: 4) {
                            Text(course?.name ?? "Course").font(Pad.font(16, .semibold)).foregroundStyle(Pad.text).lineLimit(1)
                            Image(systemName: "chevron.down").font(Pad.font(10, .semibold)).foregroundStyle(Pad.textMuted)
                        }
                        Text("\(code) · \(plural(files.count, "file"))").font(Pad.xs).foregroundStyle(Pad.slate500)
                    }
                    .contentShape(Rectangle())
                }
                .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden)
                Spacer()
                if let cid = course?.id {
                    Button { onOpenWebSources(cid) } label: { Image(systemName: "globe") }.buttonStyle(.padIcon).help("Open the full sources page")
                }
            }
            .padding(.horizontal, 16)
            .frame(height: 56)
            .background { WindowDragArea() }
            VStack(alignment: .leading, spacing: 10) {
                Button { Task { await model.startJob(kind: "scan") } } label: {
                    Label("Update sources", systemImage: "arrow.triangle.2.circlepath").frame(maxWidth: .infinity)
                }
                .buttonStyle(.padPrimary)
                .disabled(model.activeJob?.running == true)
                Text("Scans the course folder on the Mac for new, changed and removed files.").font(Pad.xs).foregroundStyle(Pad.slate500)
                if let job = model.activeJob, job.running, job.courseId == course?.id { jobCard(job) }
                Button {
                    let url = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("padSync/Courses/\(code)")
                    try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
                    NSWorkspace.shared.open(url)
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "folder").foregroundStyle(Pad.textFaint)
                        Text("~/padSync/Courses/\(code)/").font(Pad.font(12).monospaced()).foregroundStyle(Pad.textMuted).lineLimit(1).truncationMode(.middle)
                        Spacer()
                        Image(systemName: "arrow.up.forward").font(Pad.font(11)).foregroundStyle(Pad.textFaint)
                    }
                    .padding(.horizontal, 10).frame(height: 34)
                    .background(Pad.slate100, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("Open the course folder in Finder")
                if !files.isEmpty {
                    HStack(spacing: 6) {
                        PadField(placeholder: "Filter files…", text: $model.searchQuery, icon: "magnifyingglass")
                        PadSelect(selection: $model.stateFilter, options: [("all", "All"), ("new", "New"), ("changed", "Changed"), ("processed", "Processed"), ("failed", "Failed")])
                    }
                }
            }
            .padding(.horizontal, 12)
            .padding(.bottom, 12)
            Rectangle().fill(Pad.border).frame(height: 1)
            if files.isEmpty {
                Text("Scanned files appear here.").font(Pad.xs).foregroundStyle(Pad.slate500).frame(maxWidth: .infinity).padding(.top, 32)
                Spacer()
            } else {
                ScrollView {
                    LazyVStack(spacing: 1) {
                        ForEach(model.filteredSources) { item in
                            SourceRow(item: item, icon: icon(for: item), selected: model.selectedSourceId == item.id) { model.selectedSourceId = item.id }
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
        .background(Pad.surface)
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
                } else {
                    Text("Preview").font(Pad.smMedium).foregroundStyle(Pad.text)
                    Spacer()
                }
            }
            ZStack {
                Pad.slate50.opacity(0.6)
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
                    NativeTextFilePreview(url: url, isMarkdown: true) { model.previewedTextContext = $0 }
                case .text:
                    NativeTextFilePreview(url: url, isMarkdown: false) { model.previewedTextContext = $0 }
                case .image:
                    if let img = NSImage(contentsOf: url) {
                        ScrollView([.horizontal, .vertical]) { Image(nsImage: img).resizable().scaledToFit().padding(20) }
                    } else {
                        PadEmpty(icon: "photo", title: "Can't show this image", message: src.path).padCard().frame(maxWidth: 480)
                    }
                case .video, .audio:
                    NativeAVFilePreview(url: url)
                case .other:
                    PadEmpty(icon: "doc", title: "No preview for this file", message: src.path) {
                        Button("Open in its app") { NSWorkspace.shared.open(url) }.buttonStyle(.padSecondary)
                    }
                    .padCard().frame(maxWidth: 480)
                }
            } else {
                PadEmpty(icon: "doc.questionmark", title: "Not on this Mac",
                         message: "Expected at ~/padSync/Courses/\(model.selectedCourse?.courseCode ?? "")/\(src.path)")
                    .padCard().frame(maxWidth: 480)
            }
        } else if (model.sourcesByCourse[model.selectedCourseId] ?? []).isEmpty {
            setUpCard
        } else {
            PadEmpty(icon: "doc.text.magnifyingglass", title: "Pick a file", message: "PDFs, Markdown, images and recordings open here straight from the course folder.")
                .padCard().frame(maxWidth: 480)
        }
    }

    /// "Set up CS2040S": the four steps from files to weekly study notebooks.
    private var setUpCard: some View {
        let code = model.selectedCourse?.courseCode ?? "the course"
        let steps: [(String, String)] = [
            ("Put files in the Mac folder", "Drop the syllabus, slides and readings into ~/padSync/Courses/\(code)/."),
            ("Update sources", "Scan the folder so padSync lists every file."),
            ("Propose concepts", "Build and approve the concept tree from the syllabus in Study pages."),
            ("Process", "Turn new and changed files into weekly Overview and Reference notebooks."),
        ]
        return VStack(alignment: .leading, spacing: 0) {
            PadIconTile(icon: "graduationcap", size: 44)
            Text("Set up \(code)").font(Pad.font(18, .semibold)).foregroundStyle(Pad.text).padding(.top, 16)
            Text("Follow these four steps to turn your course files into weekly study notebooks.").font(Pad.sm).foregroundStyle(Pad.slate500).padding(.top, 4)
            VStack(alignment: .leading, spacing: 14) {
                ForEach(steps.indices, id: \.self) { i in
                    HStack(alignment: .top, spacing: 12) {
                        Text("\(i + 1)").font(Pad.font(12, .medium)).foregroundStyle(i == 0 ? Pad.onAccent : Pad.textMuted)
                            .frame(width: 24, height: 24).background(i == 0 ? Pad.accent : Pad.slate100, in: Circle())
                        VStack(alignment: .leading, spacing: 2) {
                            Text(steps[i].0).font(Pad.smMedium).foregroundStyle(Pad.text)
                            Text(steps[i].1).font(Pad.xs).foregroundStyle(Pad.slate500)
                        }
                    }
                }
            }
            .padding(.top, 20)
        }
        .padding(24)
        .frame(maxWidth: 512, alignment: .leading)
        .padCard()
        .padding(24)
    }

    // MARK: - Right: chat and the study-page pipeline

    private var rightPane: some View {
        VStack(spacing: 0) {
            HStack {
                PadSegmented(selection: $rightTab, items: RightTab.allCases.map { .init(value: $0, label: $0.rawValue, icon: nil, help: $0.rawValue) })
                    .frame(maxWidth: .infinity)
            }
            .padding(.horizontal, 12)
            .frame(height: 56)
            .background { WindowDragArea() }
            .overlay(alignment: .bottom) { Rectangle().fill(Pad.border).frame(height: 1) }
            switch rightTab {
            case .pipeline: pipelinePane
            case .chat: MacChatView(model: model.chat)
            }
        }
        .background(Pad.surface)
    }

    private var pipelinePane: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                if let err = model.statusError {
                    Label(err, systemImage: "exclamationmark.triangle.fill").font(Pad.sm).foregroundStyle(Pad.rose700)
                }
                VStack(alignment: .leading, spacing: 0) {
                    VStack(alignment: .leading, spacing: 10) {
                        Text("STUDY PAGES").font(Pad.font(13, .semibold)).tracking(0.6).foregroundStyle(Pad.textMuted)
                        Button("Propose concepts from the syllabus") { Task { await model.startJob(kind: "concepts") } }.buttonStyle(.pad(.secondary, small: true))
                        HStack(spacing: 8) {
                            Button { Task { await model.startJob(kind: "process") } } label: { Label("Process sources", systemImage: "arrow.triangle.2.circlepath") }
                                .buttonStyle(.pad(.primary, small: true))
                            Button("Render study pages") { Task { await model.startJob(kind: "pages") } }.buttonStyle(.pad(.secondary, small: true))
                        }
                    }
                    .padding(14)
                    Rectangle().fill(Pad.border).frame(height: 1)
                    (Text("Everything is filed under the course's concepts. Put the syllabus (and the schedule, if it's separate) in the course folder, Update sources, then ")
                        + Text("Propose concepts").fontWeight(.semibold) + Text("."))
                        .font(Pad.sm).foregroundStyle(Pad.textBody).padding(14)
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
                    Text("\(job.kind.capitalized) · \(job.status.capitalized)").font(Pad.smMedium).foregroundStyle(job.status == "done" ? Pad.emerald700 : job.status == "error" ? Pad.rose700 : Pad.text)
                }
                Spacer()
                if job.running {
                    Button("Cancel") { Task { await model.cancelActiveJob() } }.buttonStyle(.pad(.ghost, small: true))
                }
            }
            if let done = job.progressDone, let total = job.progressTotal, total > 0 {
                ProgressView(value: Double(done), total: Double(total)).tint(Pad.accent)
                Text("\(done) / \(total) \(job.progressStage ?? "items")").font(Pad.xs.monospacedDigit()).foregroundStyle(Pad.slate500)
            }
            if let err = job.error, !err.isEmpty { Text(err).font(Pad.xs).foregroundStyle(Pad.rose700) }
            if !job.output.isEmpty {
                ScrollView {
                    Text(job.output).font(Pad.font(11).monospaced()).foregroundStyle(Pad.textMuted).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(maxHeight: 220)
                .padding(8)
                .background(Pad.slate50, in: RoundedRectangle(cornerRadius: 8))
            }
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

    var body: some View {
        ScrollView {
            if let text {
                if isMarkdown {
                    MacRichTextView(markdown: text, fontSize: 14)
                        .padding(20)
                } else {
                    Text(text)
                        .font(.system(size: 12.5, design: .monospaced))
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(16)
                }
            } else {
                ProgressView().padding(40)
            }
        }
        .task(id: url) {
            let loaded = await Task.detached(priority: .userInitiated) {
                try? String(contentsOf: url, encoding: .utf8)
            }.value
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
