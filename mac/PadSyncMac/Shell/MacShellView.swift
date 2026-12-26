import PadData
import PadModel
import SwiftUI

/// Root SwiftUI view for the Hybrid Native Mac Shell.
struct MacShellView: View {
    @Bindable var app: MacAppModel
    let onSignIn: () -> Void

    @AppStorage("padsync.sidebar.visible") private var sidebarVisible = true
    /// Lazily mounted persistent detail screens so switching between Library, Notebook, Sources, and
    /// Settings never tears down AppKit representables (`NSScrollView`/`CATiledLayer`/`PDFView`) or
    /// re-initializes SwiftUI hierarchies (<10 ms warm route swaps).
    @State private var mountedSources = false
    @State private var mountedChats = false
    @State private var width: CGFloat = 1200
    @AppStorage("padsync.library.sidebarWidth") private var sidebarWidth = SidebarResizer.standard
    private var sidebarThreshold: CGFloat? {
        switch app.route {
        case .library, .books, .archive, .deleted, .chats, .sources: 965
        case .cards: app.cardChatVisible ? 1360 : 1150
        case .guide: 1120
        case .notebook, .settings, .web: nil
        }
    }
    /// One width on every screen with the sidebar, less only where the page beside it needs the room.
    private var shownSidebarWidth: CGFloat {
        let page = (sidebarThreshold ?? 965) - 250
        let range = SidebarResizer.range
        return min(max(range.lowerBound, sidebarWidth), max(range.lowerBound, min(range.upperBound, width - page)))
    }
    private var fitsSidebar: Bool { sidebarThreshold.map { width >= $0 } ?? false }
    private var compact: Bool { sidebarThreshold != nil && (!sidebarVisible || !fitsSidebar) }
    @State private var showNavigation = false
    @State private var activeNotebook: String?

    private var navigation: some View {
        MacSidebar(
            app: app,
            onSignIn: onSignIn,
            onNewCourse: { app.route = .library; app.libraryDialog = .newCourse(under: "") },
            onNewFolder: { app.route = .library; app.libraryDialog = .folderName(under: "", group: nil) }
        )
        // Like the Library beside it: the first click acts, also when it brings the window forward.
        .allowsWindowActivationEvents(true)
    }

    var body: some View {
        GeometryReader { bounds in
            // Anything too tall for the window runs off the bottom, never above the top.
            shell(bounds.size).frame(width: bounds.size.width, height: bounds.size.height, alignment: .topLeading)
                .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        }
        .padControls()
        .environment(app.settings)
        .ignoresSafeArea(.container, edges: .top)
    }

    private func shell(_ bounds: CGSize) -> some View {
        HStack(spacing: 0) {
            // An open notebook takes the whole window; the sidebar hides on its own (P-23).
            // Settings replaces the sidebar with its own list (P-36).
            // Keep MacSidebar mounted and collapse width to 0 when hidden so warm Library ↔ Notebook swaps avoid tearing down & rebuilding the entire sidebar tree.
            let showSidebar = sidebarVisible && fitsSidebar
            navigation
                .frame(width: showSidebar ? shownSidebarWidth : 0)
                .clipped()
                .opacity(showSidebar ? 1 : 0)
                .allowsHitTesting(showSidebar && (!isLibraryGroup || app.libraryDialog == nil))
                .accessibilityHidden(!showSidebar)
                .disabled(!showSidebar || (isLibraryGroup && app.libraryDialog != nil))
                .overlay(alignment: .trailing) {
                    if showSidebar && (!isLibraryGroup || app.libraryDialog == nil) {
                        SidebarResizer(width: $sidebarWidth, shown: shownSidebarWidth)
                    }
                }
            VStack(spacing: 0) {
                if case .web(_, let title) = app.route {
                    HStack {
                        Button(action: app.goBack) { Label("Back", systemImage: "chevron.left") }.buttonStyle(.pad(.ghost, small: true))
                        Text(title).font(Pad.baseMedium).lineLimit(1)
                        Spacer()
                        Button("Done", action: app.goBack).buttonStyle(.pad(.secondary, small: true))
                    }
                    .padding(.leading, 82).padding(.trailing, 16).frame(height: 44)
                    .background(WindowDragArea()).background(Pad.chrome).zIndex(3)
                } else if compact {
                    HStack {
                        Button {
                            sidebarVisible = true
                            if !fitsSidebar { showNavigation.toggle() }
                        } label: { Image(systemName: "sidebar.left") }
                            .accessibilityLabel("Show sidebar")
                            .help("Show sidebar")
                            .popover(isPresented: $showNavigation) { navigation.frame(width: 252, height: min(660, max(420, bounds.height - 48))) }
                        // The Library and a course's tools have Back in their own bar, beside Forward.
                        if !isLibraryGroup && !isSources {
                            Button(action: app.goBack) { Image(systemName: "chevron.left") }.help("Back (⌘[)").disabled(!app.canGoBack)
                        }
                        Button { app.paletteOpen = true } label: { Label("Go to…", systemImage: "magnifyingglass") }
                        Spacer()
                    }.buttonStyle(.plain).foregroundStyle(Pad.textBody).padding(.leading, 82)
                        .frame(height: 36).background(WindowDragArea()).background(Pad.chrome).zIndex(3)
                }
                detailView
                    .frame(minWidth: 0, maxWidth: .infinity, minHeight: 0, maxHeight: .infinity, alignment: .top)
            }
            .overlay(alignment: .top) {
                // Pages with open space at the top drag from there; screens with a top bar drag from the bar.
                if !compact && app.route == .chats { WindowDragArea().frame(height: 28) }
            }
        }
        .onChange(of: app.cards.deckNotebookId) { app.persistRoute() }
        .background(Pad.chrome)
        .overlay(alignment: .top) {
            if app.paletteOpen {
                ZStack(alignment: .top) {
                    Color.black.opacity(0.001).onTapGesture { app.paletteOpen = false }
                    PaletteView(model: app.palette, width: min(PaletteView.width, bounds.width - 48), height: min(470, max(220, bounds.height - 240)))
                        .padding(.top, min(90, bounds.height * 0.1))
                }
            }
        }
        .overlay(alignment: .bottom) {
            // The Library shows its own, clear of its items.
            if let receipt = app.receipt, !app.palette.done, !isLibraryGroup {
                PaletteReceiptToast(receipt: receipt, app: app).padding(20).transition(.opacity)
            }
        }
        .animation(.easeOut(duration: Pad.motion), value: app.receipt?.id)
        .padDialog("Resume study session", isPresented: Binding(get: { app.notice != nil }, set: { if !$0 { app.notice = nil } }),
                   message: app.notice ?? "", action: "Open Chats", cancel: "OK") { app.route = .chats }
        .padSheet(item: $app.tool) { tool in MacToolSheet(app: app, tool: tool) }
        .padSheet(isPresented: $app.shortcutsOpen) { MacShortcutsSheet(app: app) }
        .overlay {
            if app.showSetup {
                MacFirstRun(app: app, onSignIn: onSignIn, onSetUpAI: { NSApp.sendAction(#selector(AppDelegate.setUpBridge(_:)), to: nil, from: nil) })
            }
        }
        .onAppear {
            trackMounted(app.route)
            if MacFirstRun.shouldShow() { app.showSetup = true }
        }
        .onChange(of: compact) { if !compact { showNavigation = false } }
        .onChange(of: app.route) { _, next in showNavigation = false; trackMounted(next) }
        .onChange(of: app.currentFolderId) { showNavigation = false }
        .onChange(of: app.paletteOpen) { if app.paletteOpen { showNavigation = false } }
        .onChange(of: app.library.snapshot.loaded) { _, loaded in
            if loaded { app.restoreLastRoute(); app.settleCourse() }
        }
        .onChange(of: app.library.snapshot.courses.map(\.id)) { app.settleCourse() }
    }

    private func trackMounted(_ route: MacRoute) {
        switch route {
        case .sources: mountedSources = true
        case .chats: mountedChats = true
        case .notebook(let id, _): activeNotebook = id
        default: break
        }
    }

    @ViewBuilder
    private var detailView: some View {
        ZStack {
            // Library / Books / Deleted (always fast, stays mounted)
            MacLibraryView(app: app, mode: libraryMode)
                .opacity(isLibraryGroup ? 1 : 0)
                .allowsHitTesting(isLibraryGroup)
                .accessibilityHidden(!isLibraryGroup)
                .disabled(!isLibraryGroup)
                .zIndex(isLibraryGroup ? 1 : 0)

            // Cards is mounted only while shown: its single-key shortcuts (Space, 1–4, A, X, E, arrows)
            // must not act on other screens.
            if isCards {
                MacCardsView(
                    model: app.cards,
                    notebooks: app.library.snapshot.notebooks,
                    tab: $app.cardsTab,
                    app: app,
                    active: app.tool == nil && !showNavigation && !app.parked && !app.paletteOpen && !app.shortcutsOpen && !app.showSetup,
                    onLeave: { app.route = .library }
                )
                .opacity(isCards ? 1 : 0)
                .allowsHitTesting(isCards)
                .zIndex(isCards ? 1 : 0)
            }

            // Active Notebook (kept alive across quick switches to Settings/Sources/Library)
            if let nb = activeNotebook {
                let showingNb = isNotebook(nb)
                MacNotebookView(
                    model: app.notebookModel(for: nb),
                    store: app.store,
                    webController: app.webController,
                    onBackToLibrary: { app.goBack() },
                    onOpenWebEditor: { app.openWeb("/notebook?id=\(nb)", title: "Write on this Mac") },
                    onOpenOnIPad: { page, offset in app.openOnIPad(notebook: nb, section: page, offset: offset) },
                    onOpenReview: { job in app.tool = .review(job, nb, "") }
                )
                .id(nb)
                .frame(minWidth: 0, maxWidth: .infinity, minHeight: 0, maxHeight: .infinity)
                .opacity(showingNb ? 1 : 0)
                .allowsHitTesting(showingNb)
                .accessibilityHidden(!showingNb)
                .disabled(!showingNb)
                .zIndex(showingNb ? 1 : 0)
            }

            // Course Sources & Pipeline (lazily mounted on first visit, then kept alive)
            if mountedSources || isSources {
                MacSourcesView(
                    app: app,
                    model: app.sources,
                    active: isSources,
                    web: app.webController,
                    setCourseCode: { try app.library.setCourseCode($0, folder: $1) },
                    createCourse: { try app.library.createCourse(name: $0, code: $1, under: "") },
                    openNotebook: { app.openNotebook($0) }
                )
                .frame(minWidth: 0, maxWidth: .infinity, minHeight: 0, maxHeight: .infinity)
                .opacity(isSources ? 1 : 0)
                .allowsHitTesting(isSources)
                .accessibilityHidden(!isSources)
                .disabled(!isSources)
                .zIndex(isSources ? 1 : 0)
            }

            // Settings is mounted only while shown: its Esc (Done) must not act on other screens.
            if app.route == .settings {
                MacSettingsView(
                    model: app.settings,
                    store: app.store,
                    onSignIn: onSignIn,
                    onOpenTool: { app.tool = .settings($0) },
                    onDone: { app.leaveSettings() }, here: $app.settingsSection, requested: $app.settingsDestination
                )
                .opacity(app.route == .settings ? 1 : 0)
                .allowsHitTesting(app.route == .settings)
                .zIndex(app.route == .settings ? 1 : 0)
            }

            if mountedChats || app.route == .chats {
                let showingChats = app.route == .chats
                MacChatsView(app: app)
                    .opacity(showingChats ? 1 : 0)
                    .allowsHitTesting(showingChats)
                    .accessibilityHidden(!showingChats)
                    .disabled(!showingChats)
                    .zIndex(showingChats ? 1 : 0)
            }

            if case .guide(let chapter) = app.route {
                MacGuide(chapter: chapter, showBack: !compact, back: app.goBack).zIndex(1)
            }

            // Explicit web editor or an unrecognised site path.
            if case .web(let path, _) = app.route {
                ScopedWebView(controller: app.webController, path: path)
                    .zIndex(2)
            }
        }
    }

    private var libraryMode: MacLibraryView.Mode {
        switch app.route {
        case .books: .books
        case .archive: .archive
        case .deleted: .deleted
        default: .library
        }
    }

    private var isLibraryGroup: Bool {
        switch app.route {
        case .library, .books, .archive, .deleted: true
        default: false
        }
    }

    private var isCards: Bool {
        if case .cards = app.route { return true }
        return false
    }

    private func isNotebook(_ id: String) -> Bool {
        if case .notebook(let currentId, _) = app.route { return currentId == id }
        return false
    }

    private var isSources: Bool {
        if case .sources = app.route { return true }
        return false
    }
}

/// The gutter between the sidebar and the page: drag to resize, double-click for the standard width.
struct SidebarResizer: View {
    static let standard = 254.0
    static let range: ClosedRange<CGFloat> = 210...340

    @Binding var width: Double
    /// The width on screen, which a narrow window can hold below the saved one.
    let shown: CGFloat
    @State private var start: CGFloat?
    @State private var hovering = false

    var body: some View {
        Grip(moved: { dx in
            let from = start ?? shown
            start = from
            set(from + dx)
        }, ended: { start = nil }, reset: { width = Self.standard })
            .frame(width: 10)
            .overlay(alignment: .trailing) {
                Capsule().fill(start == nil ? Pad.slate300 : Pad.accent)
                    .frame(width: 3, height: 40).padding(.trailing, 2.5)
                    .opacity(hovering || start != nil ? 1 : 0)
                    .animation(.easeOut(duration: 0.12), value: hovering)
                    .allowsHitTesting(false)
            }
            .onHover { hovering = $0 }
            .help("Drag to resize the sidebar. Double-click to reset.")
            .accessibilityElement()
            .accessibilityLabel("Sidebar width")
            .accessibilityValue("\(Int(shown)) points")
            .accessibilityAdjustableAction { set(shown + ($0 == .increment ? 10 : -10)) }
    }

    private func set(_ value: CGFloat) {
        width = min(Self.range.upperBound, max(Self.range.lowerBound, value))
    }

    /// AppKit's own mouse tracking, as a split view's divider has: the resize cursor, and a drag that
    /// starts with the first click on a window behind another.
    struct Grip: NSViewRepresentable {
        let moved: (CGFloat) -> Void
        let ended: () -> Void
        let reset: () -> Void

        final class GripView: NSView {
            var grip: Grip?
            private var origin: CGFloat = 0
            override var mouseDownCanMoveWindow: Bool { false }
            override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
            override func resetCursorRects() { addCursorRect(bounds, cursor: .columnResize) }
            override func mouseDown(with event: NSEvent) {
                origin = event.locationInWindow.x
                if event.clickCount == 2 { grip?.reset() }
            }
            override func mouseDragged(with event: NSEvent) { grip?.moved(event.locationInWindow.x - origin) }
            override func mouseUp(with event: NSEvent) { grip?.ended() }
        }
        func makeNSView(context: Context) -> GripView { GripView() }
        func updateNSView(_ view: GripView, context: Context) { view.grip = self }
    }
}
