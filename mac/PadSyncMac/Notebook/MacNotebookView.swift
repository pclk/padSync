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
                    VStack(spacing: 0) {
                        if model.followIPad, let view = store.latestRemoteView, view.notebookId == model.notebookId {
                            HStack(spacing: 8) {
                                Image(systemName: "ipad.landscape").font(Pad.font(12))
                                Text("Following iPad · Page \((model.sections.firstIndex { $0.id == view.sectionId } ?? 0) + 1)")
                                Spacer()
                                Button("Pause") { model.followIPad = false }.buttonStyle(.plain).foregroundStyle(Pad.brand700)
                            }
                            .font(Pad.font(13))
                            .foregroundStyle(Pad.textBody)
                            .padding(.horizontal, 16)
                            .frame(height: 32)
                            .background(Pad.slate50)
                            .overlay(alignment: .bottom) { Rectangle().fill(Pad.border).frame(height: 1) }
                        }
                        MacChatView(
                            model: model.chat,
                            onOpenWebFallback: onOpenWebEditor
                        )
                    }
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
        PadTopBar {
            Button(action: onBackToLibrary) { Image(systemName: "chevron.left") }
                .buttonStyle(.padIcon)
                .help("Back to the library")
            Text(model.title).font(Pad.font(15, .semibold)).foregroundStyle(Pad.text).lineLimit(1)
            if let msg = model.statusMessage {
                PadChip(text: msg)
            }
            Spacer(minLength: 12)

            Button { model.followIPad.toggle() } label: {
                Label(model.iPadRecentlyActive && model.followIPad ? "Following iPad" : "Follow iPad",
                      systemImage: "ipad.landscape")
            }
            .buttonStyle(.pad(.ghost, small: true, pressed: model.followIPad))
            .help(model.followIPad ? "Stop following the iPad" : "Scroll along with the iPad")

            Button { showingContents.toggle() } label: { Label("Contents", systemImage: "list.bullet.indent") }
                .buttonStyle(.pad(.ghost, small: true, pressed: showingContents))
                .popover(isPresented: $showingContents, arrowEdge: .bottom) { contents }

            HStack(spacing: 0) {
                Button { model.zoom = max(0.25, model.zoom - 0.1) } label: { Image(systemName: "minus") }
                    .buttonStyle(.padIcon(size: 26)).help("Zoom out")
                Text("\(Int((model.zoom * 100).rounded()))%")
                    .font(Pad.font(12, .medium).monospacedDigit()).foregroundStyle(Pad.textMuted).frame(width: 42)
                Button { model.zoom = min(4.0, model.zoom + 0.1) } label: { Image(systemName: "plus") }
                    .buttonStyle(.padIcon(size: 26)).help("Zoom in")
            }
            .padding(2)
            .background(Pad.slate100, in: RoundedRectangle(cornerRadius: 9, style: .continuous))

            Rectangle().fill(Pad.border).frame(width: 1, height: 20)

            Button { Task { await model.copySectionPNGToClipboard(sectionId: model.activeSectionId) } } label: { Image(systemName: "doc.on.clipboard") }
                .buttonStyle(.padIcon).help("Copy this page as an image")
            Button { Task { await model.exportVectorPDFWithSavePanel() } } label: { Image(systemName: "arrow.down.doc") }
                .buttonStyle(.padIcon)
                .keyboardShortcut("e", modifiers: .command)
                .help("Export as PDF (⌘E)")
            Button(action: onOpenWebEditor) { Image(systemName: "pencil.tip.crop.circle") }
                .buttonStyle(.padIcon).help("Open in the web editor")
            Button { model.showChatPanel.toggle() } label: { Image(systemName: "sidebar.right") }
                .buttonStyle(.padIcon(size: 32, active: model.showChatPanel)).help("Show or hide the chat")
        }
    }

    private var contents: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("CONTENTS · \(plural(model.sections.count, "PAGE"))").font(Pad.font(12, .semibold)).tracking(0.6).foregroundStyle(Pad.textFaint)
                .padding(.horizontal, 8)
            ScrollView {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(model.sections) { sec in
                        ContentsRow(index: sec.index, title: sec.title, here: model.activeSectionId == sec.id) {
                            jumpTo(sectionId: sec.id, offsetY: 0)
                            showingContents = false
                        }
                    }
                }
            }
            .frame(width: 280, height: min(360, CGFloat(model.sections.count) * 34 + 8))
        }
        .padding(10)
        .background(Pad.surface)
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
                PadEmpty(icon: "doc", title: "No pages yet", message: "Pages written on the iPad appear here as they sync.").padCard().frame(maxWidth: 420)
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

private struct ContentsRow: View {
    let index: Int
    let title: String
    let here: Bool
    let action: () -> Void
    @State private var hovering = false
    var body: some View {
        Button(action: action) {
            HStack(spacing: 8) {
                Text("\(index + 1)").font(Pad.font(12).monospacedDigit()).foregroundStyle(Pad.textFaint).frame(width: 22, alignment: .trailing)
                Text(title).font(Pad.sm).foregroundStyle(here ? Pad.brand800 : Pad.textBody).lineLimit(1)
                Spacer()
            }
            .padding(.horizontal, 8)
            .frame(height: 32)
            .background(here ? Pad.brand50 : hovering ? Pad.slate100 : .clear, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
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
