import Foundation

/// Visible page-local rectangles, in the same coordinates as iPad ScreenView.
struct NotebookViewport: Equatable, Sendable {
    var regions: [String: CGRect] = [:]

    init() {}

    init(_ value: Any?) {
        guard let view = value as? [String: Any], let slices = view["slices"] as? [[String: Any]],
              let left = (view["x0"] as? NSNumber)?.doubleValue, let right = (view["x1"] as? NSNumber)?.doubleValue,
              left.isFinite, right.isFinite, right > left else { return }
        for slice in slices {
            guard let id = slice["sectionId"] as? String, let top = (slice["y0"] as? NSNumber)?.doubleValue,
                  let bottom = (slice["y1"] as? NSNumber)?.doubleValue, top.isFinite, bottom.isFinite,
                  bottom > top, (bottom - top).isFinite, (right - left).isFinite else { continue }
            regions[id] = CGRect(x: left, y: top, width: right - left, height: bottom - top)
        }
    }
}

/// Play sender timestamps one frame behind, with a little room for packet jitter.
/// Positions are absolute document coordinates, so changing page IDs never resets playback.
struct NotebookFollow {
    private var samples: [(time: Double, y: CGFloat, viewport: CGRect?)] = []
    private(set) var viewport: CGRect?
    private var lastStamp: Int64?
    private var lastArrival = -Double.infinity

    mutating func receive(y: CGFloat, stamp: Int64, now: Double, current: CGFloat, screen: CGFloat, viewport target: CGRect? = nil, direct: Bool = false) {
        let elapsed = now - lastArrival
        let interval = (Double(stamp) - Double(lastStamp ?? stamp)) / 1000
        if elapsed < 0.25 && (interval < 0 || (interval == 0 && !direct)) { return }
        lastStamp = stamp
        lastArrival = now
        let delay = min(0.10, max(0.045, interval + 0.012))
        if direct {
            // The next display tick can use this sample. Discard queued cloud
            // interpolation when switching to a low-latency local stream.
            samples = [(now, y, target)]
        } else if abs(y - current) > screen * 2 {
            samples = [(now, y, target)]
        } else if let last = samples.last, elapsed < 0.25, interval < 0.25 {
            let due = min(now + delay + 0.025, max(now + 0.008, last.time + interval))
            samples.append((max(last.time + 0.001, due), y, target))
            // A hidden window can keep receiving frames while its display link is suspended.
            if samples.count > 32 { samples.removeFirst(samples.count - 32) }
        } else {
            let start = viewport ?? target?.offsetBy(dx: 0, dy: current - y)
            samples = [(now, current, start), (now + 0.045, y, target)]
        }
    }

    mutating func position(at time: Double) -> CGFloat? {
        while samples.count > 1 && samples[1].time <= time { samples.removeFirst() }
        guard let a = samples.first else { return nil }
        viewport = a.viewport
        guard samples.count > 1 else { samples.removeAll(); return a.y }
        let b = samples[1]
        let t = max(0, (time - a.time) / (b.time - a.time))
        func mix(_ x: CGFloat, _ y: CGFloat) -> CGFloat { x + (y - x) * t }
        // Interpolate the whole screen before clipping to pages, even when the probe page changes.
        if let from = a.viewport, let to = b.viewport {
            viewport = CGRect(x: mix(from.minX, to.minX), y: mix(from.minY, to.minY),
                              width: mix(from.width, to.width), height: mix(from.height, to.height))
        }
        return mix(a.y, b.y)
    }

    var finished: Bool { samples.isEmpty }
}
