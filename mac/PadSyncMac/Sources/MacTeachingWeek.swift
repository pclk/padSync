import Foundation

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
