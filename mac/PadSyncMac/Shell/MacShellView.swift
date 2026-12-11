import PadData
import PadModel
import SwiftUI

/// Root SwiftUI view for the Hybrid Native Mac Shell.
struct MacShellView: View {
    @Bindable var app: MacAppModel
    let onSwitchToWebMode: () -> Void
    let onSignIn: () -> Void

    @State private var columnVisibility: NavigationSplitViewVisibility = .automatic

    var body: some View {
        NavigationSplitView(columnVisibility: $columnVisibility) {
            sidebar
                .navigationSplitViewColumnWidth(min: 205, ideal: 228, max: 280)
        } detail: {
            detailView
                .frame(maxWidth: .infinity, maxHeight: .infinity)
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
                                app.openWeb("/sources?course=\(course.id)", title: "\(course.name) · Sources")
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
                sidebarRow("Courses & Pipeline", icon: "cpu", active: isWebPrefix("/sources")) {
                    app.openWeb("/sources", title: "Courses & Pipeline")
                }
                sidebarRow("Settings", icon: "gearshape", active: isWebPrefix("/settings")) {
                    app.openWeb("/settings", title: "Settings")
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
        switch app.route {
        case .library:
            MacLibraryView(
                model: app.library,
                mode: .library,
                currentFolderId: $app.currentFolderId,
                onOpenNotebook: { app.openNotebook($0) },
                onOpenNotebookWeb: { app.openWeb("/notebook?id=\($0)", title: "Web Editor") },
                onOpenCourseSources: { app.openWeb("/sources?course=\($0)", title: "Course Sources") },
                onExportNotebookPDF: { app.exportNotebookVectorPDF($0) }
            )
        case .books:
            MacLibraryView(
                model: app.library,
                mode: .books,
                currentFolderId: $app.currentFolderId,
                onOpenNotebook: { app.openNotebook($0) },
                onOpenNotebookWeb: { app.openWeb("/notebook?id=\($0)", title: "Web Editor") },
                onOpenCourseSources: { app.openWeb("/sources?course=\($0)", title: "Course Sources") },
                onExportNotebookPDF: { app.exportNotebookVectorPDF($0) }
            )
        case .deleted:
            MacLibraryView(
                model: app.library,
                mode: .deleted,
                currentFolderId: $app.currentFolderId,
                onOpenNotebook: { app.openNotebook($0) },
                onOpenNotebookWeb: { app.openWeb("/notebook?id=\($0)", title: "Web Editor") },
                onOpenCourseSources: { app.openWeb("/sources?course=\($0)", title: "Course Sources") },
                onExportNotebookPDF: { app.exportNotebookVectorPDF($0) }
            )
        case .cards:
            MacCardsView(
                model: app.cards,
                notebooks: app.library.snapshot.notebooks,
                tab: $app.cardsTab,
                onOpenWebCards: { app.openWeb(app.route.webPath, title: "Cards Chat") }
            )
        case .notebook(let id, let sectionId):
            MacNotebookView(
                model: app.notebookModel(for: id),
                store: app.store,
                webController: app.webController,
                initialSectionId: sectionId,
                onBackToLibrary: { app.route = .library },
                onOpenWebEditor: { app.openWeb("/notebook?id=\(id)", title: "Web Editor") }
            )
        case .web(let path, _):
            ScopedWebView(controller: app.webController, path: path)
        }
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
