import Foundation
import PadModel

enum LibraryGridMetrics {
    static let maxWidth: CGFloat = 1152

    /// The bar's labels and spacing tighten below this, or a course code has no room in the path.
    static func compactBar(_ width: CGFloat) -> Bool { width < 1024 }

    /// The margin of every course page, and of the tabs and title above it.
    static func courseInset(_ width: CGFloat) -> CGFloat { width > 960 ? 32 : 14 }

    static func columns(width: CGFloat, count: Int, inFolder: Bool = false) -> Int {
        let available = min(maxWidth, max(200, width - 64))
        let limit = inFolder || (count > 0 && count <= 4 && count != 3) ? 2 : 3
        return min(limit, max(1, Int((available + 22) / 306)))
    }

    static func thumbnail(_ width: CGFloat) -> CGFloat {
        min(240, (width * 0.52).rounded())
    }

    static func daysRemaining(deletedAt: Int64, now: Int64) -> Int {
        let day: Int64 = 86_400_000
        return max(0, 30 - Int(max(0, now - deletedAt) / day))
    }
}

/// Mac-only presentation choices. Notebook data and paper templates remain portable.
struct LibraryPersonalization: Codable, Equatable {
    var pins: [String] = []
    var covers: [String: Int] = [:]
    var layouts: [String: String] = [:]

    static let key = "padsync.library.appearance.v1"
    static let layoutsAvailable = ["grid", "list", "preview"]

    static func read(_ defaults: UserDefaults = .standard) -> Self {
        read(defaults.data(forKey: key) ?? Data())
    }

    init() {}

    // Earlier versions stored only pins and covers under this key.
    init(from decoder: Decoder) throws {
        let data = try decoder.container(keyedBy: CodingKeys.self)
        pins = try data.decode([String].self, forKey: .pins)
        covers = try data.decode([String: Int].self, forKey: .covers)
        layouts = try data.decodeIfPresent([String: String].self, forKey: .layouts) ?? [:]
    }

    static func read(_ data: Data) -> Self {
        guard var saved = try? JSONDecoder().decode(Self.self, from: data) else { return Self() }
        var seen = Set<String>()
        saved.pins = saved.pins.filter { seen.insert($0).inserted }
        saved.covers = saved.covers.filter { (0..<8).contains($0.value) }
        return saved
    }

    func save(_ defaults: UserDefaults = .standard) {
        if let data = try? JSONEncoder().encode(self) { defaults.set(data, forKey: Self.key) }
    }

    mutating func togglePin(_ id: String) {
        if pins.contains(id) { pins.removeAll { $0 == id } } else { pins.insert(id, at: 0) }
    }

    func layout(in folder: String, fallback: String) -> String {
        let value = layouts[folder] ?? fallback
        return Self.layoutsAvailable.contains(value) ? value : "grid"
    }

    static func index(_ id: String, count: Int = 8) -> Int {
        Int(id.utf8.reduce(UInt32(5381)) { ($0 &* 33) &+ UInt32($1) } % UInt32(count))
    }

    /// An automatic cover yields to real content as soon as it arrives.
    func cover(for id: String, blank: Bool) -> Int? {
        covers[id] ?? (blank ? Self.index(id) : nil)
    }

    static func courseStyle(_ code: String) -> Int {
        let subject = code.uppercased().prefix { $0.isLetter }
        switch subject {
        case "CS", "IT", "IS": return 0
        case "MA", "ST", "DSA": return 1
        case "NGN", "EL", "EN", "GEX": return 2
        default: return index(code, count: 6)
        }
    }

    static func previewID(order: [String], selection: Set<String>, anchor: String?) -> String? {
        if let anchor, selection.contains(anchor), order.contains(anchor) { return anchor }
        return order.first(where: selection.contains) ?? order.first
    }

    static func splitSearch(_ matches: [LibraryNotebook], in folder: String, folders: [String: LibraryFolder])
        -> (local: [LibraryNotebook], elsewhere: [LibraryNotebook]) {
        guard !folder.isEmpty else { return (matches, []) }
        var local: [LibraryNotebook] = [], other: [LibraryNotebook] = []
        for book in matches {
            let parent = Library.folderOf(book.folderId, folders: folders)
            if Library.isWithin(parent, folder, folders: folders) { local.append(book) }
            else { other.append(book) }
        }
        return (local, other)
    }
}
