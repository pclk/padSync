import Foundation
import PadModel

/// Generated document IDs use w01, w02, …, w10. Keep accepting the earlier unpadded form.
struct MacWeekPage: Equatable, Sendable {
    enum Kind: String, CaseIterable, Sendable {
        case overview, reference
        var label: String { self == .overview ? "Overview" : "Lesson" }
    }

    let week: Int
    let kind: Kind
    var name: String { "\(week == 0 ? "Unscheduled" : "Week \(week)") \(kind.label)" }

    init?(doc: String) {
        let parts = doc.split(separator: "/", omittingEmptySubsequences: false)
        guard parts.count == 3, !parts[0].isEmpty, parts[1].first == "w",
              let week = Int(parts[1].dropFirst()), week >= 0,
              let kind = Kind(rawValue: String(parts[2])) else { return nil }
        self.week = week
        self.kind = kind
    }

    /// The topic in a title the pipeline wrote ("LinAlg · Week 2 Lesson · Linear systems"), "" when it has none.
    /// Nil for a title the student chose.
    func topic(in title: String) -> String? {
        let parts = title.components(separatedBy: " · ")
        guard parts.count >= 2, parts[1] == name else { return nil }
        return parts.dropFirst(2).joined(separator: " · ")
    }

    /// Translate only the generated title. Preserve the stored ID, topic and any custom title.
    static func title(_ data: JSONValue) -> String {
        let title = data["title"]?.string ?? "Untitled notebook"
        guard let doc = data["doc"]?.string, let page = Self(doc: doc), page.kind == .reference else { return title }
        var parts = title.components(separatedBy: " · ")
        let when = page.week == 0 ? "Unscheduled" : "Week \(page.week)"
        guard parts.count >= 2, parts[1] == "\(when) Reference" else { return title }
        parts[1] = page.name
        return parts.joined(separator: " · ")
    }
}

struct MacTeachingWeek: Identifiable, Sendable {
    let id: Int
    let label: String
    let from: String

    var dates: String {
        guard !from.isEmpty else { return "" }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyy-MM-dd"
        guard let start = formatter.date(from: from),
              let end = Calendar(identifier: .gregorian).date(byAdding: .day, value: 6, to: start) else { return "" }
        formatter.dateFormat = "d MMM"
        return formatter.string(from: start) + " – " + formatter.string(from: end)
    }

    /// Used for already-processed files that no longer have a pending inspection row.
    /// Never infer from a tutorial number, a year or a multi-week range.
    static func fileWeek(_ path: String, lectures: Bool) -> Int? {
        for prefix in lectures ? ["week|wk|w", "lecture|lec"] : ["week|wk|w"] {
            let pattern = #"(?:^|[^a-z0-9])(?:"# + prefix + #")[ ._-]*0*(\d{1,2})(?!\d)(\s*(?:[-–&+,]|to)\s*\d{1,2}(?!\d))?"#
            guard let regex = try? NSRegularExpression(pattern: pattern, options: .caseInsensitive) else { continue }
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

enum MacRunStage: String, CaseIterable {
    case plan = "Plan", read = "Read", write = "Write", verify = "Verify", review = "Review"

    init?(phase: String) {
        switch phase {
        case "concepts", "assign", "plan": self = .plan
        case "coverage", "outline", "maths", "breakdown", "clips": self = .read
        case "write", "summary", "personal": self = .write
        case "check", "judge": self = .verify
        default: return nil
        }
    }
}
