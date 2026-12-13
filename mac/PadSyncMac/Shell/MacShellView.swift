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
    @State private var mountedSettings = false
    @State private var mountedCards = false
    @State private var activeNotebook: (id: String, sectionId: String?)?

    var body: some View {
        HStack(spacing: 0) {
            // An open notebook takes the whole window; the sidebar hides on its own (P-23).
            // Settings replaces the sidebar with its own list (P-36).
            if sidebarVisible && !isNotebookRoute && app.route != .settings {
                MacSidebar(
                    app: app,
                    onSignIn: onSignIn,
                    onNewCourse: { app.route = .library; app.libraryDialog = .newCourse(under: "") },
                    onNewFolder: { app.route = .library; app.libraryDialog = .folderName(under: "", group: nil) }
                )
                .frame(width: 240)
            }
            VStack(spacing: 0) {
                if case .web = app.route {
                    // A web page has no native bar to drag the window by.
                    WindowDragArea().frame(height: 28).background(Pad.chrome)
                }
                detailView
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            .overlay(alignment: .top) {
                // Pages with open space at the top drag from there; screens with a top bar drag from the bar.
                if isLibraryGroup || app.route == .chats { WindowDragArea().frame(height: 28) }
            }
        }
        .background(Pad.chrome)
        .ignoresSafeArea(.container, edges: .top)
        .overlay(alignment: .top) {
            if app.paletteOpen {
                ZStack(alignment: .top) {
                    Color.black.opacity(0.001).onTapGesture { app.paletteOpen = false }
                    MacCommandPalette(app: app).padding(.top, 90)
                }
            }
        }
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
        .onChange(of: app.route) { _, next in trackMounted(next) }
        .onChange(of: app.library.snapshot.loaded) { _, loaded in if loaded { app.restoreLastRoute() } }
    }

    private func trackMounted(_ route: MacRoute) {
        switch route {
        case .sources: mountedSources = true
        case .settings: mountedSettings = true
        case .cards: mountedCards = true
        case .notebook(let id, let sec): activeNotebook = (id, sec)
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
            .zIndex(isLibraryGroup ? 1 : 0)

            // Cards is mounted only while shown: its single-key shortcuts (Space, 1–4, A, X, E, arrows)
            // must not act on other screens.
            if isCards {
                MacCardsView(
                    model: app.cards,
                    notebooks: app.library.snapshot.notebooks,
                    tab: $app.cardsTab,
                    onOpenWebCards: { app.openWeb(app.route.webPath, title: "Cards Chat") },
                    onLeave: { app.cardsTab = .review; app.route = .library }
                )
                .opacity(isCards ? 1 : 0)
                .allowsHitTesting(isCards)
                .zIndex(isCards ? 1 : 0)
            }

            // Active Notebook (kept alive across quick switches to Settings/Sources/Library)
            if let nb = activeNotebook {
                let showingNb = isNotebook(nb.id)
                MacNotebookView(
                    model: app.notebookModel(for: nb.id),
                    store: app.store,
                    webController: app.webController,
                    initialSectionId: nb.sectionId,
                    onBackToLibrary: { app.goBack() },
                    onOpenWebEditor: { app.openWeb("/notebook?id=\(nb.id)", title: "Write on this Mac") },
                    onOpenReview: { job in app.openWeb("/review?job=\(job)&notebook=\(nb.id)", title: "Review AI results") }
                )
                .id(nb.id)
                .opacity(showingNb ? 1 : 0)
                .allowsHitTesting(showingNb)
                .zIndex(showingNb ? 1 : 0)
            }

            // Course Sources & Pipeline (lazily mounted on first visit, then kept alive)
            if mountedSources || isSources {
                MacSourcesView(
                    model: app.sources,
                    active: isSources,
                    web: app.webController,
                    openPipeline: { app.openWeb("/sources?course=\($0)&panel=workspace", title: "Pipeline") },
                    openAdvanced: { app.openWeb("/sources?course=\($0)&panel=materials", title: "Course details") },
                    createCourse: { try app.library.createCourse(name: $0, code: $1, under: "") },
                    openNotebook: { app.openNotebook($0) }
                )
                .opacity(isSources ? 1 : 0)
                .allowsHitTesting(isSources)
                .zIndex(isSources ? 1 : 0)
            }

            // Settings is mounted only while shown: its Esc (Done) must not act on other screens.
            if app.route == .settings {
                MacSettingsView(
                    model: app.settings,
                    store: app.store,
                    onSignIn: onSignIn,
                    onOpenWebSettings: { app.openWeb("/settings" + $0, title: "Full settings") },
                    onDone: { app.leaveSettings() }
                )
                .opacity(app.route == .settings ? 1 : 0)
                .allowsHitTesting(app.route == .settings)
                .zIndex(app.route == .settings ? 1 : 0)
            }

            if app.route == .chats {
                MacChatsView(app: app).zIndex(1)
            }

            // Scoped WebView (only when explicitly on /doc or web fallback route)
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

    private var isLibrary: Bool { app.route == .library }
    private var isNotebookRoute: Bool {
        if case .notebook = app.route { return true }
        return false
    }
    private var isCardsReview: Bool {
        if case .cards(let t) = app.route { return t == .review || t == .browse }
        return false
    }
    private var isCardsApprove: Bool {
        if case .cards(.approve) = app.route { return true }
        return false
    }
    private var isSources: Bool {
        if case .sources = app.route { return true }
        return false
    }
    private func isWebPrefix(_ prefix: String) -> Bool {
        if case .web(let path, _) = app.route { return path.hasPrefix(prefix) }
        return false
    }

    private var dueCardsCount: Int {
        app.cards.queueResult.queue.count
    }
}
