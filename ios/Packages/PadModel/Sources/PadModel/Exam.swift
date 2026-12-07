import Foundation

// Timed papers (plan 3.12): the clock, what it locks, and what submitting reports. Ports of
// src/lib/exam-clock.ts and `examSummary` in src/lib/exams.ts; goldens in tests/golden/exam.golden.ts.
// The exam lives on the notebook (`NotebookData.exam`), so every device shows the same clock.

public enum Exam {
    public static let revisitBelow = 0.75

    /// `remainingExamMs`: time left, or nil (no clock: not started, or no duration).
    public static func remainingMs(_ e: JSONValue, now: Int64) -> Int64? {
        guard let started = e["startedAt"]?.double, started != 0, let minutes = e["durationMinutes"]?.double, minutes != 0 else { return nil }
        let end = started + minutes * 60_000 + (e["pausedMs"]?.double ?? 0)
        return Int64(max(0, end - Double(now)))
    }

    /// `isActiveTimedExam`: a timed paper being sat — answers, hints and AI help stay away.
    public static func isActiveTimed(_ e: JSONValue?) -> Bool {
        guard let e, e.object != nil else { return false }
        return e["mode"]?.string == "timed-mock" && (e["startedAt"]?.double ?? 0) != 0 && (e["submittedAt"]?.double ?? 0) == 0
    }

    /// `canRevealFeedback`: solutions and feedback only once submitted (a practice paper: any time).
    public static func canRevealFeedback(_ e: JSONValue?) -> Bool {
        guard let e, e.object != nil else { return true }
        return e["mode"]?.string == "practice" || (e["submittedAt"]?.double ?? 0) != 0
    }

    /// Everything that answers or helps (plan 7.4): one policy every entry point asks.
    public enum Action: String, Sendable, CaseIterable {
        case solution, packAnswer, gatedBlock, hint, lassoAsk, voiceAsk, prompt, dialogue, reply, citation, mistakeCard
    }

    /// nil when allowed; else why not, in words.
    public static func refusal(_ action: Action, exam: JSONValue?) -> String? {
        if isActiveTimed(exam) { return "Not during a timed paper: submit it first." }
        switch action {
        case .solution, .packAnswer, .gatedBlock, .reply:
            return canRevealFeedback(exam) ? nil : "Answers show once the paper is submitted."
        default:
            return nil
        }
    }

    /// `examSummary`: the totals, and the concepts below 75% of their marks or with an open
    /// misconception, most marks lost first, each with its Reference page when there is one.
    public static func summary(_ e: JSONValue, grades: [(sectionId: String, awarded: Double)], labels: [String: String], misconceived: Set<String>,
                               refs: [String: (notebookId: String, sectionId: String)]) -> JSONValue {
        let byQ = Dictionary(grades.map { ($0.sectionId, $0.awarded) }, uniquingKeysWith: { _, b in b })
        var order: [String] = []
        var per: [String: (got: Double, max: Double, week: JSONValue?)] = [:]
        for q in e["questions"]?.array ?? [] {
            let got = byQ[q["sectionId"]?.string ?? ""] ?? 0
            let concepts = (q["conceptIds"]?.array ?? []).compactMap(\.string)
            let marks = q["marks"]?.double ?? 0
            for c in concepts {
                var x = per[c] ?? (0, 0, q["week"])
                if per[c] == nil { order.append(c) }
                x.got += got / Double(concepts.count)
                x.max += marks / Double(concepts.count)
                per[c] = x
            }
        }
        let revisit = order.enumerated().filter { _, c in per[c]!.got < per[c]!.max * revisitBelow || misconceived.contains(c) }
            .sorted { a, b in
                let la = per[a.element]!.max - per[a.element]!.got, lb = per[b.element]!.max - per[b.element]!.got
                return la != lb ? la > lb : a.offset < b.offset
            }
            .map { _, c -> JSONValue in
                let x = per[c]!
                var o: [String: JSONValue] = ["conceptId": .string(c), "label": .string(labels[c] ?? c),
                                              "reason": .string(x.got < x.max * revisitBelow ? "\(Int(jsRound(x.got / x.max * 100)))% of its marks" : "an open misconception")]
                if let w = x.week, (w.double ?? 0) != 0 { o["week"] = w }
                if let r = refs[c] { o["notebookId"] = .string(r.notebookId); o["sectionId"] = .string(r.sectionId) }
                return .object(o)
            }
        let total = grades.reduce(0) { $0 + $1.awarded }
        let totalMarks = (e["questions"]?.array ?? []).reduce(0) { $0 + ($1["marks"]?.double ?? 0) }
        func number(_ d: Double) -> JSONValue { d.rounded() == d ? .int(Int64(d)) : .double(d) }
        return .object(["totalAwarded": number(total), "totalMarks": number(totalMarks), "revisit": .array(revisit)])
    }
}
