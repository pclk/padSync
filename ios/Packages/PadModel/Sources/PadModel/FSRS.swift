import Foundation

// FSRS-7 as padSync schedules flashcards: a port of what `reviewed` in src/lib/cards.ts gets from
// ts-fsrs 6.0.0's `DefaultScheduler({ desiredRetention, enableFuzz: false })`. That is the FSRS-7
// dual-trace model (ts-fsrs dist/models/fsrs-7.mjs) behind the default middleware chain
// (dist/index.mjs `defaultSchedulerMiddlewares`, dist/middlewares-*.mjs, srs-kit's scheduler and
// date chrono): desired retention, fuzzing (off), stats, scheduled days, learning steps
// (1m, 10m; relearning 10m; graduating interval 1 day; model override on), maximum interval
// (36,500 days) and monotonic intervals, with fractional days.
//
// The TypeScript is the oracle: tests/golden/fsrs.golden.ts records its schedules and
// PadModelTests replays them here, to the millisecond. Change both together.

/// JavaScript's `Math.round`: the nearest integer, halves toward +∞ (Swift's `rounded()` sends
/// negative halves the other way).
@inline(__always) func jsRound(_ x: Double) -> Double {
    let floor = x.rounded(.down)
    return x - floor >= 0.5 ? floor + 1 : floor
}

@inline(__always) private func clamp(_ v: Double, _ lo: Double, _ hi: Double) -> Double { Swift.min(Swift.max(v, lo), hi) }
@inline(__always) private func roundTo8(_ x: Double) -> Double { jsRound(x * 1e8) / 1e8 }

/// A flashcard answer (ts-fsrs `Rating`, without Manual).
public enum Grade: Int, Sendable, CaseIterable, Codable {
    case again = 1, hard = 2, good = 3, easy = 4
}

/// The schedule of one prompt of a card: a `cardstate` row's data (`CardStateData` in
/// src/lib/types.ts). Times are epoch ms; `fsrs` holds the scheduler's own fields.
public struct CardSchedule: Sendable, Hashable {
    public var due: Int64
    public var lastAt: Int64
    public var firstAt: Int64
    public var reps: Int
    public var lapses: Int
    public var fsrs: [String: JSONValue]

    public init(due: Int64, lastAt: Int64, firstAt: Int64, reps: Int, lapses: Int, fsrs: [String: JSONValue]) {
        self.due = due
        self.lastAt = lastAt
        self.firstAt = firstAt
        self.reps = reps
        self.lapses = lapses
        self.fsrs = fsrs
    }

    /// From a `cardstate` row's data; nil when it isn't one.
    public init?(json: JSONValue) {
        guard let o = json.object, let due = o["due"]?.int else { return nil }
        self.init(due: due, lastAt: o["lastAt"]?.int ?? 0, firstAt: o["firstAt"]?.int ?? 0,
                  reps: Int(o["reps"]?.int ?? 0), lapses: Int(o["lapses"]?.int ?? 0), fsrs: o["fsrs"]?.object ?? [:])
    }

    public var json: JSONValue {
        .object(["due": .int(due), "lastAt": .int(lastAt), "firstAt": .int(firstAt), "reps": .int(Int64(reps)),
                 "lapses": .int(Int64(lapses)), "fsrs": .object(fsrs)])
    }
}

public enum FSRSError: Error, Equatable, Sendable {
    /// The stored state can't be scheduled (a field missing or out of range, as ts-fsrs's schema
    /// would refuse it). The row is kept as it is; the card can't be answered until it's fixed.
    case invalidCard(String)
    /// The review is earlier than the card's last review (another device's clock).
    case negativeElapsed
}

public struct FSRS: Sendable {
    public static let defaultWeights: [Double] = [
        0.1104, 2.2395, 3.9221, 11.7841, 6.1686, 0.6457, 3.6807, 1.9795, 0, 1.3826, 0.7024, 0.5999, 0.8146, 0.6398, 1,
        1.3207, 0.6707, 3.8668, 0.4416, 0.0934, 1.8631, 0.6162, 1.0869, 0.1567, 0.0801, 0.2421, 0.9464, 0.1433, 0.7145,
        0, 0.5667, 0.3734, 0.5333, 0.3048,
    ]
    public static let defaultRetention = 0.9
    static let msPerDay = 86_400_000.0
    static let maximumInterval = 36_500.0
    static let graduatingInterval = 1.0
    /// `defaultLearningSteps` and `defaultRelearningSteps`, in minutes.
    static let learningSteps: [Double] = [1, 10]
    static let relearningSteps: [Double] = [10]

    public let retention: Double
    let w: [Double]

    public init(retention: Double = FSRS.defaultRetention) {
        self.retention = retention
        w = Self.defaultWeights
    }

    // MARK: The model (FSRS7Algorithm)

    struct Memory: Hashable {
        var stability: Double
        var stabilityFast: Double
        var difficulty: Double
        static let zero = Memory(stability: 0, stabilityFast: 0, difficulty: 0)
    }

    private enum Bounds {
        static let sMin = 1e-4, sMax = 36_500.0, fastMin = 1e-4, fastMax = 36_500.0, dMin = 1.0, dMax = 10.0
    }
    private static let minT = 1.0 / 86_400
    private static let logMinT = log(minT)
    private static let logSMax = log(Bounds.sMax)

    private struct Fast { var decay: Double; var scale: Double }
    private struct Curve { var fast: Fast; var decay: Double; var scale: Double; var weight1: Double; var weight2: Double; var total: Double }

    private func prepareFast(_ s: Double) -> Fast {
        let decay = -clamp(w[23] * pow(s, w[33] - 0.3), 0.01, 0.95)
        return Fast(decay: decay, scale: (exp(Swift.min(log(w[25]) / decay, 60)) - 1) / s)
    }

    private static func fastComponent(_ t: Double, _ p: Fast) -> (recall: Double, derivative: Double) {
        let days = Swift.max(t, 0)
        let base = 1 + p.scale * days
        return (pow(base, p.decay), p.decay * pow(base, p.decay - 1) * p.scale)
    }

    private func prepareCurve(_ m: Memory) -> Curve {
        let s = clamp(m.stability, Bounds.sMin, Bounds.sMax)
        let sFast = clamp(m.stabilityFast, Bounds.fastMin, Bounds.fastMax)
        let d = clamp(m.difficulty, Bounds.dMin, Bounds.dMax)
        let decay = -clamp(w[24], 0.01, 0.95)
        let scale = (pow(w[26], 1 / decay) - 1) * exp((d - 5) * (w[32] - 0.3)) / s
        let weight1 = w[27] * pow(sFast, -w[29])
        let weight2 = w[28] * pow(s, w[30]) * exp((d - 5) * (w[31] - 0.5))
        return Curve(fast: prepareFast(sFast), decay: decay, scale: scale, weight1: weight1, weight2: weight2, total: weight1 + weight2)
    }

    private static func computeCurve(_ t: Double, _ p: Curve) -> (retrievability: Double, derivative: Double) {
        let days = Swift.max(t, 0)
        let fast = fastComponent(days, p.fast)
        let base = 1 + p.scale * days
        let slow = pow(base, p.decay)
        let derivative = p.decay * pow(base, p.decay - 1) * p.scale
        return ((p.weight1 * fast.recall + p.weight2 * slow) / p.total * 0.99998 + 1e-5,
                (p.weight1 * fast.derivative + p.weight2 * derivative) / p.total * 0.99998)
    }

    func retrievability(_ m: Memory, elapsedDays: Double) -> Double {
        Self.computeCurve(elapsedDays, prepareCurve(m)).retrievability
    }

    private func initStability(_ g: Grade) -> Double { clamp(w[g.rawValue - 1], Bounds.sMin, Bounds.sMax) }
    private func initDifficulty(_ g: Int) -> Double { w[4] - exp(w[5] * Double(g - 1)) + 1 }

    /// Raw fractional days until recall falls to `retention`.
    func nextInterval(_ m: Memory, retention: Double) -> Double {
        let target = clamp(retention, 1e-4, 0.9999)
        if target >= 0.9999 { return 0 }
        let s = clamp(m.stability, Bounds.sMin, Bounds.sMax)
        let sFast = clamp(m.stabilityFast, Bounds.fastMin, Bounds.fastMax)
        let maxStability = Swift.max(s, sFast)
        let p = prepareCurve(m)
        var logT = log(maxStability)
        for _ in 0..<7 {
            logT = clamp(logT, Self.logMinT, Self.logSMax)
            let t = clamp(exp(logT), Self.minT, Bounds.sMax)
            let c = Self.computeCurve(t, p)
            logT -= clamp((c.retrievability - target) / Swift.min(c.derivative * t, -1e-12), -4, 4)
            if !logT.isFinite { break }
        }
        let interval = clamp(exp(logT), 0, Bounds.sMax)
        if abs(Self.computeCurve(interval, p).retrievability - target) <= 0.001 { return interval }
        var low = 0.0
        var high = Swift.min(Swift.max(maxStability, 1), Bounds.sMax)
        while Self.computeCurve(high, p).retrievability > target && high < Bounds.sMax { high = Swift.min(high * 2, Bounds.sMax) }
        for _ in 0..<50 {
            let mid = (low + high) / 2
            if Self.computeCurve(mid, p).retrievability > target { low = mid } else { high = mid }
        }
        return (low + high) / 2
    }

    private func nextStability(_ s: Double, _ d: Double, _ r: Double, _ g: Grade, _ start: Int) -> Double {
        let fail = w[start + 3] * (pow(s + 1, w[start + 4]) - 1) * exp((1 - r) * w[start + 5])
        let pls = Swift.min(s, fail)
        if g == .again { return pls }
        let hardPenalty = g == .hard ? w[start + 6] : 1
        let easyBonus = g == .easy ? w[start + 7] : 1
        let increase = exp(w[start] - 1.5) * (11 - d) * pow(s, -w[start + 1]) * (exp((1 - r) * w[start + 2]) - 1) * hardPenalty * easyBonus + 1
        return Swift.max(pls, s * increase)
    }

    func nextState(_ m: Memory, elapsedDays: Double, grade g: Grade, retrievability r: Double) throws -> Memory {
        if m == .zero {
            let s = initStability(g)
            return Memory(stability: clamp(roundTo8(s), Bounds.sMin, Bounds.sMax),
                          stabilityFast: clamp(roundTo8(s * 0.8), Bounds.fastMin, Bounds.fastMax),
                          difficulty: clamp(roundTo8(initDifficulty(g.rawValue)), Bounds.dMin, Bounds.dMax))
        }
        guard m.stability > 0, m.stabilityFast > 0 else {
            throw FSRSError.invalidCard("Invalid FSRS7 memory state: both stabilities must be positive")
        }
        guard r.isFinite, r > 0, r < 1 else { throw FSRSError.invalidCard("Retrievability should be in the range (0,1)") }
        let s = clamp(m.stability, Bounds.sMin, Bounds.sMax)
        let sFast = clamp(m.stabilityFast, Bounds.fastMin, Bounds.fastMax)
        let d = clamp(m.difficulty, Bounds.dMin, Bounds.dMax)
        let stability = nextStability(s, d, r, g, 7)
        var stabilityFast = nextStability(sFast, d, Self.fastComponent(elapsedDays, prepareFast(sFast)).recall, g, 15)
        if g == .again { stabilityFast = Swift.min(stabilityFast, stability * 0.8) }
        var deltaD = -w[6] * Double(g.rawValue - 3)
        if g == .again { deltaD *= r + 0.1 }
        let difficulty = 0.01 * initDifficulty(4) + 0.99 * (d + (10 - d) * deltaD / 9)
        return Memory(stability: clamp(roundTo8(stability), Bounds.sMin, Bounds.sMax),
                      stabilityFast: clamp(roundTo8(stabilityFast), Bounds.fastMin, Bounds.fastMax),
                      difficulty: clamp(roundTo8(difficulty), Bounds.dMin, Bounds.dMax))
    }

    // MARK: The scheduler

    /// The card as the scheduler reads it: a fresh card overlaid with the stored fields, as
    /// `reviewed` in cards.ts builds it, then checked as srs-kit's card schema checks it.
    struct Card {
        var memory: Memory
        var state: Int
        var learningStep: Int
        var reps: Int
        var lapses: Int
        var dueAt: Int64
        var lastReviewAt: Int64?
    }

    static let scheduleStatuses: Set<String> = ["new", "learning", "review"]

    func card(from schedule: CardSchedule?, now: Int64) throws -> Card {
        guard let schedule else {
            return Card(memory: .zero, state: 0, learningStep: 0, reps: 0, lapses: 0, dueAt: now, lastReviewAt: nil)
        }
        // Fresh fields first, the stored ones over them (`{ ...fresh, ...state.fsrs }`).
        var f: [String: JSONValue] = ["stability": .int(0), "stabilityFast": .int(0), "difficulty": .int(0), "state": .int(0),
                                      "scheduleStatus": .string("new"), "reps": .int(0), "lapses": .int(0),
                                      "learningStep": .int(0), "scheduledDays": .int(0)]
        for (k, v) in schedule.fsrs { f[k] = v }
        func number(_ key: String) throws -> Double {
            guard let v = f[key], case let d? = v.jsNumber, d.isFinite else { throw FSRSError.invalidCard("Expected finite \(key)") }
            return d
        }
        func integer(_ key: String, required: Bool = true) throws -> Int {
            guard let v = f[key], v != .null else {
                if required { throw FSRSError.invalidCard("Expected \(key)") }
                return 0
            }
            guard case let d? = v.jsNumber, d >= 0, d == d.rounded(), d <= 9_007_199_254_740_991 else {
                throw FSRSError.invalidCard("Expected non-negative integer \(key)")
            }
            return Int(d)
        }
        let memory = Memory(stability: try number("stability"), stabilityFast: try number("stabilityFast"), difficulty: try number("difficulty"))
        let state = try integer("state")
        guard (0...3).contains(state) else { throw FSRSError.invalidCard("Expected state") }
        guard let status = f["scheduleStatus"]?.string, Self.scheduleStatuses.contains(status) else {
            throw FSRSError.invalidCard("Expected known scheduleStatus")
        }
        let reps = try integer("reps"), lapses = try integer("lapses")
        let learningStep = try integer("learningStep", required: false)
        let scheduled = try number("scheduledDays")
        guard scheduled >= 0 else { throw FSRSError.invalidCard("scheduledDays must be finite and non-negative") }
        // `state.lastAt ? new Date(state.lastAt) : null`: 0 means never.
        return Card(memory: memory, state: state, learningStep: learningStep, reps: reps, lapses: lapses,
                    dueAt: schedule.due, lastReviewAt: schedule.lastAt != 0 ? schedule.lastAt : nil)
    }

    /// The new schedule after answering `grade` at `now` (epoch ms): `reviewed` in cards.ts.
    public func review(_ schedule: CardSchedule?, grade: Grade, now: Int64) throws -> CardSchedule {
        let card = try card(from: schedule, now: now)
        let elapsed = card.state == 0 ? 0 : Double(now - (card.lastReviewAt ?? card.dueAt)) / Self.msPerDay
        guard elapsed.isFinite, elapsed >= 0 else { throw FSRSError.negativeElapsed }
        let r = retrievability(card.memory, elapsedDays: elapsed)

        // The candidate: each grade's next memory state, computed once.
        var memoryByGrade: [Grade: Memory] = [:]
        func step(_ g: Grade) throws -> Memory {
            if let m = memoryByGrade[g] { return m }
            let m = try nextState(card.memory, elapsedDays: elapsed, grade: g, retrievability: r)
            memoryByGrade[g] = m
            return m
        }

        // Learning steps (calculateLearningSteps / resolveLearningSteps).
        let relearning = card.state == 3 || card.state == 2
        let stepList = relearning ? Self.relearningSteps : Self.learningSteps
        var steps: [Grade: (minutes: Double, nextStep: Int)] = [:]
        if !stepList.isEmpty && card.learningStep < stepList.count {
            if card.state == 2 {
                steps[.again] = (stepList[Swift.max(0, card.learningStep)], 0)
            } else {
                let first = stepList[0]
                let second: Double? = stepList.count > 1 ? stepList[1] : nil
                steps[.again] = (first, 0)
                steps[.hard] = (second.map { (first + $0) / 2 } ?? first * 1.5, card.learningStep)
                if card.learningStep + 1 < stepList.count {
                    let next = card.learningStep == 0 && second != nil ? second! : stepList[card.learningStep + 1]
                    if next > 0 { steps[.good] = (next, card.learningStep + 1) }
                }
            }
        }
        var stepIntervals: [Grade: Double] = [:]
        for g in Grade.allCases {
            guard let s = steps[g] else { continue }
            let minutes = jsRound(Swift.max(0, s.minutes) * 60) / 60
            if minutes > 0 { stepIntervals[g] = minutes / 1440 }
        }
        var overridesStep: [Grade: Bool] = [:]
        // The interval for a grade with the learning-step policy applied (getLearningStepInterval,
        // model override on): the decorated `candidate.nextInterval`.
        func interval(_ g: Grade) throws -> Double {
            let model = nextInterval(try step(g), retention: retention)
            let stepInterval = stepIntervals[g]
            let value: Double
            if g == .again {
                value = stepInterval.map { Swift.max($0, Swift.min(model, Self.graduatingInterval)) } ?? model
            } else {
                value = stepInterval.map { Swift.max($0, model) } ?? (stepList.isEmpty ? model : Swift.max(model, Self.graduatingInterval))
            }
            overridesStep[g] = stepInterval != nil && value != stepInterval
            return value
        }

        // The middleware chain unwinding: terminal, monotonic, maximum interval, learning steps.
        let memory = try step(grade)
        var scheduled = try interval(grade)
        switch grade {
        case .again: scheduled = Self.scheduleDay([scheduled])
        case .hard: scheduled = Self.scheduleDay([try interval(.again), scheduled])
        case .good: scheduled = Self.scheduleDay([try interval(.again), try interval(.hard), scheduled])
        case .easy: scheduled = Self.scheduleDay([try interval(.again), try interval(.hard), try interval(.good), scheduled])
        }
        scheduled = Swift.min(scheduled, Self.maximumInterval)
        if let s = stepIntervals[grade], overridesStep[grade] != true { scheduled = s }

        var state = 2, status = "review", learningStep = 0
        if (grade == .again && overridesStep[.again] == true) || scheduled < Self.graduatingInterval {
            state = card.state == 0 ? 1 : card.state == 2 ? 3 : card.state
            status = "learning"
            if stepIntervals[grade] != nil, let s = steps[grade] { learningStep = Swift.max(0, s.nextStep) }
        }
        let reps = card.reps + 1
        let lapses = grade == .again && card.state == 2 ? card.lapses + 1 : card.lapses
        let days = Swift.max(0, scheduled)
        // `new Date(now + days * MS_PER_DAY)`: the Date keeps whole milliseconds, cut toward zero.
        let due = Int64((Double(now) + scheduled * Self.msPerDay).rounded(.towardZero))
        return CardSchedule(due: due, lastAt: now, firstAt: schedule?.firstAt ?? now, reps: reps, lapses: lapses, fsrs: [
            "stability": .number(memory.stability), "stabilityFast": .number(memory.stabilityFast),
            "difficulty": .number(memory.difficulty), "state": .int(Int64(state)), "scheduleStatus": .string(status),
            "reps": .int(Int64(reps)), "lapses": .int(Int64(lapses)), "learningStep": .int(Int64(learningStep)),
            "scheduledDays": .number(days),
        ])
    }

    /// The next schedule for each answer, without saving anything (`previewAnswers` in cards.ts).
    public func preview(_ schedule: CardSchedule?, now: Int64) throws -> [Grade: CardSchedule] {
        var out: [Grade: CardSchedule] = [:]
        for g in Grade.allCases { out[g] = try review(schedule, grade: g, now: now) }
        return out
    }

    /// `calculateScheduleDay`: the current grade's interval kept after every lower grade's.
    static func scheduleDay(_ candidates: [Double]) -> Double {
        let toSeconds = { (days: Double) in jsRound(days * 86_400) }
        var scheduledDay: Double?
        var subDay = candidates[0]
        for (i, interval) in candidates.enumerated() {
            if interval >= 1 {
                scheduledDay = Swift.min(scheduledDay.map { Swift.max(interval, $0 + 1) } ?? interval, maximumInterval)
            } else if scheduledDay == nil && i > 0 {
                let raised = Swift.max(interval, subDay)
                subDay = subDay > 0 && toSeconds(interval) >= toSeconds(candidates[i - 1]) && toSeconds(raised) == toSeconds(subDay)
                    ? subDay + 1.0 / 86_400 : raised
            }
        }
        return scheduledDay ?? subDay
    }
}

extension JSONValue {
    /// A number as JavaScript reads it (an integer or a double).
    public var jsNumber: Double? {
        switch self {
        case .int(let i): Double(i)
        case .double(let d): d
        default: nil
        }
    }

    /// A JSON number for a double, as an integer when it is one (as JSON.stringify writes it).
    public static func number(_ d: Double) -> JSONValue {
        if d.isFinite, d == d.rounded(), abs(d) < 9_007_199_254_740_992 { return .int(Int64(d)) }
        return .double(d)
    }
}
