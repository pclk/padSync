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
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                header.padding(.bottom, 24)
                if books.isEmpty {
                    emptyShelf
                } else {
                    toolbar.padding(.bottom, 16)
                    let shown = self.shown
                    if shown.isEmpty {
                        PadEmpty(icon: "magnifyingglass", title: "No books match “\(query)”", message: "Searched titles and authors.") {
                            Button("Clear search") { query = "" }.buttonStyle(.padSecondary)
                        }
                    } else {
                        // Grouped by reading state (P-39): Reading, Unread, Finished, each only when it has books.
                        let cols = windowWidth >= 1280 ? 5 : windowWidth >= 1024 ? 4 : windowWidth >= 640 ? 3 : 2
                        VStack(alignment: .leading, spacing: 28) {
                            ForEach([(Library.BookState.reading, "Reading"), (.unread, "Unread"), (.finished, "Finished")], id: \.1) { state, label in
                                let group = shown.filter { progress($0).state == state }
                                if !group.isEmpty {
                                    VStack(alignment: .leading, spacing: 12) {
                                        Text(label).font(Pad.font(Pad.body, .semibold)).foregroundStyle(Pad.textBody)
                                        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 16, alignment: .top), count: cols), alignment: .leading, spacing: 24) {
                                            ForEach(group) { bookTile($0) }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            .frame(maxWidth: 1152, alignment: .leading)
            .padding(.horizontal, 32)
            .padding(.top, 36)
            .padding(.bottom, 64)
            .frame(maxWidth: .infinity)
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

    private var windowWidth: CGFloat { width + 256 }

    // MARK: Pieces

    private var header: some View {
        HStack(alignment: .bottom) {
            VStack(alignment: .leading, spacing: 4) {
                Text("Books").font(Pad.font(Pad.largeTitle, .semibold)).tracking(-0.4).foregroundStyle(Pad.text)
            }
            Spacer()
            // One Import action (P-39), with the tray icon used for Import everywhere (L-015).
            if !books.isEmpty {
                Button(action: importBook) { Label("Import…", systemImage: "tray.and.arrow.down") }.buttonStyle(.padSecondary)
            }
        }
    }

    private var emptyShelf: some View {
        PadEmpty(icon: "book", title: "No books yet", message: "Import an EPUB or a PDF, or drop it here.") {
            Button(action: importBook) { Label("Import…", systemImage: "tray.and.arrow.down") }.buttonStyle(.padPrimary)
        }
        .padding(.top, 8)
    }

    private var toolbar: some View {
        HStack(spacing: 8) {
            PadField(placeholder: "Search titles and authors…", text: $query, icon: "magnifyingglass").frame(maxWidth: 384)
            Spacer(minLength: 8)
            PadSelect(selection: $sort, options: [
                ("recent", "Recently read"), ("title", "Title A–Z"),
                ("author", "Author A–Z"), ("progress", "Furthest read")
            ], small: true)
            .help("Sort by")
        }
        .padding(.vertical, 10)
    }

    private func continueCard(_ b: LibraryNotebook) -> some View {
        HStack(spacing: 20) {
            cover(b)
                .frame(width: 96, height: 144)
                .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                .shadow(color: Pad.shadow, radius: 2, y: 1)
                .onTapGesture { app.openNotebook(b.id) }
            VStack(alignment: .leading, spacing: 0) {
                Text("CONTINUE READING").font(Pad.font(12, .semibold)).tracking(0.6).foregroundStyle(Pad.textFaint)
                Text(b.title).font(Pad.font(18, .semibold)).foregroundStyle(Pad.text).lineLimit(1).padding(.top, 4)
                if let a = author(b) { Text(a).font(Pad.sm).foregroundStyle(Pad.slate500).lineLimit(1) }
                Text(status(b)).font(Pad.sm).foregroundStyle(Pad.textMuted).lineLimit(1).padding(.top, 8)
                bar(b).frame(maxWidth: 448).padding(.top, 8)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Button { app.openNotebook(b.id) } label: { Label("Continue", systemImage: "book") }.buttonStyle(.padPrimary)
        }
        .padding(16)
        .padCard()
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
    private static let colors: [UInt32] = [0x7C2D12, 0x1E3A8A, 0x14532D, 0x581C87, 0x713F12, 0x134E4A, 0x831843, 0x334155]
    var body: some View {
        var h: UInt32 = 0
        for c in id.utf16 { h = h &* 31 &+ UInt32(c) }
        return ZStack(alignment: .topLeading) {
            Color(nsColor: NSColor(hex: Self.colors[Int(h % UInt32(Self.colors.count))]))
            Rectangle().fill(.white.opacity(0.2)).frame(width: 1).padding(.leading, 8)
            VStack(alignment: .leading) {
                Text(title).font(.custom("Iowan Old Style", size: 15).weight(.semibold)).lineLimit(5).foregroundStyle(.white)
                Spacer()
                if let author {
                    Text(author.uppercased()).font(Pad.font(11)).tracking(0.6).lineLimit(2).foregroundStyle(.white.opacity(0.75))
                }
            }
            .padding(12)
        }
    }
}
