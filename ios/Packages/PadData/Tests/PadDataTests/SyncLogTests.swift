import Foundation
import Testing
import PadModel
@testable import PadData

/// The sync status sheet's history (Sync/SyncLog.swift, plan 1.5): averages over successful runs,
/// failures in the last few, and the oldest runs rolled off past the capacity.
struct SyncLogTests {
    @Test func averagesAndRollover() {
        var log = SyncLog()
        #expect(log.averageMs == nil)
        log.record(at: .now, reason: "edit", ms: 100, outcome: "synced", ok: true)
        log.record(at: .now, reason: "poll", ms: 300, outcome: "synced", ok: true)
        log.record(at: .now, reason: "poll", ms: 9000, outcome: "offline", ok: false)
        #expect(log.averageMs == 200 && log.failures() == 1)
        for i in 0..<(SyncLog.capacity + 5) { log.record(at: .now, reason: "r\(i)", ms: 10, outcome: "synced", ok: true) }
        #expect(log.runs.count == SyncLog.capacity)
        #expect(log.runs.first?.reason == "r5" && log.failures() == 0)
        #expect(Set(log.runs.map(\.id)).count == SyncLog.capacity)
    }
}
