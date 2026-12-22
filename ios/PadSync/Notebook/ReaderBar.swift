import UIKit

/// A shared page locator. The iPhone reserves space for it above the reader. On iPad it floats
/// inside ControlsOverlay, so Pencil input and the radial tools can take priority over it.
final class ReaderBar: UIView {
    private let title = UILabel()
    private let counter = UILabel()
    private let progress = UIProgressView(progressViewStyle: .bar)
    private let pages = UIButton()
    private let back = UIButton()
    private let end = UIButton()
    private let previous = UIButton()
    private let stack = UIStackView()
    private let compact = UIButton()
    private var folded = false
    private var hasReturn = false

    init(reader: Bool, close: @escaping () -> Void, contents: @escaping () -> Void,
         returnToPlace: @escaping () -> Void, cards: @escaping () -> Void) {
        super.init(frame: .zero)
        layer.cornerCurve = .continuous
        layer.cornerRadius = 18
        layer.shadowOpacity = 0.12
        layer.shadowRadius = 9
        layer.shadowOffset = CGSize(width: 0, height: 3)
        backgroundColor = .secondarySystemGroupedBackground
        let accent = UIColor { traits in
            traits.userInterfaceStyle == .dark ? UIColor(hex: "#b2bcff")! : UIColor(hex: "#4755d4")!
        }
        func action(_ button: UIButton, _ label: String, _ icon: UIImage?, _ perform: @escaping () -> Void) {
            button.accessibilityLabel = label
            button.setImage(icon, for: .normal)
            button.tintColor = .label
            button.addAction(UIAction { _ in perform() }, for: .touchUpInside)
            let size = button.widthAnchor.constraint(equalToConstant: 44)
            size.priority = .init(999)
            size.isActive = true
        }
        action(back, "Back to the library", UIImage(systemName: "chevron.backward"), close)
        action(previous, "Return to last position", UIImage(named: "NotebookReturn"), returnToPlace)
        action(compact, "Show notebook controls", UIImage(named: "NotebookPages")) { [weak self] in self?.fold(false) }
        if reader {
            action(end, "This notebook's cards", UIImage(systemName: "rectangle.on.rectangle.angled"), cards)
        } else {
            action(end, "Hide notebook controls", UIImage(systemName: "arrow.down.right.and.arrow.up.left")) { [weak self] in self?.fold(true) }
        }
        pages.addAction(UIAction { _ in contents() }, for: .touchUpInside)
        pages.accessibilityLabel = "Contents"
        pages.accessibilityIdentifier = "notebook.contents"
        let glyph = UIImageView(image: UIImage(named: "NotebookPages"))
        glyph.tintColor = accent
        title.font = UIFontMetrics(forTextStyle: .subheadline).scaledFont(for: .systemFont(ofSize: 14, weight: .semibold), maximumPointSize: 19)
        title.adjustsFontForContentSizeCategory = true
        title.lineBreakMode = .byTruncatingTail
        counter.font = UIFontMetrics(forTextStyle: .caption1).scaledFont(for: .monospacedDigitSystemFont(ofSize: 12, weight: .medium), maximumPointSize: 16)
        counter.adjustsFontForContentSizeCategory = true
        counter.textColor = .secondaryLabel
        let labels = UIStackView(arrangedSubviews: [title, counter])
        labels.axis = .vertical
        labels.spacing = 1
        let label = UIStackView(arrangedSubviews: [glyph, labels])
        label.isUserInteractionEnabled = false
        label.spacing = 9
        label.alignment = .center
        label.translatesAutoresizingMaskIntoConstraints = false
        pages.addSubview(label)
        title.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        counter.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        stack.translatesAutoresizingMaskIntoConstraints = false
        for item in [back, pages, previous, end, compact] { stack.addArrangedSubview(item) }
        addSubview(stack)
        progress.trackTintColor = .tertiarySystemFill
        progress.progressTintColor = accent
        progress.isUserInteractionEnabled = false
        progress.isAccessibilityElement = false
        progress.translatesAutoresizingMaskIntoConstraints = false
        pages.addSubview(progress)
        let labelWidth = label.trailingAnchor.constraint(equalTo: pages.trailingAnchor, constant: -4)
        labelWidth.priority = .defaultHigh
        let progressWidth = progress.trailingAnchor.constraint(equalTo: pages.trailingAnchor, constant: -4)
        progressWidth.priority = .defaultHigh
        NSLayoutConstraint.activate([
            labelWidth, progressWidth,
            stack.leadingAnchor.constraint(equalTo: leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: trailingAnchor),
            stack.topAnchor.constraint(equalTo: topAnchor),
            stack.bottomAnchor.constraint(equalTo: bottomAnchor),
            glyph.widthAnchor.constraint(equalToConstant: 22),
            glyph.heightAnchor.constraint(equalToConstant: 22),
            label.leadingAnchor.constraint(equalTo: pages.leadingAnchor, constant: 4),
            label.centerYAnchor.constraint(equalTo: pages.centerYAnchor, constant: -1),
            progress.leadingAnchor.constraint(equalTo: pages.leadingAnchor, constant: 4),
            progress.bottomAnchor.constraint(equalTo: pages.bottomAnchor),
        ])
        fold(!reader && UserDefaults.standard.bool(forKey: "padsync.locator.folded"))
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    func update(title name: String, index: Int, count: Int, canReturn: Bool) {
        title.text = name
        counter.text = count > 0 ? "Page \(index + 1) of \(count)" : "No pages"
        pages.accessibilityValue = [name, counter.text].compactMap { $0 }.joined(separator: ", ")
        progress.progress = count > 0 ? Float(index + 1) / Float(count) : 0
        hasReturn = canReturn
        previous.isHidden = !canReturn || folded
    }

    private func fold(_ value: Bool) {
        folded = value
        for button in [back, pages, end] { button.isHidden = value }
        previous.isHidden = value || !hasReturn
        compact.isHidden = !value
        if let superview {
            UserDefaults.standard.set(value, forKey: "padsync.locator.folded")
            superview.setNeedsLayout()
        }
    }

    static func topPadding(width: CGFloat) -> CGFloat { width < 460 ? 56 : 8 }

    func place(in area: CGRect, avoiding circle: CGRect) {
        // Reserve both corners for the connection badge and either tool dock.
        let available = area.width - 200
        let width = folded ? 44 : min(area.width - 16, min(342, max(260, available)))
        let y = area.minY + (folded ? 8 : Self.topPadding(width: area.width))
        let x = folded ? (circle.midX < area.midX ? area.minX + 12 : area.maxX - 56) : area.midX - width / 2
        frame = CGRect(x: x, y: y, width: width, height: folded ? 44 : 50)
        previous.isHidden = folded || !hasReturn
        if frame.intersects(circle) { frame.origin.y = circle.maxY + 6 }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        layer.shadowPath = UIBezierPath(roundedRect: bounds, cornerRadius: layer.cornerRadius).cgPath
    }
}
