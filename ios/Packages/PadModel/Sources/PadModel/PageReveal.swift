import Foundation

// What a reveal chip on a printed page shows (docs/native-app-plan.md step 7.1, §6.5): the hidden
// part of its study block, from the block's own data, the way StudyBlocks.tsx fills its reveal
// card. The artifact's geometry names the chip by block index and its place among that block's
// chips (src/lib/artifact-geometry.ts); the page's layout never changes when it opens.

public enum PageReveal {
    public struct Content: Equatable, Sendable {
        public var title: String
        /// Markdown with maths, for the flow renderer.
        public var markdown: String
    }

    /// The `n`th reveal of block `block` in `blocks`, or nil if that block has no such reveal.
    public static func content(blocks: [JSONValue], block: Int, n: Int) -> Content? {
        guard blocks.indices.contains(block) else { return nil }
        let b = blocks[block]
        func numbered(_ items: [String]) -> String { items.enumerated().map { "\($0.offset + 1). \($0.element)" }.joined(separator: "\n") }
        switch b["type"]?.string {
        case "steps":
            guard n == 0, b["blankWhy"]?.bool == true else { return nil }
            let lines = (b["steps"]?.array ?? []).enumerated().compactMap { i, s in s["why"]?.string.map { "\(i + 1). \($0)" } }
            return lines.isEmpty ? nil : Content(title: "Reasons", markdown: lines.joined(separator: "\n"))
        case "glossary":
            guard n == 0, b["hideDefinitions"]?.bool == true else { return nil }
            let terms = (b["terms"]?.array ?? []).compactMap { t -> String? in
                guard let term = t["term"]?.string, let def = t["definition"]?.string else { return nil }
                return "**\(term)**: \(def)" + (t["example"]?.string.map { " _e.g._ \($0)" } ?? "")
            }
            return Content(title: "Definitions", markdown: terms.joined(separator: "\n\n"))
        case "cloze":
            guard n == 0, let text = b["text"]?.string else { return nil }
            let answers = AskBundles.clozeParts(text).filter { $0.blank }.map { $0.text }
            guard !answers.isEmpty else { return nil }
            return Content(title: answers.count == 1 ? "Answer" : "Answers", markdown: numbered(answers))
        case "recall":
            let answered = (b["items"]?.array ?? []).compactMap { $0["a"]?.string }
            guard answered.indices.contains(n) else { return nil }
            return Content(title: "Answer", markdown: answered[n])
        default:
            return nil
        }
    }
}
