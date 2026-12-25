import SwiftUI

/// New notebook: a title and the paper, from the ready-made combinations the web offers
/// (`PAPER_PRESETS` in src/lib/paper.ts). The last choice is the next default.
struct NewNotebookSheet: View {
    let create: (String, JSONValue?) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var title = ""
    @AppStorage("padsync.newNotebook.preset") private var presetIndex = -1

    struct Preset: Hashable { let label: String; let template: String; let color: String; let weight: String; let size: String }
    static let presets: [Preset] = [
        .init(label: "Lecture notes", template: "college", color: "ivory", weight: "normal", size: "a4-portrait"),
        .init(label: "Problem sets", template: "grid", color: "white", weight: "normal", size: "screen"),
        .init(label: "Bullet journal", template: "dots-small", color: "ivory", weight: "normal", size: "a4-portrait"),
        .init(label: "Cornell notes", template: "cornell", color: "white", weight: "normal", size: "letter-portrait"),
        .init(label: "Engineering pad", template: "graph", color: "green", weight: "normal", size: "letter-portrait"),
        .init(label: "Legal pad", template: "legal", color: "yellow", weight: "normal", size: "legal-portrait"),
        .init(label: "Sketchbook", template: "plain", color: "ivory", weight: "normal", size: "square"),
        .init(label: "Whiteboard", template: "plain", color: "white", weight: "normal", size: "wide"),
        .init(label: "3D sketching", template: "isometric", color: "white", weight: "faint", size: "a4-landscape"),
        .init(label: "Handwriting practice", template: "handwriting", color: "white", weight: "normal", size: "screen"),
        .init(label: "Sheet music", template: "music", color: "ivory", weight: "normal", size: "a4-portrait"),
        .init(label: "To-do list", template: "checklist", color: "white", weight: "normal", size: "tall"),
    ]

    private var paper: JSONValue? {
        guard Self.presets.indices.contains(presetIndex) else { return nil }
        let p = Self.presets[presetIndex]
        return .object(["template": .string(p.template), "color": .string(p.color), "weight": .string(p.weight), "size": .string(p.size)])
    }

    var body: some View {
        NavigationStack {
            Form {
                Section { TextField("Title", text: $title).font(.title3) }
                Section("Paper") {
                    LazyVGrid(columns: [GridItem(.adaptive(minimum: 110), spacing: 12)], spacing: 12) {
                        option(index: -1, label: "Dotted", paper: nil)
                        ForEach(Array(Self.presets.enumerated()), id: \.offset) { i, p in
                            option(index: i, label: p.label, paper: .object(["template": .string(p.template), "color": .string(p.color), "weight": .string(p.weight)]))
                        }
                    }
                    .padding(.vertical, 6)
                }
            }
            .scrollContentBackground(.hidden)
            .background(Color.chrome)
            .navigationTitle("New notebook")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) { Button("Create") { create(title.trimmingCharacters(in: .whitespaces), paper) }.bold() }
            }
        }
    }

    private func option(index: Int, label: String, paper: JSONValue?) -> some View {
        Button { presetIndex = index } label: {
            VStack(spacing: 6) {
                PaperSwatch(paper: paper).frame(height: 70).clipShape(.rect(cornerRadius: 8))
                    .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(presetIndex == index ? Color.brand : Color.secondary.opacity(0.25), lineWidth: presetIndex == index ? 3 : 1))
                    .overlay(alignment: .topTrailing) {
                        if presetIndex == index {
                            Image(systemName: "checkmark.circle.fill")
                                .symbolRenderingMode(.palette).foregroundStyle(.white, Color(UIColor(padHex: 0x4755D4)))
                                .padding(6).accessibilityHidden(true)
                        }
                    }
                Text(label).font(.caption.weight(.medium)).foregroundStyle(.primary).lineLimit(2)
            }
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(presetIndex == index ? .isSelected : [])
    }
}

/// The Books shelf: covers, progress, opened in the margin-writing editor.
struct BooksView: View {
    @Environment(AppModel.self) private var model
    let library: LibraryModel
    @State private var importing = false
    @State private var toast: UndoToast?

    /// A shelf change with Undo (plan 6.2): the reading state before it is written back.
    private func undoable(_ id: String, _ message: String, _ change: () throws -> Void) {
        guard let before = library.readingState(id) else { return }
        do { try change() } catch { return }
        toast = UndoToast(message: message) { try? library.restoreReading(id, before) }
    }

    var body: some View {
        let books = library.books
        ScrollView {
            if library.snapshot.loaded && books.isEmpty {
                ContentUnavailableView {
                    Label("No books yet", systemImage: "books.vertical")
                } description: {
                    Text("Read an EPUB or PDF with space to write in the margins.")
                } actions: {
                    Button("Import book", systemImage: "square.and.arrow.down") { importing = true }
                        .buttonStyle(.borderedProminent).controlSize(.large)
                }
                .padding(.vertical, 48)
            }
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 174, maximum: 228), spacing: 20)], alignment: .leading, spacing: 28) {
                ForEach(books) { b in
                    let progress = b.reading.map { Library.bookProgress($0, total: library.snapshot.pages[b.id] ?? 0) }
                    VStack(alignment: .leading, spacing: 8) {
                        Group {
                            if let cover = b.reading?["cover"]?.string, let image = DataURL.image(cover) {
                                Image(uiImage: image).resizable().scaledToFill()
                            } else {
                                ZStack {
                                    LinearGradient(colors: [Color(UIColor(padHex: 0x515FBA)), Color(UIColor(padHex: 0x272E60))], startPoint: .topLeading, endPoint: .bottomTrailing)
                                    Text(b.title).font(.headline).foregroundStyle(.white).multilineTextAlignment(.center).padding(10)
                                }
                            }
                        }
                        .frame(height: 220).frame(maxWidth: .infinity).clipShape(.rect(cornerRadius: 8))
                        .overlay(alignment: .leading) {
                            Rectangle().fill(.black.opacity(0.12)).frame(width: 2).padding(.leading, 8)
                        }
                        .shadow(color: .black.opacity(0.1), radius: 3, y: 2)
                        Text(b.title).font(.subheadline.weight(.semibold)).lineLimit(2)
                        if let author = b.reading?["author"]?.string { Text(author).font(.caption).foregroundStyle(.secondary).lineLimit(1) }
                        if let progress {
                            switch progress.state {
                            case .finished: Text("Finished").font(.caption).foregroundStyle(.green)
                            case .unread: Text("Not started").font(.caption).foregroundStyle(.secondary)
                            case .reading: ProgressView(value: progress.fraction).tint(Color.brand)
                            }
                        }
                    }
                    .padding(12)
                    .studyCard()
                    .contentShape(Rectangle())
                    .accessibilityElement(children: .combine)
                    .accessibilityAddTraits(.isButton)
                    .onTapGesture { model.open(notebook: b.id) }
                    .contextMenu {
                        if progress?.state == .finished {
                            Button {
                                // Read again (plan 6.2): the spoiler line goes back to the start and the
                                // book opens at page 1; annotation layers stay.
                                undoable(b.id, "Reading again") { try library.setFinished(b.id, false) }
                                model.open(notebook: b.id, at: library.firstSection(b.id).map { RouteTarget(sectionId: $0) })
                            } label: { Label("Read again", systemImage: "arrow.counterclockwise") }
                        } else {
                            Button { undoable(b.id, "Marked finished") { try library.setFinished(b.id, true) } } label: { Label("Mark as finished", systemImage: "checkmark") }
                        }
                        let companion = b.reading?["companion"]?.bool ?? false
                        Button { try? library.setCompanion(b.id, !companion) } label: {
                            Label(companion ? "Turn off reading companion" : "Turn on reading companion", systemImage: "sparkles")
                        }
                        Button { undoable(b.id, "Moved to notebooks") { try library.setOnShelf(b.id, false) } } label: { Label("Move to notebooks", systemImage: "book.closed") }
                        Button(role: .destructive) { _ = try? library.delete([b.id]) } label: { Label("Delete", systemImage: "trash") }
                    }
                }
            }
            .padding(24)
            if library.snapshot.loaded { classics(ClassicBook.toAdd(books)) }
        }
        .overlay(alignment: .bottom) { UndoToastView(toast: $toast) }
        .background(Color.chrome)
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button { importing = true } label: { Label("Import", systemImage: "square.and.arrow.down") }
            }
        }
        .fileImporter(isPresented: $importing, allowedContentTypes: Importer.contentTypes, allowsMultipleSelection: true) { result in
            if case .success(let urls) = result { model.importFiles(urls, folder: nil, asBook: true) }
        }
    }

    /// Novels to start with (ClassicBook), under your own books until you add them.
    @ViewBuilder private func classics(_ offered: [ClassicBook]) -> some View {
        if !offered.isEmpty {
            VStack(alignment: .leading, spacing: 16) {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Classic novels").font(.title3.weight(.semibold)).accessibilityAddTraits(.isHeader)
                    Text("Free to read. Tap one to add it to your books.").font(.subheadline).foregroundStyle(Color.quiet)
                }
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 132, maximum: 168), spacing: 20, alignment: .top)], alignment: .leading, spacing: 24) {
                    ForEach(offered) { classic in
                        Button { if let file = classic.file { model.importFiles([file], folder: nil, asBook: true) } } label: { ClassicTile(book: classic) }
                            .buttonStyle(.plain)
                            .accessibilityLabel("\(classic.title), \(classic.author)")
                            .accessibilityHint("Adds it to your books")
                    }
                }
                .disabled(model.importer.status != nil)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 24).padding(.bottom, 32)
        }
    }
}

private struct ClassicTile: View {
    let book: ClassicBook
    @State private var cover: UIImage?

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Color.surface
                .aspectRatio(2 / 3, contentMode: .fit)
                .overlay { if let cover { Image(uiImage: cover).resizable().scaledToFill() } }
                .clipShape(.rect(cornerRadius: 8))
                .shadow(color: .black.opacity(0.12), radius: 4, y: 2)
            Text(book.title).font(.subheadline.weight(.semibold)).foregroundStyle(Color.primary).lineLimit(2).padding(.top, 2)
            Text(book.author).font(.caption).foregroundStyle(Color.quiet).lineLimit(1)
        }
        .contentShape(.rect)
        .task {
            guard let url = book.cover else { return }
            cover = await UIImage(contentsOfFile: url.path)?.byPreparingForDisplay()
        }
    }
}

/// Recently deleted (plan 6.7, new on iOS): what was deleted in the last 30 days, to bring back.
struct RecentlyDeletedView: View {
    let library: LibraryModel

    var body: some View {
        List {
            if library.snapshot.deleted.isEmpty {
                ContentUnavailableView("Nothing deleted", systemImage: "trash", description: Text("Deleted notebooks and folders stay here for 30 days."))
            }
            ForEach(library.snapshot.deleted) { item in
                HStack {
                    Image(systemName: item.isFolder ? "folder" : "book.closed").foregroundStyle(.secondary)
                    VStack(alignment: .leading) {
                        Text(item.name)
                        Text("Deleted \(Date(timeIntervalSince1970: Double(item.deletedAt) / 1000).formatted(.relative(presentation: .named)))")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer()
                    Button("Restore") { try? library.restore(item.id) }.buttonStyle(.bordered)
                }
            }
        }
        .navigationTitle("Recently deleted")
    }
}

/// The folders you archived (LibraryArchive on the Mac): look inside one, or bring it back. The iPhone only looks.
struct ArchiveView: View {
    @Environment(AppModel.self) private var model
    let library: LibraryModel
    let open: (String) -> Void

    var body: some View {
        List {
            if library.snapshot.archived.isEmpty {
                ContentUnavailableView("Nothing archived", systemImage: "archivebox",
                    description: Text("Touch and hold a folder on your iPad and choose Archive when you're done with it."))
            } else {
                Section {
                    ForEach(library.snapshot.archived) { f in
                        HStack {
                            Button { open(f.id) } label: {
                                Label(f.name, systemImage: f.courseCode == nil ? "folder" : "graduationcap")
                                    .frame(maxWidth: .infinity, alignment: .leading).contentShape(.rect)
                            }
                            .buttonStyle(.plain)
                            if !model.isPhone {
                                Button("Unarchive") { try? library.setArchived(f.id, false) }.buttonStyle(.bordered)
                            }
                        }
                    }
                } footer: {
                    Text("Hidden from Library and search. Their cards stay in review.")
                }
            }
        }
        .navigationTitle("Archive")
    }
}
