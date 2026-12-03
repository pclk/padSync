import Foundation

/// A book's furthest place read (`reading.reached` in src/lib/reading.ts), so the reading AI knows
/// where the spoilers start. A page counts once it has stayed on screen `dwell`, so scrolling past
/// it doesn't, the same as the web editor.
enum ReadingPosition {
    /// `READ_DWELL_MS`.
    static let dwell: TimeInterval = 8

    /// `advanceReached`: the notebook's `reading` with `reached` moved on to `index`, or nil when
    /// it isn't a book or that place was already reached.
    static func advanced(_ reading: JSONValue?, to index: Int) -> JSONValue? {
        guard var reading, case .object = reading, index > Int(reading["reached"]?.int ?? -1) else { return nil }
        reading["reached"] = .int(Int64(index))
        return reading
    }
}
