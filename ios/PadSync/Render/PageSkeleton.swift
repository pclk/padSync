import PadModel
import UIKit

/// What a page of HTML shows until its layout is here: grey shapes where its headings, lines, boxes and
/// pictures will be, in the page's own column (PadModel.PageOutline), breathing slowly. The page then
/// comes in over them in the same place. Never its words: they'd be set another way, and move.
///
/// What a drop-down holds has one too, in the room its line opens until its sheet is here (`held`). That's
/// often one slide, a plain box, so light passes over it: it's coming, not empty.
final class PageSkeleton: UIView {
    let revision: String
    private let bars = CALayer(), breath = CALayer()
    /// The light that passes over what a drop-down holds, instead of breathing.
    private var sheen: CAGradientLayer?
    /// A layout that's a moment away comes without a flash of grey first. A line that was tapped answers at once.
    private let patience: CFTimeInterval

    convenience init(_ outline: PageOutline, revision: String) {
        self.init(outline, revision: revision, frame: CGRect(x: 0, y: 0, width: outline.column, height: outline.height), x: 0, patience: 0.12)
        // The page's side is white over the paper's pattern, as it is once it's laid out.
        backgroundColor = .white
        isAccessibilityElement = true
        accessibilityLabel = "Loading this page"
        accessibilityIdentifier = "page-skeleton"
    }

    /// In the room a line opened, `frame` in the page; its shapes start at `x`.
    convenience init(held outline: PageOutline, revision: String, frame: CGRect, x: Double) {
        self.init(outline, revision: revision, frame: frame, x: x, patience: 0)
        clipsToBounds = true
        accessibilityIdentifier = "line-skeleton"
        let light = CAGradientLayer(), cut = CAShapeLayer(), all = CGMutablePath()
        for case let shape as CAShapeLayer in breath.sublayers ?? [] { if let path = shape.path { all.addPath(path) } }
        cut.path = all
        light.frame = CGRect(x: 0, y: 0, width: outline.column, height: outline.height)
        if let far = outline.pieces.map({ $0.x + $0.w }).max(), far > outline.column { light.frame.size.width = far }
        light.colors = [0, 0.75, 0].map { UIColor(white: 1, alpha: $0).cgColor }
        light.locations = [-0.6, -0.3, 0]
        light.startPoint = CGPoint(x: 0, y: 0.5)
        light.endPoint = CGPoint(x: 1, y: 0.5)
        light.mask = cut
        breath.addSublayer(light)
        sheen = light
    }

    private init(_ outline: PageOutline, revision: String, frame: CGRect, x: Double, patience: CFTimeInterval) {
        self.revision = revision
        self.patience = patience
        super.init(frame: frame)
        isUserInteractionEnabled = false
        layer.addSublayer(bars)
        bars.frame.origin.x = x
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
        appear.beginTime = bars.convertTime(CACurrentMediaTime(), from: nil) + patience
        appear.duration = 0.2
        appear.fillMode = .backwards
        bars.add(appear, forKey: "appear")
        guard !UIAccessibility.isReduceMotionEnabled else { return }
        if let sheen {
            let pass = CABasicAnimation(keyPath: "locations")
            pass.fromValue = [-0.6, -0.3, 0]
            pass.toValue = [1, 1.3, 1.6]
            pass.duration = 1.3
            pass.repeatCount = .infinity
            pass.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            pass.isRemovedOnCompletion = false
            return sheen.add(pass, forKey: "pass")
        }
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
