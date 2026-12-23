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
    @AppStorage("padsync.library.sidebarWidth") private var sidebarWidth = 254.0
    @State private var dragStart: Double?
    private var sidebarThreshold: CGFloat? {
        switch app.route {
        case .library, .books, .deleted, .chats, .sources: 965
        case .cards: app.cardChatVisible ? 1360 : 1150
        case .guide: 1120
        case .notebook, .settings, .web: nil
        }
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
    }

    var body: some View {
        GeometryReader { bounds in
            shell.frame(width: bounds.size.width, height: bounds.size.height)
                .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        }
        .environment(app.settings)
        .ignoresSafeArea(.container, edges: .top)
    }

    private var shell: some View {
        HStack(spacing: 0) {
            // An open notebook takes the whole window; the sidebar hides on its own (P-23).
            // Settings replaces the sidebar with its own list (P-36).
            // Keep MacSidebar mounted and collapse width to 0 when hidden so warm Library ↔ Notebook swaps avoid tearing down & rebuilding the entire sidebar tree.
            let showSidebar = sidebarVisible && fitsSidebar
            let available = min(max(210, sidebarWidth), min(340, max(210, width - 715)))
            navigation
                .frame(width: showSidebar ? (isLibraryGroup || isSources ? available : 254) : 0)
                .clipped()
                .opacity(showSidebar ? 1 : 0)
                .allowsHitTesting(showSidebar && (!isLibraryGroup || app.libraryDialog == nil))
                .accessibilityHidden(!showSidebar)
                .disabled(!showSidebar || (isLibraryGroup && app.libraryDialog != nil))
                .overlay(alignment: .trailing) {
                    if isLibraryGroup && showSidebar && app.libraryDialog == nil {
                        Color.clear.frame(width: 7).contentShape(Rectangle())
                            .onHover { inside in if inside { NSCursor.resizeLeftRight.push() } else { NSCursor.pop() } }
                            .gesture(DragGesture(coordinateSpace: .global).onChanged { drag in
                                if dragStart == nil { dragStart = available }
                                sidebarWidth = min(340, max(210, (dragStart ?? available) + drag.translation.width))
                            }.onEnded { _ in dragStart = nil })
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
                            .popover(isPresented: $showNavigation) { navigation.frame(width: 252, height: 638) }
                        Button(action: app.goBack) { Image(systemName: "chevron.left") }.help("Back").disabled(!app.canGoBack)
                        Button { app.paletteOpen = true } label: { Label("Go to…", systemImage: "magnifyingglass") }
                        Spacer()
                    }.buttonStyle(.plain).foregroundStyle(Pad.textBody).padding(.leading, 82)
                        .frame(height: 36).background(WindowDragArea()).background(Pad.chrome).zIndex(3)
                }
                detailView
                    .frame(minWidth: 0, maxWidth: .infinity, minHeight: 0, maxHeight: .infinity)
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
                    MacCommandPalette(app: app).padding(.top, 90)
                }
            }
        }
        .alert("Resume study session", isPresented: Binding(get: { app.notice != nil }, set: { if !$0 { app.notice = nil } })) {
            Button("OK") { app.notice = nil }
            Button("Open Chats") { app.route = .chats }
        } message: { Text(app.notice ?? "") }
        .sheet(item: $app.tool) { tool in MacToolSheet(app: app, tool: tool) }
        .sheet(isPresented: $app.shortcutsOpen) { MacShortcutsSheet(app: app) }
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
                    onDone: { app.leaveSettings() }, here: $app.settingsSection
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
        case .deleted: .deleted
        default: .library
        }
    }

    private var isLibraryGroup: Bool {
        switch app.route {
        case .library, .books, .deleted: true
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
