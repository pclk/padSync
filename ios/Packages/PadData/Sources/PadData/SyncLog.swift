import Foundation
import PadModel

/// The native sync's recent history for the status sheet (plan 1.5): each run's reason, how long it
/// took and how it ended, kept to the last `capacity`, with the averages the web's debug overlay
/// shows. In memory only.
public struct SyncLog: Sendable, Equatable {
    public init() {}

    public struct Run: Sendable, Equatable, Identifiable {
        public init(id: Int, at: Date, reason: String, ms: Double, outcome: String, ok: Bool) {
            self.id = id; self.at = at; self.reason = reason; self.ms = ms; self.outcome = outcome; self.ok = ok
        }
        public var id: Int
        public var at: Date
        public var reason: String
        public var ms: Double
        public var outcome: String
        public var ok: Bool
    }

    public static let capacity = 50
    public private(set) var runs: [Run] = []
    private var next = 0

    public mutating func record(at: Date, reason: String, ms: Double, outcome: String, ok: Bool) {
        runs.append(Run(id: next, at: at, reason: reason, ms: ms, outcome: outcome, ok: ok))
        next += 1
        if runs.count > Self.capacity { runs.removeFirst(runs.count - Self.capacity) }
    }

    /// Mean duration of the successful runs kept (nil before any).
    public var averageMs: Double? {
        let ok = runs.filter(\.ok)
        return ok.isEmpty ? nil : ok.reduce(0) { $0 + $1.ms } / Double(ok.count)
    }

    /// Failures among the last `window` runs.
    public func failures(inLast window: Int = 10) -> Int { runs.suffix(window).filter { !$0.ok }.count }
}
