import SwiftUI

/// Whether the native screens are on (plan 5.2's `nativeShell` flag). On by default; Settings can
/// switch back to the web screens while a screen you need isn't native yet (plan 13.5).
enum NativeShell {
    static let key = "padsync.nativeShell"
    static var enabled: Bool { UserDefaults.standard.object(forKey: key) as? Bool ?? true }
}

/// Where the shell is. Each destination is native, or for a screen not yet ported, the web page
/// it was (the route-to-owner map, plan 5.2).
enum ShellRoute: Hashable {
    case library(folder: String)
    case today
    case books
    case cards
    case deleted
    case settings

    var title: String {
        switch self {
        case .library: "Library"
        case .today: "Today"
        case .books: "Books"
        case .cards: "Cards"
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
                    Label("Today", systemImage: "sun.max").tag(ShellRoute.today)
                    Label("Books", systemImage: "book").tag(ShellRoute.books)
                    Label("Cards", systemImage: "rectangle.on.rectangle.angled").tag(ShellRoute.cards)
                }
                let top = library.folders(in: "")
                if !top.isEmpty {
                    Section("Folders") {
                        OutlineGroup(top.map { FolderNode(folder: $0, library: library) }, children: \.children) { node in
                            Label(node.folder.name, systemImage: node.folder.courseCode != nil ? "graduationcap" : "folder")
                                .tag(ShellRoute.library(folder: node.folder.id))
                        }
                    }
                }
                Section {
                    Label("Recently deleted", systemImage: "trash").tag(ShellRoute.deleted)
                    Label("Settings", systemImage: "gearshape").tag(ShellRoute.settings)
                }
            }
            .navigationTitle("padSync")
            .safeAreaInset(edge: .bottom) {
                SyncStatusLabel(sync: model.sync).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 20).padding(.vertical, 10)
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
        .overlay(alignment: .top) { ImportStatusBanner() }
        .onChange(of: model.shellRequest) { _, r in
            guard let r else { return }
            switch r {
            case .cards: route = .cards
            case .today: route = .today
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
        case .today:
            TodayView()
        case .books:
            BooksView(library: model.library).navigationTitle("Books")
        case .cards:
            CardsBrowser()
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

/// The iPhone: cards first, then capture and the library (plan §3.3).
struct PhoneShell: View {
    @Environment(AppModel.self) private var model
    @State private var tab = 0

    var body: some View {
        TabView(selection: $tab) {
            Tab("Cards", systemImage: "rectangle.on.rectangle.angled", value: 0) {
                NavigationStack { PhoneCardsScreen() }
            }
            Tab("Capture", systemImage: "camera", value: 1) {
                NavigationStack { CaptureScreen() }
            }
            Tab("Library", systemImage: "books.vertical", value: 2) {
                PhoneLibrary()
            }
        }
        .tabBarMinimizeBehavior(.onScrollDown)
        .onChange(of: model.shellRequest) { _, r in
            guard let r else { return }
            tab = r == .capture ? 1 : r == .library ? 2 : 0
            model.shellRequest = nil
        }
    }
}

/// The phone's library: browse and search, notebooks open in the read-only reader.
struct PhoneLibrary: View {
    @Environment(AppModel.self) private var model
    @State private var path: [String] = []

    var body: some View {
        NavigationStack(path: $path) {
            LibraryContentView(library: model.library, folder: "") { path.append($0) }
                .navigationTitle("Library")
                .navigationDestination(for: String.self) { folder in
                    LibraryContentView(library: model.library, folder: folder) { path.append($0) }
                        .navigationTitle(model.library.folderMap[folder]?.name ?? "Folder")
                }
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) {
                        NavigationLink { SettingsScreen() } label: { Label("Settings", systemImage: "person.crop.circle") }
                    }
                }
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
