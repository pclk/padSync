import CoreGraphics
import PadData
import PadModel

/// How VoiceOver reads a pipeline page (plan 4.7): the pieces of its semantic tree
/// (bridge/page-tree.ts, kept as `html.semantic`), in reading order, each where the artifact marks
/// it on the page. The page itself is a drawing, so without this only its controls were reachable;
/// now its words are, and VoiceOver says whose they are: a source's (and which), the AI's (and from
/// what), a problem, a folded solution.
struct PageReading {
    struct Piece: Equatable {
        var label: String
        var rect: CGRect?
        var header = false
        /// What activating it does (a fold opens, a source or clip shows), when the artifact has it.
        var action: ArtifactGeometry.Action?
    }

    static func pieces(semantic: JSONValue, geometry: ArtifactGeometry) -> [Piece] {
        var reader = PageReading(geometry: geometry)
        for node in semantic["nodes"]?.array ?? [] { reader.read(node) }
        return reader.out
    }

    private let geometry: ArtifactGeometry
    private var out: [Piece] = []
    private var used = Set<Int>()

    private init(geometry: ArtifactGeometry) { self.geometry = geometry }

    private static func spoken(_ s: String) -> String {
        InlineText.spoken(s.replacingOccurrences(of: "\n", with: " "))
            .split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }

    /// `s`, ending in one full stop, for a sentence that goes on.
    private static func sentence(_ s: String) -> String {
        s.hasSuffix(".") || s.hasSuffix("?") || s.hasSuffix("!") ? s : s + "."
    }

    private static func squeeze(_ s: String) -> String {
        s.lowercased().filter { $0.isLetter || $0.isNumber }
    }

    /// The first action not yet taken that `match` accepts, taken.
    private mutating func take(_ match: (ArtifactGeometry.Action) -> Bool) -> ArtifactGeometry.Action? {
        guard let i = geometry.actions.indices.first(where: { !used.contains($0) && match(geometry.actions[$0]) }) else { return nil }
        used.insert(i)
        return geometry.actions[i]
    }

    /// Where a piece of text sits: the first line of the page that starts it.
    private func line(starting text: String) -> CGRect? {
        let want = Self.squeeze(text).prefix(24)
        guard !want.isEmpty else { return nil }
        return geometry.text.first { Self.squeeze($0.t).hasPrefix(want) || want.hasPrefix(Self.squeeze($0.t).prefix(want.count)) && !$0.t.isEmpty }
            .map { CGRect(x: $0.x, y: $0.y, width: $0.w, height: $0.h) }
    }

    private mutating func add(_ label: String, _ rect: CGRect?, header: Bool = false, action: ArtifactGeometry.Action? = nil) {
        // What's in a closed drop-down was measured with no size: it's read where its drop-down is.
        let place = rect.flatMap { $0.isEmpty ? nil : $0 }
        out.append(Piece(label: label, rect: place ?? out.last?.rect, header: header, action: action))
    }

    private mutating func unitAction(_ unit: String?) -> ArtifactGeometry.Action? {
        guard let unit else { return nil }
        return take { ($0.kind == "source" || $0.kind == "problem") && $0.data["unit"]?.string == unit }
    }

    private mutating func fold(_ summary: String) -> ArtifactGeometry.Action? {
        take { $0.kind == "fold" && Self.squeeze($0.data["text"]?.string ?? "") == Self.squeeze(summary) }
    }

    private mutating func read(_ n: JSONValue) {
        let s = { (k: String) in n[k]?.string ?? "" }
        let kids = n["children"]?.array ?? []
        switch s("k") {
        case "section", "columns":
            kids.forEach { read($0) }
        case "heading":
            add(Self.spoken(s("text")), line(starting: s("text")), header: true)
        case "frame":
            add(Self.spoken(s("text")), line(starting: s("text")))
        case "claim":
            let refs = (n["refs"]?.array ?? []).compactMap(\.string)
            let who = refs.isEmpty ? "Written by AI" : "Written by AI from \(refs.joined(separator: "; "))"
            let words = Self.spoken(s("text"))
            let action = take { $0.kind == "source" && Self.squeeze($0.data["text"]?.string ?? "").hasPrefix(Self.squeeze(words).prefix(16)) }
            add("\(s("role") == "pitfall" ? "Watch out. " : "")\(who): \(words)", action?.rect ?? line(starting: s("text")))
        case "quote", "clip":
            let action = unitAction(n["unit"]?.string)
            let title = s("title").isEmpty ? "" : "\(Self.spoken(s("title"))). "
            let kind = s("k") == "clip" ? "From the lecture recording, \(s("cite"))" : "Quote from \(s("cite"))"
            add("\(title)\(kind): \(Self.spoken(s("text")))", action?.rect, action: action)
            kids.forEach { read($0) }
        case "figure":
            let action = unitAction(n["unit"]?.string)
            add("Figure\(s("caption").isEmpty ? "." : ": \(Self.sentence(Self.spoken(s("caption"))))") From \(s("cite"))", action?.rect, action: action)
            kids.forEach { read($0) }
        case "problem":
            let action = unitAction(n["unit"]?.string)
            add("Problem, \(Self.spoken(s("title"))): \(Self.sentence(Self.spoken(s("text")))) From \(s("cite"))", action?.rect)
            kids.forEach { read($0) }
        case "solution":
            let summary = n["open"]?.bool == true ? "Worked solution" : "Solution"
            let action = fold(summary)
            add("\(summary), folded. From \(s("cite"))", action?.rect, action: action)
        case "disclosure":
            let action = fold(s("summary"))
            add("\(Self.spoken(s("summary"))), folded", action?.rect, action: action)
        case "question":
            let lead = s("role") == "predict" ? "Guess before the lecture" : "Question"
            add("\(lead): \(Self.spoken(s("text")))", line(starting: s("text")))
            kids.forEach { read($0) }
        case "conceptMap":
            let here = (n["here"]?.array ?? []).compactMap(\.string).joined(separator: "; ")
            let before = (n["before"]?.array ?? []).compactMap(\.string).joined(separator: "; ")
            add("Concept map. This week: \(here)\(before.isEmpty ? "" : ". Builds on: \(before)")", nil)
        case "slot":
            add(Self.spoken(s("text")), line(starting: s("text")))
        case "personal":
            add("For you, from your dialogues", line(starting: "For you"), header: true)
            kids.forEach { read($0) }
        default:
            kids.forEach { read($0) }
        }
    }
}
