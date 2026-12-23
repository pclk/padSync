import Foundation

// The library's pure logic, ported from src/lib/library.ts and src/lib/reading.ts (the shelf and
// book progress). Goldens: tests/golden/library.golden.ts.

/// A notebook as the library lists it.
public struct LibraryNotebook: Sendable, Hashable, Identifiable {
    public var id: String
    public var title: String
    public var createdAt: Int64
    public var folderId: String?
    public var reading: JSONValue?
    /// The paper new pages get (`NotebookData.paper`), for the card's look.
    public var paper: JSONValue?
    /// A timed or practice paper (`NotebookData.exam`).
    public var isExam: Bool = false

    public init(id: String, title: String, createdAt: Int64, folderId: String?, reading: JSONValue?, paper: JSONValue? = nil) {
        (self.id, self.title, self.createdAt, self.folderId, self.reading, self.paper) = (id, title, createdAt, folderId, reading, paper)
    }

    /// From a notebook entity's id and data.
    public init(id: String, data: JSONValue) {
        self.init(id: id, title: data["title"]?.string ?? "Untitled notebook", createdAt: data["createdAt"]?.int ?? 0,
                  folderId: data["folderId"]?.string, reading: data["reading"].flatMap { $0 == .null ? nil : $0 },
                  paper: data["paper"].flatMap { $0 == .null ? nil : $0 })
        isExam = data["exam"].map { $0 != .null } ?? false
    }

    /// On the Books shelf (`onShelf` in reading.ts): `reading.shelf`, else an EPUB is and a PDF isn't.
    public var onShelf: Bool {
        guard let reading, reading.object != nil else { return false }
        if let shelf = reading["shelf"]?.bool { return shelf }
        return reading["format"]?.string == "epub"
    }
}

/// A folder as the library lists it.
public struct LibraryFolder: Sendable, Hashable, Identifiable {
    public var id: String
    public var name: String
    public var folderId: String?
    /// The course code, when the folder is a course.
    public var courseCode: String?
    /// When it was archived: it and everything inside are out of the library, search and Today.
    public var archivedAt: Int64?

    public init(id: String, name: String, folderId: String?, courseCode: String? = nil, archivedAt: Int64? = nil) {
        (self.id, self.name, self.folderId, self.courseCode, self.archivedAt) = (id, name, folderId, courseCode, archivedAt)
    }

    public init(id: String, data: JSONValue) {
        self.init(id: id, name: data["name"]?.string ?? "Untitled folder", folderId: data["folderId"]?.string,
                  courseCode: data["course"]?["code"]?.string, archivedAt: data["archivedAt"]?.int)
    }
}

public enum LibrarySort: String, Sendable, CaseIterable, Codable {
    case recent, newest, oldest, title
}

public enum Library {
    /// `localeCompare` as padSync's web app runs it (English collation): letters before case, accents
    /// after base letters. `numeric` compares digit runs as numbers ("Week 2" before "Week 10").
    public static func localeCompare(_ a: String, _ b: String, numeric: Bool = false) -> Int {
        var options: String.CompareOptions = []
        if numeric { options.insert(.numeric) }
        switch a.compare(b, options: options, range: nil, locale: Locale(identifier: "en")) {
        case .orderedAscending: return -1
        case .orderedDescending: return 1
        case .orderedSame: return 0
        }
    }

    /// JavaScript's default string comparison (UTF-16 code units), used to break ties by id.
    public static func codeUnitCompare(_ a: String, _ b: String) -> Int {
        let x = Array(a.utf16), y = Array(b.utf16)
        for (l, r) in zip(x, y) where l != r { return l < r ? -1 : 1 }
        return x.count == y.count ? 0 : (x.count < y.count ? -1 : 1)
    }

    /// `selectNotebooks`: a literal, case-insensitive title search, then the chosen order; ties by id.
    /// `alsoMatching`: notebooks found another way (their handwriting).
    public static func select(_ notebooks: [LibraryNotebook], query: String, sort: LibrarySort, edited: [String: Int64] = [:],
                              alsoMatching: Set<String> = []) -> [LibraryNotebook] {
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let editedAt = { (n: LibraryNotebook) in edited[n.id] ?? n.createdAt }
        return notebooks
            .filter { term.isEmpty || $0.title.lowercased().contains(term) || alsoMatching.contains($0.id) }
            .sorted { a, b in
                let order: Int
                switch sort {
                case .title: order = localeCompare(a.title, b.title)
                case .recent: order = editedAt(b) == editedAt(a) ? 0 : (editedAt(b) < editedAt(a) ? -1 : 1)
                case .oldest: order = a.createdAt == b.createdAt ? 0 : (a.createdAt < b.createdAt ? -1 : 1)
                case .newest: order = b.createdAt == a.createdAt ? 0 : (b.createdAt < a.createdAt ? -1 : 1)
                }
                return (order != 0 ? order : codeUnitCompare(a.id, b.id)) < 0
            }
    }

    /// The folder an item sits in, or "" at the top level (also when its folder is gone).
    public static func folderOf(_ folderId: String?, folders: [String: LibraryFolder]) -> String {
        guard let id = folderId, !id.isEmpty, folders[id] != nil else { return "" }
        return id
    }

    /// The folders from the top level down to `id`; stops on a cycle.
    public static func folderPath(_ id: String, folders: [String: LibraryFolder]) -> [LibraryFolder] {
        var path: [LibraryFolder] = []
        var current = folders[id]
        while let f = current, !path.contains(f) {
            path.insert(f, at: 0)
            current = f.folderId.flatMap { folders[$0] }
        }
        return path
    }

    /// Whether `id` is `ancestor` or inside it (a folder can't move into these).
    public static func isWithin(_ id: String, _ ancestor: String, folders: [String: LibraryFolder]) -> Bool {
        id == ancestor || folderPath(id, folders: folders).contains { $0.id == ancestor }
    }

    /// The archived folders: the ones you archived and every folder inside them.
    public static func archivedFolders(_ folders: [String: LibraryFolder]) -> Set<String> {
        guard folders.values.contains(where: { $0.archivedAt != nil }) else { return [] }
        return Set(folders.keys.filter { folderPath($0, folders: folders).contains { $0.archivedAt != nil } })
    }

    /// Whether what sits in folder `id` stays out of a list or search made from folder `open`: it is
    /// archived, and `open` isn't an archived folder around it (what's in there shows once you're inside).
    public static func isHidden(_ id: String, from open: String = "", archived: Set<String>, folders: [String: LibraryFolder]) -> Bool {
        archived.contains(id) && !(archived.contains(open) && isWithin(id, open, folders: folders))
    }

    public static func sortFolders(_ folders: [LibraryFolder]) -> [LibraryFolder] {
        folders.sorted { a, b in
            let order = localeCompare(a.name, b.name, numeric: true)
            return (order != 0 ? order : codeUnitCompare(a.id, b.id)) < 0
        }
    }

    /// "Edited 5 min ago" (`formatEdited`); older than a week, the date, which the caller formats.
    public static func edited(_ at: Int64, now: Int64) -> EditedAgo {
        let ago = max(0, now - at)
        let minute: Int64 = 60_000, hour = 60 * minute, day = 24 * hour
        if ago < minute { return .justNow }
        if ago < hour { return .minutes(Int(ago / minute)) }
        if ago < day { return .hours(Int(ago / hour)) }
        let days = Int(ago / day)
        if days == 1 { return .yesterday }
        if days < 7 { return .days(days) }
        return .date(at)
    }

    public enum EditedAgo: Sendable, Equatable {
        case justNow, minutes(Int), hours(Int), yesterday, days(Int), date(Int64)

        public var text: String {
            switch self {
            case .justNow: "Edited just now"
            case .minutes(let n): "Edited \(n) min ago"
            case .hours(let n): "Edited \(n) h ago"
            case .yesterday: "Edited yesterday"
            case .days(let n): "Edited \(n) days ago"
            case .date(let ms): "Edited \(Date(timeIntervalSince1970: Double(ms) / 1000).formatted(date: .abbreviated, time: .omitted))"
            }
        }
    }

    public enum BookState: String, Sendable, Codable { case unread, reading, finished }

    /// Where a reader is in a book of `total` sections (`bookProgress` in reading.ts).
    public static func bookProgress(_ reading: JSONValue, total: Int, opened: Bool = false) -> (fraction: Double, state: BookState) {
        if let f = reading["finishedAt"], f != .null, (f.jsNumber ?? 0) != 0 { return (1, .finished) }
        let reached = max(0, reading["reached"]?.jsNumber ?? 0)
        let fraction = total > 1 ? min(1, reached / Double(total - 1)) : 0
        return (fraction, reached > 0 || opened ? .reading : .unread)
    }

    /// Deleting folders (`deleteFolders` in store.ts): what was inside and isn't deleted with them
    /// moves up to the nearest folder that survives. Returns each moved item's new folder ("" = top).
    public static func moveOutOf(deleting gone: Set<String>, keep: Set<String> = [], items: [(id: String, folderId: String?)],
                                 folders: [String: LibraryFolder]) -> [(id: String, from: String, to: String)] {
        func survivor(_ start: String) -> String {
            var id = start
            var seen = Set<String>()
            while !id.isEmpty, gone.contains(id), !seen.contains(id) {
                seen.insert(id)
                id = folders[id]?.folderId ?? ""
            }
            return gone.contains(id) ? "" : id
        }
        return items.compactMap { item in
            guard !gone.contains(item.id), !keep.contains(item.id), let f = item.folderId, !f.isEmpty, gone.contains(f) else { return nil }
            return (item.id, f, survivor(f))
        }
    }
}
