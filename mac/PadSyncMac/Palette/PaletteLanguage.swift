import Foundation

/// Things you can type in ⌘K that say everything at once: "page 12", "new notebook Week 7 in Linear
/// Algebra", "move to Archive". Pure; the model finds the folder or deck a place names.
enum PaletteLanguage {
    enum Kind: String { case notebook, folder, course, card, chat }

    enum Phrase: Equatable {
        case page(Int)
        case create(Kind, text: String)
        case move(String)
        case rename(String)
    }

    static func parse(_ text: String) -> Phrase? {
        let words = text.split(whereSeparator: \.isWhitespace).map(String.init)
        guard let first = words.first?.lowercased() else { return nil }
        if words.count <= 2, let n = pageNumber(words) { return .page(n) }
        func rest(_ n: Int) -> String { words.dropFirst(n).joined(separator: " ") }
        if ["new", "create", "make", "add"].contains(first), words.count > 1 {
            // "new week 7" could mean anything; "new notebook week 7" can't.
            let article = ["a", "an"].contains(words[1].lowercased()) ? 1 : 0
            guard words.count > 1 + article, let kind = Kind(rawValue: words[1 + article].lowercased()) else { return nil }
            return .create(kind, text: rest(2 + article))
        }
        if words.count > 2, words[1].lowercased() == "to" {
            if first == "move" { return .move(rest(2)) }
            if first == "rename" { return .rename(rest(2)) }
        }
        return nil
    }

    private static func pageNumber(_ words: [String]) -> Int? {
        let joined = words.joined().lowercased()
        for name in ["page", "pg", "p"] where joined.hasPrefix(name) {
            let digits = joined.dropFirst(name.count)
            if !digits.isEmpty, digits.count <= 4, digits.allSatisfy(\.isNumber), let n = Int(digits), n > 0 { return n }
        }
        return nil
    }

    /// "Week 7 in Linear Algebra" is the title and the place, when `isPlace` knows the words after the
    /// last " in ". Otherwise the whole text is the title ("Notes in class").
    static func place<T>(in text: String, find: (String) -> T?) -> (title: String, place: T?) {
        var end = text.endIndex
        while let range = text.range(of: " in ", options: [.backwards, .caseInsensitive], range: text.startIndex..<end) {
            if let found = find(String(text[range.upperBound...]).trimmingCharacters(in: .whitespaces)) {
                return (String(text[..<range.lowerBound]).trimmingCharacters(in: .whitespaces), found)
            }
            end = range.lowerBound
        }
        return (text.trimmingCharacters(in: .whitespaces), nil)
    }

    /// "What is a basis? | A spanning, independent set" is a card's front and back.
    static func card(_ text: String) -> (front: String, back: String) {
        for mark in ["|", "::", " = "] {
            if let range = text.range(of: mark) {
                return (text[..<range.lowerBound].trimmingCharacters(in: .whitespaces), text[range.upperBound...].trimmingCharacters(in: .whitespaces))
            }
        }
        return (text.trimmingCharacters(in: .whitespaces), "")
    }

    /// "File all week 3 notebooks": something to do rather than something to know.
    static func isInstruction(_ text: String) -> Bool {
        ["file", "sort", "organise", "organize", "tidy", "move", "rename", "delete", "remove", "put", "group", "create", "make", "clean", "collect", "gather", "archive", "open", "switch", "set", "add"]
            .contains(first(text))
    }

    /// A whole question or instruction, not words to find.
    static func isRequest(_ text: String) -> Bool {
        let count = text.split(whereSeparator: \.isWhitespace).count
        if count > 1, text.hasSuffix("?") { return true }
        let asks = ["what", "why", "how", "when", "where", "which", "who", "is", "are", "does", "do", "can", "should", "explain", "summarise", "summarize", "compare", "show", "give", "help", "tell"]
        return count >= 3 && (asks.contains(first(text)) || isInstruction(text)) || count >= 8
    }

    private static func first(_ text: String) -> String { text.split(whereSeparator: \.isWhitespace).first?.lowercased() ?? "" }
}
