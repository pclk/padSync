import Foundation

/// Generated document IDs use w01, w02, …, w10. Keep accepting the earlier unpadded form.
public struct WeekPage: Equatable, Sendable {
    public enum Kind: String, CaseIterable, Sendable {
        case overview, reference
        public var label: String { self == .overview ? "Overview" : "Lesson" }
    }

    public let week: Int
    public let kind: Kind
    private var period: String { week == 0 ? "Unscheduled" : "Week \(week)" }
    public var name: String { "\(period) \(kind.label)" }

    public init?(doc: String) {
        let parts = doc.split(separator: "/", omittingEmptySubsequences: false)
        guard parts.count == 3, !parts[0].isEmpty, parts[1].first == "w",
              let week = Int(parts[1].dropFirst()), week >= 0,
              let kind = Kind(rawValue: String(parts[2])) else { return nil }
        self.week = week
        self.kind = kind
    }

    /// The topic in a title the pipeline wrote ("LinAlg · Week 2 Lesson · Linear systems"), "" when it has none.
    /// Nil for a title the student chose.
    public func topic(in title: String) -> String? {
        let parts = title.components(separatedBy: " · ")
        guard parts.count >= 2, parts[1] == name || (kind == .reference && parts[1] == "\(period) Reference") else { return nil }
        return parts.dropFirst(2).joined(separator: " · ")
    }

    /// A week heading already gives the topic. Keep a student's own title intact.
    public func titleInWeek(_ title: String) -> String {
        week > 0 && topic(in: title) != nil ? kind.label : title
    }

    /// Translate only the generated title. Preserve the stored ID, topic and any custom title.
    public static func title(_ data: JSONValue) -> String {
        let title = data["title"]?.string ?? "Untitled notebook"
        guard let doc = data["doc"]?.string, let page = Self(doc: doc), page.kind == .reference else { return title }
        var parts = title.components(separatedBy: " · ")
        guard parts.count >= 2, parts[1] == "\(page.period) Reference" else { return title }
        parts[1] = page.name
        return parts.joined(separator: " · ")
    }
}

/// A course's notebooks under one heading: a teaching week's, or the ones that belong to none.
public struct LibraryWeek: Equatable, Identifiable, Sendable {
    /// The week's number. Nil for the other notebooks.
    public let number: Int?
    /// What the week is about, from the titles the pipeline gave its pages.
    public private(set) var topic = ""
    public private(set) var notebooks: [LibraryNotebook] = []

    public var id: String { number.map { "week-\($0)" } ?? "notebooks" }
    public var label: String { number.map { "Week \($0)" } ?? "Other notebooks" }

    /// How a course lists its notebooks (its Sort by menu), beside the Library's own orders.
    public static let sort = "week"

    /// The latest week first. In a week, its Overview, its Lesson, then your own notebooks in the order given.
    /// Empty when no notebook has a week: there is nothing to separate.
    public static func groups(_ notebooks: [LibraryNotebook], weeks: [String: Int], pages: [String: WeekPage]) -> [Self] {
        var byWeek: [Int: Self] = [:]
        var others = Self(number: nil)
        for nb in notebooks {
            guard let n = weeks[nb.id] else { others.notebooks.append(nb); continue }
            byWeek[n, default: Self(number: n)].notebooks.append(nb)
        }
        guard !byWeek.isEmpty else { return [] }
        func rank(_ nb: LibraryNotebook) -> Int { pages[nb.id].flatMap { WeekPage.Kind.allCases.firstIndex(of: $0.kind) } ?? .max }
        let weeks = byWeek.values.sorted { ($0.number ?? 0) > ($1.number ?? 0) }.map { week in
            var week = week
            // By place as well, which keeps the order given between equals.
            week.notebooks = week.notebooks.enumerated().sorted { (rank($0.element), $0.offset) < (rank($1.element), $1.offset) }.map(\.element)
            week.topic = week.notebooks.lazy.compactMap { pages[$0.id]?.topic(in: $0.title) }.first { !$0.isEmpty } ?? ""
            return week
        }
        return weeks + (others.notebooks.isEmpty ? [] : [others])
    }

    /// A published page keeps its assigned week even after a rename. Week zero is unscheduled.
    public static func number(for title: String, page: WeekPage?) -> Int? {
        if let page { return page.week > 0 ? page.week : nil }
        return fileWeek(title, lectures: false)
    }

    // Reuse the patterns across all titles on each Library refresh.
    private static let patterns = ["week|wk|w", "lecture|lec"].map { prefix in
        let pattern = #"(?:^|[^a-z0-9])(?:"# + prefix + #")[ ._-]*0*(\d{1,2})(?!\d)(\s*(?:[-–&+,]|to)\s*\d{1,2}(?!\d))?"#
        return try? NSRegularExpression(pattern: pattern, options: .caseInsensitive)
    }

    /// Only source files can opt into lecture numbering. Ignore tutorial numbers, years and ranges.
    public static func fileWeek(_ path: String, lectures: Bool) -> Int? {
        for case let regex? in patterns.prefix(lectures ? 2 : 1) {
            let matches = regex.matches(in: path, range: NSRange(path.startIndex..., in: path))
            guard !matches.isEmpty else { continue }
            let values = matches.compactMap { m -> Int? in
                guard let r = Range(m.range(at: 1), in: path) else { return nil }
                return Int(path[r])
            }
            guard let first = values.first, first > 0, Set(values).count == 1,
                  matches.allSatisfy({ $0.range(at: 2).location == NSNotFound }) else { return nil }
            return first
        }
        return nil
    }
}
