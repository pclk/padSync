import Foundation

// Priority's pure parts (src/lib/priority.ts): each concept's card recall now (for study.md's
// Concept Context and Today's `recall`), and importance and urgency, which Today's plan ranks
// its diagnostic and practice slots by.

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

    // MARK: importance and urgency

    static let weights: [(key: String, w: Double)] = [("pastYear", 0.35), ("problems", 0.25), ("lecture", 0.25), ("reading", 0.15)]

    /// `importance(course)`: what the course's files spend on each concept (its sub-concepts' too),
    /// each signal as a share of the most any concept gets; 0.5 each when the course has no signals.
    public static func importance(_ course: JSONValue) -> [String: Double] {
        let concepts = course["concepts"]?.array ?? []
        let stats = course["stats"]?.object ?? [:]
        let under = subtree(concepts)
        func n(_ v: JSONValue?, _ k: String) -> Double { v?[k]?.jsNumber ?? 0 }
        var raw: [(id: String, v: [String: Double])] = []
        for c in concepts {
            guard let id = c["id"]?.string else { continue }
            var sum: [String: Double] = ["pastYear": 0, "problems": 0, "lecture": 0, "reading": 0]
            for x in (under[id] ?? [id]).sorted() {
                guard let st = stats[x], st != .null else { continue }
                sum["pastYear"]! += n(st, "marks") + 2 * n(st, "pastYear")
                sum["problems"]! += n(st, "problems")
                sum["lecture"]! += n(st, "lecture")
                sum["reading"]! += n(st, "passages") + n(st, "figures")
            }
            raw.append((id, sum))
        }
        var mx: [String: Double] = ["pastYear": 0, "problems": 0, "lecture": 0, "reading": 0]
        for r in raw { for (k, v) in r.v { mx[k] = max(mx[k]!, v) } }
        let used = weights.filter { mx[$0.key]! > 0 }
        let total = used.reduce(0.0) { $0 + $1.w }
        var out: [String: Double] = [:]
        for r in raw {
            out[r.id] = total != 0 ? used.reduce(0.0) { $0 + ($1.w / total) * (r.v[$1.key]! / mx[$1.key]!) } : 0.5
        }
        return out
    }

    static func calendar(_ zone: TimeZone) -> Calendar {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = zone
        return cal
    }

    /// `new Date(t).setHours(0, 0, 0, 0)`: the start of t's local day.
    static func startOfDay(_ t: Double, zone: TimeZone) -> Double {
        calendar(zone).startOfDay(for: Date(timeIntervalSince1970: t / 1000)).timeIntervalSince1970 * 1000
    }

    static let isoPattern = try! NSRegularExpression(pattern: "^(\\d{4})-(\\d{2})-(\\d{2})(?:T(\\d{2}):(\\d{2})(?::(\\d{2})(?:\\.(\\d+))?)?(Z|[+-]\\d{2}:\\d{2})?)?$")

    /// `Date.parse` for the ISO forms course data uses: a date alone is UTC midnight, a date and time
    /// without a zone is local, with a zone (Z, ±hh:mm) is that zone. Nil where JavaScript gives NaN.
    public static func jsDateParse(_ s: String, zone: TimeZone) -> Double? {
        let ns = s as NSString
        guard let m = isoPattern.firstMatch(in: s, range: NSRange(location: 0, length: ns.length)) else { return nil }
        func g(_ i: Int) -> String? { let r = m.range(at: i); return r.location == NSNotFound ? nil : ns.substring(with: r) }
        guard let y = Int(g(1)!), let mo = Int(g(2)!), let d = Int(g(3)!), (1...12).contains(mo), (1...31).contains(d) else { return nil }
        var c = DateComponents(year: y, month: mo, day: d)
        let hasTime = g(4) != nil
        if hasTime {
            guard let h = Int(g(4)!), let mi = Int(g(5)!), h <= 24, mi <= 59 else { return nil }
            c.hour = h; c.minute = mi; c.second = Int(g(6) ?? "0") ?? 0
            if let f = g(7) { c.nanosecond = (Int(String((f + "00").prefix(3))) ?? 0) * 1_000_000 }
        }
        let tz: TimeZone
        if let z = g(8) {
            if z == "Z" { tz = TimeZone(secondsFromGMT: 0)! } else {
                let sign = z.hasPrefix("-") ? -1 : 1
                let parts = z.dropFirst().split(separator: ":")
                guard parts.count == 2, let hh = Int(parts[0]), let mm = Int(parts[1]) else { return nil }
                tz = TimeZone(secondsFromGMT: sign * (hh * 3600 + mm * 60))!
            }
        } else { tz = hasTime ? zone : TimeZone(secondsFromGMT: 0)! }
        guard let date = calendar(tz).date(from: c) else { return nil }
        return (date.timeIntervalSince1970 * 1000).rounded()
    }

    /// `taughtFrom`: the concept's first teaching day (its week's Monday), from its own week or an ancestor's.
    static func taughtFrom(_ c: JSONValue, course: JSONValue, byId: [String: JSONValue], zone: TimeZone) -> Double? {
        var seen = Set<String>()
        var x: JSONValue? = c
        while let cur = x, let id = cur["id"]?.string, !seen.contains(id) {
            seen.insert(id)
            if let w = cur["week"] {
                let from = (course["weeks"]?.array ?? []).first { $0["n"] == w || ($0["n"]?.jsNumber != nil && $0["n"]?.jsNumber == w.jsNumber) }?["from"]?.string
                guard let from, !from.isEmpty else { return nil }
                return jsDateParse("\(from)T00:00:00", zone: zone)
            }
            guard let p = cur["parent"]?.string, !p.isEmpty else { break }
            x = byId[p]
        }
        return nil
    }

    /// `urgency(c, course, now)`: 1 / (1 + days to the next exam or quiz covering it / 7); 0.1 with none.
    public static func urgency(_ c: JSONValue, course: JSONValue, now: Int64, zone: TimeZone) -> Double {
        var byId: [String: JSONValue] = [:]
        for x in course["concepts"]?.array ?? [] { if let id = x["id"]?.string { byId[id] = x } }
        let from = taughtFrom(c, course: course, byId: byId, zone: zone)
        let today = startOfDay(Double(now), zone: zone)
        let next = (course["assessments"]?.array ?? []).compactMap { a -> Double? in
            let kind = a["kind"]?.string
            guard kind == "exam" || kind == "quiz", let start = a["start"]?.string else { return nil }
            guard let at = jsDateParse(start.utf16.count == 10 ? "\(start)T00:00:00" : start, zone: zone) else { return nil }
            return at >= today && (from == nil || from! < at) ? at : nil
        }.min()
        guard let at = next else { return 0.1 }
        let days = max(0, jsRound((startOfDay(at, zone: zone) - today) / day))
        return 1 / (1 + days / 7)
    }
}
