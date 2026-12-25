import UIKit

/// Live ink from the iPad: new Pencil points travel over the local link or the room
/// so the Mac draws them before the stroke is saved (src/lib/live-ink.ts has the format and
/// the receiver). PencilKit shows a stroke only once it ends, so the points come from the Pencil's
/// touches, watched by a recognizer that never takes them from the canvas. The frame names the saved
/// stroke's id when it ends, and the Mac's copy goes once that stroke paints.
@MainActor
final class LiveInk {
    private let context: EditorContext
    private let sectionId: String
    private var id = ""
    /// A late save must never finish the next stroke's preview.
    var previewID: String { id }
    private var pts: [Double] = []
    private var style: [String: Any] = [:]
    private var started: TimeInterval = 0
    private var localSent = 0
    private var localGeneration = 0
    private var roomSent = 0
    private let localTimer = PreviewThrottle()
    private let roomTimer = PreviewThrottle()
    /// Room-clock ms when the oldest unsent point was drawn.
    private var waitingSince: Int64?
    /// The Pencil lifted; the canvas's next drawing change says which stroke it became.
    private var finishing: Task<Void, Never>?
    private var active = false

    init(context: EditorContext, sectionId: String) {
        self.context = context
        self.sectionId = sectionId
    }

    private var interval: TimeInterval { Double(context.sync.config.liveInkMs) / 1000 }

    func began(_ touch: UITouch, in view: UIView) {
        end(as: nil)
        let tool = context.tool
        guard let socket = context.sync.socket, interval > 0 || socket.nearby?.connected == true,
              tool.kind == .pen || tool.kind == .highlighter else { return }
        let hl = tool.kind == .highlighter
        id = newId()
        pts.removeAll(keepingCapacity: true)
        started = touch.timestamp
        style = ["tool": hl ? "highlighter" : "pen", "color": hl ? tool.hlColor : tool.penColor, "size": hl ? tool.hlSize : tool.penSize,
                 "t0": Int64((Date.now.timeIntervalSince1970 * 1000).rounded()), "input": "pen", "device": context.database.device]
        active = true
        add([touch], in: view)
    }

    func moved(_ touches: [UITouch], in view: UIView) {
        guard active else { return }
        add(touches, in: view)
    }

    var erasing: Bool { context.tool.kind == .eraser }

    /// The Pencil lifted (or the touch was cancelled): wait briefly for the canvas to save it.
    func lifted(cancelled: Bool) {
        guard active else { return }
        active = false
        if cancelled { return end(as: nil) }
        finishing = Task { [weak self] in
            try? await Task.sleep(for: .seconds(1))
            guard !Task.isCancelled else { return }
            self?.end(as: nil)
        }
    }

    /// The canvas saved the stroke under `strokeId`.
    func saved(_ strokeId: String) {
        guard finishing != nil else { return }
        end(as: strokeId)
    }

    private func add(_ touches: [UITouch], in view: UIView) {
        pts.reserveCapacity(pts.count + touches.count * 6)
        for t in touches where t.type == .pencil || t.type == .direct {
            let p = t.location(in: view)
            let rx = round2(p.x), ry = round2(p.y)
            if pts.count >= 6, pts[pts.count - 6] == rx, pts[pts.count - 5] == ry { continue }
            let force = t.maximumPossibleForce > 0 ? Double(t.force / t.maximumPossibleForce) : 0.5
            pts.append(rx)
            pts.append(ry)
            pts.append(round3(t.type == .pencil ? force : 0.5))
            pts.append(round3(Double(t.altitudeAngle)))
            pts.append(round3(Double(t.azimuthAngle(in: view))))
            pts.append(max(0, ((t.timestamp - started) * 1000).rounded()))
        }
        guard let socket = context.sync.socket else { return }
        if socket.nearby?.connected == true {
            localTimer.schedule(every: NearbyLink.interval) { [weak self] in self?.flush(local: true) }
        }
        // A browser can join mid-stroke. Each route keeps its own offset so a
        // late join or fallback starts with style and every point it missed.
        if interval > 0 && (roomSent > 0 || socket.nearby?.needsRelay != false) {
            if waitingSince == nil { waitingSince = socket.serverNow() }
            roomTimer.schedule(every: interval) { [weak self] in self?.flush(local: false) }
        }
    }

    /// Finishes the stroke: kept under `strokeId`, or dropped (nil) when nothing was saved.
    private func end(as strokeId: String?) {
        localTimer.reset()
        roomTimer.reset()
        finishing?.cancel(); finishing = nil
        active = false
        // Nothing was shown anywhere: nothing to finish.
        let end: (String, String?) = strokeId.map { ("kept", $0) } ?? ("dropped", nil)
        if localSent > 0 { flush(local: true, end: end) }
        if roomSent > 0 || (localSent > 0 && context.sync.socket?.nearby?.needsRelay == true && interval > 0) {
            flush(local: false, end: end)
        }
        id = ""
        pts.removeAll(keepingCapacity: true)
        localSent = 0
        roomSent = 0
        waitingSince = nil
    }

    private func flush(local: Bool, end: (String, String?)? = nil) {
        guard !id.isEmpty, let socket = context.sync.socket else { return }
        if local, let generation = socket.nearby?.generation, localGeneration != generation {
            localGeneration = generation
            localSent = 0
        }
        var from = local ? localSent : roomSent
        guard from < pts.count || end != nil else { return }
        // Bound a late join's catch-up below the room and LAN frame limits.
        repeat {
            let to = min(from + 1800, pts.count)
            var frame: [String: Any] = ["t": "ink", "id": id, "notebookId": context.notebookId,
                                        "sectionId": sectionId, "from": from, "pts": Array(pts[from..<to])]
            if from == 0 { frame["style"] = style }
            if !local, let waitingSince, from < to { frame["at"] = waitingSince }
            if to == pts.count, let (how, strokeId) = end {
                frame["end"] = how
                if let strokeId { frame["strokeId"] = strokeId }
            }
            if local {
                guard socket.nearby?.send(frame) == true else { return }
                localSent = to
            } else {
                guard socket.sendFrame(frame) else { return }
                roomSent = to
                waitingSince = nil
            }
            from = to
        } while from < pts.count
    }

    private func round2(_ v: CGFloat) -> Double { (Double(v) * 100).rounded() / 100 }
    private func round3(_ v: Double) -> Double { (v * 1000).rounded() / 1000 }
}

/// Watches the Pencil on a canvas for LiveInk without ever recognizing, so PencilKit draws as usual.
final class LiveInkWatcher: UIGestureRecognizer, UIGestureRecognizerDelegate {
    var ink: LiveInk?
    /// Where the Pencil went, in the view's space, and nil when it lifts (SectionView's eraser).
    var onPencil: (([CGPoint]?) -> Void)?

    override init(target: Any?, action: Selector?) {
        super.init(target: target, action: action)
        cancelsTouchesInView = false
        delaysTouchesBegan = false
        delaysTouchesEnded = false
        allowedTouchTypes = [NSNumber(value: UITouch.TouchType.pencil.rawValue)]
        delegate = self
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        guard let t = touches.first, let view else { return }
        MainActor.assumeIsolated {
            #if DEBUG
            LatencyProbe.shared.touchBegan(t, in: view)
            #endif
            ink?.began(t, in: view)
            if ink?.erasing == true { onPencil?([t.location(in: view)]) }
        }
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
        guard let t = touches.first, let view else { return }
        let all = event.coalescedTouches(for: t) ?? [t]
        MainActor.assumeIsolated {
            ink?.moved(all, in: view)
            if ink?.erasing == true { onPencil?(all.map { $0.location(in: view) }) }
        }
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
        MainActor.assumeIsolated {
            ink?.lifted(cancelled: false)
            onPencil?(nil)
        }
        state = .failed
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) {
        MainActor.assumeIsolated {
            ink?.lifted(cancelled: true)
            onPencil?(nil)
        }
        state = .failed
    }

    func gestureRecognizer(_ g: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }
}
