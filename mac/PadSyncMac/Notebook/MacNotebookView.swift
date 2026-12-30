import SwiftUI
import WebKit

/// Native macOS Notebook split screen:
/// - Left: 120 Hz `MacNotebookCanvas` (serialized `MacPDFPageCache` + deep-zoom settle + CoreGraphics ink + live iPad follow)
/// - Right (collapsible): SwiftUI chat with an offline reader for rich replies.
///   The panel never creates a second notebook editor.
///
/// The bar stays above both. Nothing sits over the page or in its corners: Contents opens from the
/// bar (or ⇧⌘F), and passing notes show at the foot of the page. Inside a book's opened pages a second
/// bar has their numbers and Close (NotebookBookBar).
struct MacNotebookView: View {
    @Bindable var model: MacNotebookModel
    let store: MacStore
    let webController: WebController
    let onBackToLibrary: () -> Void
    let onOpenWebEditor: () -> Void
    /// Sends a page, at an offset into it, to the iPad.
    let onOpenOnIPad: (String, Double) -> Void
    var onOpenReview: (String) -> Void = { _ in }

    @State private var scrollTarget: MacNotebookCanvas.ScrollTarget?
    @State private var scrollToken = 0
    @AppStorage("padsync.mac.copyButton") private var copyButton = false
    @AppStorage("padsync.mac.followIdleSeconds") private var followIdle = 5
    @State private var scrolling = false
    @State private var outlineFilter = ""
    @State private var showContents = false
    @State private var reading: NotebookColumnView.Reading?
    @State private var width: CGFloat = 1000
    @AppStorage("padsync.notebook.chatWidth") private var chatWidth = 400.0
    @FocusState private var finding: Bool
    @FocusState private var picking: Bool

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
        // Outside the chat panel: a prompt from the iPad opens a hidden one.
        .task { await model.observePrompts() }
        .onChange(of: model.findPages) {
            showContents = true
            finding = true
        }
        .onChange(of: model.request) { _, request in
            switch request?.kind {
            case .visit(let page): visit(page)
            case .fitWidth:
                model.fitsWidth = true
                model.zoom = fitZoom(paneWidth)
            case .follow: resumeFollow()
            case nil: break
            }
        }
        .onChange(of: model.jump, initial: true) { _, target in
            if let target {
                jumpTo(sectionId: target.section, offsetY: target.offset)
                model.jump = nil
            } else if scrollTarget == nil, let remote = model.remoteFollowTarget {
                jumpTo(sectionId: remote.sectionId, offsetY: remote.offsetY, stamp: remote.at)
            }
        }
        .onChange(of: model.sectionsRevision) {
            if let place = previousPlace, !model.sections.contains(where: { $0.id == place.id }) { previousPlace = nil }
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

    private var chatLimit: CGFloat {
        // Leave the larger share of the split to the page.
        max(340, min(520, width * 0.39))
    }

    private var panes: some View {
        HSplitView {
            canvasPane
                .frame(minWidth: min(530, max(320, width - 350)), maxWidth: .infinity, maxHeight: .infinity)
                // The whole page shows beside the chat: fit to the pane until you zoom yourself.
                .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { w in
                    paneWidth = w
                    if model.fitsWidth { model.zoom = fitZoom(w) }
                }
                .overlay(alignment: .top) {
                    if let reading {
                        NotebookBookBar(reading: reading) { y in
                            // Its page under this bar, not behind it.
                            visit(reading.section, offset: y - NotebookBookBar.height / model.zoom + 14, stepping: true)
                        } close: { model.toggle(reading.line.n, on: reading.section) }
                    }
                }
                .overlay(alignment: .bottom) {
                    VStack(spacing: 8) {
                        if let msg = model.statusMessage { Text(msg).multilineTextAlignment(.center).notebookChip() }
                        NotebookPageStatus(model: model)
                        followChip
                        NotebookEditControls(editor: model.editor)
                    }
                    .padding(.horizontal, 16)
                }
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
                    .frame(minWidth: 340, idealWidth: min(chatWidth, chatLimit), maxWidth: chatLimit, maxHeight: .infinity)
                    .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { w in
                        if NSEvent.pressedMouseButtons == 1 && width > 1100 && w >= 340 { chatWidth = w }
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
            .notebookChip()
        }
    }

    // A manual page jump keeps a way back to the exact line, even if pages are reordered.
    @State private var pagePicker = false
    @State private var previousPlace: (id: String, offset: Double)?

    private func visit(_ id: String, offset: Double = 0, stepping: Bool = false) {
        if (!stepping || previousPlace == nil), let column = model.column,
           let here = column.sectionId(at: column.visibleRect.minY + MacNotebookCanvas.jumpInset),
           let top = column.yOffset(for: here, innerOffsetY: 0) {
            previousPlace = (here, Double(column.visibleRect.minY - top + MacNotebookCanvas.jumpInset))
        }
        showContents = false
        pagePicker = false
        outlineFilter = ""
        pauseFollow()
        // An explicit jump should hold its place until Resume, even after scrolling stops.
        model.pausedForScroll = false
        model.requestJump(id, offset: offset)
    }

    private var toolbar: some View {
        PadTopBar {
            Color.clear.frame(width: 60, height: 1) // Window controls
            HStack(spacing: 3) {
                Button(action: onBackToLibrary) { Image(systemName: "chevron.backward") }
                    .buttonStyle(.padIcon).help("Back").accessibilityLabel("Back")
                Button { showContents.toggle() } label: { NotebookGlyph("Pages") }
                .buttonStyle(.padIcon(size: 32, active: showContents))
                .popover(isPresented: $showContents) { outline.frame(width: 320, height: 480) }
                .disabled(model.sections.isEmpty)
                .help("Contents (⇧⌘F)").accessibilityLabel("Contents")
                .accessibilityValue(showContents ? "Shown" : "Hidden")
                VStack(alignment: .leading, spacing: 2) {
                    Text(model.title).font(Pad.font(14, .semibold)).foregroundStyle(Pad.text)
                    if let page = model.activePage {
                        Text(page.title).font(Pad.font(11)).foregroundStyle(Pad.textMuted)
                    }
                }.lineLimit(1).padding(.leading, 6).help(model.title)
            }.frame(maxWidth: .infinity, alignment: .leading)
            if let page = model.activePage {
                pageControls(page.index)
            }
            HStack(spacing: 4) {
                if !model.sections.isEmpty { zoomMenu }
                if copyButton && !model.sections.isEmpty {
                    Button { Task { await model.copySectionPNGToClipboard(sectionId: model.activeSectionId) } } label: {
                        Image(systemName: "doc.on.doc")
                    }.buttonStyle(.padIcon).help("Copy Page as Image")
                }
                insertMenu
                Divider().frame(height: 20).padding(.horizontal, 4)
                NotebookConnectionButton(connection: store.notebookConnection, sync: store.sync)
                Button {
                    if model.followIPad {
                        model.followIPad = false
                    } else { resumeFollow() }
                } label: {
                    HStack(spacing: 6) {
                        NotebookGlyph("Follow")
                        if width >= 980 { Text(model.followIPad ? (iPadHere ? "Following" : "Waiting for iPad") : "Follow iPad") }
                    }
                }
                .buttonStyle(.pad(.ghost, small: true, pressed: model.followIPad))
                .disabled(model.editor.isEditing)
                .accessibilityLabel("Follow iPad")
                .accessibilityValue(model.followIPad ? (iPadHere ? "Following" : "Waiting for iPad") : "Off")
                .help(model.followIPad ? "Stop following the iPad" : "Scroll along with the iPad")
                Button { model.showChatPanel.toggle() } label: {
                    HStack(spacing: 6) {
                        NotebookGlyph("Chat")
                        if width >= 820 { Text("Chat") }
                    }
                }
                .buttonStyle(.pad(.ghost, small: true, pressed: model.showChatPanel))
                .accessibilityLabel("Chat").accessibilityValue(model.showChatPanel ? "Shown" : "Hidden")
                .help("Show or hide the chat (⌘J)")
                moreMenu
            }.fixedSize()
        }
    }

    private func pageControls(_ index: Int) -> some View {
        HStack(spacing: 3) {
            Button {
                if let place = previousPlace { visit(place.id, offset: place.offset) }
            } label: { NotebookGlyph("Return", size: 16) }
            .buttonStyle(.padIcon(size: 28)).help("Return to last position").accessibilityLabel("Return to last position")
            .disabled(previousPlace == nil)
            if width >= 830 {
                stepButton(index - 1, forward: false)
            }
            Button {
                pagePicker = true
            } label: {
                HStack(spacing: 5) {
                    Text("\(index + 1)").foregroundStyle(Pad.text)
                    Text("/").foregroundStyle(Pad.textFaint)
                    Text("\(model.sections.count)").foregroundStyle(Pad.textMuted)
                    Image(systemName: "chevron.down").font(Pad.font(9, .semibold)).foregroundStyle(Pad.textMuted)
                }
                .font(Pad.numbers(12, .medium))
                .padding(.horizontal, 7).frame(height: 28).contentShape(Rectangle())
            }
            .buttonStyle(.plain).help("Find a page by number or title")
            .popover(isPresented: $pagePicker) {
                NotebookOutline(model: model, remoteID: iPadHere ? store.latestRemoteView?.sectionId : nil,
                                query: $outlineFilter, finding: $picking) { visit($0) }
                    .frame(width: 320, height: 430).onAppear { picking = true }
            }
            .accessibilityLabel("Page \(index + 1) of \(model.sections.count). Find a page")
            if width >= 830 {
                stepButton(index + 1, forward: true)
            }
        }
        .padding(2).fixedSize()
        .background(Pad.chrome, in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Pad.cardBorder))
    }

    private func stepButton(_ index: Int, forward: Bool) -> some View {
        let title = forward ? "Next page" : "Previous page"
        return Button {
            if model.sections.indices.contains(index) { visit(model.sections[index].id, stepping: true) }
        } label: {
            Image(systemName: forward ? "chevron.right" : "chevron.left").font(Pad.font(10, .semibold))
        }
        .buttonStyle(.padIcon(size: 28)).disabled(!model.sections.indices.contains(index))
        .help(title).accessibilityLabel(title)
    }

    private var zoomMenu: some View {
        PadMenu {
            Button("Fit Width") { model.fitsWidth = true; model.zoom = fitZoom(paneWidth) }
            Button("Actual Size") { model.fitsWidth = false; model.zoom = 1 }
            Divider()
            Button("Zoom In") { model.fitsWidth = false; model.zoom = min(4, model.zoom + 0.1) }
            Button("Zoom Out") { model.fitsWidth = false; model.zoom = max(0.15, model.zoom - 0.1) }
        } label: {
            HStack(spacing: 4) {
                Text("\(Int((model.zoom * 100).rounded()))%").font(Pad.numbers(12, .medium))
                Image(systemName: "chevron.down").font(Pad.font(9))
            }.foregroundStyle(Pad.textMuted).frame(height: 30).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help("Zoom and fit width").accessibilityLabel("Zoom")
        .accessibilityValue("\(Int((model.zoom * 100).rounded()))%")
    }

    private var insertMenu: some View {
        PadMenu {
            Button("Paste onto Page") { model.editor.paste() }
            Button("Add Text Box…") { model.editor.addText() }
            Button("Insert Image…") { model.editor.choosePicture() }
        } label: {
            Image(systemName: "plus").frame(width: 30, height: 30).contentShape(Rectangle())
        }
        .buttonStyle(PadIconButtonStyle(size: 30))
        .disabled(model.sections.isEmpty || !model.editor.available)
        .help("Add text or an image. Click a page and press ⌘V to paste there.")
        .accessibilityLabel("Insert on page")
    }

    private var moreMenu: some View {
        PadMenu {
            Group {
                Button("Open This Page on the iPad") {
                    if let page = model.activePage { onOpenOnIPad(page.id, model.innerOffset(page.id)) }
                }
                Button("Copy Page as Image") { Task { await model.copySectionPNGToClipboard(sectionId: model.activeSectionId) } }
                Button("Export as PDF…") { Task { await model.exportVectorPDFWithSavePanel() } }
            }.disabled(model.sections.isEmpty)
            Divider()
            Button("Write on This Mac…", action: onOpenWebEditor)
        } label: {
            Image(systemName: "ellipsis").frame(width: 30, height: 30).contentShape(Rectangle())
        }
        .buttonStyle(PadIconButtonStyle(size: 30))
        .help("More").accessibilityLabel("More")
    }

    private var outline: some View {
        NotebookOutline(model: model, remoteID: iPadHere ? store.latestRemoteView?.sectionId : nil,
                        query: $outlineFilter, finding: $finding) { visit($0) }
    }

    @State private var paneWidth: CGFloat = 0

    /// The zoom at which the widest page fills the pane, less the canvas's side padding.
    private func fitZoom(_ width: CGFloat) -> CGFloat {
        let page = max(1376, model.sections.map { CGFloat($0.width) }.max() ?? 1376)
        return Self.fittedScale(pane: width, page: page)
    }

    static func fittedScale(pane: CGFloat, page: CGFloat) -> CGFloat {
        // Page margins are in document points, while the legacy scroller consumes screen points.
        min(1.5, max(0.15, (pane - 18) / (page + 64)))
    }

    private var contextMarker: MacNotebookCanvas.ContextMarker {
        guard model.showChatPanel else { return .none }
        let scope = model.chat.contextScope
        switch scope {
        case .none: return .none
        case .selection:
            if let box = model.contextOptions.restoredBox, let page = model.contextOptions.selectionPage { return .passage(page, box) }
            return .none
        case .screen: return .screen(remote: model.iPadScreen != nil)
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
                VStack(spacing: 14) {
                    Image("NotebookStudy").accessibilityHidden(true)
                    Text("No pages yet").font(Pad.font(17, .semibold))
                    Text("Add a page on your iPad or start writing on this Mac.").font(Pad.sm).foregroundStyle(Pad.textMuted)
                    Button("Write on This Mac…", action: onOpenWebEditor).buttonStyle(.padPrimary)
                }
            } else {
                MacNotebookCanvas(
                    sections: model.sections,
                    sectionsRevision: model.sectionsRevision,
                    pdfDocuments: model.pdfDocuments,
                    artifactDocuments: model.artifactDocuments,
                    documentsRevision: model.documentsRevision,
                    liveStrokesBySection: liveMap,
                    screen: iPadHere ? store.latestRemoteView?.screen ?? [:] : [:],
                    zoom: model.zoom, fitsWidth: model.fitsWidth,
                    scrollTarget: scrollTarget,
                    following: model.followIPad && iPadHere && !model.editor.isEditing,
                    marker: contextMarker,
                    onColumn: { column in
                        model.column = column
                        model.editor.column = column
                        column.editor = model.editor
                        column.resizeSpace = { [weak model] in model?.resizeSpace($0, on: $1, delta: $2) }
                        column.toggleLine = { [weak model] in model?.toggle($0, on: $1) }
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
                    onReading: { next in Task { reading = next } },
                    onUserScroll: { active in
                        scrolling = active
                        if active { scrollTarget = nil; pauseFollow() }
                    }
                )
            }
        }
    }

    private func jumpTo(sectionId: String, offsetY: Double, stamp: Int64? = nil) {
        // A fresh timestamp alone doesn't move the page. Leave the picture ready to adjust.
        if stamp != nil, scrollTarget?.sectionId != sectionId || scrollTarget?.offsetY != offsetY {
            model.editor.followMoved()
        }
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
            HStack(spacing: 6) {
                if !failed { ProgressView() }
                PadMenu(failed ? "Some pages couldn’t load" : "Preparing \(pending.count) pages…") {
                    ForEach(pending, id: \.id) { page in
                        Button("Page \(page.index + 1) · \(model.pageState(page) == .failed ? "Failed" : "Loading")") {
                            model.requestJump(page.id, offset: 0)
                        }
                    }
                }.buttonStyle(.plain).fixedSize()
                if failed { Button("Retry", action: model.retryPages).buttonStyle(.plain).foregroundStyle(Pad.accent) }
            }.notebookChip()
        }
    }
}

private extension View {
    /// A passing note at the foot of the page.
    func notebookChip() -> some View {
        font(Pad.font(12))
            .foregroundStyle(Pad.textBody)
            .padding(.horizontal, 10).padding(.vertical, 6)
            .background(Pad.surface, in: RoundedRectangle(cornerRadius: 14))
            .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(Pad.cardBorder))
            .shadow(color: Pad.shadow, radius: 4, y: 2)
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
