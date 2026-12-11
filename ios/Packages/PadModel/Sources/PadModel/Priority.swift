import Foundation

// Priority's pure parts (src/lib/priority.ts): each concept's card recall now, for study.md's
// Concept Context (ConceptContext.swift) and Today's plan (Today.swift takes it as `recall`).

public enum Priority {
    static let day = 86_400_000.0

    /// Each concept with everything under it (its sub-concepts, any depth).
    static func subtree(_ concepts: [JSONValue]) -> [String: Set<String>] {
        var kids: [String: [String]] = [:]
        for c in concepts {
            if let id = c["id"]?.string, let p = c["parent"]?.string, !p.isEmpty { kids[p, default: []].append(id) }
        }
        var under: [String: Set<String>] = [:]
        func walk(_ id: String, _ seen: inout Set<String>) -> Set<String> {
            if let u = under[id] { return u }
            var all: Set<String> = [id]
            if !seen.contains(id) {
                seen.insert(id)
                for k in kids[id] ?? [] { all.formUnion(walk(k, &seen)) }
            }
            under[id] = all
            return all
        }
        for c in concepts {
            guard let id = c["id"]?.string else { continue }
            var seen = Set<String>()
            _ = walk(id, &seen)
        }
        return under
    }

    /// `mastery()`: per concept with cards (its sub-concepts' too), the mean FSRS recall now of every
    /// prompt (one never answered counts 0), and how many cards. `states` is keyed by state id (`card:n`).
    public static func cardMastery(concepts: [JSONValue], cards: [ReviewCard], states: [String: CardSchedule], now: Int64) -> [String: (mastery: Double, cards: Int)] {
        let fsrs = FSRS()
        var byCard: [String: [CardSchedule]] = [:]
        for (id, st) in states.sorted(by: { $0.key < $1.key }) {
            guard let colon = id.lastIndex(of: ":") else { continue }
            byCard[String(id[..<colon]), default: []].append(st)
        }
        var recall: [String: [Double]] = [:]
        var count: [String: Int] = [:]
        for card in cards {
            guard let c = card.data["concept"]?.string, !c.isEmpty, !ConceptContext.truthy(card.data["suspended"]) else { continue }
            count[c, default: 0] += 1
            let n = Cards.prompts(card).count
            var rs = (byCard[card.id] ?? []).map { st -> Double in
                let days = max(0, (Double(now) - Double(st.lastAt)) / day)
                let f = st.fsrs
                guard let s = f["stability"]?.jsNumber, let sf = f["stabilityFast"]?.jsNumber, let d = f["difficulty"]?.jsNumber else { return 0 }
                let r = fsrs.retrievability(FSRS.Memory(stability: s, stabilityFast: sf, difficulty: d), elapsedDays: days)
                return r.isFinite ? min(1, max(0, r)) : 0
            }
            while rs.count < n { rs.append(0) }
            recall[c, default: []].append(contentsOf: rs)
        }
        let under = subtree(concepts)
        var out: [String: (mastery: Double, cards: Int)] = [:]
        for c in concepts {
            guard let id = c["id"]?.string else { continue }
            let ids = under[id] ?? [id]
            let rs = ids.sorted().flatMap { recall[$0] ?? [] }
            let n = ids.reduce(0) { $0 + (count[$1] ?? 0) }
            if !rs.isEmpty { out[id] = (rs.reduce(0, +) / Double(rs.count), n) }
        }
        return out
    }

    /// The recall map study.md's Concept Context and Today's plan read (concept → mastery).
    public static func recall(concepts: [JSONValue], cards: [ReviewCard], states: [String: CardSchedule], now: Int64) -> JSONValue {
        .object(cardMastery(concepts: concepts, cards: cards, states: states, now: now).mapValues { .number($0.mastery) })
    }
}
