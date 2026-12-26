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

    @State private var detailID: String?

    var body: some View {
        let key = books.map { "\($0.id):\($0.reading?["reached"]?.jsNumber ?? 0)" }.joined(separator: ",")
        VStack(spacing: 0) {
            HStack(spacing: 12) {
                LibraryArrows(app: app)
                Text("Books").font(.system(size: 16, weight: .semibold))
                Spacer()
                LibrarySearch(prompt: "Titles and authors", text: $query).frame(width: 196)
                Button(action: importBook) { Label("Import book", systemImage: "tray.and.arrow.down") }
                    .buttonStyle(LibraryPill(primary: true))
            }
            .padding(.horizontal, 22).frame(height: 72).background(WindowDragArea())
            if let status = model.importStatus { HStack { ProgressView(); Text(status) } }
            if let error = model.importError {
                PadInlineError(message: error, fixTitle: "Choose again", fix: importBook).padding(.horizontal, 30)
            }
            if let detailID, let selected = shown.first(where: { $0.id == detailID }) {
                bookDetail(selected)
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 18) {
                        if books.isEmpty {
                            PadEmpty(icon: "book", title: "No books yet", message: "Import an EPUB or a PDF, or drop it here.") {
                                Button(action: importBook) { Label("Import book", systemImage: "tray.and.arrow.down") }.buttonStyle(.padPrimary)
                            }.padding(.vertical, 40)
                        } else {
                            shelf
                        }
                        if query.isEmpty && filter == "all" { classics }
                    }
                    .frame(maxWidth: 1152, alignment: .leading)
                    .padding(.horizontal, 36).padding(.top, 16).padding(.bottom, 64).frame(maxWidth: .infinity)
                }
            }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        .task(id: key) { pages = await loadPages() }
        .onChange(of: query) { _, _ in detailID = nil }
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

    private var groups: [(Library.BookState, String)] { [(.reading, "Reading"), (.unread, "Unread"), (.finished, "Finished")] }

    private var shelf: some View {
        let matches = shown
        let present = groups.filter { group in matches.contains { progress($0).state == group.0 } }
        return VStack(alignment: .leading, spacing: 22) {
            HStack {
                Text(present.first?.1 ?? "Books").modifier(LibraryHeading())
                Spacer()
                PadSelect(selection: $sort, options: [
                    ("recent", "Recently read"), ("title", "Title A–Z"),
                    ("author", "Author A–Z"), ("progress", "Furthest read")
                ], small: true).help("Sort by")
                PadSegmented(selection: $filter, items: [
                    .init(value: "all", label: "All", icon: nil, help: "All books"),
                    .init(value: "reading", label: "Reading", icon: nil, help: "In progress"),
                    .init(value: "unread", label: "Unread", icon: nil, help: "Not started"),
                    .init(value: "finished", label: "Finished", icon: nil, help: "Finished")
                ])
            }
            if matches.isEmpty {
                PadEmpty(icon: "magnifyingglass", title: "No matching books", message: "Try another title, author or reading status.") {
                    Button("Show all") { filter = "all"; query = "" }.buttonStyle(.padSecondary)
                }
            }
            ForEach(present, id: \.1) { state, label in
                if label != present.first?.1 { Text(label).modifier(LibraryHeading()).padding(.top, 14) }
                let group = matches.filter { progress($0).state == state }
                if state == .unread {
                    LazyVGrid(columns: [GridItem(.adaptive(minimum: 350), spacing: 22)], spacing: 18) {
                        ForEach(group) { book in unreadTile(book) }
                    }
                } else {
                    let cols = max(2, min(4, Int((width - 32) / 238)))
                    LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 30, alignment: .top), count: cols), spacing: 32) {
                        ForEach(group) { bookTile($0).frame(maxWidth: 187) }
                    }
                    .padding(.vertical, 25)
                    .background(Pad.slate100, in: RoundedRectangle(cornerRadius: 18))
                }
            }
        }
    }

    /// Classic novels to start with. One click puts the book on the shelf and opens it.
    @ViewBuilder
    private var classics: some View {
        let offered = ClassicBook.toAdd(books)
        if !offered.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                Text("Classic novels").modifier(LibraryHeading())
                Text("Free to read. Choose one to add it to your books.").foregroundStyle(Pad.slate500)
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 118, maximum: 150), spacing: 22, alignment: .top)], alignment: .leading, spacing: 24) {
                    ForEach(offered) { classic in classicTile(classic) }
                }
                .padding(.top, 16)
                .disabled(model.importStatus != nil)
            }
            .padding(.top, 14)
        }
    }

    private func classicTile(_ classic: ClassicBook) -> some View {
        BookTile(cover: ClassicCover(book: classic), onOpen: { add(classic) }) {
            Text(classic.title).font(Pad.smMedium).foregroundStyle(Pad.text).lineLimit(1).padding(.top, 8)
            Text(classic.author).font(Pad.xs).foregroundStyle(Pad.slate500).lineLimit(1)
        }
        .help("Add “\(classic.title)” to your books")
        .accessibilityElement(children: .combine).accessibilityAddTraits(.isButton)
        .accessibilityAction { add(classic) }
    }

    private func add(_ classic: ClassicBook) {
        guard let file = classic.file, model.importStatus == nil else { return }
        Task { if let id = await model.importFile(url: file, asBook: true) { app.openNotebook(id) } }
    }

    private func unreadTile(_ b: LibraryNotebook) -> some View {
        HStack(spacing: 23) {
            cover(b).frame(width: 100, height: 139).clipShape(RoundedRectangle(cornerRadius: 6))
                .shadow(color: Pad.shadowStrong, radius: 5, y: 3).onTapGesture { detailID = b.id }
            VStack(alignment: .leading, spacing: 6) {
                Text(b.title).font(.system(size: 17, weight: .semibold)).lineLimit(2)
                if let a = author(b) { Text(a).foregroundStyle(Pad.slate500).lineLimit(1) }
                Button("Start reading  →") { app.openNotebook(b.id) }.buttonStyle(PadRowStyle(link: true)).padding(.top, 10)
            }.frame(maxWidth: .infinity, alignment: .leading)
            MoreMenu { bookMenu(b) }
        }
        .padding(22)
        .overlay { RoundedRectangle(cornerRadius: 16).strokeBorder(Pad.border) }
        .padContextMenu { bookMenu(b) }
    }

    private func bookDetail(_ b: LibraryNotebook) -> some View {
        HStack(spacing: 15) {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 2) {
                    ForEach(groups, id: \.1) { state, label in
                        let group = shown.filter { progress($0).state == state }
                        if !group.isEmpty {
                            Text(label).font(.headline).foregroundStyle(Pad.slate500).padding(10)
                            ForEach(group) { item in
                                Button { detailID = item.id } label: {
                                    LibraryBrowserRow(title: item.title, subtitle: status(item), active: b.id == item.id) {
                                        cover(item).frame(width: 34, height: 48).clipShape(RoundedRectangle(cornerRadius: 4))
                                    } trailing: { EmptyView() }
                                }.buttonStyle(.plain).padContextMenu { bookMenu(item) }
                            }
                        }
                    }
                }
            }.frame(width: min(310, width * 0.31))
            ScrollView {
                VStack(spacing: 13) {
                    cover(b).frame(width: 240, height: 334).clipShape(RoundedRectangle(cornerRadius: 11))
                        .shadow(color: Pad.shadowStrong, radius: 14, y: 8).padding(.bottom, 17)
                    Text(b.title).modifier(LibraryHeading())
                    if let a = author(b) { Text(a).foregroundStyle(Pad.textMuted) }
                    bar(b).frame(width: 245)
                    Text(status(b)).foregroundStyle(Pad.slate500)
                    HStack {
                        Button { app.openNotebook(b.id) } label: {
                            Label(progress(b).state == .unread ? "Start reading" : "Continue reading", systemImage: "book")
                        }.buttonStyle(LibraryPill(primary: true))
                        MoreMenu { bookMenu(b) }
                    }
                    Button("Back to Books") { detailID = nil }.buttonStyle(PadRowStyle(link: true))
                }.frame(maxWidth: .infinity).padding(38)
            }.background(Pad.slate100, in: RoundedRectangle(cornerRadius: 20))
        }.padding(.leading, 20).padding(.trailing, 12).padding(.bottom, 12)
    }


    private func bookTile(_ b: LibraryNotebook) -> some View {
        BookTile(cover: cover(b), onOpen: { detailID = b.id }) {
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
        .padContextMenu { bookMenu(b) }
    }

    @ViewBuilder
    private func bookMenu(_ b: LibraryNotebook) -> some View {
        let done = progress(b).state == .finished
        let companion = b.reading?["companion"]?.bool ?? false
        Button { app.openNotebook(b.id) } label: { Label("Open", systemImage: "book") }
        Button { app.openOnIPad(notebook: b.id, section: nil) } label: { Label("Open on the iPad", systemImage: "ipad.landscape") }
        Button { detailID = b.id } label: { Label("Book details", systemImage: "info.circle") }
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
        Button(role: .destructive) { onDelete([b.id]) } label: { Label("Delete", systemImage: "trash") }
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

private struct ClassicCover: View {
    let book: ClassicBook
    @State private var image: NSImage?
    var body: some View {
        ZStack {
            Pad.slate100
            if let image { Image(nsImage: image).resizable().aspectRatio(contentMode: .fill) }
        }
        .task { if image == nil { image = book.cover.flatMap(NSImage.init(contentsOf:)) } }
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
        LibraryCover(title: title, subtitle: author ?? "padSync", style: LibraryPersonalization.index(id))
    }
}
