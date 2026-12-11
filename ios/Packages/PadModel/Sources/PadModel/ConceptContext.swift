import Foundation

// study.md's Concept Context (src/lib/concept-context.ts): the student's standing on a concept, its
// weak prerequisites and open gaps, from the course's study rows and its card recall by concept.
// Pure, on JSON as the web stores it, so the iPad sends the AI exactly what the web would.

public enum ConceptContext {
    /** Mastery at or above this is "solid". */
    public static let solid = 0.65

    /// JavaScript truthiness of a stored value (missing, null, false, 0, NaN and "" are false).
    static func truthy(_ v: JSONValue?) -> Bool {
        switch v {
        case nil, .null?: false
        case .bool(let b)?: b
        case .int(let i)?: i != 0
        case .double(let d)?: d != 0 && !d.isNaN
        case .string(let s)?: !s.isEmpty
        default: true
        }
    }

    static func openItems(_ xs: JSONValue?) -> [JSONValue] { (xs?.array ?? []).filter { !truthy($0["closedAt"]) } }

    public static func status(_ m: Double?) -> String { m == nil ? "cold" : m! < solid ? "low" : "solid" }

    /// `dialogueMastery`: 0–1 from the dialogues, nil if never discussed.
    public static func dialogueMastery(_ d: JSONValue?) -> Double? {
        guard let d, d != .null else { return nil }
        let phases = d["phases"], satisfied = d["satisfied"]
        if !truthy(phases?["recite"]) && !truthy(phases?["review"]) && !truthy(satisfied?["user"]) { return nil }
        var m = 0.3
        if truthy(satisfied?["user"]) { m += 0.3 }
        if truthy(satisfied?["ai"]) { m += 0.3 }
        if truthy(phases?["review"]) { m += 0.1 }
        m -= 0.15 * Double(openItems(d["gaps"]).count)
        return max(0, min(1, m))
    }

    /// `blendMastery`: cards 0.6, dialogues 0.4 when both are known.
    public static func blend(_ recall: Double?, _ said: Double?) -> Double? {
        if let r = recall, let s = said { return 0.6 * r + 0.4 * s }
        return recall ?? said
    }

    /// `weekOf`: a concept's own week or its nearest ancestor's.
    static func weekOf(_ id: String, _ byId: [String: JSONValue]) -> Double? {
        var seen = Set<String>()
        var c = byId[id]
        while let x = c, let xid = x["id"]?.string, !seen.contains(xid) {
            seen.insert(xid)
            if case let w? = x["week"]?.jsNumber { return w }
            guard let p = x["parent"]?.string, truthy(x["parent"]) else { break }
            c = byId[p]
        }
        return nil
    }

    public struct Mastery: Sendable { public var mastery: Double?; public var fsrsRecall: Double?; public var dialogueMastery: Double? }

    /// `masteryFrom`: card recall blended with each concept's dialogue record.
    public static func masteryFrom(_ studies: [String: JSONValue], _ recall: [String: JSONValue]) -> (String) -> Mastery {
        { id in
            let r = recall[id]?.jsNumber
            let said = dialogueMastery(studies[id])
            return Mastery(mastery: blend(r, said), fsrsRecall: r, dialogueMastery: said)
        }
    }

    public struct WeakPrereq: Sendable { public var id: String; public var label: String; public var mastery: Double?; public var openGapCount: Int }
    public struct Summary: Sendable {
        public var conceptId: String; public var label: String
        public var mastery: Double?; public var fsrsRecall: Double?; public var dialogueMastery: Double?
        public var status: String; public var weakPrereqs: [WeakPrereq]; public var openGaps: [String]
    }

    /// `getConceptContextSummary`.
    public static func summary(_ conceptId: String, concepts: [JSONValue], studies: [String: JSONValue], mastery: (String) -> Mastery) -> Summary {
        var byId: [String: JSONValue] = [:]
        // A Map built from a list keeps the last entry for a repeated id.
        for c in concepts { if let id = c["id"]?.string { byId[id] = c } }
        let target = byId[conceptId]
        let own = mastery(conceptId)
        var candidates: [String] = []
        if let p = target?["parent"]?.string, truthy(target?["parent"]), byId[p] != nil { candidates.append(p) }
        let week = weekOf(conceptId, byId)
        for r in (target?["related"]?.array ?? []).compactMap(\.string) {
            if let w = week, let rw = weekOf(r, byId), rw < w, byId[r] != nil, r != conceptId, !candidates.contains(r) { candidates.append(r) }
        }
        var weak: [WeakPrereq] = []
        for id in candidates {
            let m = mastery(id).mastery
            let gaps = openItems(studies[id]?["gaps"]).count
            if m == nil || m! < solid || gaps > 0 {
                weak.append(WeakPrereq(id: id, label: byId[id]?["label"]?.string ?? "undefined", mastery: m, openGapCount: gaps))
            }
            if weak.count >= 4 { break }
        }
        return Summary(conceptId: conceptId, label: target?["label"]?.string ?? conceptId, mastery: own.mastery, fsrsRecall: own.fsrsRecall,
                       dialogueMastery: own.dialogueMastery, status: status(own.mastery), weakPrereqs: weak,
                       openGaps: openItems(studies[conceptId]?["gaps"]).map { $0["text"]?.string ?? "undefined" })
    }

    static func pct(_ x: Double) -> String { "\(Int64(jsRound(x * 100)))%" }

    /// `conceptContextBlock`.
    public static func block(_ s: Summary) -> String {
        var parts: [String] = []
        if let r = s.fsrsRecall { parts.append("cards \(pct(r))") }
        if let d = s.dialogueMastery { parts.append("dialogues \(pct(d))") }
        let standing = s.mastery.map { "\(s.status), mastery \(pct($0))\(parts.isEmpty ? "" : " (\(parts.joined(separator: ", ")))")" }
            ?? "cold (no cards or dialogues on it yet)"
        func prereq(_ p: WeakPrereq) -> String {
            var bits = [p.mastery.map { "mastery \(pct($0))" } ?? "not studied yet"]
            if p.openGapCount > 0 { bits.append("\(p.openGapCount) open gap\(p.openGapCount == 1 ? "" : "s")") }
            return "\(p.id) \(p.label) (\(bits.joined(separator: ", ")))"
        }
        return [
            "## Concept Context",
            "Read-only, for you: where this student stands now. Use it to choose where to start; don't read it out.",
            "- This concept: \(standing)",
            "- Weak prerequisites: \(s.weakPrereqs.isEmpty ? "none known" : s.weakPrereqs.map(prereq).joined(separator: "; "))",
            "- Open gaps on it: \(s.openGaps.isEmpty ? "none" : "\(s.openGaps.count) (listed under Open gaps)")",
        ].joined(separator: "\n")
    }

    static let conceptIdPattern = try! NSRegularExpression(pattern: "^C\\d{1,3}(\\.\\d{1,3}){0,3}$")

    /// `conceptOf` (study-file.ts): a generated page's concept, or a problem's.
    public static func conceptOf(_ section: JSONValue?) -> String? {
        if let c = section?["html"]?["concept"]?.string, !c.isEmpty { return c }
        guard section?["kind"]?.string == "problem" else { return nil }
        if let c = section?["transferMeta"]?["conceptId"]?.string, !c.isEmpty { return c }
        if let c = section?["followUp"]?["concept"]?.string, !c.isEmpty { return c }
        for t in (section?["tags"]?.array ?? []).compactMap(\.string) {
            if conceptIdPattern.firstMatch(in: t, range: NSRange(t.startIndex..., in: t)) != nil { return t }
        }
        return nil
    }
}
