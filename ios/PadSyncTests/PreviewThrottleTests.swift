import Foundation
import Testing
@testable import padSync

@MainActor
struct PreviewThrottleTests {
    @Test func coalescesAndSendsLastUpdate() async throws {
        let clock = PreviewThrottle()
        var sent = 0
        clock.schedule(every: 0) { sent += 1 }
        #expect(sent == 0)
        for _ in 0..<5 { clock.schedule(every: 0.05) { sent += 1 } }
        #expect(sent == 1)
        try await Task.sleep(for: .milliseconds(120))
        #expect(sent == 2)
    }

    @Test func liftingCancelsPendingSamplesAndNextStrokeStartsImmediately() async throws {
        let clock = PreviewThrottle()
        var sent: [Int] = []
        clock.schedule(every: 0.05) { sent.append(0) }
        clock.schedule(every: 0.05) { sent.append(1) }
        clock.reset()
        clock.schedule(every: NearbyLink.interval) { sent.append(2) }
        try await Task.sleep(for: .milliseconds(120))
        #expect(sent == [0, 2])
    }
}
