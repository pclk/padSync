import Foundation
import PadData
import PadModel

/// A question belongs to its printed block, not to the position where the student
/// tapped. Use the closed layout for identity and the open layout for placement.
struct PracticeSource: Equatable {
    let key: String
    let question: String
    let answer: String

    static func eligible(_ line: PageOpening.Line) -> Bool {
        line.isReply && ["Answer", "Solution", "Worked solution", "Check your guess"].contains(line.title)
            && line.w > 0 && line.h > 0
    }

    static func find(_ line: PageOpening.Line, opening: PageOpening, section: Entity) -> PracticeSource? {
        let folds = opening.closed.actions.filter { $0.kind == "fold" }
        let sheets = opening.sheet.actions.filter { $0.kind == "fold" }
        guard eligible(line), folds.indices.contains(line.n), sheets.indices.contains(line.n),
              let part = SheetFold(sheets[line.n].data["fold"]), part.up == nil, part.key == line.key else { return nil }

        let y = folds[line.n].y
        let start = opening.dividers.last { $0.at <= y }?.at ?? 0
        let end = folds.first { $0.y >= start && $0.y < y && $0.data["text"]?.string == "Hint" }?.y ?? y
        // Prefer the Markdown (especially for maths). Older PDFs have just the
        // words in the question and the answer's own slice of the fold sheet.
        func text(_ geometry: ArtifactGeometry, from top: Double, to bottom: Double) -> String {
            geometry.text.filter { run in
                let mid = run.y + run.h / 2
                return run.w > 0 && mid >= top && mid < bottom && run.x < line.x + line.w + 1
            }.map(\.t).joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
        }
        let printed = text(opening.closed, from: start, to: end)
        let response = text(opening.sheet, from: part.y, to: part.y + part.h)
        let title = line.title
        var pairs: [(String, String)] = []
        func visit(_ node: JSONValue, subject: String) {
            let kind = node["k"]?.string
            let question = kind == "question" || kind == "problem" ? node["text"]?.string ?? "" : subject
            let children = node["children"]?.array ?? []
            let summary = kind == "solution" ? (node["open"]?.bool == true ? "Worked solution" : "Solution") : node["summary"]?.string
            if summary == title {
                let words = children.filter { $0["k"]?.string == "claim" }.compactMap { $0["text"]?.string }
                pairs.append((question, node["text"]?.string ?? words.joined(separator: "\n")))
            }
            for child in children { visit(child, subject: question) }
        }
        for node in section.data["html"]?["semantic"]?["nodes"]?.array ?? [] { visit(node, subject: "") }
        let matches = folds.indices.filter { folds[$0].data["text"]?.string == title }
        var q = printed, a = response.isEmpty ? folds[line.n].data["body"]?.string ?? "" : response
        if pairs.count == matches.count, let ix = matches.firstIndex(of: line.n) {
            let pair = pairs[ix]
            if !pair.0.isEmpty { q = pair.0 }
            if !pair.1.isEmpty { a = pair.1 }
        }
        guard !q.isEmpty, !a.isEmpty else { return nil }
        let signature = PageOpening.keys([q])[0]
        return PracticeSource(key: "practice:\(section.notebookId):\(section.id):\(line.key):\(signature)", question: q, answer: a)
    }

    /// Short targets, with inline maths kept together. Avoid splitting decimals
    /// and don't flatten an answer into one giant button.
    static func steps(_ answer: String) -> [String] {
        var parts: [String] = []
        var words: [String] = []
        func flush() {
            let s = words.joined(separator: " ")
            if !s.isEmpty { parts.append(s) }
            words.removeAll()
        }
        for line in answer.split(whereSeparator: \.isNewline) {
            for piece in InlineText.pieces(String(line)) {
                switch piece {
                case .math(let formula):
                    flush()
                    parts.append("$\(formula)$")
                case .text(let text), .color(let text, _):
                    for token in text.split(whereSeparator: \.isWhitespace) {
                        if words.count >= 6 || (token.first?.isNumber == true && words.contains { $0.first?.isNumber == true }) {
                            flush()
                        }
                        words.append(String(token))
                        if token.last.map({ ".,;:!?".contains($0) }) == true { flush() }
                    }
                case .blank: flush()
                }
            }
            flush()
        }
        return parts.filter { $0.contains { $0.isLetter || $0.isNumber } }
    }
}

/// The existing lesson spacer can hold the workspace while it is in use.
/// This row is only a layout input. Never send it or change the original ink.
struct PracticeFrame {
    static let minimum = 460.0
    let top: Double
    let bottom: Double
    let divider: PageOpening.Divider?

    init(line: PageOpening.Line, opening: PageOpening) {
        top = opening.dividers.last { $0.y <= line.y }?.y ?? 0
        divider = opening.dividers.first { $0.y > line.y }
        bottom = divider?.y ?? max(line.y + line.h, line.top + line.height, top + Self.minimum)
    }

    func extraPaper(section: String) -> FoldRow? {
        guard let d = divider, bottom - top < Self.minimum else { return nil }
        return FoldRow(id: FoldRow.id(section: section, key: d.key), key: d.key, open: true,
                       keep: d.keep, at: d.at, space: d.used + d.space + Self.minimum - (bottom - top))
    }
}
