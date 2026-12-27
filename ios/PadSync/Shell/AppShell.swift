import SwiftUI

/// Where the shell is. Each destination is native, or for a screen not yet ported, the web page
/// it was (the route-to-owner map, plan 5.2).
enum ShellRoute: Hashable {
    case library(folder: String)
    case books
    case cards
    case archive
    case deleted
    case settings

    var title: String {
        switch self {
        case .library: "Library"
        case .books: "Books"
        case .cards: "Cards"
        case .archive: "Archive"
        case .deleted: "Recently deleted"
        case .settings: "Settings"
        }
    }
}

/// The iPad: a sidebar of places, the library's folders under it, and the chosen place beside it.
/// Notebooks open full screen over it (RootView).
struct PadShell: View {
    @Environment(AppModel.self) private var model
    @State private var route: ShellRoute? = .library(folder: "")
    @State private var path: [String] = []
    @State private var visibility = NavigationSplitViewVisibility.automatic

    var body: some View {
        let library = model.library
        NavigationSplitView(columnVisibility: $visibility) {
            List(selection: $route) {
                Section {
                    Label("Library", systemImage: "books.vertical").tag(ShellRoute.library(folder: ""))
                    Label("Cards", systemImage: "rectangle.on.rectangle.angled").tag(ShellRoute.cards)
                    Label("Books", systemImage: "book").tag(ShellRoute.books)
                }
                // Courses first, then folders (P-16), as on the Mac.
                let top = library.folders(in: "").sorted { ($0.courseCode != nil ? 0 : 1, $0.name.localizedLowercase) < ($1.courseCode != nil ? 0 : 1, $1.name.localizedLowercase) }
                if !top.isEmpty {
                    Section("Collections") {
                        OutlineGroup(top.map { FolderNode(folder: $0, library: library) }, children: \.children) { node in
                            Label(node.folder.name, systemImage: node.folder.courseCode != nil ? "graduationcap" : "folder")
                                .tag(ShellRoute.library(folder: node.folder.id))
                        }
                    }
                }
                Section {
                    if !library.snapshot.archived.isEmpty || route == .archive {
                        Label("Archive", systemImage: "archivebox").tag(ShellRoute.archive)
                    }
                    Label("Recently deleted", systemImage: "trash").tag(ShellRoute.deleted)
                    Label("Settings", systemImage: "gearshape").tag(ShellRoute.settings)
                }
            }
            .environment(\.defaultMinListRowHeight, 48)
            .scrollContentBackground(.hidden)
            .background(Color.rail)
            .navigationTitle("padSync")
            .safeAreaInset(edge: .bottom) {
                switch model.sync.status {
                case .synced, .idle, .syncing: EmptyView()
                default:
                    Button { route = .settings } label: {
                        HStack {
                            SyncStatusLabel(sync: model.sync)
                            Spacer()
                            Image(systemName: "chevron.right").font(.caption)
                        }
                        .padding(.horizontal, 16).frame(minHeight: 48).studyCard(radius: 12)
                    }
                    .buttonStyle(.plain)
                    .padding(.horizontal, 14).padding(.vertical, 10)
                }
            }
        } detail: {
            NavigationStack(path: $path) {
                destination(route ?? .library(folder: ""))
                    .navigationDestination(for: String.self) { folder in
                        LibraryContentView(library: library, folder: folder) { path.append($0) }
                            .navigationTitle(library.folderMap[folder]?.name ?? "Folder")
                    }
            }
            .id(route)
        }
        .tint(Color.brand)
        .onChange(of: route) { _, _ in path.removeAll() }
        .overlay(alignment: .top) { ImportStatusBanner() }
        .onChange(of: model.shellRequest) { _, r in
            guard let r else { return }
            switch r {
            case .cards: route = .cards
            case .library, .capture: route = .library(folder: ""); path = []
            }
            model.shellRequest = nil
        }
    }

    @ViewBuilder private func destination(_ r: ShellRoute) -> some View {
        switch r {
        case .library(let folder):
            LibraryContentView(library: model.library, folder: folder) { path.append($0) }
                .navigationTitle(folder.isEmpty ? "Library" : model.library.folderMap[folder]?.name ?? "Folder")
        case .books:
            BooksView(library: model.library).navigationTitle("Books")
        case .cards:
            CardsBrowser()
        case .archive:
            ArchiveView(library: model.library) { path.append($0) }
        case .deleted:
            RecentlyDeletedView(library: model.library)
        case .settings:
            SettingsScreen()
        }
    }
}

/// A folder in the sidebar's tree, with its subfolders (built once per change of the library).
struct FolderNode: Identifiable, Hashable {
    let folder: LibraryFolder
    let children: [FolderNode]?
    var id: String { folder.id }

    @MainActor init(folder: LibraryFolder, library: LibraryModel, depth: Int = 0) {
        self.folder = folder
        let kids = depth < 12 ? library.folders(in: folder.id) : []
        children = kids.isEmpty ? nil : kids.map { FolderNode(folder: $0, library: library, depth: depth + 1) }
    }
}

/// Where the iPhone's Account button leads, pushed over Cards.
enum PhonePlace: Hashable { case library, archive, settings }

/// A folder in the phone's library, pushed by its id.
struct PhoneFolder: Hashable { let id: String }

/// The iPhone opens on Cards, with Capture and Jobs one tap away. The read-only library
/// and Settings are behind the Account button on Cards.
struct PhoneShell: View {
    @Environment(AppModel.self) private var model
    @State private var tab = 0
    @State private var path = NavigationPath()

    var body: some View {
        let library = model.library
        TabView(selection: $tab) {
            Tab("Cards", systemImage: "rectangle.on.rectangle.angled", value: 0) {
                NavigationStack(path: $path) {
                    PhoneCardsScreen { path.append($0) }
                        .navigationDestination(for: PhonePlace.self) { place in
                            switch place {
                            case .library:
                                LibraryContentView(library: library, folder: "", onOpenFolder: { path.append(PhoneFolder(id: $0)) },
                                                   onOpenArchive: { path.append(PhonePlace.archive) })
                                    .navigationTitle("Library")
                            case .archive:
                                ArchiveView(library: library) { path.append(PhoneFolder(id: $0)) }
                            case .settings:
                                SettingsScreen()
                            }
                        }
                        .navigationDestination(for: PhoneFolder.self) { f in
                            LibraryContentView(library: library, folder: f.id) { path.append(PhoneFolder(id: $0)) }
                                .navigationTitle(library.folderMap[f.id]?.name ?? "Folder")
                        }
                }
            }
            Tab("Capture", systemImage: "camera", value: 1) {
                // The camera screen is black whatever the theme, so the tab bar over it is dark too:
                // in light mode the selected tab was dark indigo on grey glass.
                NavigationStack { CaptureScreen(active: tab == 1).toolbarColorScheme(.dark, for: .tabBar) }
            }
            Tab("Jobs", systemImage: "list.bullet.rectangle", value: 2) {
                PhoneJobsTab(selected: tab == 2)
                    .id(Account.shared.session?.sessionId)
            }
        }
        .tint(Color.brand)
        .tabBarMinimizeBehavior(.onScrollDown)
        .onChange(of: model.shellRequest) { _, r in
            guard let r else { return }
            tab = r == .capture ? 1 : 0
            path = NavigationPath()
            if r == .library { path.append(PhonePlace.library) }
            model.shellRequest = nil
        }
    }
}

/// What an import is doing, over the shell while it runs, with Cancel; problems stay until closed.
struct ImportStatusBanner: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let importer = model.importer
        if let status = importer.status {
            HStack(spacing: 12) {
                ProgressView(value: importer.progress).frame(width: 60)
                Text(status).font(.callout).lineLimit(1)
                Button("Cancel") { importer.cancel() }
            }
            .padding(.horizontal, 16).padding(.vertical, 10)
            .glassEffect(.regular, in: .capsule)
            .padding(.top, 8)
        } else if !importer.problems.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(importer.problems, id: \.self) { Text($0).font(.callout) }
                Button("OK") { importer.clearProblems() }.bold()
            }
            .padding(14)
            .glassEffect(.regular, in: .rect(cornerRadius: 16))
            .padding(.top, 8)
        }
    }
}
