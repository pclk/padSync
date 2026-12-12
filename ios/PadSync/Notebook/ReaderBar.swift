import UIKit

/// The iPhone reader's controls over the page: back to the library, and the notebook's cards.
/// Two floating capsules, so the page shows between them.
final class ReaderBar: UIView {
    init(close: @escaping () -> Void, cards: @escaping () -> Void) {
        super.init(frame: .zero)
        let back = Self.capsule(title: "Library", image: "chevron.backward", action: close)
        back.accessibilityLabel = "Back to the library"
        let cardsButton = Self.capsule(title: "Cards", image: "rectangle.on.rectangle.angled", action: cards)
        cardsButton.accessibilityLabel = "This notebook's cards"
        let stack = UIStackView(arrangedSubviews: [back, UIView(), cardsButton])
        stack.axis = .horizontal
        stack.alignment = .center
        stack.translatesAutoresizingMaskIntoConstraints = false
        addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: trailingAnchor),
            stack.topAnchor.constraint(equalTo: topAnchor),
            stack.bottomAnchor.constraint(equalTo: bottomAnchor),
        ])
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    /// Only the buttons take touches; the page between them still scrolls.
    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        let hit = super.hitTest(point, with: event)
        return hit is UIButton || hit?.superview is UIButton ? hit : nil
    }

    private static func capsule(title: String, image: String, action: @escaping () -> Void) -> UIButton {
        var c = UIButton.Configuration.glass()
        c.title = title
        c.image = UIImage(systemName: image)
        c.imagePadding = 6
        c.cornerStyle = .capsule
        c.baseForegroundColor = UIColor(hex: "#1e293b")
        let b = UIButton(configuration: c, primaryAction: UIAction { _ in action() })
        b.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
        return b
    }
}
