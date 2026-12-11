import PadData
import PadModel
import SwiftUI

/// Root SwiftUI view for the Hybrid Native Mac Shell.
struct MacShellView: View {
    @Bindable var app: MacAppModel
    let onSwitchToWebMode: () -> Void
    let onSignIn: () -> Void

    @State private var columnVisibility: NavigationSplitViewVisibility = .automatic
    /// Lazily mounted persistent detail screens so switching between Library, Notebook, Sources, and
    /// Settings never tears down AppKit representables (`NSScrollView`/`CATiledLayer`/`PDFView`) or
    /// re-initializes SwiftUI hierarchies (<10 ms warm route swaps).
    @State private var mountedSources = false
    @State private var mountedSettings = false
    @State private var mountedCards = false
    @State private var activeNotebook: (id: String, sectionId: String?)?

    var body: some View {
        NavigationSplitView(columnVisibility: $columnVisibility) {
            sidebar
                .navigationSplitViewColumnWidth(min: 205, ideal: 228, max: 280)
        } detail: {
            detailView
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .onAppear { trackMounted(app.route) }
        .onChange(of: app.route) { _, next in trackMounted(next) }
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

    private var sidebar: some View {
        List {
            Section("Study") {
                sidebarRow("Library", icon: "books.vertical.fill", active: isLibrary) {
                    app.currentFolderId = ""
                    app.route = .library
                }
                sidebarRow("Books", icon: "book.closed", active: app.route == .books) {
                    app.route = .books
                }
                sidebarRow("Cards", icon: "rectangle.stack", active: isCardsReview, badge: dueCardsCount) {
                    app.cardsTab = .review
                    app.route = .cards(.review)
                }
                sidebarRow("Approve", icon: "checkmark.seal", active: isCardsApprove, badge: app.store.pendingCardsCount, badgeTint: .orange) {
                    app.cardsTab = .approve
                    app.route = .cards(.approve)
                }
                if !app.library.snapshot.deleted.isEmpty {
                    sidebarRow("Recently Deleted", icon: "trash", active: app.route == .deleted) {
                        app.route = .deleted
                    }
                }
            }

            if !app.library.snapshot.courses.isEmpty {
                Section("Courses") {
                    ForEach(app.library.snapshot.courses) { course in
                        HStack {
                            Button {
                                app.currentFolderId = course.id
                                app.route = .library
                            } label: {
                                Label(course.courseCode ?? course.name, systemImage: "graduationcap")
                                    .lineLimit(1)
                            }
                            .buttonStyle(.plain)
                            Spacer()
                            Button {
                                app.openSources(courseId: course.id)
                            } label: {
                                Image(systemName: "sparkles")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            .buttonStyle(.plain)
                            .help("Open Course Sources & Pipeline")
                        }
                    }
                }
            }

            Section("Mac Hub") {
                sidebarRow("Courses & Pipeline", icon: "cpu", active: isSources) {
                    app.openSources()
                }
                sidebarRow("Settings", icon: "gearshape", active: app.route == .settings) {
                    app.route = .settings
                }
                sidebarRow("Developer Guide", icon: "book", active: isWebPrefix("/doc")) {
                    app.openWeb("/doc", title: "Developer Guide")
                }
            }
        }
        .listStyle(.sidebar)
        .safeAreaInset(edge: .bottom) {
            VStack(alignment: .leading, spacing: 8) {
                Divider()
                HStack(spacing: 6) {
                    Circle()
                        .fill(syncColor)
                        .frame(width: 7, height: 7)
                    Text(syncLabel)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Spacer()
                    Button {
                        app.store.sync.requestSync(after: 0, reason: "manual")
                    } label: {
                        Image(systemName: "arrow.triangle.2.circlepath")
                            .font(.caption)
                    }
                    .buttonStyle(.plain)
                    .help("Sync now")
                }

                HStack {
                    if let login = MacAccount.shared.session?.login {
                        Label(login, systemImage: "person.crop.circle.fill")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    } else {
                        Button("Sign In…", action: onSignIn)
                            .font(.caption)
                            .controlSize(.small)
                    }
                    Spacer()
                    Button("Web Mode", action: onSwitchToWebMode)
                        .font(.caption2)
                        .buttonStyle(.link)
                        .help("Switch to full Web Mode (⌘⌥W)")
                }
            }
            .padding(.horizontal, 12)
            .padding(.bottom, 10)
        }
    }

    @ViewBuilder
    private var detailView: some View {
        ZStack {
            // Library / Books / Deleted (always fast, stays mounted)
            MacLibraryView(
                model: app.library,
                mode: libraryMode,
                currentFolderId: $app.currentFolderId,
                onOpenNotebook: { app.openNotebook($0) },
                onOpenNotebookWeb: { app.openWeb("/notebook?id=\($0)", title: "Web Editor") },
                onOpenCourseSources: { app.openSources(courseId: $0) },
                onExportNotebookPDF: { app.exportNotebookVectorPDF($0) }
            )
            .opacity(isLibraryGroup ? 1 : 0)
            .allowsHitTesting(isLibraryGroup)
            .zIndex(isLibraryGroup ? 1 : 0)

            // Cards (lazily mounted on first visit, then kept alive)
            if mountedCards || isCards {
                MacCardsView(
                    model: app.cards,
                    notebooks: app.library.snapshot.notebooks,
                    tab: $app.cardsTab,
                    onOpenWebCards: { app.openWeb(app.route.webPath, title: "Cards Chat") }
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
                    onBackToLibrary: { app.route = .library },
                    onOpenWebEditor: { app.openWeb("/notebook?id=\(nb.id)", title: "Web Editor") }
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
                    onOpenWebSources: { cid in app.openWeb("/sources?course=\(cid)", title: "Course Sources") }
                )
                .opacity(isSources ? 1 : 0)
                .allowsHitTesting(isSources)
                .zIndex(isSources ? 1 : 0)
            }

            // Settings (lazily mounted on first visit, then kept alive)
            if mountedSettings || app.route == .settings {
                MacSettingsView(
                    model: app.settings,
                    store: app.store,
                    onSignIn: onSignIn,
                    onOpenWebSettings: { app.openWeb("/settings", title: "Web Settings") }
                )
                .opacity(app.route == .settings ? 1 : 0)
                .allowsHitTesting(app.route == .settings)
                .zIndex(app.route == .settings ? 1 : 0)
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

    private func sidebarRow(_ title: String, icon: String, active: Bool, badge: Int = 0, badgeTint: Color = .accentColor, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack {
                Label(title, systemImage: icon)
                    .fontWeight(active ? .semibold : .regular)
                Spacer()
                if badge > 0 {
                    Text("\(badge)")
                        .font(.caption2.monospacedDigit().weight(.semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1)
                        .background(badgeTint, in: Capsule())
                }
            }
            .padding(.vertical, 2)
            .padding(.horizontal, 4)
            .background(active ? Color.accentColor.opacity(0.14) : .clear, in: RoundedRectangle(cornerRadius: 6))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private var isLibrary: Bool { app.route == .library }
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

    private var syncColor: Color {
        if app.store.socketStatus == .live { return .green }
        switch app.store.sync.status {
        case .synced, .idle: return .green
        case .syncing: return .blue
        case .needsLogin, .offline, .localOnly: return .orange
        case .error: return .red
        }
    }

    private var syncLabel: String {
        if app.store.socketStatus == .live { return "Live · Native SQLite" }
        switch app.store.sync.status {
        case .synced: return "Synced"
        case .syncing: return "Syncing…"
        case .offline: return "Offline"
        case .needsLogin: return "Sign in to sync"
        case .localOnly: return "Local only"
        case .error: return "Sync error"
        case .idle: return "Ready"
        }
    }
}
