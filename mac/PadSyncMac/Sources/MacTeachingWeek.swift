import Foundation
import PadModel

typealias MacWeekPage = WeekPage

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

    static func fileWeek(_ path: String, lectures: Bool) -> Int? {
        LibraryWeek.fileWeek(path, lectures: lectures)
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
