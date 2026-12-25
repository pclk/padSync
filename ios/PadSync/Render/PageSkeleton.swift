import PadModel
import UIKit

/// What a page of HTML shows until its layout is here: grey shapes where its headings, lines, boxes and
/// pictures will be, in the page's own column (PadModel.PageOutline), breathing slowly. The page then
/// comes in over them in the same place. Never its words: they'd be set another way, and move.
final class PageSkeleton: UIView {
    let revision: String
    private let bars = CALayer(), breath = CALayer()
    /// A layout that's a moment away comes without a flash of grey first.
    private static let patience: CFTimeInterval = 0.12

    init(_ outline: PageOutline, revision: String) {
        self.revision = revision
        super.init(frame: CGRect(x: 0, y: 0, width: outline.column, height: outline.height))
        // The page's side is white over the paper's pattern, as it is once it's laid out.
        backgroundColor = .white
        isUserInteractionEnabled = false
        isAccessibilityElement = true
        accessibilityLabel = "Loading this page"
        accessibilityIdentifier = "page-skeleton"
        layer.addSublayer(bars)
        bars.addSublayer(breath)
        // Shapes, not a picture: a lesson is many screens tall, and these take no memory for it.
        for (kind, colour, radius) in [(PageOutline.Kind.panel, "#f5f7fa", 6.0), (.picture, "#edf0f4", 6), (.text, "#e6eaf0", 4), (.heading, "#d5dce5", 4)] {
            let path = CGMutablePath()
            for p in outline.pieces where p.kind == kind && p.w > 0 && p.h > 0 {
                let r = min(radius, p.w / 2, p.h / 2)
                path.addRoundedRect(in: CGRect(x: p.x, y: p.y, width: p.w, height: p.h), cornerWidth: r, cornerHeight: r)
            }
            let shape = CAShapeLayer()
            shape.path = path
            shape.fillColor = UIColor(hex: colour)?.cgColor
            breath.addSublayer(shape)
        }
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        guard window != nil, bars.animation(forKey: "appear") == nil else { return }
        let appear = CABasicAnimation(keyPath: "opacity")
        appear.fromValue = 0
        appear.toValue = 1
        appear.beginTime = bars.convertTime(CACurrentMediaTime(), from: nil) + Self.patience
        appear.duration = 0.2
        appear.fillMode = .backwards
        bars.add(appear, forKey: "appear")
        guard !UIAccessibility.isReduceMotionEnabled else { return }
        let pulse = CABasicAnimation(keyPath: "opacity")
        pulse.fromValue = 1
        pulse.toValue = 0.5
        pulse.duration = 0.9
        pulse.autoreverses = true
        pulse.repeatCount = .infinity
        pulse.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
        // It goes on when the app comes back.
        pulse.isRemovedOnCompletion = false
        breath.add(pulse, forKey: "pulse")
    }

    /// Gives way to the page drawn under it.
    func leave(fading: Bool) {
        isAccessibilityElement = false
        guard fading, window != nil else { return removeFromSuperview() }
        UIView.animate(withDuration: 0.18, delay: 0, options: [.curveEaseOut, .allowUserInteraction]) { self.alpha = 0 } completion: { _ in self.removeFromSuperview() }
    }
}
