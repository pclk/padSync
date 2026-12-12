import SwiftUI
import UIKit

/// A folder's contents: its folders, then its notebooks, as a grid of cards (plan 6.1). Search
/// covers every notebook's title and, on the iPad, its handwriting. Opening a notebook is one tap.
struct LibraryContentView: View {
    @Environment(AppModel.self) private var model
    let library: LibraryModel
    /// The folder shown ("" = the top level).
    let folder: String
    var onOpenFolder: (String) -> Void

    @AppStorage("padsync.library.sort") private var sortRaw = LibrarySort.recent.rawValue
    @State private var query = ""
    @State private var handwritingMatches: Set<String> = []
    @State private var naming: Naming?
    @State private var moving: [String]?
    @State private var toast: UndoToast?
    @State private var creating = false
    @State private var importing = false
    @State private var error: String?

    private var sort: LibrarySort { LibrarySort(rawValue: sortRaw) ?? .recent }
    private var sortLabel: String {
        switch sort {
        case .recent: "Recent"
        case .newest: "Newest"
        case .oldest: "Oldest"
        case .title: "Title"
        }
    }

    enum Naming: Identifiable {
        case newFolder
        case rename(id: String, current: String)
        var id: String { switch self { case .newFolder: "new"; case .rename(let id, _): id } }
    }

    private let columns = [GridItem(.adaptive(minimum: 200, maximum: 260), spacing: 20)]

    var body: some View {
        let folders = query.isEmpty ? library.folders(in: folder) : []
        let notebooks = library.notebooks(in: folder, query: query, sort: sort, alsoMatching: handwritingMatches)
        ScrollView {
            // A course: offline readiness and the Mac's jobs for it (plan 6.4).
            if query.isEmpty, !folder.isEmpty, library.folderMap[folder]?.courseCode != nil {
                CourseBar(courseId: folder).padding(.horizontal, 20).padding(.top, 8)
            }
            // Continue only once the library is big enough to need it (H-077).
            if query.isEmpty, folder.isEmpty, library.snapshot.notebooks.count >= 5, !library.recent().isEmpty {
                ContinueRow(notebooks: library.recent(), library: library) { model.open(notebook: $0) }
                    .padding(.horizontal, 20).padding(.top, 8)
            }
            LazyVGrid(columns: columns, alignment: .leading, spacing: 20) {
                ForEach(folders) { f in
                    FolderCard(folder: f, count: library.notebooks(in: f.id).count + library.folders(in: f.id).count)
                        .accessibilityIdentifier("folder:\(f.name)")
                        .onTapGesture { onOpenFolder(f.id) }
                        .contextMenu { if !model.isPhone { itemMenu(id: f.id, name: f.name) } }
                        .accessibilityAddTraits(.isButton)
                }
                ForEach(notebooks) { n in
                    NotebookCard(notebook: n, edited: library.snapshot.edited[n.id], pages: library.snapshot.pages[n.id] ?? 0, database: model.database)
                        .accessibilityIdentifier("notebook:\(n.title)")
                        .onTapGesture { model.open(notebook: n.id) }
                        .contextMenu { if !model.isPhone { itemMenu(id: n.id, name: n.title) } }
                        .accessibilityAddTraits(.isButton)
                }
            }
            .padding(20)
            if library.snapshot.loaded && folders.isEmpty && notebooks.isEmpty {
                ContentUnavailableView {
                    Label(query.isEmpty ? "Nothing here yet" : "No matches", systemImage: query.isEmpty ? "book.closed" : "magnifyingglass")
                } description: {
                    Text(query.isEmpty ? (model.isPhone ? "Notebooks you make on your iPad or Mac show up here." : "Make a notebook, or import a PDF or EPUB.")
                         : "No notebook's title or handwriting has “\(query)”.")
                } actions: {
                    if query.isEmpty && !model.isPhone { Button("Create a notebook") { creating = true }.buttonStyle(.borderedProminent) }
                    // One tap back to everything (L-414).
                    if !query.isEmpty { Button("Clear search") { query = "" }.buttonStyle(.bordered) }
                }
                .padding(.top, 60)
            }
        }
        .background(Color(uiColor: .systemGroupedBackground))
        .searchable(text: $query, placement: model.isPhone ? .navigationBarDrawer(displayMode: .always) : .automatic,
                    prompt: model.isPhone ? "Titles" : "Titles and handwriting")
        .task(id: query) { await searchHandwriting() }
        .toolbar {
            ToolbarItemGroup(placement: .primaryAction) {
                Menu {
                    Picker("Sort", selection: $sortRaw) {
                        Text("Recently edited").tag(LibrarySort.recent.rawValue)
                        Text("Newest").tag(LibrarySort.newest.rawValue)
                        Text("Oldest").tag(LibrarySort.oldest.rawValue)
                        Text("Title").tag(LibrarySort.title.rawValue)
                    }
                } label: {
                    // The order in use, not just an icon (L-412).
                    // A toolbar shows a Label's icon only, so the name is drawn beside it.
                    HStack(spacing: 4) {
                        Image(systemName: "arrow.up.arrow.down")
                        Text(sortLabel)
                    }
                    .accessibilityElement(children: .combine)
                    .accessibilityLabel("Sort: \(sortLabel)")
                }
                // The iPhone browses and reads; making and organising notebooks is the iPad's (plan §5).
                if !model.isPhone { Menu {
                    Button { creating = true } label: { Label("New notebook", systemImage: "square.and.pencil") }
                    Button { naming = .newFolder } label: { Label("New folder", systemImage: "folder.badge.plus") }
                    Button { importing = true } label: { Label("Import PDF or EPUB…", systemImage: "square.and.arrow.down") }
                } label: { Label("New", systemImage: "plus") } }
            }
        }
        .sheet(isPresented: $creating) {
            NewNotebookSheet { title, paper in
                do {
                    let id = try library.createNotebook(title: title, folder: folder, paper: paper)
                    creating = false
                    model.open(notebook: id)
                } catch { self.error = error.localizedDescription }
            }
        }
        .sheet(item: $moving) { ids in
            MoveSheet(library: library, ids: ids) { target in
                try? library.move(ids, to: target)
                moving = nil
            }
        }
        .fileImporter(isPresented: $importing, allowedContentTypes: Importer.contentTypes, allowsMultipleSelection: true) { result in
            if case .success(let urls) = result { model.importFiles(urls, folder: folder) }
        }
        // PDFs and EPUBs dragged in from Files or another app (plan 6.3), into this folder.
        .onDrop(of: Importer.contentTypes, isTargeted: nil) { providers in
            guard !model.isPhone else { return false }
            Task { model.importFiles(await Importer.receive(providers), folder: folder) }
            return true
        }
        .alert(naming.map { if case .newFolder = $0 { "New folder" } else { "Rename" } } ?? "", isPresented: Binding(get: { naming != nil }, set: { if !$0 { naming = nil } })) {
            NameField(initial: { if case .rename(_, let c) = naming { c } else { "" } }()) { name in
                switch naming {
                case .newFolder: _ = try? library.createFolder(name: name, parent: folder)
                case .rename(let id, _): try? library.rename(id, to: name)
                case nil: break
                }
                naming = nil
            }
        }
        .alert("Couldn't save", isPresented: Binding(get: { error != nil }, set: { if !$0 { error = nil } })) {
            Button("OK") { error = nil }
        } message: { Text(error ?? "") }
        .overlay(alignment: .bottom) { UndoToastView(toast: $toast) }
    }

    @ViewBuilder private func itemMenu(id: String, name: String) -> some View {
        Button { naming = .rename(id: id, current: name) } label: { Label("Rename", systemImage: "pencil") }
        Button { moving = [id] } label: { Label("Move to…", systemImage: "folder") }
        Divider()
        Button(role: .destructive) {
            guard let deletion = try? library.delete([id]) else { return }
            withAnimation { toast = UndoToast(message: "Deleted “\(name)”") { try? library.undo(deletion) } }
        } label: { Label("Delete", systemImage: "trash") }
    }

    /// Notebooks whose handwriting has the search, read on this iPad (HandwritingIndex).
    private func searchHandwriting() async {
        let term = query.trimmingCharacters(in: .whitespaces)
        guard term.count >= 2, !model.isPhone else { handwritingMatches = []; return }
        try? await Task.sleep(for: .milliseconds(150))
        handwritingMatches = await model.searchHandwriting(term)
    }
}

/// Text input for an alert, committed with Save.
private struct NameField: View {
    @State private var text: String
    let save: (String) -> Void
    init(initial: String, save: @escaping (String) -> Void) {
        _text = State(initialValue: initial)
        self.save = save
    }
    var body: some View {
        TextField("Name", text: $text)
        Button("Save") { save(text.trimmingCharacters(in: .whitespacesAndNewlines)) }
        Button("Cancel", role: .cancel) {}
    }
}

extension Array: @retroactive Identifiable where Element == String {
    public var id: String { joined(separator: ",") }
}

/// The notebooks you were in last, one tap back in.
struct ContinueRow: View {
    let notebooks: [LibraryNotebook]
    let library: LibraryModel
    let open: (String) -> Void

    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Continue").font(.headline)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 12) {
                    ForEach(notebooks) { n in
                        Button { open(n.id) } label: {
                            HStack(spacing: 10) {
                                PaperSwatch(paper: n.paper).frame(width: 34, height: 44).clipShape(.rect(cornerRadius: 6))
                                VStack(alignment: .leading, spacing: 2) {
                                    // Larger text sizes wrap instead of clipping (plan 13.1).
                                    Text(n.title).font(.subheadline.weight(.semibold)).lineLimit(typeSize.isAccessibilitySize ? 3 : 2)
                                    if let at = library.snapshot.edited[n.id] {
                                        Text(Library.edited(at, now: Int64(Date.now.timeIntervalSince1970 * 1000)).text).font(.caption).foregroundStyle(Color.quiet)
                                    }
                                }
                            }
                            .padding(10)
                            .frame(width: typeSize.isAccessibilitySize ? 320 : 240, alignment: .leading)
                            .background(.background, in: .rect(cornerRadius: 14))
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
    }
}

struct NotebookCard: View {
    let notebook: LibraryNotebook
    let edited: Int64?
    let pages: Int
    var database: AppDatabase? = nil

    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ZStack(alignment: .topTrailing) {
                if let cover = notebook.reading?["cover"]?.string, let image = DataURL.image(cover) {
                    Image(uiImage: image).resizable().scaledToFill()
                } else if let database {
                    InkThumbnail(notebook: notebook, stamp: edited ?? notebook.createdAt, database: database)
                } else {
                    PaperSwatch(paper: notebook.paper)
                }
                if notebook.isExam {
                    Image(systemName: "timer").font(.caption.bold()).padding(6).background(.thinMaterial, in: .circle).padding(8)
                }
            }
            // Portrait, like a real page (L-411).
            .frame(maxWidth: .infinity)
            .aspectRatio(3 / 4, contentMode: .fit)
            .clipShape(.rect(cornerRadius: 12))
            .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(.quaternary))
            Text(notebook.title).font(.subheadline.weight(.semibold)).lineLimit(typeSize.isAccessibilitySize ? nil : 2)
            Text(subtitle).font(.caption).foregroundStyle(Color.quiet).lineLimit(typeSize.isAccessibilitySize ? nil : 1)
        }
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
    }

    private var subtitle: String {
        let ago = edited.map { Library.edited($0, now: Int64(Date.now.timeIntervalSince1970 * 1000)).text } ?? ""
        return [ago, pages == 1 ? "1 page" : "\(pages) pages"].filter { !$0.isEmpty }.joined(separator: " · ")
    }
}

struct FolderCard: View {
    let folder: LibraryFolder
    let count: Int

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ZStack {
                // Monochrome (P-02); the same portrait shape as the notebooks beside it.
                RoundedRectangle(cornerRadius: 12).fill(Color.elevated)
                Image(systemName: folder.courseCode != nil ? "graduationcap" : "folder").font(.system(size: 40, weight: .light)).foregroundStyle(Color.quiet)
            }
            .frame(maxWidth: .infinity)
            .aspectRatio(3 / 4, contentMode: .fit)
            Text(folder.name).font(.subheadline.weight(.semibold)).lineLimit(2)
            Text([folder.courseCode, count == 1 ? "1 item" : "\(count) items"].compactMap { $0 }.joined(separator: " · "))
                .font(.caption).foregroundStyle(Color.quiet)
        }
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
    }
}

/// A notebook's paper (its pattern and colour), as the card's picture.
struct PaperSwatch: View {
    let paper: JSONValue?

    var body: some View {
        let template = paper?["template"]?.string ?? "dots"
        ZStack {
            Color(uiColor: Paper.paperColor(paper?["color"]?.string))
            if let tile = Paper.tileImage(template, weight: paper?["weight"]?.string) {
                Image(uiImage: tile).resizable(resizingMode: .tile).opacity(0.9)
            }
        }
    }
}

enum DataURL {
    /// A `data:image/…;base64,` URL as an image.
    static func image(_ url: String) -> UIImage? {
        guard url.hasPrefix("data:image/"), let comma = url.firstIndex(of: ","), url[..<comma].hasSuffix(";base64"),
              let data = Data(base64Encoded: String(url[url.index(after: comma)...])) else { return nil }
        return UIImage(data: data)
    }
}

/// Where to move items: the folder tree, with the top level first. Folders being moved (and
/// what's inside them) aren't offered.
struct MoveSheet: View {
    let library: LibraryModel
    let ids: [String]
    let move: (String) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                Button { move("") } label: { Label("Library (top level)", systemImage: "books.vertical") }
                tree(parent: "", depth: 0)
            }
            .navigationTitle("Move to")
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
        }
    }

    private func tree(parent: String, depth: Int) -> AnyView {
        AnyView(ForEach(library.folders(in: parent)) { f in
            if !ids.contains(where: { Library.isWithin(f.id, $0, folders: library.folderMap) }) {
                Button { move(f.id) } label: { Label(f.name, systemImage: "folder") }.padding(.leading, CGFloat(depth) * 18)
                tree(parent: f.id, depth: depth + 1)
            }
        })
    }
}
