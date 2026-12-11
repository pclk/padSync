import SwiftUI
import WebKit

/// Native macOS Notebook split screen:
/// - Left: 120 Hz `MacNotebookCanvas` (serialized `MacPDFPageCache` + deep-zoom settle + CoreGraphics ink + live iPad follow)
/// - Right (collapsible): 100% Native `MacChatView` (SwiftUI + `MacRichTextView` + `SwiftMath` + `MacDialogueEngine`)
///   so opening a notebook requires zero WebKit boot and zero duplicate `NotebookEditor`.
struct MacNotebookView: View {
    @Bindable var model: MacNotebookModel
    let store: MacStore
    let webController: WebController
    let initialSectionId: String?
    let onBackToLibrary: () -> Void
    let onOpenWebEditor: () -> Void

    @State private var scrollTarget: MacNotebookCanvas.ScrollTarget?
    @State private var scrollToken = 0
    @State private var showingContents = false

    var body: some View {
        VStack(spacing: 0) {
            toolbar
            Divider()
            HSplitView {
                canvasPane
                    .frame(minWidth: 376, maxWidth: .infinity, maxHeight: .infinity)
                if model.showChatPanel {
                    MacChatView(
                        model: model.chat,
                        onOpenWebFallback: onOpenWebEditor
                    )
                    .frame(minWidth: 340, idealWidth: model.iPadRecentlyActive ? 460 : 540, maxWidth: .infinity, maxHeight: .infinity)
                }
            }
        }
        .onAppear {
            if let initialSectionId {
                jumpTo(sectionId: initialSectionId, offsetY: 0)
            }
        }
        .onChange(of: store.latestRemoteView) { _, next in
            guard model.followIPad, let next, next.notebookId == model.notebookId else { return }
            jumpTo(sectionId: next.sectionId, offsetY: next.offsetY)
        }
    }

    private var toolbar: some View {
        HStack(spacing: 10) {
            Button {
                onBackToLibrary()
            } label: {
                Label("Library", systemImage: "chevron.left")
            }

            Text(model.title)
                .font(.headline)
                .lineLimit(1)

            if let msg = model.statusMessage {
                Text(msg)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 2)
                    .background(Color.secondary.opacity(0.12), in: Capsule())
            }

            Spacer()

            // Follow iPad toggle
            Toggle(isOn: $model.followIPad) {
                Label(model.iPadRecentlyActive ? "Following iPad" : "Follow", systemImage: model.iPadRecentlyActive ? "ipad.landscape.badge.play" : "ipad.landscape")
            }
            .toggleStyle(.button)
            .controlSize(.small)
            .tint(model.iPadRecentlyActive ? .green : .accentColor)

            // Contents popover
            Button {
                showingContents.toggle()
            } label: {
                Label("Contents", systemImage: "list.bullet.indent")
            }
            .controlSize(.small)
            .popover(isPresented: $showingContents) {
                VStack(alignment: .leading, spacing: 6) {
                    Text("Pages (\(model.sections.count))").font(.headline).padding(.bottom, 4)
                    ScrollView {
                        VStack(alignment: .leading, spacing: 2) {
                            ForEach(model.sections) { sec in
                                Button {
                                    jumpTo(sectionId: sec.id, offsetY: 0)
                                    showingContents = false
                                } label: {
                                    HStack {
                                        Text("\(sec.index + 1).").font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                                        Text(sec.title).lineLimit(1)
                                        Spacer()
                                    }
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 5)
                                    .background(model.activeSectionId == sec.id ? Color.accentColor.opacity(0.14) : .clear, in: RoundedRectangle(cornerRadius: 6))
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                    .frame(width: 260, height: 320)
                }
                .padding(12)
            }

            // Zoom controls
            HStack(spacing: 4) {
                Button { model.zoom = max(0.25, model.zoom - 0.1) } label: { Image(systemName: "minus.magnifyingglass") }
                Text("\(Int((model.zoom * 100).rounded()))%")
                    .font(.caption.monospacedDigit())
                    .frame(width: 40)
                Button { model.zoom = min(4.0, model.zoom + 0.1) } label: { Image(systemName: "plus.magnifyingglass") }
            }
            .controlSize(.small)

            Button {
                Task { await model.copySectionPNGToClipboard(sectionId: model.activeSectionId) }
            } label: {
                Image(systemName: "doc.on.clipboard")
            }
            .controlSize(.small)
            .help("Copy current page as PNG (native CoreGraphics)")

            Button {
                Task { await model.exportVectorPDFWithSavePanel() }
            } label: {
                Label("Export PDF", systemImage: "arrow.down.doc")
            }
            .controlSize(.small)
            .keyboardShortcut("e", modifiers: .command)
            .help("Export true vector PDF via Quartz (⌘E)")

            Button {
                onOpenWebEditor()
            } label: {
                Image(systemName: "pencil.tip.crop.circle")
            }
            .controlSize(.small)
            .help("Open in full Web Editor")

            Button {
                model.showChatPanel.toggle()
            } label: {
                Image(systemName: "sidebar.right")
            }
            .controlSize(.small)
            .help("Toggle AI Chat & Side Panel")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
    }

    private var canvasPane: some View {
        let liveMap = Dictionary(grouping: store.liveStrokes.values.filter { $0.notebookId == model.notebookId }, by: \.sectionId)
            .mapValues { frames in
                frames.map {
                    QuartzRenderer.StrokeSpec(tool: $0.tool, color: $0.color, size: $0.size, opacity: 1.0, pts: $0.pts, stride: $0.pts.count % 6 == 0 ? 6 : 4)
                }
            }
        return ZStack {
            if model.loaded && model.sections.isEmpty {
                ContentUnavailableView("Empty notebook", systemImage: "doc", description: Text("No pages in this notebook yet."))
            } else {
                MacNotebookCanvas(
                    sections: model.sections,
                    sectionsRevision: model.sectionsRevision,
                    pdfDocuments: model.pdfDocuments,
                    artifactDocuments: model.artifactDocuments,
                    documentsRevision: model.documentsRevision,
                    liveStrokesBySection: liveMap,
                    zoom: model.zoom,
                    scrollTarget: scrollTarget,
                    onVisibleSectionChanged: { secId in
                        model.activeSectionId = secId
                    },
                    onZoomChanged: { nextZoom in
                        if abs(model.zoom - nextZoom) > 0.005 {
                            model.zoom = nextZoom
                        }
                    }
                )
            }
        }
    }

    private func jumpTo(sectionId: String, offsetY: Double) {
        scrollToken += 1
        scrollTarget = MacNotebookCanvas.ScrollTarget(sectionId: sectionId, offsetY: offsetY, token: scrollToken)
        model.activeSectionId = sectionId
    }
}

/// Hosts the shared `WebController.web` cleanly inside SwiftUI for scoped web routes (Chat, Sources, Settings, Doc).
struct ScopedWebView: NSViewRepresentable {
    let controller: WebController
    let path: String

    func makeNSView(context: Context) -> NSView {
        let container = NSView()
        attach(to: container)
        controller.ensureStartedAndShow(path)
        return container
    }

    func updateNSView(_ container: NSView, context: Context) {
        attach(to: container)
        if context.coordinator.lastPath != path {
            context.coordinator.lastPath = path
            controller.ensureStartedAndShow(path)
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    private func attach(to container: NSView) {
        let web = controller.web
        if web.superview !== container {
            web.removeFromSuperview()
            web.frame = container.bounds
            web.autoresizingMask = [.width, .height]
            container.addSubview(web)
        }
    }

    final class Coordinator {
        var lastPath: String?
    }
}
