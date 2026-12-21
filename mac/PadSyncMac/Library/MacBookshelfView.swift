import AppKit
import GRDB
import PadData
import PadModel
import SwiftUI
import UniformTypeIdentifiers

/// The Books shelf (src/components/Bookshelf.tsx): Continue reading, search titles and authors,
/// All / Reading / Not started / Finished, four sorts, and covers with how far you've read.
struct MacBookshelfView: View {
    @Bindable var app: MacAppModel
    let onDelete: ([String]) -> Void
    let onRename: (String) -> Void
    let showToast: (String, MacLibraryModel.Undo?) -> Void

    @State private var query = ""
    @State private var filter = "all"
    @AppStorage("padsync.books.sort") private var sort = "recent"
    @State private var pages: [String: Pages] = [:]
    @State private var width: CGFloat = 1100
    @State private var fileDrop = false

    struct Pages: Sendable, Equatable {
        var place: String
        var hasPdf: Bool
        var picture: String?
    }

    private var model: MacLibraryModel { app.library }
    private var books: [LibraryNotebook] { model.snapshot.books }
    private var now: Int64 { Int64(Date.now.timeIntervalSince1970 * 1000) }

    var body: some View {
        let key = books.map { "\($0.id):\($0.reading?["reached"]?.jsNumber ?? 0)" }.joined(separator: ",")
        VStack(spacing: 0) {
            header
            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    if books.isEmpty {
                        emptyShelf
                    } else {
                        toolbar
                        let results = shown
                        if results.isEmpty {
                            PadEmpty(icon: "magnifyingglass", title: "No matching books", message: "Try another title, author or reading status.") {
                                Button("Show all books") { query = ""; filter = "all" }.buttonStyle(.padSecondary)
                            }
                        }
                        ForEach([Library.BookState.reading, .unread, .finished], id: \.rawValue) { state in
                            let group = results.filter { progress($0).state == state }
                            if !group.isEmpty {
                                shelf(state, group)
                            }
                        }
                    }
                }.frame(maxWidth: 1152, alignment: .leading).padding(.horizontal, 32)
                    .padding(.top, 18).padding(.bottom, 64).frame(maxWidth: .infinity)
            }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        .task(id: key) { pages = await loadPages() }
        .onDrop(of: [.fileURL], isTargeted: $fileDrop) { providers in
            LibraryDrag.handle(providers, onItems: { _ in }, onFiles: { urls in
                Task { for url in urls { _ = await model.importFile(url: url, asBook: true) } }
            })
        }
        .overlay {
            if fileDrop {
                RoundedRectangle(cornerRadius: 16).strokeBorder(Pad.brand500, style: StrokeStyle(lineWidth: 2, dash: [8]))
                    .background(Pad.brand500.opacity(0.06), in: RoundedRectangle(cornerRadius: 16)).padding(12).allowsHitTesting(false)
            }
        }
    }

    private var header: some View {
        HStack(spacing: 14) {
            LibraryArrows(app: app)
            Text("Books").font(Pad.baseMedium)
            Spacer()
            PadField(placeholder: "Titles and authors", text: $query, icon: "magnifyingglass").frame(maxWidth: 238)
            if !books.isEmpty {
                Divider().frame(height: 20)
                Button(action: importBook) { Label("Import book", systemImage: "tray.and.arrow.down") }.buttonStyle(.padPrimary)
            }
        }.padding(.horizontal, 26).frame(height: 72).background(WindowDragArea())
    }

    private func shelf(_ state: Library.BookState, _ group: [LibraryNotebook]) -> some View {
        let reading = state == .reading
        let cols = reading ? (width > 980 ? 4 : width > 750 ? 3 : 2) : (width > 770 ? 2 : 1)
        return VStack(alignment: .leading, spacing: 18) {
            if !reading { Text(state == .unread ? "Unread" : "Finished").font(Pad.font(20, .semibold)) }
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 24, alignment: .top), count: cols), spacing: 20) {
                ForEach(group) { b in
                    if reading { bookTile(b) } else { compactBook(b) }
                }
            }.padding(reading ? 28 : 0)
                .background(reading ? Pad.slate50 : Color.clear, in: RoundedRectangle(cornerRadius: 18))
        }
    }

    private func compactBook(_ b: LibraryNotebook) -> some View {
        HStack(spacing: 22) {
            cover(b).frame(width: 96, height: 136).clipShape(RoundedRectangle(cornerRadius: 6))
                .shadow(color: Pad.shadow, radius: 6, y: 4).onTapGesture { app.openNotebook(b.id) }
            VStack(alignment: .leading, spacing: 8) {
                Text(b.title).font(Pad.baseMedium).lineLimit(2)
                if let a = author(b) { Text(a).font(Pad.sm).foregroundStyle(Pad.textMuted).lineLimit(1) }
                Button(progress(b).state == .finished ? "Open book →" : "Start reading →") { app.openNotebook(b.id) }
                    .buttonStyle(.plain).foregroundStyle(Pad.brand700).padding(.top, 12)
            }
            Spacer()
            MoreMenu { bookMenu(b) }
        }.padding(22).padCard().contextMenu { bookMenu(b) }
    }

    private var emptyShelf: some View {
        PadEmpty(icon: "book", title: "No books yet", message: "Import an EPUB or a PDF, or drop it here.") {
            Button(action: importBook) { Label("Import…", systemImage: "tray.and.arrow.down") }.buttonStyle(.padPrimary)
        }
        .padding(.top, 8)
    }

    private var toolbar: some View {
        HStack(spacing: 14) {
            Text(shown.contains { progress($0).state == .reading } ? "Reading" : "Books")
                .font(Pad.font(26, .semibold)).tracking(-0.5)
            Spacer()
            Menu {
                Picker("Sort books", selection: $sort) {
                    Text("Recently read").tag("recent")
                    Text("Title A–Z").tag("title")
                    Text("Author A–Z").tag("author")
                    Text("Furthest read").tag("progress")
                }
            } label: { Image(systemName: "arrow.up.arrow.down") }.menuStyle(.borderlessButton).fixedSize().help("Sort books")
            PadSegmented(selection: $filter, items: [
                .init(value: "all", label: "All", icon: nil, help: "All books"),
                .init(value: "reading", label: "Reading", icon: nil, help: "Currently reading"),
                .init(value: "unread", label: "Unread", icon: nil, help: "Not started"),
                .init(value: "finished", label: "Finished", icon: nil, help: "Finished")
            ])
        }
    }

    private func bookTile(_ b: LibraryNotebook) -> some View {
        BookTile(cover: cover(b), onOpen: { app.openNotebook(b.id) }) {
            bar(b).padding(.top, 8)
            HStack(alignment: .top, spacing: 4) {
                VStack(alignment: .leading, spacing: 1) {
                    Text(b.title).font(Pad.smMedium).foregroundStyle(Pad.text).lineLimit(1).help(b.title)
                    if let a = author(b) { Text(a).font(Pad.xs).foregroundStyle(Pad.slate500).lineLimit(1) }
                    Text(status(b)).font(Pad.xs).foregroundStyle(Pad.slate500).lineLimit(1)
                        .help(Library.edited(lastRead(b), now: now).text.replacingOccurrences(of: "Edited", with: "Read"))
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                MoreMenu { bookMenu(b) }.offset(x: 6)
            }
            .padding(.top, 6)
        }
        .contextMenu { bookMenu(b) }
    }

    @ViewBuilder
    private func bookMenu(_ b: LibraryNotebook) -> some View {
        let done = progress(b).state == .finished
        let companion = b.reading?["companion"]?.bool ?? false
        Button { app.openNotebook(b.id) } label: { Label("Open", systemImage: "book") }
        Button { app.openWeb("/notebook?id=\(b.id)", title: "Web Editor") } label: { Label("Open in Web Editor", systemImage: "globe") }
        Button { onRename(b.id) } label: { Label("Rename…", systemImage: "pencil") }
        Divider()
        if done {
            Button { model.updateReading(b.id) { $0["finishedAt"] = nil; $0["reached"] = .int(0) } } label: { Label("Read Again", systemImage: "arrow.counterclockwise") }
        } else {
            Button {
                let total = model.snapshot.pages[b.id] ?? 1
                model.updateReading(b.id) { r in
                    r["finishedAt"] = .int(Int64(Date.now.timeIntervalSince1970 * 1000))
                    r["reached"] = .double(max(r["reached"]?.jsNumber ?? 0, Double(total - 1)))
                }
            } label: { Label("Mark as Finished", systemImage: "checkmark") }
        }
        Button { model.updateReading(b.id) { $0["companion"] = .bool(!companion) } } label: {
            Label(companion ? "Turn Off the Reading Companion" : "Turn On the Reading Companion", systemImage: "sparkles")
        }
        Button { app.exportNotebooksVectorPDF([b.id]) } label: { Label("Export as PDF…", systemImage: "arrow.down.doc") }
        Button {
            let undo = model.setShelf([b.id], false)
            showToast("Moved “\(b.title)” to notebooks", undo)
        } label: { Label("Move to Notebooks", systemImage: "book.closed") }
        Divider()
        Button(role: .destructive) { onDelete([b.id]) } label: { Label("Delete…", systemImage: "trash") }
    }

    @ViewBuilder
    private func cover(_ b: LibraryNotebook) -> some View {
        let p = pages[b.id]
        if let src = b.reading?["cover"]?.string ?? p?.picture {
            CachedDataURICover(bookId: b.id, src: src, title: b.title, author: author(b))
        } else if p?.hasPdf == true {
            NotebookThumbView(thumbs: app.thumbs, notebookId: b.id, stamp: model.snapshot.thumbStamps[b.id] ?? b.createdAt, kind: .cover)
        } else {
            MadeCover(id: b.id, title: b.title, author: author(b))
        }
    }

    private func bar(_ b: LibraryNotebook) -> some View {
        let p = progress(b)
        return GeometryReader { geo in
            ZStack(alignment: .leading) {
                Capsule().fill(Pad.slate100)
                Capsule().fill(p.state == .finished ? Pad.emerald500 : Pad.accent)
                    .frame(width: geo.size.width * max(p.fraction, p.state == .reading ? 0.02 : 0))
            }
        }
        .frame(height: 4)
        .help("How far you've read \(b.title)")
    }

    // MARK: Data

    private func author(_ b: LibraryNotebook) -> String? {
        let a = b.reading?["author"]?.string ?? ""
        return a.isEmpty ? nil : a
    }
    private func lastRead(_ b: LibraryNotebook) -> Int64 { max(model.opened[b.id] ?? 0, model.snapshot.edited[b.id] ?? b.createdAt) }
    private func progress(_ b: LibraryNotebook) -> (fraction: Double, state: Library.BookState) {
        Library.bookProgress(b.reading ?? .null, total: model.snapshot.pages[b.id] ?? 0, opened: model.opened[b.id] != nil)
    }
    private func status(_ b: LibraryNotebook) -> String {
        let p = progress(b)
        let n = model.snapshot.pages[b.id] ?? 0
        switch p.state {
        case .finished: return "Finished"
        case .unread: return "Not started · \(plural(n, "page"))"
        case .reading: return "\(Int((p.fraction * 100).rounded()))% · \(pages[b.id]?.place ?? "…")"
        }
    }

    private var current: LibraryNotebook? {
        guard query.isEmpty, filter == "all" else { return nil }
        return books.filter { progress($0).state == .reading }.max { lastRead($0) < lastRead($1) }
    }

    private var shown: [LibraryNotebook] {
        let term = query.trimmingCharacters(in: .whitespaces).lowercased()
        return books
            .filter { term.isEmpty || $0.title.lowercased().contains(term) || (author($0) ?? "").lowercased().contains(term) }
            .filter { filter == "all" || progress($0).state.rawValue == filter }
            .sorted { a, b in
                switch sort {
                case "title": return a.title.localizedStandardCompare(b.title) == .orderedAscending
                case "author":
                    let x = author(a) ?? "\u{FFFF}", y = author(b) ?? "\u{FFFF}"
                    return x != y ? x.localizedStandardCompare(y) == .orderedAscending : a.title.localizedStandardCompare(b.title) == .orderedAscending
                case "progress": return progress(a).fraction > progress(b).fraction
                default: return lastRead(a) > lastRead(b)
                }
            }
    }

    private func loadPages() async -> [String: Pages] {
        let ids = books.map { ($0.id, Int($0.reading?["reached"]?.jsNumber ?? 0)) }
        guard !ids.isEmpty else { return [:] }
        let bookIdList = ids.map(\.0)
        return (try? await model.database.writer.read { db -> [String: Pages] in
            let placeholders = Array(repeating: "?", count: bookIdList.count).joined(separator: ",")
            let allSecs = try Entity.fetchAll(
                db,
                sql: "SELECT * FROM entity WHERE kind = 'section' AND deleted = 0 AND notebookId IN (\(placeholders))",
                arguments: StatementArguments(bookIdList)
            )
            let grouped = Dictionary(grouping: allSecs, by: \.notebookId)
            var out: [String: Pages] = [:]
            out.reserveCapacity(ids.count)
            for (id, reachedRaw) in ids {
                guard let rawSecs = grouped[id], !rawSecs.isEmpty else { continue }
                let secs = rawSecs.sorted { ($0.data["order"]?.double ?? 0) < ($1.data["order"]?.double ?? 0) }
                let reached = min(secs.count - 1, max(0, reachedRaw))
                let first = secs[0].data
                let picture = first["blocks"]?.array?.first { $0["type"]?.string == "image" }?["src"]?.string
                out[id] = Pages(place: Self.placeOf(secs[reached].data, index: reached), hasPdf: first["pdf"]?.object != nil, picture: picture)
            }
            return out
        }) ?? [:]
    }

    /// Where a reader is (`placeOf`): the chapter, a PDF page, a section's title.
    nonisolated static func placeOf(_ d: JSONValue, index: Int) -> String {
        if let chapter = d["chapter"]?.string, !chapter.isEmpty {
            if let part = d["part"]?.jsNumber { return "\(chapter) (part \(Int(part) + 1))" }
            return chapter
        }
        if let page = d["pdf"]?["page"]?.jsNumber { return "PDF page \(Int(page))" }
        let t = d["title"]?.string?.trimmingCharacters(in: .whitespaces) ?? ""
        return t.isEmpty ? "section \(index + 1)" : t
    }

    private func importBook() {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = true
        panel.allowedContentTypes = [.pdf, UTType(filenameExtension: "epub") ?? .data]
        guard panel.runModal() == .OK else { return }
        Task { for url in panel.urls { _ = await model.importFile(url: url, asBook: true) } }
    }
}

private struct BookTile<Cover: View, Footer: View>: View {
    let cover: Cover
    let onOpen: () -> Void
    @ViewBuilder let footer: Footer
    @State private var hovering = false
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            cover
                .aspectRatio(2 / 3, contentMode: .fit)
                .frame(maxWidth: .infinity)
                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                .shadow(color: hovering ? Pad.shadowStrong : Pad.shadow, radius: hovering ? 6 : 2, y: hovering ? 4 : 1)
                .offset(y: hovering ? -2 : 0)
                .animation(.easeOut(duration: 0.12), value: hovering)
                .onHover { hovering = $0 }
                .onTapGesture(perform: onOpen)
            footer
        }
    }
}

/// Off-main-thread cached decoder for inline base64 book covers so Bookshelf `body` passes never
/// synchronously decode megabytes of JPEG/PNG data on MainActor.
private final class BookCoverCache: @unchecked Sendable {
    static let shared = BookCoverCache()
    private let cache: NSCache<NSString, CGImage> = {
        let c = NSCache<NSString, CGImage>()
        c.countLimit = 128
        c.totalCostLimit = 64 * 1024 * 1024
        return c
    }()

    func key(bookId: String, src: String) -> NSString {
        "\(bookId):\(src.count):\(src.prefix(48)):\(src.suffix(24))" as NSString
    }

    func cached(bookId: String, src: String) -> CGImage? {
        cache.object(forKey: key(bookId: bookId, src: src))
    }

    func store(_ img: CGImage, bookId: String, src: String) {
        let cost = max(1, img.bytesPerRow * img.height)
        cache.setObject(img, forKey: key(bookId: bookId, src: src), cost: cost)
    }
}

private struct CachedDataURICover: View {
    let bookId: String
    let src: String
    let title: String
    let author: String?
    @State private var decoded: CGImage?

    var body: some View {
        let img = decoded ?? BookCoverCache.shared.cached(bookId: bookId, src: src)
        Group {
            if let img {
                Image(decorative: img, scale: 1).resizable().aspectRatio(contentMode: .fill)
            } else {
                MadeCover(id: bookId, title: title, author: author)
            }
        }
        .task(id: "\(bookId):\(src.count)") {
            if let hit = BookCoverCache.shared.cached(bookId: bookId, src: src) {
                if decoded == nil { decoded = hit }
                return
            }
            let capturedSrc = src
            let capturedId = bookId
            let cg = await Task.detached(priority: .userInitiated) {
                QuartzRenderer.decodeDataURIImage(capturedSrc)
            }.value
            if let cg {
                BookCoverCache.shared.store(cg, bookId: capturedId, src: capturedSrc)
                decoded = cg
            }
        }
    }
}

/// A cover made from the title when the book has none (the web's `COVERS` colours).
private struct MadeCover: View {
    let id: String
    let title: String
    let author: String?
    var body: some View {
        LibraryCover(title: title, subtitle: author ?? "", style: LibraryCover.seed(id))
    }
}
