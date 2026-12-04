#if DEBUG
import QuartzCore
import UIKit

/// Debug builds only: the app's side of a tip-to-ink latency run (FT-006). Launch with
/// `-latencyRun` (and `-openNotebook <id>`), write ≥ 20 strokes while a ≥ 240 fps camera films the
/// tip and the screen, then close the notebook. Per stroke it notes the Pencil touch's timestamp, the
/// frame the first ink can be on (CADisplayLink: that frame's target presentation time), and when the
/// stroke was saved; and it flashes a black square in the top-left corner on that frame, so the video
/// shows which frame the app drew for. Written to Documents/latency/<time>.json, the `--app` sidecar
/// of scripts/pencil-latency.mjs. The display's own latency is not in these numbers: only the video
/// has it.
@MainActor
final class LatencyProbe: NSObject {
    static let shared = LatencyProbe()
    let enabled = ProcessInfo.processInfo.arguments.contains("-latencyRun")

    private struct Stroke { var touch: TimeInterval; var frame: TimeInterval?; var saved: TimeInterval? }
    private var strokes: [Stroke] = []
    private var link: CADisplayLink?
    private var fiducial: UIView?
    var zoom: () -> CGFloat = { 1 }

    /// The Pencil touched the canvas (LiveInkWatcher).
    func touchBegan(_ touch: UITouch, in view: UIView) {
        guard enabled else { return }
        strokes.append(Stroke(touch: touch.timestamp))
        if fiducial == nil, let window = view.window {
            let square = UIView(frame: CGRect(x: 0, y: 0, width: 80, height: 80))
            square.backgroundColor = .black
            square.isHidden = true
            square.isUserInteractionEnabled = false
            square.layer.zPosition = 10_000
            window.addSubview(square)
            fiducial = square
        }
        link?.invalidate()
        let l = CADisplayLink(target: self, selector: #selector(tick(_:)))
        l.preferredFrameRateRange = CAFrameRateRange(minimum: 120, maximum: 120, preferred: 120)
        l.add(to: .main, forMode: .common)
        link = l
    }

    @objc private func tick(_ l: CADisplayLink) {
        l.invalidate()
        link = nil
        guard !strokes.isEmpty, strokes[strokes.count - 1].frame == nil else { return }
        strokes[strokes.count - 1].frame = l.targetTimestamp
        fiducial?.isHidden = false
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { [weak self] in self?.fiducial?.isHidden = true }
    }

    /// The section saved the canvas's change (canvasViewDrawingDidChange).
    func saved() {
        guard enabled, !strokes.isEmpty, strokes[strokes.count - 1].saved == nil else { return }
        strokes[strokes.count - 1].saved = CACurrentMediaTime()
    }

    /// The notebook closed: writes the sidecar.
    func write() {
        guard enabled, !strokes.isEmpty else { return }
        let ms = { (a: TimeInterval, b: TimeInterval?) -> Any in b.map { ((($0 - a) * 1000) * 100).rounded() / 100 } ?? NSNull() }
        var info = utsname()
        uname(&info)
        let model = withUnsafeBytes(of: &info.machine) { String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self) }
        let body: [String: Any] = [
            "format": "padsync.pencil-latency-app", "version": 1, "appMode": "native",
            "hardware": model, "ipadosVersion": UIDevice.current.systemVersion,
            "maxFramesPerSecond": UIScreen.main.maximumFramesPerSecond,
            "lowPowerMode": ProcessInfo.processInfo.isLowPowerModeEnabled,
            "zoom": Double(zoom()),
            "strokes": strokes.enumerated().map { i, s in
                ["strokeIndex": i, "touchToFrameMs": ms(s.touch, s.frame), "touchToSavedMs": ms(s.touch, s.saved)] as [String: Any]
            },
        ]
        do {
            let dir = try FileManager.default.url(for: .documentDirectory, in: .userDomainMask, appropriateFor: nil, create: true).appendingPathComponent("latency")
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let file = dir.appendingPathComponent("\(Int(Date.now.timeIntervalSince1970)).json")
            try JSONSerialization.data(withJSONObject: body, options: [.prettyPrinted, .sortedKeys]).write(to: file)
            NSLog("LatencyProbe: wrote \(file.path)")
        } catch {
            NSLog("LatencyProbe: couldn't write: \(error)")
        }
        strokes = []
    }
}
#endif
