import Foundation

/// How well the words typed in ⌘K match a row. Every word must match something, in any order: a whole
/// word, its start, the starts of several words run together ("linalg"), a part, or one with a typo.
/// Pure, so it's tested without a window.
enum PaletteMatcher {
    typealias Word = [UInt16]

    /// A row's words, folded once when the row is made.
    struct Target: Sendable, Equatable {
        let title: [Word]
        let extra: [Word]

        init(_ title: String, extra: String = "") {
            self.title = PaletteMatcher.words(title)
            self.extra = extra.isEmpty ? [] : PaletteMatcher.words(extra)
        }
    }

    struct Query: Sendable, Equatable {
        let words: [Word]
        var isEmpty: Bool { words.isEmpty }
        init(_ text: String) { words = PaletteMatcher.words(text) }
    }

    /// Lowercased, without accents.
    static func fold(_ text: String) -> String {
        text.folding(options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive], locale: nil)
    }

    /// Short forms people type before a number: "w5", "wk 5" and "week5" are all "week 5".
    private static let beforeNumber: [String: String] = [
        "w": "week", "wk": "week", "wks": "week", "week": "week", "tut": "tutorial", "tutorial": "tutorial",
        "lec": "lecture", "lecture": "lecture", "ch": "chapter", "chapter": "chapter", "lab": "lab",
        "page": "page", "pg": "page", "hw": "homework", "quiz": "quiz", "ps": "ps",
    ]

    static func words(_ text: String) -> [Word] {
        var out: [String] = []
        for piece in fold(text).split(whereSeparator: { !$0.isLetter && !$0.isNumber }) {
            let letters = piece.prefix { !$0.isNumber }
            let rest = piece.dropFirst(letters.count)
            if !letters.isEmpty, !rest.isEmpty, rest.allSatisfy(\.isNumber), let long = beforeNumber[String(letters)] {
                out += [long, String(rest)]
            } else if rest.count == piece.count, piece.allSatisfy(\.isNumber), let last = out.last, let long = beforeNumber[last] {
                out[out.count - 1] = long
                out.append(String(piece))
            } else {
                out.append(String(piece))
            }
        }
        return out.map { Array($0.utf16) }
    }

    /// Higher is better; nil when a word matches nothing.
    static func score(_ query: Query, _ target: Target) -> Double? {
        guard !query.isEmpty else { return 0 }
        var total = 0.0
        var inTitle = 0
        for word in query.words {
            let title = best(word, in: target.title)
            let extra = best(word, in: target.extra).map { $0 * 0.55 }
            guard let found = [title, extra].compactMap({ $0 }).max() else { return nil }
            if title != nil { inTitle += 1 }
            total += found
        }
        var score = total / Double(query.words.count)
        if query.words == target.title { score += 60 }
        else if starts(target.title, with: query.words) { score += 25 }
        else if inTitle == query.words.count, let first = query.words.first, let head = target.title.first, starts(head, with: first) { score += 10 }
        // A short title that matches says more than a long one.
        return score - Double(min(target.title.count, 12)) * 0.6
    }

    private static func best(_ word: Word, in words: [Word]) -> Double? {
        var top: Double?
        for candidate in words {
            if let s = single(word, candidate), s > (top ?? -1) { top = s }
        }
        if (top ?? 0) < 60, let joined = joined(word, words) { top = max(top ?? 0, joined) }
        return top
    }

    private static func single(_ word: Word, _ candidate: Word) -> Double? {
        if word == candidate { return 100 }
        if isNumber(word) {
            // "5" is week 5, never week 15; a long number may be part of a course code.
            if word.count <= 2 {
                if let a = value(word), isNumber(candidate), value(candidate) == a { return 100 }
                return candidate.count > word.count && starts(candidate, with: word) && !digit(candidate[word.count]) ? 75 : nil
            }
            return contains(candidate, word) ? 70 : nil
        }
        if starts(candidate, with: word) { return 90 - min(10, Double(candidate.count - word.count)) }
        if word.count >= 2, contains(candidate, word) { return 50 }
        if let typos = typos(word, candidate) { return 45 - Double(typos) * 8 }
        return nil
    }

    /// "linalg" as lin·alg and "la" as l·a: the word is made of the starts of words in a row.
    private static func joined(_ word: Word, _ words: [Word]) -> Double? {
        guard word.count >= 2, words.count >= 2 else { return nil }
        for start in words.indices.dropLast() where words[start].first == word[0] {
            if let pieces = pieces(word[...], words[start...], 0), pieces > 1 { return max(52, 68 - Double(pieces) * 3) }
        }
        return nil
    }

    private static let small: Set<Word> = Set(["of", "and", "the", "to", "in", "for", "a", "an", "on"].map { Array($0.utf16) })

    private static func pieces(_ rest: ArraySlice<UInt16>, _ words: ArraySlice<Word>, _ used: Int) -> Int? {
        if rest.isEmpty { return used }
        guard let word = words.first, used < 8 else { return nil }
        var length = 0
        while length < min(rest.count, word.count), rest[rest.startIndex + length] == word[length] { length += 1 }
        while length > 0 {
            if let found = pieces(rest.dropFirst(length), words.dropFirst(), used + 1) { return found }
            length -= 1
        }
        return used > 0 && small.contains(word) ? pieces(rest, words.dropFirst(), used) : nil
    }

    /// One slip in a word of four letters, two from eight. A word still being typed is compared with the
    /// start of the candidate. Short words must begin with the same letter.
    private static func typos(_ word: Word, _ candidate: Word) -> Int? {
        guard word.count >= 4, candidate.count >= 3, let a = word.first, let b = candidate.first else { return nil }
        let allowed = word.count >= 8 ? 2 : 1
        if word.count < 6 && a != b { return nil }
        var least = Int.max
        for length in Set([candidate.count, word.count, word.count + 1, word.count - 1]) where length > 0 && length <= candidate.count {
            guard abs(length - word.count) <= allowed else { continue }
            least = min(least, distance(word, Array(candidate[..<length])))
        }
        return least <= allowed ? least : nil
    }

    /// Edits between two words, with swapped neighbours counted once.
    static func distance(_ a: Word, _ b: Word) -> Int {
        if a.isEmpty || b.isEmpty { return max(a.count, b.count) }
        var before = [Int](repeating: 0, count: b.count + 1)
        var last = Array(0...b.count)
        for i in 1...a.count {
            var row = [i] + [Int](repeating: 0, count: b.count)
            for j in 1...b.count {
                row[j] = min(last[j] + 1, row[j - 1] + 1, last[j - 1] + (a[i - 1] == b[j - 1] ? 0 : 1))
                if i > 1, j > 1, a[i - 1] == b[j - 2], a[i - 2] == b[j - 1] { row[j] = min(row[j], before[j - 2] + 1) }
            }
            before = last
            last = row
        }
        return last[b.count]
    }

    private static func digit(_ c: UInt16) -> Bool { c >= 48 && c <= 57 }
    private static func isNumber(_ word: Word) -> Bool { !word.isEmpty && word.allSatisfy(digit) }
    private static func value(_ word: Word) -> Int? { Int(String(decoding: word, as: UTF16.self)) }

    private static func starts<T: Equatable>(_ all: [T], with head: [T]) -> Bool {
        all.count >= head.count && !head.isEmpty && all[..<head.count].elementsEqual(head)
    }

    private static func contains(_ all: Word, _ part: Word) -> Bool {
        guard !part.isEmpty, all.count >= part.count else { return false }
        for i in 0...(all.count - part.count) where all[i] == part[0] {
            if all[i..<(i + part.count)].elementsEqual(part) { return true }
        }
        return false
    }

    // MARK: The matching line

    /// The line of `text` that holds the query, cut to about `length` characters around the match.
    static func line(in text: String, matching query: String, length: Int = 110) -> String? {
        let options: String.CompareOptions = [.caseInsensitive, .diacriticInsensitive]
        let words = query.split(whereSeparator: \.isWhitespace).map(String.init).filter { !$0.isEmpty }
        let phrase = words.joined(separator: " ")
        guard !phrase.isEmpty,
              let hit = text.range(of: phrase, options: options)
                ?? words.sorted(by: { $0.count > $1.count }).lazy.compactMap({ text.range(of: $0, options: options) }).first else { return nil }
        let before = text[..<hit.lowerBound].lastIndex(where: \.isNewline).map { text.index(after: $0) } ?? text.startIndex
        let after = text[hit.upperBound...].firstIndex(where: \.isNewline) ?? text.endIndex
        var start = before, end = after
        if text.distance(from: before, to: hit.lowerBound) > length / 3 {
            start = text.index(hit.lowerBound, offsetBy: -length / 3)
            if let space = text[start..<hit.lowerBound].firstIndex(where: \.isWhitespace) { start = text.index(after: space) }
        }
        if let limit = text.index(start, offsetBy: length, limitedBy: after) { end = max(limit, hit.upperBound) }
        let clean = text[start..<end].split(whereSeparator: \.isWhitespace).joined(separator: " ")
        return (start > before ? "…" : "") + clean + (end < after ? "…" : "")
    }
}

/// What you pick in ⌘K, how often and how lately, so it comes sooner next time. Kept on this Mac.
struct PaletteUsage: Codable, Equatable {
    struct Entry: Codable, Equatable {
        var weight: Double
        var at: Double
    }
    private(set) var entries: [String: Entry] = [:]
    /// The row last picked for the exact words typed.
    private(set) var picks: [String: String] = [:]

    static let key = "padsync.palette.usage"
    /// A pick counts half as much after two weeks.
    static let halfLife = 14.0 * 86_400
    static let limit = 240

    static func read(_ store: UserDefaults) -> Self {
        store.data(forKey: key).flatMap { try? JSONDecoder().decode(Self.self, from: $0) } ?? .init()
    }
    func save(_ store: UserDefaults) {
        if let data = try? JSONEncoder().encode(self) { store.set(data, forKey: Self.key) }
    }

    mutating func note(_ id: String, query: String, now: Double = Date.now.timeIntervalSince1970) {
        entries[id] = Entry(weight: weight(id, now: now) + 1, at: now)
        let words = Self.tidy(query)
        if !words.isEmpty { picks[words] = id }
        if entries.count > Self.limit {
            let kept = entries.sorted { $0.value.at > $1.value.at }.prefix(Self.limit * 3 / 4)
            entries = Dictionary(uniqueKeysWithValues: kept.map { ($0.key, $0.value) })
        }
        if picks.count > Self.limit { picks = picks.filter { entries[$0.value] != nil } }
        if picks.count > Self.limit { picks = [words: id] }
    }

    func weight(_ id: String, now: Double = Date.now.timeIntervalSince1970) -> Double {
        guard let entry = entries[id] else { return 0 }
        return entry.weight * pow(0.5, max(0, now - entry.at) / Self.halfLife)
    }

    /// Added to a row's score: at most 25, plus 40 for the row picked last time for these words.
    func boost(_ id: String, query: String, now: Double = Date.now.timeIntervalSince1970) -> Double {
        let w = weight(id, now: now)
        return 25 * w / (w + 2) + (picks[Self.tidy(query)] == id ? 40 : 0)
    }

    func recent(limit: Int) -> [String] {
        entries.sorted { $0.value.at > $1.value.at }.prefix(limit).map(\.key)
    }

    private static func tidy(_ query: String) -> String {
        PaletteMatcher.fold(query).split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }
}
