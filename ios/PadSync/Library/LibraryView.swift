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
    /// Opens the Archive from the top level, where no sidebar lists it (the iPhone).
    var onOpenArchive: (() -> Void)?

    @AppStorage("padsync.library.sort") private var sortRaw = LibrarySort.recent.rawValue
    @AppStorage("padsync.library.courseSort") private var courseSort = LibraryWeek.sort
    @AppStorage("padsync.library.listView") private var listView = false
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var query = ""
    @State private var handwritingMatches: Set<String> = []
    @State private var naming: Naming?
    @State private var moving: [String]?
    @State private var toast: UndoToast?
    @State private var creating = false
    @State private var importing = false
    @State private var error: String?

    /// A search spans courses, so it uses the Library's own order.
    private var inCourse: Bool { !model.isPhone && query.isEmpty && library.folderMap[folder]?.courseCode != nil }
    private var byWeek: Bool { inCourse && courseSort == LibraryWeek.sort }
    private var sort: LibrarySort { LibrarySort(rawValue: inCourse ? courseSort : sortRaw) ?? .recent }
    private var sortLabel: String {
        if byWeek { return "By week" }
        return switch sort {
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

    private var asList: Bool { !model.isPhone && (listView || typeSize.isAccessibilitySize) }

    private var columns: [GridItem] {
        if asList { return [GridItem(.flexible())] }
        return [GridItem(.adaptive(minimum: model.isPhone ? 200 : 180, maximum: 260), spacing: 20, alignment: .top)]
    }

    var body: some View {
        let folders = query.isEmpty ? library.folders(in: folder) : []
        let notebooks = library.notebooks(in: folder, query: query, sort: sort, alsoMatching: handwritingMatches)
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                if query.isEmpty, let gone = Library.folderPath(folder, folders: library.folderMap).first(where: { $0.archivedAt != nil }) {
                    HStack {
                        Label("“\(gone.name)” is archived", systemImage: "archivebox").foregroundStyle(Color.quiet)
                        Spacer()
                        if !model.isPhone { Button("Unarchive") { setArchived(gone.id, gone.name, false) }.buttonStyle(.bordered) }
                    }
                    .font(.callout)
                }
                if query.isEmpty, !folder.isEmpty, library.folderMap[folder]?.courseCode != nil {
                    CourseBar(courseId: folder)
                }
                if query.isEmpty, folder.isEmpty, !model.isPhone, let session = model.handoff.remote,
                   let left = session["notebookId"]?.string.flatMap({ library.notebook($0) }) {
                    HandoffRow(session: session, title: left.title)
                }
                if query.isEmpty, folder.isEmpty, library.snapshot.notebooks.count >= 5 {
                    let recent = library.recent()
                    if !recent.isEmpty {
                        ContinueRow(notebooks: recent) { model.open(notebook: $0) }
                    }
                }
                if !folders.isEmpty {
                    VStack(alignment: .leading, spacing: 12) {
                        if !model.isPhone { heading("Collections") }
                        LazyVGrid(columns: [GridItem(.adaptive(minimum: typeSize.isAccessibilitySize ? 340 : 210), spacing: 14)], spacing: 14) {
                            ForEach(folders) { f in
                                FolderCard(folder: f)
                                    .accessibilityIdentifier("folder:\(f.name)")
                                    .onTapGesture { onOpenFolder(f.id) }
                                    .contextMenu { if !model.isPhone { itemMenu(id: f.id, name: f.name, folder: f) } }
                                    .accessibilityAddTraits(.isButton)
                            }
                        }
                    }
                }
                if !notebooks.isEmpty { notebookGrid(notebooks) }
            }
            .padding(.horizontal, model.isPhone ? 20 : 26)
            .padding(.vertical, 16)
            if let onOpenArchive, query.isEmpty, !library.snapshot.archived.isEmpty {
                Button(action: onOpenArchive) { Label("Archive", systemImage: "archivebox").frame(minHeight: 44) }
                    .padding(.bottom, 16)
            }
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
        .background(model.isPhone ? Color(uiColor: .systemGroupedBackground) : Color.chrome)
        .searchable(text: $query, placement: model.isPhone ? .navigationBarDrawer(displayMode: .always) : .automatic,
                    prompt: model.isPhone ? "Titles" : "Titles and handwriting")
        .task(id: query) { await searchHandwriting() }
        .modifier(RefreshesHandoff(enabled: folder.isEmpty && !model.isPhone))
        .toolbar {
            ToolbarItemGroup(placement: .primaryAction) {
                Menu {
                    Picker("Sort", selection: inCourse ? $courseSort : $sortRaw) {
                        if inCourse { Text("By week").tag(LibraryWeek.sort) }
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
                if !model.isPhone {
                    Button { importing = true } label: { Label("Import", systemImage: "tray.and.arrow.down") }
                    Menu {
                        Button { creating = true } label: { Label("New notebook", systemImage: "square.and.pencil") }
                        Button { naming = .newFolder } label: { Label("New folder", systemImage: "folder.badge.plus") }
                    } label: { Label("New", systemImage: "plus") }
                    .buttonStyle(.glassProminent)
                    .tint(Color.brand)
                }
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

    private func heading(_ title: String) -> some View {
        Text(title).font(.title3.weight(.semibold)).accessibilityAddTraits(.isHeader)
    }

    @ViewBuilder private var layoutPicker: some View {
        if !typeSize.isAccessibilitySize {
            Picker("Notebook layout", selection: $listView) {
                Image(systemName: "square.grid.2x2").accessibilityLabel("Grid").tag(false)
                Image(systemName: "list.bullet").accessibilityLabel("List").tag(true)
            }
            .pickerStyle(.segmented)
            .frame(width: 112)
        }
    }

    private func notebookGrid(_ notebooks: [LibraryNotebook]) -> some View {
        let weeks = byWeek ? library.snapshot.weeksByFolder[folder] ?? [] : []
        return VStack(alignment: .leading, spacing: 12) {
            if weeks.isEmpty && !model.isPhone {
                HStack {
                    heading(query.isEmpty ? "Notebooks" : "Search results")
                    Spacer()
                    layoutPicker
                }
            }
            LazyVGrid(columns: columns, alignment: .leading, spacing: asList ? 10 : 22) {
                if weeks.isEmpty {
                    notebookCards(notebooks)
                } else {
                    ForEach(weeks) { week in
                        Section {
                            notebookCards(week.notebooks, inWeek: true)
                        } header: {
                            let first = week.id == weeks.first?.id
                            HStack(spacing: 12) {
                                let label = Text(week.label).font(.title3.weight(.semibold)).foregroundColor(.primary)
                                Group {
                                    if week.topic.isEmpty { label }
                                    else { Text("\(label)  ·  \(week.topic)").foregroundStyle(Color.quiet) }
                                }
                                .fixedSize(horizontal: false, vertical: true)
                                .accessibilityAddTraits(.isHeader)
                                Spacer(minLength: 0)
                                if first { layoutPicker }
                            }
                            .padding(.top, first ? 0 : 12)
                        }
                    }
                }
            }
        }
    }

    private func notebookCards(_ notebooks: [LibraryNotebook], inWeek: Bool = false) -> some View {
        ForEach(notebooks) { n in
            let shortTitle = inWeek ? library.snapshot.weekPages[n.id]?.titleInWeek(n.title) : nil
            NotebookCard(notebook: n, edited: library.snapshot.edited[n.id], pages: library.snapshot.pages[n.id] ?? 0,
                         database: model.database, asList: asList, shortTitle: shortTitle)
                .accessibilityIdentifier("notebook:\(n.title)")
                .onTapGesture { model.open(notebook: n.id) }
                .contextMenu { if !model.isPhone { itemMenu(id: n.id, name: n.title) } }
                .accessibilityAddTraits(.isButton)
        }
    }

    private func setArchived(_ id: String, _ name: String, _ on: Bool) {
        do {
            try library.setArchived(id, on)
            withAnimation { toast = UndoToast(message: "\(on ? "Archived" : "Unarchived") “\(name)”") { try? library.setArchived(id, !on) } }
        } catch { self.error = error.localizedDescription }
    }

    @ViewBuilder private func itemMenu(id: String, name: String, folder: LibraryFolder? = nil) -> some View {
        Button { naming = .rename(id: id, current: name) } label: { Label("Rename", systemImage: "pencil") }
        Button { moving = [id] } label: { Label("Move to…", systemImage: "folder") }
        // Inside an archived folder, only one archived on its own can come back.
        if let folder, folder.archivedAt != nil || !library.snapshot.archivedIds.contains(id) {
            let on = folder.archivedAt == nil
            Button { setArchived(id, name, on) } label: { Label(on ? "Archive" : "Unarchive", systemImage: "archivebox") }
        }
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
        guard !Task.isCancelled else { return }
        let results = await model.searchHandwriting(term)
        guard !Task.isCancelled else { return }
        handwritingMatches = results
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
    let open: (String) -> Void

    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Continue").font(.title3.weight(.semibold)).accessibilityAddTraits(.isHeader)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 12) {
                    ForEach(notebooks) { n in
                        Button { open(n.id) } label: {
                            HStack(spacing: 10) {
                                Image(systemName: "clock.arrow.circlepath").font(.title3)
                                    .foregroundStyle(Color.brand).frame(width: 40, height: 40)
                                    .background(Color.selectionFill, in: .rect(cornerRadius: 12))
                                Text(n.title)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(Color.primary)
                                    .lineLimit(typeSize.isAccessibilitySize ? nil : 2)
                                    .fixedSize(horizontal: false, vertical: true)
                                Spacer(minLength: 0)
                                Image(systemName: "arrow.up.right").font(.callout)
                                    .foregroundStyle(Color.quiet).accessibilityHidden(true)
                            }
                            .padding(12)
                            .frame(width: typeSize.isAccessibilitySize ? 340 : 238, alignment: .leading)
                            .studyCard()
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.vertical, 4)
            }
        }
    }
}

struct NotebookCard: View {
    let notebook: LibraryNotebook
    let edited: Int64?
    let pages: Int
    var database: AppDatabase? = nil
    var asList = false
    var shortTitle: String?

    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        Group {
            if asList {
                HStack(spacing: 16) {
                    preview.frame(width: 42, height: 56)
                    description
                    Spacer()
                    Image(systemName: "chevron.right").font(.footnote.weight(.medium)).foregroundStyle(Color.quiet)
                }
                .padding(14).studyCard()
            } else {
                VStack(alignment: .leading, spacing: 12) {
                    preview.aspectRatio(3 / 4, contentMode: .fit)
                    description
                }
            }
        }
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
    }

    private var preview: some View {
        // The paper stays light. A narrow binding separates blank paper from the library.
        Color.surface.overlay {
            if let cover = notebook.reading?["cover"]?.string, let image = DataURL.image(cover) {
                Image(uiImage: image).resizable().scaledToFill()
            } else if let database {
                InkThumbnail(notebook: notebook, stamp: edited ?? notebook.createdAt, database: database)
            } else {
                PaperSwatch(paper: notebook.paper)
            }
        }
        .overlay(alignment: .leading) {
            Rectangle().fill(Color(UIColor(padHex: 0x727DD6))).frame(width: asList ? 3 : 6)
        }
        .overlay(alignment: .topTrailing) {
            if notebook.isExam {
                Image(systemName: "timer").font(.caption.bold()).padding(6).background(.thinMaterial, in: .circle).padding(8)
            }
        }
        .clipShape(.rect(cornerRadius: asList ? 5 : 12))
        .overlay(RoundedRectangle(cornerRadius: asList ? 5 : 12).strokeBorder(Color.cardBorder))
        .shadow(color: .black.opacity(0.09), radius: 5, y: 3)
    }

    private var description: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(shortTitle ?? notebook.title).font(.body.weight(.semibold)).lineLimit(typeSize.isAccessibilitySize ? nil : 2)
                .accessibilityLabel(notebook.title)
            Text(subtitle).font(.footnote).foregroundStyle(Color.quiet).fixedSize(horizontal: false, vertical: true)
        }
    }

    private var subtitle: String {
        let ago = edited.map { Library.edited($0, now: Int64(Date.now.timeIntervalSince1970 * 1000)).text } ?? ""
        return [ago, pages == 1 ? "1 page" : "\(pages) pages"].filter { !$0.isEmpty }.joined(separator: " · ")
    }
}

struct FolderCard: View {
    let folder: LibraryFolder
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: folder.courseCode == nil ? "folder" : "graduationcap")
                .font(.title3.weight(.medium))
                .foregroundStyle(Color.brand)
                .frame(width: 40, height: 40)
                .background(Color.selectionFill, in: .rect(cornerRadius: 12))
            VStack(alignment: .leading, spacing: 3) {
                Text(folder.name).font(.body.weight(.semibold)).foregroundStyle(Color.primary)
                    .lineLimit(typeSize.isAccessibilitySize ? nil : 2).fixedSize(horizontal: false, vertical: true)
                if let code = folder.courseCode, !folder.name.contains(code) {
                    Text(code).font(.footnote).foregroundStyle(Color.quiet)
                }
            }
            Spacer(minLength: 0)
            Image(systemName: "chevron.right").font(.footnote.weight(.medium)).foregroundStyle(Color.quiet)
        }
        .padding(14)
        .studyCard()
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
    // NSCache is thread-safe; Swift 6 doesn't conform it to Sendable yet.
    nonisolated(unsafe) private static let cache: NSCache<NSString, UIImage> = {
        let c = NSCache<NSString, UIImage>()
        c.totalCostLimit = 32 * 1024 * 1024
        return c
    }()

    /// A `data:image/…;base64,` URL as an image (cached to avoid re-decoding on 120 Hz card swipes & scrolls).
    static func image(_ url: String) -> UIImage? {
        let key = url as NSString
        if let hit = cache.object(forKey: key) { return hit }
        guard url.hasPrefix("data:image/"), let comma = url.firstIndex(of: ","), url[..<comma].hasSuffix(";base64"),
              let data = Data(base64Encoded: String(url[url.index(after: comma)...])),
              let img = UIImage(data: data) else { return nil }
        let cost = Int(img.size.width * img.scale * img.size.height * img.scale * 4)
        cache.setObject(img, forKey: key, cost: max(1, cost))
        return img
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
