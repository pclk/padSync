import Foundation

// A chat thread's turns as the reply viewer streams them (src/lib/chat-api.ts `mergeTurns`,
// `pollCursor`) and hint replies (src/lib/hints.ts `splitHintLadder`). Turns stay JSON so nothing
// the server adds is lost. Offsets count Unicode code points, as the Worker (PostgreSQL) and the
// web's `Array.from` do: `unicodeScalars` here. Goldens: tests/golden/chat.golden.ts.

public enum ChatTurns {
    static func points(_ s: String?) -> [Unicode.Scalar] { Array((s ?? "").unicodeScalars) }
    static func string(_ p: some Sequence<Unicode.Scalar>) -> String { var s = String.UnicodeScalarView(); s.append(contentsOf: p); return String(s) }
    static func num(_ v: JSONValue?) -> Double? { v?.jsNumber }

    /// `notNewer`: by the room's sequence when both have one, else by time (ISO strings).
    static func notNewer(_ old: JSONValue, _ t: JSONValue) -> Bool {
        if let a = num(old["rev"]), let b = num(t["rev"]) { return a >= b }
        return (old["updatedAt"]?.string ?? "") >= (t["updatedAt"]?.string ?? "")
    }

    /// `mergeTurns`: newer turns replace older ones; a delta extends only the text it was cut from.
    public static func merge(_ prev: [JSONValue], _ incoming: [JSONValue]) -> [JSONValue] {
        var map: [Int: JSONValue] = [:]
        var order: [Int] = []
        for t in prev { let n = Int(num(t["turn"]) ?? 0); if map[n] == nil { order.append(n) }; map[n] = t }
        for t in incoming {
            let n = Int(num(t["turn"]) ?? 0)
            let old = map[n]
            if let old, notNewer(old, t) { continue }
            let outputOffset = Int(num(t["outputOffset"]) ?? 0)
            let oldOut = points(old?["output"]?.string)
            if outputOffset != 0 && (old == nil || outputOffset > oldOut.count || Int(num(old?["outputRev"]) ?? 0) != Int(num(t["outputRev"]) ?? 0)) { continue }
            let tOffset = Int(num(t["thinkingOffset"]) ?? 0)
            let known = points(old?["thinking"]?.string)
            let stale = tOffset > known.count || (tOffset > 0 && Int(num(old?["thinkingRev"]) ?? 0) != Int(num(t["thinkingRev"]) ?? 0))
            let thinking = stale ? (old?["thinking"]?.string ?? "") : string(known.prefix(tOffset)) + (t["thinking"]?.string ?? "")
            guard case .object(var o) = t else { continue }
            o["output"] = .string((outputOffset != 0 ? string(oldOut.prefix(outputOffset)) : "") + (t["output"]?.string ?? ""))
            o["outputOffset"] = .int(0)
            o["thinking"] = .string(thinking)
            o["thinkingOffset"] = .int(0)
            if map[n] == nil { order.append(n) }
            map[n] = .object(o)
        }
        return order.sorted().compactMap { map[$0] }
    }

    /// `pollCursor`: `turn:outputLength:thinkingLength:outputRev:thinkingRev`, comma-joined.
    public static func pollCursor(_ turns: [JSONValue]) -> String {
        turns.map { t in
            let f = { (k: String) in num(t[k]).map { String(Int($0)) } ?? "0" }
            return "\(f("turn")):\(points(t["output"]?.string).count):\(points(t["thinking"]?.string).count):\(f("outputRev")):\(f("thinkingRev"))"
        }.joined(separator: ",")
    }

    // MARK: Hint replies

    public struct HintStep: Sendable, Equatable { public var level: Int; public var prompt: String; public var kind: String }
    public struct HintLadder: Sendable, Equatable { public var groundedIn: String; public var steps: [HintStep] }

    public static let hintsFence = "padsync-hints"

    /// `splitHintLadder`: the reply without its hints block, and the ladder in it. With no block, a
    /// finished reply's list items (else paragraphs) are the rungs; a streaming one shows nothing yet.
    public static func splitHintLadder(_ output: String, streaming: Bool = false) -> (text: String, ladder: HintLadder?) {
        let ns = output as NSString
        let fence = JSRegex.re("\\n?```" + hintsFence + "[^\\n]*\\n([\\s\\S]*?)(?:\\n```[ \\t]*(?:\\n|$)|$)")
        if let m = fence.firstMatch(in: output, range: NSRange(location: 0, length: ns.length)) {
            let text = (ns.substring(to: m.range.location) + ns.substring(from: m.range.location + m.range.length)).jsTrim
            if let raw = try? JSONValue.parse(Data(ns.substring(with: m.range(at: 1)).utf8)), case .object = raw {
                let kinds = ["question", "nudge", "next_step"]
                let list = raw["steps"]?.array ?? []
                let steps = list.enumerated().map { i, s -> HintStep in
                    let k = s["kind"]?.string
                    return HintStep(level: i + 1, prompt: s["prompt"]?.string?.jsTrim ?? "", kind: k.map { kinds.contains($0) } == true ? k! : i == 0 ? "question" : "nudge")
                }.filter { !$0.prompt.isEmpty }.prefix(6)
                if !steps.isEmpty { return (text, HintLadder(groundedIn: raw["groundedIn"]?.string?.jsTrim ?? "", steps: Array(steps))) }
            }
            return (text, nil)
        }
        if streaming || output.jsTrim.isEmpty { return (streaming ? "" : output, nil) }
        let items = JSRegex.split(output, "\\n(?=\\s*(?:\\d+[.)]|[-*])\\s)")
            .map { JSRegex.replace($0, "^\\s*(?:\\d+[.)]|[-*])\\s+", global: false) { _ in "" }.jsTrim }.filter { !$0.isEmpty }
        let parts = items.count > 1 ? items : JSRegex.split(output, "\\n\\s*\\n").map(\.jsTrim).filter { !$0.isEmpty }
        return ("", HintLadder(groundedIn: "", steps: parts.prefix(6).enumerated().map { HintStep(level: $0 + 1, prompt: $1, kind: $0 == 0 ? "question" : "nudge") }))
    }
}
