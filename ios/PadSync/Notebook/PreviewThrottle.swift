import Foundation

/// Send the first change immediately and the newest one at the next deadline.
/// Keep time against the original cadence so timer wake-up jitter doesn't cost
/// a whole display frame. Idle gestures don't run a display link.
@MainActor
final class PreviewThrottle {
    private var timer: Task<Void, Never>?
    private var next = 0.0

    func schedule(every interval: TimeInterval, send: @escaping @MainActor () -> Void) {
        guard interval > 0 else { return }
        let now = ProcessInfo.processInfo.systemUptime
        if now >= next {
            timer?.cancel()
            timer = nil
            next = now - next < interval / 2 ? next + interval : now + interval
            send()
            return
        }
        guard timer == nil else { return }
        let delay = next - now
        timer = Task { [weak self] in
            try? await Task.sleep(for: .seconds(delay), tolerance: .microseconds(100))
            guard let self, !Task.isCancelled else { return }
            self.timer = nil
            let time = ProcessInfo.processInfo.systemUptime
            self.next = time - self.next < interval / 2 ? self.next + interval : time + interval
            send()
        }
    }

    func reset() {
        timer?.cancel()
        timer = nil
        next = 0
    }
}
