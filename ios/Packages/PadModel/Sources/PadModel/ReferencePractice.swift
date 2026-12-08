import Foundation

// A problem on the weekly Reference that is also on an imported problem sheet is worked on its
// sheet's page (FT-035/036): found by its wording. Port of src/lib/reference-practice.ts
// (sheetProblems, matchOrigins) and bridge/pairs.ts (shingles), held to them by Golden/reference.json.
// The Reference's problems come from its canonical artifact's geometry ("problem" actions).

public enum ReferencePractice {
    public struct SheetProblem: Equatable, Sendable {
        public var notebookId: String, sectionId: String, label: String, text: String
        public init(notebookId: String, sectionId: String, label: String, text: String) {
            self.notebookId = notebookId; self.sectionId = sectionId; self.label = label; self.text = text
        }
    }
    public struct Problem: Equatable, Sendable {
        public var unitId: String, title: String, text: String
        public init(unitId: String, title: String, text: String) { self.unitId = unitId; self.title = title; self.text = text }
    }
    public struct Origin: Equatable, Sendable { public var notebookId: String, sectionId: String, unitId: String }

    /// How much of the wording two problems must share to be the same one.
    public static let sameProblem = 0.5

    /// Four-word shingles of the lowercased text, LaTeX commands dropped (`shingles` in bridge/pairs.ts).
    public static func shingles(_ s: String, n: Int = 4) -> Set<String> {
        let lower = JSRegex.replace(s.lowercased(), #"\\[a-z]+"#) { _ in " " }
        let ns = lower as NSString
        let words = JSRegex.re("[a-z0-9]+").matches(in: lower, range: NSRange(location: 0, length: ns.length)).map { ns.substring(with: $0.range) }
        var out = Set<String>()
        if words.count >= n { for i in 0...(words.count - n) { out.insert(words[i..<(i + n)].joined(separator: " ")) } }
        if out.isEmpty, !words.isEmpty { out.insert(words.joined(separator: " ")) }
        return out
    }

    /// How much of the smaller shingle set the larger one contains, 0–1.
    public static func overlap(_ x: Set<String>, _ y: Set<String>) -> Double {
        guard !x.isEmpty, !y.isEmpty else { return 0 }
        let (small, large) = x.count <= y.count ? (x, y) : (y, x)
        return Double(small.filter(large.contains).count) / Double(small.count)
    }

    /// The problem pages among sections: kind "problem", not deleted, with their question's text.
    public static func sheetProblems(_ sections: [Entity]) -> [SheetProblem] {
        sections.compactMap { s in
            guard !s.deleted, s.data["kind"]?.string == "problem" else { return nil }
            let text = (s.data["blocks"]?.array ?? []).map { $0["type"]?.string == "markdown" ? $0["text"]?.string ?? "" : "" }
                .joined(separator: "\n").jsTrim
            guard !text.isEmpty else { return nil }
            let label = JSRegex.replace(s.data["title"]?.string ?? "", "^Q", [.caseInsensitive], global: false, with: "")
            return SheetProblem(notebookId: s.notebookId, sectionId: s.id, label: label, text: text)
        }
    }

    /// Each Reference problem's sheet page: the unused one sharing the most of its wording (≥ sameProblem).
    public static func matchOrigins(_ problems: [Problem], _ sheets: [SheetProblem]) -> [String: Origin] {
        var out: [String: Origin] = [:]
        var used = Set<String>()
        let sheetShingles = sheets.map { shingles($0.text) }
        for p in problems {
            let mine = shingles(p.text)
            var best = -1, score = 0.0
            for (i, s) in sheets.enumerated() where !used.contains(s.sectionId) {
                let x = overlap(mine, sheetShingles[i])
                if x > score { best = i; score = x }
            }
            if best >= 0, score >= sameProblem {
                used.insert(sheets[best].sectionId)
                out[p.unitId] = Origin(notebookId: sheets[best].notebookId, sectionId: sheets[best].sectionId, unitId: p.unitId)
            }
        }
        return out
    }
}
