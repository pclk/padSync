import UIKit

/// Live ink from the iPad: the stroke the Pencil is drawing goes over the sync socket every few tens
/// of milliseconds, so the Mac draws it before it is saved (src/lib/live-ink.ts has the format and
/// the receiver). PencilKit shows a stroke only once it ends, so the points come from the Pencil's
/// touches, watched by a recognizer that never takes them from the canvas. The frame names the saved
/// stroke's id when it ends, and the Mac's copy goes once that stroke paints.
@MainActor
final class LiveInk {
    private let context: EditorContext
    private let sectionId: String
    private var id = ""
    private var pts: [Double] = []
    private var style: [String: Any] = [:]
    private var started: TimeInterval = 0
    private var sent = 0
    private var lastSend: TimeInterval = 0
    /// Room-clock ms when the oldest unsent point was drawn.
    private var waitingSince: Int64?
    private var timer: Task<Void, Never>?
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
        guard interval > 0, tool.kind == .pen || tool.kind == .highlighter else { return }
        let hl = tool.kind == .highlighter
        id = newId()
        pts.removeAll(keepingCapacity: true)
        sent = 0
        lastSend = 0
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
        // When the oldest point not yet sent was drawn, on the room's clock: how the Mac times the lag.
        if waitingSince == nil { waitingSince = context.sync.socket?.serverNow() }
        schedule()
    }

    private func schedule() {
        guard timer == nil else { return }
        let wait = lastSend + interval - ProcessInfo.processInfo.systemUptime
        if wait <= 0 { return flush(end: nil) }
        timer = Task { [weak self] in
            try? await Task.sleep(for: .seconds(wait))
            guard let self, !Task.isCancelled else { return }
            self.timer = nil
            self.flush(end: nil)
        }
    }

    /// Finishes the stroke: kept under `strokeId`, or dropped (nil) when nothing was saved.
    private func end(as strokeId: String?) {
        timer?.cancel(); timer = nil
        finishing?.cancel(); finishing = nil
        active = false
        // Nothing was shown anywhere: nothing to finish.
        if sent > 0 { flush(end: strokeId.map { ("kept", $0) } ?? ("dropped", nil)) }
        id = ""
        pts.removeAll(keepingCapacity: true)
        sent = 0
    }

    private func flush(end: (String, String?)?) {
        guard !id.isEmpty else { return }
        let fresh = Array(pts[sent...])
        if fresh.isEmpty && end == nil { return }
        var frame: [String: Any] = ["t": "ink", "id": id, "notebookId": context.notebookId, "sectionId": sectionId, "from": sent, "pts": fresh]
        if sent == 0 { frame["style"] = style }
        if let waitingSince, !fresh.isEmpty { frame["at"] = waitingSince }
        if let (how, strokeId) = end {
            frame["end"] = how
            if let strokeId { frame["strokeId"] = strokeId }
        }
        // Not sent (socket closed): the next frame starts from the same place.
        guard context.sync.socket?.sendFrame(frame) == true else { return }
        sent = pts.count
        lastSend = ProcessInfo.processInfo.systemUptime
        waitingSince = nil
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
            if let onPencil { onPencil([t.location(in: view)]) }
        }
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
        guard let t = touches.first, let view else { return }
        let all = event.coalescedTouches(for: t) ?? [t]
        MainActor.assumeIsolated {
            ink?.moved(all, in: view)
            if let onPencil { onPencil(all.map { $0.location(in: view) }) }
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
