import AppKit
import AVKit
import PDFKit
import SwiftUI

/// Native macOS Course Sources, Direct-from-Disk PDFKit/AVKit/RichText Preview, and Pipeline Watcher.
/// Replaces the `SourcesView` WebKit + `pdf.js` path for 5–15× faster PDF previews and instant screen opens.
struct MacSourcesView: View {
    @Bindable var model: MacSourcesModel
    let onOpenWebSources: (String) -> Void

    @State private var rightTab: RightTab = .pipeline

    enum RightTab: String, CaseIterable {
        case pipeline = "Pipeline"
        case chat = "Chat"
    }

    var body: some View {
        VStack(spacing: 0) {
            topBar
            Divider()
            if model.courses.isEmpty {
                ContentUnavailableView(
                    "No courses yet",
                    systemImage: "graduationcap",
                    description: Text("Create a course folder in Library or configure courses in the web view.")
                )
            } else {
                HSplitView {
                    sourceListPane
                        .frame(minWidth: 230, idealWidth: 270, maxWidth: 360)
                    previewPane
                        .frame(minWidth: 360, maxWidth: .infinity, maxHeight: .infinity)
                    rightPane
                        .frame(minWidth: 310, idealWidth: 380, maxWidth: 540)
                }
            }
        }
    }

    private var topBar: some View {
        HStack(spacing: 12) {
            Picker("Course", selection: $model.selectedCourseId) {
                ForEach(model.courses) { c in
                    Text(c.courseCode.map { "\($0) · \(c.name)" } ?? c.name).tag(c.id)
                }
            }
            .frame(maxWidth: 300)

            Picker("State", selection: $model.stateFilter) {
                Text("All").tag("all")
                Text("New").tag("new")
                Text("Changed").tag("changed")
                Text("Processed").tag("processed")
                Text("Failed").tag("failed")
            }
            .labelsHidden()
            .frame(width: 110)

            Spacer()

            Button {
                Task { await model.startJob(kind: "scan") }
            } label: {
                Label("Update Sources", systemImage: "arrow.triangle.2.circlepath")
            }
            .controlSize(.small)

            if let cid = model.selectedCourse?.id {
                Button("Full Web Sources…") {
                    onOpenWebSources(cid)
                }
                .controlSize(.small)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
    }

    // MARK: - Left: Source files list

    private var sourceListPane: some View {
        VStack(spacing: 0) {
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                TextField("Filter files…", text: $model.searchQuery)
                    .textFieldStyle(.plain)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .background(Color(nsColor: .controlBackgroundColor))
            Divider()

            List(model.filteredSources, selection: $model.selectedSourceId) { item in
                HStack(spacing: 8) {
                    Image(systemName: icon(for: item))
                        .foregroundStyle(.secondary)
                        .frame(width: 16)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(item.name)
                            .font(.subheadline)
                            .lineLimit(1)
                        Text(item.path)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                    Spacer()
                    statePill(item.state)
                }
                .padding(.vertical, 2)
                .tag(item.id)
                .contextMenu {
                    if let url = model.localURL(for: item) {
                        Button("Reveal in Finder") {
                            NSWorkspace.shared.activateFileViewerSelecting([url])
                        }
                        Button("Open with Default App") {
                            NSWorkspace.shared.open(url)
                        }
                    }
                }
            }
            .listStyle(.inset)
        }
    }

    // MARK: - Middle: Native direct-from-disk file preview

    @ViewBuilder
    private var previewPane: some View {
        if let src = model.selectedSource {
            if let url = model.localURL(for: src) {
                VStack(spacing: 0) {
                    HStack {
                        Text(src.name).font(.headline).lineLimit(1)
                        Spacer()
                        Text(ByteCountFormatter.string(fromByteCount: src.sizeBytes, countStyle: .file))
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        Button {
                            NSWorkspace.shared.activateFileViewerSelecting([url])
                        } label: {
                            Image(systemName: "folder")
                        }
                        .buttonStyle(.borderless)
                        .help("Reveal in Finder")
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .background(.bar)
                    Divider()

                    switch src.previewKind {
                    case .pdf:
                        NativePDFFilePreview(url: url) { text in
                            model.previewedTextContext = text
                        }
                    case .markdown:
                        NativeTextFilePreview(url: url, isMarkdown: true) { text in
                            model.previewedTextContext = text
                        }
                    case .text:
                        NativeTextFilePreview(url: url, isMarkdown: false) { text in
                            model.previewedTextContext = text
                        }
                    case .image:
                        if let img = NSImage(contentsOf: url) {
                            ScrollView([.horizontal, .vertical]) {
                                Image(nsImage: img)
                                    .resizable()
                                    .scaledToFit()
                                    .padding(20)
                            }
                        } else {
                            ContentUnavailableView("Cannot decode image", systemImage: "photo")
                        }
                    case .video, .audio:
                        NativeAVFilePreview(url: url)
                    case .other:
                        ContentUnavailableView {
                            Label("No inline preview", systemImage: "doc")
                        } description: {
                            Text(src.path)
                        } actions: {
                            Button("Open in Default App") { NSWorkspace.shared.open(url) }
                        }
                    }
                }
            } else {
                ContentUnavailableView {
                    Label("File not on this Mac", systemImage: "doc.questionmark")
                } description: {
                    Text("Expected at ~/padSync/Courses/\(model.selectedCourse?.courseCode ?? "")/\(src.path)")
                }
            }
        } else {
            ContentUnavailableView("Select a source file", systemImage: "doc.text.magnifyingglass", description: Text("PDFs, Markdown, images, and recordings preview natively from disk."))
        }
    }

    // MARK: - Right: Pipeline & Native Chat

    private var rightPane: some View {
        VStack(spacing: 0) {
            Picker("Pane", selection: $rightTab) {
                ForEach(RightTab.allCases, id: \.self) { t in
                    Text(t.rawValue).tag(t)
                }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .padding(10)
            Divider()

            switch rightTab {
            case .pipeline:
                pipelinePane
            case .chat:
                MacChatView(model: model.chat)
            }
        }
    }

    private var pipelinePane: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                if let err = model.statusError {
                    Label(err, systemImage: "exclamationmark.triangle.fill")
                        .font(.caption)
                        .foregroundStyle(.orange)
                }

                VStack(alignment: .leading, spacing: 8) {
                    Text("Pipeline Actions").font(.headline)
                    HStack(spacing: 8) {
                        Button("Propose Concepts") { Task { await model.startJob(kind: "concepts") } }
                        Button("Process Sources") { Task { await model.startJob(kind: "process") } }
                            .buttonStyle(.borderedProminent)
                    }
                    Button("Render Study Pages") { Task { await model.startJob(kind: "pages") } }
                }
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 10))
                .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Color(nsColor: .separatorColor)))

                if let job = model.activeJob {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack {
                            Text("\(job.kind.capitalized) · \(job.status.capitalized)")
                                .font(.subheadline.weight(.semibold))
                            Spacer()
                            if job.status == "queued" || job.status == "running" {
                                Button("Cancel", role: .destructive) {
                                    Task { await model.cancelActiveJob() }
                                }
                                .controlSize(.small)
                            }
                        }

                        if let done = job.progressDone, let total = job.progressTotal, total > 0 {
                            ProgressView(value: Double(done), total: Double(total))
                            Text("\(done) / \(total) \(job.progressStage ?? "items")")
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(.secondary)
                        } else if job.status == "queued" || job.status == "running" {
                            ProgressView().controlSize(.small)
                        }

                        if let err = job.error, !err.isEmpty {
                            Text(err).font(.caption).foregroundStyle(.red)
                        }

                        if !job.output.isEmpty {
                            ScrollView {
                                Text(job.output)
                                    .font(.caption.monospaced())
                                    .textSelection(.enabled)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                            }
                            .frame(maxHeight: 280)
                            .padding(8)
                            .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 6))
                        }
                    }
                    .padding(14)
                    .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 10))
                    .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Color(nsColor: .separatorColor)))
                }
            }
            .padding(14)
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

    private func statePill(_ state: String) -> some View {
        let tint: Color = switch state {
        case "processed": .green
        case "new": .blue
        case "changed": .orange
        case "failed": .red
        default: .secondary
        }
        return Text(state)
            .font(.caption2.weight(.medium))
            .foregroundStyle(tint)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(tint.opacity(0.14), in: Capsule())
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
