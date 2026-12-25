import Foundation

// Flashcards' pure logic, ported from src/lib/cards.ts: cloze, what a card asks, the review queue
// with the shared daily new-card allowance, the face checks, interval labels. Scheduling itself is
// FSRS.swift. Goldens: tests/golden/cards.golden.ts.

/// A card as review reads it (`CardData` in src/lib/types.ts, the fields review needs).
public struct ReviewCard: Sendable, Hashable, Identifiable {
    public var id: String
    public var notebookId: String
    public var sectionId: String
    public var type: String
    public var front: String
    public var back: String
    public var status: String?
    public var suspended: Bool
    public var createdAt: Int64
    public var data: JSONValue

    public init(id: String, notebookId: String, sectionId: String, data: JSONValue) {
        self.id = id
        self.notebookId = notebookId
        self.sectionId = sectionId
        self.data = data
        type = data["type"]?.string ?? "basic"
        front = data["front"]?.string ?? ""
        back = data["back"]?.string ?? ""
        status = data["status"]?.string
        suspended = data["suspended"]?.bool ?? false
        createdAt = data["createdAt"]?.int ?? 0
    }

    /// Scheduled: approved, or from before approval existed (no status). Pending and excluded aren't.
    public var scheduled: Bool { !suspended && (status == nil || status == "approved") }
}

/// One prompt in the queue: a card and which cloze number (0 for a basic card).
public struct QueueItem: Sendable, Hashable {
    public var card: ReviewCard
    public var n: Int
    public var state: CardSchedule?
    public var stateId: String { Cards.stateId(card.id, n) }
}

public struct QueueCounts: Sendable, Hashable, Codable {
    /// Seen before and due now.
    public var due = 0
    /// Never seen, within today's allowance.
    public var fresh = 0
    /// Never seen in all.
    public var unseen = 0
    /// Seen before, due later.
    public var later = 0
    /// Introduced today.
    public var newToday = 0
}

public enum Cards {
    public static func stateId(_ cardId: String, _ n: Int) -> String { "\(cardId):\(n)" }

    /// `{{c1::answer}}` or `{{c1::answer::hint}}`, as in cards.ts (Anki's syntax).
    nonisolated(unsafe) static let clozePattern = try! NSRegularExpression(pattern: #"\{\{c(\d+)::([\s\S]*?)(?:::([\s\S]*?))?\}\}"#)

    /// The cloze numbers a card's text uses, ascending.
    public static func clozeNumbers(_ text: String) -> [Int] {
        let ns = text as NSString
        var set = Set<Int>()
        for m in clozePattern.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
            if let n = Int(ns.substring(with: m.range(at: 1))), n > 0 { set.insert(n) }
        }
        return set.sorted()
    }

    /// What a card asks: 0 for basic; each cloze number for cloze (0 if it has lost them all).
    public static func prompts(_ card: ReviewCard) -> [Int] {
        guard card.type == "cloze" else { return [0] }
        let ns = clozeNumbers(card.front)
        return ns.isEmpty ? [0] : ns
    }

    /// Where a blank goes in cloze text (private-use characters).
    public static func blank(_ i: Int) -> String { "\u{E000}\(i)\u{E001}" }

    /// The cloze text for number `n` (every number if nil): its deletions replaced by `blank(i)`,
    /// the others showing their answer. `blanks[i]` is the answer and hint for blank i.
    public static func clozeText(_ text: String, n: Int?) -> (src: String, blanks: [(answer: String, hint: String)]) {
        let clean = text.replacingOccurrences(of: "\u{E000}", with: "").replacingOccurrences(of: "\u{E001}", with: "")
        let ns = clean as NSString
        var out = ""
        var blanks: [(String, String)] = []
        var last = 0
        for m in clozePattern.matches(in: clean, range: NSRange(location: 0, length: ns.length)) {
            out += ns.substring(with: NSRange(location: last, length: m.range.location - last))
            let num = Int(ns.substring(with: m.range(at: 1))) ?? 0
            let answer = ns.substring(with: m.range(at: 2))
            let hint = m.range(at: 3).location == NSNotFound ? "" : ns.substring(with: m.range(at: 3)).trimmingCharacters(in: .whitespacesAndNewlines)
            if let n, num != n {
                out += answer
            } else {
                blanks.append((answer, hint))
                out += blank(blanks.count - 1)
            }
            last = m.range.location + m.range.length
        }
        out += ns.substring(from: last)
        return (out, blanks)
    }

    /// Midnight at the start of the local day `now` falls in (`dayStart`).
    public static func dayStart(_ now: Int64, in zone: TimeZone = .current) -> Int64 {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = zone
        let start = cal.startOfDay(for: Date(timeIntervalSince1970: Double(now) / 1000))
        return Int64((start.timeIntervalSince1970 * 1000).rounded())
    }

    /// `buildQueue`: due prompts first (most overdue first), then new ones up to the day's
    /// allowance in the order they were made. `introducedToday`: new prompts first answered today in
    /// every notebook, so the allowance is one across decks (plan §11, decision 6).
    public static func queue(_ cards: [ReviewCard], states: [String: CardSchedule], now: Int64, newPerDay: Int,
                             introducedToday: Int? = nil, zone: TimeZone = .current) -> (queue: [QueueItem], counts: QueueCounts) {
        let today = dayStart(now, in: zone)
        var due: [QueueItem] = [], fresh: [QueueItem] = []
        var later = 0, newToday = 0
        for card in cards where card.scheduled {
            for n in prompts(card) {
                let state = states[stateId(card.id, n)]
                if let s = state, s.reps > 0 {
                    if s.firstAt >= today { newToday += 1 }
                    if s.due <= now { due.append(QueueItem(card: card, n: n, state: s)) } else { later += 1 }
                } else {
                    fresh.append(QueueItem(card: card, n: n, state: state))
                }
            }
        }
        // A stable sort, as JavaScript's.
        due = due.enumerated().sorted { a, b in
            a.element.state!.due != b.element.state!.due ? a.element.state!.due < b.element.state!.due : a.offset < b.offset
        }.map(\.element)
        if let introducedToday { newToday = max(newToday, introducedToday) }
        let allowance = max(0, newPerDay - newToday)
        let picked = Array(fresh.prefix(allowance))
        return (due + picked, QueueCounts(due: due.count, fresh: picked.count, unseen: fresh.count, later: later, newToday: newToday))
    }

    /// The queue with the prompt a review is showing kept first while it's still in it. A learning step that
    /// comes due sorts ahead of a new card, and would otherwise replace the one being read (`useReview`).
    public static func holding(_ shown: String?, in queue: [QueueItem]) -> [QueueItem] {
        guard let shown, queue.first?.stateId != shown, let i = queue.firstIndex(where: { $0.stateId == shown }) else { return queue }
        var held = queue
        held.insert(held.remove(at: i), at: 0)
        return held
    }

    /// New prompts first answered today in these states (all notebooks: the shared allowance).
    public static func introducedToday(_ states: some Sequence<CardSchedule>, now: Int64, zone: TimeZone = .current) -> Int {
        let today = dayStart(now, in: zone)
        return states.reduce(0) { $0 + ($1.reps > 0 && $1.firstAt >= today ? 1 : 0) }
    }

    /// "10m", "4d", "3mo", "1.2y" (`formatInterval`).
    public static func formatInterval(_ ms: Int64) -> String {
        let min = max(1, Int(jsRound(Double(ms) / 60_000)))
        if min < 60 { return "\(min)m" }
        let h = Double(min) / 60
        if h < 24 { return "\(Int(jsRound(h)))h" }
        let d = h / 24
        if d < 30 { return "\(Int(jsRound(d)))d" }
        if d < 365 { return "\(Int(jsRound(d / 30)))mo" }
        // toFixed(1): the nearest tenth, a tie going to the larger.
        let tenths = d / 365 * 10
        let lo = tenths.rounded(.down)
        let n = tenths - lo >= 0.5 ? lo + 1 : lo
        var y = String(format: "%.1f", n / 10)
        if y.hasSuffix(".0") { y.removeLast(2) }
        return "\(y)y"
    }

    /// What's wrong with a card on its face (`cardChecks`).
    public static func checks(type: String, front rawFront: String, back: String, sourceQuote: String?, why: String?) -> [String] {
        var out: [String] = []
        let front = rawFront.trimmingCharacters(in: .whitespacesAndNewlines)
        if front.isEmpty { out.append("The question is empty.") }
        func count(_ pattern: String, _ text: String) -> Int {
            (try? NSRegularExpression(pattern: pattern))?.numberOfMatches(in: text, range: NSRange(location: 0, length: (text as NSString).length)) ?? 0
        }
        func has(_ pattern: String, _ text: String, _ options: NSRegularExpression.Options = []) -> Bool {
            (try? NSRegularExpression(pattern: pattern, options: options))?.firstMatch(in: text, range: NSRange(location: 0, length: (text as NSString).length)) != nil
        }
        if type == "cloze" {
            if clozeNumbers(front).isEmpty { out.append("A cloze card needs a {{c1::…}} deletion.") }
            if has(#"\{\{c\d+::[^}]*\{\{"#, front) { out.append("A deletion is nested in another.") }
        } else {
            if back.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { out.append("The answer is empty.") }
            if count(#"\?"#, front) > 1 || has(#"(^|\s)\(?a\)\s[\s\S]*\s\(?b\)\s"#, front, [.caseInsensitive]) { out.append("It asks more than one question.") }
        }
        let stripped = (try! NSRegularExpression(pattern: #"\{\{c\d+::|::[^}]*\}\}|\}\}"#))
            .stringByReplacingMatches(in: front, range: NSRange(location: 0, length: (front as NSString).length), withTemplate: "")
        if (stripped as NSString).length > 420 { out.append("The question is long; one idea per card reads faster.") }
        for (field, text) in [("question", front), ("answer", back)] {
            if count(#"(?<!\\)\$"#, text) % 2 != 0 || count(#"\\\("#, text) != count(#"\\\)"#, text) || count(#"\\\["#, text) != count(#"\\\]"#, text) {
                out.append("The maths in the \(field) isn't closed.")
            }
        }
        if (sourceQuote ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { out.append("No source quote: check it against the Lesson.") }
        if (why ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { out.append("No note on what it tests.") }
        return out
    }
}
