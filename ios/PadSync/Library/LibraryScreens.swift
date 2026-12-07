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
                Text(label).font(.caption).foregroundStyle(.primary).lineLimit(1)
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

    var body: some View {
        let books = library.books
        ScrollView {
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 150, maximum: 190), spacing: 24)], alignment: .leading, spacing: 28) {
                ForEach(books) { b in
                    let progress = b.reading.map { Library.bookProgress($0, total: library.snapshot.pages[b.id] ?? 0) }
                    VStack(alignment: .leading, spacing: 8) {
                        Group {
                            if let cover = b.reading?["cover"]?.string, let image = DataURL.image(cover) {
                                Image(uiImage: image).resizable().scaledToFill()
                            } else {
                                ZStack {
                                    LinearGradient(colors: [Color.brand.opacity(0.7), Color.brand], startPoint: .top, endPoint: .bottom)
                                    Text(b.title).font(.headline).foregroundStyle(.white).multilineTextAlignment(.center).padding(10)
                                }
                            }
                        }
                        .frame(height: 220).frame(maxWidth: .infinity).clipShape(.rect(cornerRadius: 8))
                        .shadow(color: .black.opacity(0.15), radius: 6, y: 3)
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
                    .onTapGesture { model.open(notebook: b.id) }
                    .contextMenu {
                        if progress?.state == .finished {
                            Button { try? library.setFinished(b.id, false) } label: { Label("Read again", systemImage: "arrow.counterclockwise") }
                        } else {
                            Button { try? library.setFinished(b.id, true) } label: { Label("Mark as finished", systemImage: "checkmark") }
                        }
                        Button { try? library.setOnShelf(b.id, false) } label: { Label("Move to notebooks", systemImage: "book.closed") }
                        Button(role: .destructive) { _ = try? library.delete([b.id]) } label: { Label("Delete", systemImage: "trash") }
                    }
                }
            }
            .padding(24)
            if library.snapshot.loaded && books.isEmpty {
                ContentUnavailableView("No books yet", systemImage: "books.vertical", description: Text("Import an EPUB, or a PDF to read with a notes margin."))
                    .padding(.top, 60)
            }
        }
        .background(Color(uiColor: .systemGroupedBackground))
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button { importing = true } label: { Label("Import", systemImage: "square.and.arrow.down") }
            }
        }
        .fileImporter(isPresented: $importing, allowedContentTypes: Importer.contentTypes, allowsMultipleSelection: true) { result in
            if case .success(let urls) = result { model.importFiles(urls, folder: nil, asBook: true) }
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
