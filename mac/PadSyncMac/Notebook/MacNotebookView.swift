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
    let onBackToLibrary: () -> Void
    let onOpenWebEditor: () -> Void
    var onOpenReview: (String) -> Void = { _ in }

    @State private var scrollTarget: MacNotebookCanvas.ScrollTarget?
    @State private var scrollToken = 0
    /// Contents as an outline beside the page (P-48), remembered.
    @AppStorage("padsync.notebook.outline") private var showOutline = false
    @AppStorage("padsync.mac.copyButton") private var copyButton = false
    @AppStorage("padsync.mac.followIdleSeconds") private var followIdle = 5
    @State private var scrolling = false
    @State private var outlineFilter = ""
    @State private var floatingContents = false
    @State private var width: CGFloat = 1000
    @AppStorage("padsync.notebook.chatWidth") private var chatWidth = 460.0
    @FocusState private var finding: Bool
    private var compact: Bool { width < (model.showChatPanel ? 1200 : 820) }

    private var iPadHere: Bool {
        guard let v = store.latestRemoteView else { return false }
        return v.notebookId == model.notebookId
    }

    private func pageRange(_ pages: [MacNotebookModel.SectionBundle]) -> String {
        guard let first = pages.first, let last = pages.last else { return "No pages" }
        if last.index - first.index + 1 != pages.count { return "\(pages.count) selected pages" }
        return first.index == last.index ? "Page \(first.index + 1)" : "Pages \(first.index + 1)–\(last.index + 1)"
    }

    private var ipadPages: String? {
        guard iPadHere, let view = store.latestRemoteView else { return nil }
        let pages = model.screenPages(view)
        return pages.isEmpty ? nil : pageRange(pages)
    }

    var body: some View {
        VStack(spacing: 0) {
            toolbar
            NotebookPageStatus(model: model)
            if model.lecture != nil || model.contextOptions.restoredBox != nil {
                MacSessionBar(model: model)
            }
            // Measure the space offered by the window, independent of the split's
            // previous minimum size when switching from three panes to two.
            GeometryReader { bounds in
                panes.frame(width: bounds.size.width, height: bounds.size.height)
            }
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        }
        .task { await store.observeSavedView() }
        .onChange(of: model.findPages) {
            if compact { floatingContents = true } else { showOutline = true }
            finding = true
        }
        .onChange(of: model.jump, initial: true) { _, target in
            if let target {
                jumpTo(sectionId: target.section, offsetY: target.offset)
                model.jump = nil
            } else if scrollTarget == nil, let remote = model.remoteFollowTarget {
                jumpTo(sectionId: remote.sectionId, offsetY: remote.offsetY, stamp: remote.at)
            }
        }
        .onChange(of: model.editor.isEditing) { _, active in
            if active {
                scrollTarget = nil
                pauseFollow()
            }
        }
        .task(id: resumeDelay) {
            guard let delay = resumeDelay else { return }
            do { try await Task.sleep(for: .seconds(delay)) } catch { return }
            resumeFollow()
        }
        .onChange(of: store.latestRemoteView) { _, next in
            guard let next, next == model.remoteFollowTarget else { return }
            jumpTo(sectionId: next.sectionId, offsetY: next.offsetY, stamp: next.at)
        }
    }

    private var panes: some View {
        HSplitView {
            if showOutline && !compact {
                outline.frame(minWidth: 180, idealWidth: 220, maxWidth: 320, maxHeight: .infinity)
            }
            canvasPane
                .frame(minWidth: min(530, max(320, width - 350)), maxWidth: .infinity, maxHeight: .infinity)
                // The whole page shows beside the chat: fit to the pane until you zoom yourself.
                .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { w in
                    paneWidth = w
                    if model.fitsWidth { model.zoom = fitZoom(w) }
                }
                .overlay(alignment: .top) { followChip }
                .overlay(alignment: .bottom) { NotebookEditControls(editor: model.editor) }
            if model.showChatPanel {
                MacChatView(model: model.chat, notebook: model, onReview: onOpenReview,
                            ipadPages: ipadPages, contextPages: pageRange(model.contextSections(model.chat.contextScope)))
                    .task { await model.observeDialogue() }
                    .task(id: model.chat.selectedThreadId) {
                        while !Task.isCancelled {
                            model.publishFocus()
                            try? await Task.sleep(for: .seconds(300))
                        }
                    }
                    .task(id: model.chat.dialogue.phase) {
                        model.publishStatus()
                        while !Task.isCancelled && model.chat.dialogue.active {
                            do { try await Task.sleep(for: .seconds(60)) } catch { return }
                            model.publishStatus()
                        }
                    }
                    .onChange(of: model.chat.dialogue.caption) { model.publishStatus() }
                    .onChange(of: model.chat.dialogue.lastError) { _, error in
                        if error != nil { model.setDialogue(false) }
                    }
                    .onDisappear {
                        model.publishFocus(closed: true)
                        model.publishStatus(closed: true)
                    }
                    .frame(minWidth: 340, idealWidth: min(chatWidth, max(340, width - 530)), maxWidth: .infinity, maxHeight: .infinity)
                    .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { w in
                        if width > 1100 && w >= 340 && w < width - 530 { chatWidth = w }
                    }
            }
        }
    }

    private var resumeDelay: Int? {
        model.pausedForScroll && !model.editor.isEditing && !scrolling && followIdle > 0 ? followIdle : nil
    }

    private func resumeFollow() {
        model.ignoreFramesThrough = 0
        model.pausedForScroll = false
        model.followIPad = true
        if let v = store.latestRemoteView, v.notebookId == model.notebookId {
            jumpTo(sectionId: v.sectionId, offsetY: v.offsetY, stamp: v.at)
        }
    }

    private func pauseFollow() {
        if iPadHere && model.followIPad {
            model.pausedForScroll = true
            model.followIPad = false
        }
    }

    /// Following is automatic while the iPad is on this notebook; scrolling the Mac pauses it, and
    /// this small chip says so with Resume (P-22). Nothing shows while it simply follows.
    @ViewBuilder
    private var followChip: some View {
        if iPadHere && !model.followIPad && !model.editor.isEditing {
            HStack(spacing: 6) {
                Image(systemName: "pause.circle").font(Pad.font(11))
                Text("Following paused")
                Button("Resume", action: resumeFollow)
                .buttonStyle(.plain)
                .font(Pad.font(12, .semibold))
                .foregroundStyle(Pad.accent)
            }
            .font(Pad.font(12))
            .foregroundStyle(Pad.textBody)
            .padding(.horizontal, 10)
            .frame(height: 28)
            .background(Pad.surface, in: Capsule())
            .overlay(Capsule().strokeBorder(Pad.cardBorder))
            .shadow(color: Pad.shadow, radius: 4, y: 2)
            .padding(.top, 10)
        }
    }

    /// Three essentials and a ⋯ menu (P-21): Follow, Contents and the chat; zoom is ⌘+/⌘− with a
    /// small readout; copy, export and the editor are in ⋯. The current page is always shown (P-48).
    private var toolbar: some View {
        let pageIndex = model.sections.firstIndex { $0.id == model.activeSectionId }
        return PadTopBar {
            // The sidebar hides in a notebook (P-23): leave room for the window's buttons.
            Color.clear.frame(width: 64, height: 1)
            Button(action: onBackToLibrary) { Image(systemName: "chevron.left") }
                .buttonStyle(.padIcon)
                .help("Back").accessibilityLabel("Back")
            Button { if compact { floatingContents.toggle() } else { showOutline.toggle() } } label: { Image(systemName: "sidebar.left") }
                .buttonStyle(.padIcon(size: 32, active: compact ? floatingContents : showOutline))
                .popover(isPresented: $floatingContents) { outline.frame(width: 320, height: 430) }
                .help("Show or hide contents").accessibilityLabel("Contents")
            Text(model.title).font(Pad.font(Pad.title, .semibold)).foregroundStyle(Pad.text).lineLimit(1)
            if let pageIndex, model.sections.count > 1 {
                Text("Page \(pageIndex + 1) of \(model.sections.count)").font(Pad.numbers(12, .regular)).foregroundStyle(Pad.textFaint).lineLimit(1)
            }
            if let msg = model.statusMessage {
                PadChip(text: msg)
            }
            Spacer(minLength: 12)
            if abs(model.zoom - 1) > 0.01 {
                Button("\(Int((model.zoom * 100).rounded()))%") { model.fitsWidth = false; model.zoom = 1 }
                    .buttonStyle(.plain).font(Pad.numbers(12, .regular)).foregroundStyle(Pad.textFaint)
                    .help("Actual size (⌘0)")
            }
            if copyButton {
                Button { Task { await model.copySectionPNGToClipboard(sectionId: model.activeSectionId) } } label: {
                    Image(systemName: "doc.on.doc")
                }.buttonStyle(.pad(.ghost, small: true)).help("Copy Page as Image")
            }
            Menu {
                Button("Paste onto Page") { model.editor.paste() }
                Button("Add Text Box…") { model.editor.addText() }
                Button("Insert Image…") { model.editor.choosePicture() }
            } label: {
                Image(systemName: "plus.circle").frame(width: 30, height: 30).contentShape(Rectangle())
            }
            .menuStyle(.button).buttonStyle(PadIconButtonStyle(size: 30)).menuIndicator(.hidden).fixedSize()
            .disabled(model.sections.isEmpty || !model.editor.available)
            .help("Add text or an image. Click a page and press ⌘V to paste there.")
            .accessibilityLabel("Insert on page")
            NotebookConnectionButton(connection: store.notebookConnection, sync: store.sync)
            Button {
                if model.followIPad { model.followIPad = false } else { resumeFollow() }
            } label: {
                if width < 820 {
                    Label("Follow iPad", systemImage: "ipad.landscape").labelStyle(.iconOnly)
                } else {
                    Label("Follow iPad", systemImage: "ipad.landscape").fixedSize()
                }
            }
                .buttonStyle(.pad(.ghost, small: true, pressed: model.followIPad && iPadHere))
                .disabled(model.editor.isEditing)
                .help(model.followIPad ? "Stop following the iPad" : "Scroll along with the iPad")
            Button { model.showChatPanel.toggle() } label: { Label("Chat", systemImage: "bubble.left") }
                .buttonStyle(.pad(.ghost, small: true, pressed: model.showChatPanel)).help("Show or hide the chat")
            Menu {
                Button("Copy Page as Image") { Task { await model.copySectionPNGToClipboard(sectionId: model.activeSectionId) } }
                Button("Export as PDF…") { Task { await model.exportVectorPDFWithSavePanel() } }
                Divider()
                Button("Zoom In") { model.fitsWidth = false; model.zoom = min(4.0, model.zoom + 0.1) }
                Button("Zoom Out") { model.fitsWidth = false; model.zoom = max(0.25, model.zoom - 0.1) }
                Button("Actual Size") { model.fitsWidth = false; model.zoom = 1 }
                Button("Fit Width") { model.fitsWidth = true; model.zoom = fitZoom(paneWidth) }
                Divider()
                Button("Write on This Mac…", action: onOpenWebEditor)
            } label: {
                Image(systemName: "ellipsis").font(Pad.font(14, .semibold)).foregroundStyle(Pad.textMuted).frame(width: 30, height: 30).contentShape(Rectangle())
            }
            .menuStyle(.button).buttonStyle(PadIconButtonStyle(size: 30)).menuIndicator(.hidden).fixedSize()
            .help("More")
        }
    }

    /// The outline beside the page (P-48): a check on the page you're on (L-225), "Page n" for
    /// untitled pages (L-224), and a filter once there are many (L-223).
    private var outline: some View {
        let q = outlineFilter.trimmingCharacters(in: .whitespaces).localizedLowercase
        let rows = model.sections.filter { q.isEmpty || $0.title.localizedLowercase.contains(q) || "\($0.index + 1)" == q }
        return VStack(alignment: .leading, spacing: 6) {
            Text("Contents").font(Pad.baseMedium).foregroundStyle(Pad.text)
                .padding(.horizontal, 16).padding(.top, 16).padding(.bottom, 6)
            PadField(placeholder: "Filter pages", text: $outlineFilter, icon: "magnifyingglass").padding(.horizontal, 8).padding(.top, 8).focused($finding)
            ScrollView {
                VStack(alignment: .leading, spacing: 1) {
                    ForEach(rows) { sec in
                        ContentsRow(index: sec.index, title: sec.title, here: model.activeSectionId == sec.id) {
                            floatingContents = false
                            model.requestJump(sec.id, offset: 0)
                            pauseFollow()
                        }
                    }
                }
                .padding(6)
            }
        }
        .background(Pad.rail)
    }

    @State private var paneWidth: CGFloat = 0

    /// The zoom at which the widest page fills the pane, less the canvas's side padding.
    private func fitZoom(_ width: CGFloat) -> CGFloat {
        let page = max(1376, model.sections.map { CGFloat($0.width) }.max() ?? 1376)
        return min(1.5, max(0.25, (width - 64) / page))
    }

    private var contextMarker: MacNotebookCanvas.ContextMarker {
        guard model.showChatPanel else { return .none }
        let scope = model.chat.contextScope
        switch scope {
        case .none: return .none
        case .selection:
            if let box = model.contextOptions.restoredBox, let page = model.contextOptions.selectionPage { return .passage(page, box) }
            return .none
        case .screen: return .screen(remote: model.remoteFollowTarget != nil)
        case .wholeNotebook where !model.contextOptions.recent: return .all
        case .activePage where !model.contextOptions.recent:
            return .pages(Set([model.contextFocus].compactMap { $0 }))
        case .picked where !model.contextOptions.recent: return .pages(model.contextOptions.picked)
        default: return .pages(Set(model.contextPages(scope, view: .init()).map(\.id)))
        }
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
                PadEmpty(icon: "doc", title: "No pages yet", message: "Pages written on the iPad appear here as they sync.") { EmptyView() }.frame(maxWidth: 420)
            } else {
                MacNotebookCanvas(
                    sections: model.sections,
                    sectionsRevision: model.sectionsRevision,
                    pdfDocuments: model.pdfDocuments,
                    artifactDocuments: model.artifactDocuments,
                    documentsRevision: model.documentsRevision,
                    liveStrokesBySection: liveMap,
                    screen: iPadHere ? store.latestRemoteView?.screen ?? [:] : [:],
                    zoom: model.zoom,
                    scrollTarget: scrollTarget,
                    following: model.followIPad && iPadHere && !model.editor.isEditing,
                    marker: contextMarker,
                    onColumn: { column in
                        model.column = column
                        model.editor.column = column
                        column.editor = model.editor
                    },
                    onVisibleSectionChanged: { secId in
                        if model.remoteFollowTarget == nil && scrollTarget == nil { model.activeSectionId = secId }
                    },
                    onZoomChanged: { nextZoom in
                        if abs(model.zoom - nextZoom) > 0.005 {
                            model.fitsWidth = false
                            model.zoom = nextZoom
                        }
                    },
                    onUserScroll: { active in
                        scrolling = active
                        if active { scrollTarget = nil; pauseFollow() }
                    }
                )
            }
        }
    }

    private func jumpTo(sectionId: String, offsetY: Double, stamp: Int64? = nil) {
        scrollToken += 1
        scrollTarget = MacNotebookCanvas.ScrollTarget(sectionId: sectionId, offsetY: offsetY, token: scrollToken, stamp: stamp,
                                                     direct: stamp != nil && store.latestRemoteView?.direct == true)
        model.activeSectionId = sectionId
    }
}

// Keep the page scan independent of live stroke and follow updates.
private struct NotebookPageStatus: View {
    let model: MacNotebookModel
    @ViewBuilder var body: some View {
        let pending = model.pendingPages
        if !pending.isEmpty {
            let failed = pending.contains { model.pageState($0) == .failed }
            HStack {
                if !failed { ProgressView().controlSize(.small) }
                Menu(failed ? "Some pages couldn’t load" : "Preparing \(pending.count) pages…") {
                    ForEach(pending, id: \.id) { page in
                        Button("Page \(page.index + 1) · \(model.pageState(page) == .failed ? "Failed" : "Loading")") {
                            model.requestJump(page.id, offset: 0)
                        }
                    }
                }.fixedSize()
                if failed { Button("Retry", action: model.retryPages) }
                Spacer()
            }.padding(.horizontal).padding(.bottom, 6)
        }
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
            HStack(spacing: 6) {
                Image(systemName: "checkmark").font(Pad.font(10, .semibold)).foregroundStyle(Pad.text).opacity(here ? 1 : 0).frame(width: 12)
                Text(title).font(Pad.sm).foregroundStyle(here ? Pad.text : Pad.textBody).fontWeight(here ? .medium : .regular).lineLimit(1)
                Spacer()
                Text("\(index + 1)").font(Pad.numbers(11, .regular)).foregroundStyle(Pad.textFaint)
            }
            .padding(.horizontal, 8)
            .frame(height: 28)
            .background(here ? Pad.slate100 : hovering ? Pad.slate50 : .clear, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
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
        context.coordinator.lastPath = path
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
