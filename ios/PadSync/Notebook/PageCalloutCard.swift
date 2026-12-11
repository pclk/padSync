import PadModel
import UIKit

/// A card the Mac's AI put over the open page (`page_callout`, src/lib/page-callout.ts): it floats over
/// the notebook in the view's own layer, never inside the scrolling pages, so nothing on the page or
/// in the ink moves when it opens or goes. Dismissible; never stored. On iPhone it isn't shown.
final class PageCalloutCard: UIView {
    let calloutId: String
    private let label = UILabel()
    private let close = UIButton(type: .close)
    var onDismiss: () -> Void = {}

    init(_ c: PageCallout) {
        calloutId = c.id
        super.init(frame: .zero)
        backgroundColor = .secondarySystemBackground
        layer.cornerRadius = 12
        layer.shadowColor = UIColor.black.cgColor
        layer.shadowOpacity = 0.18
        layer.shadowRadius = 12
        layer.shadowOffset = CGSize(width: 0, height: 6)
        accessibilityIdentifier = "page-callout"
        label.text = c.badgeText
        label.numberOfLines = 0
        label.font = .preferredFont(forTextStyle: .callout)
        label.adjustsFontForContentSizeCategory = true
        close.accessibilityLabel = "Dismiss"
        close.addAction(UIAction { [weak self] _ in self?.onDismiss() }, for: .primaryActionTriggered)
        for v in [label, close] {
            v.translatesAutoresizingMaskIntoConstraints = false
            addSubview(v)
        }
        NSLayoutConstraint.activate([
            label.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 14),
            label.topAnchor.constraint(equalTo: topAnchor, constant: 12),
            label.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -12),
            close.leadingAnchor.constraint(equalTo: label.trailingAnchor, constant: 8),
            close.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -8),
            close.topAnchor.constraint(equalTo: topAnchor, constant: 8),
            widthAnchor.constraint(lessThanOrEqualToConstant: 360),
        ])
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
}

extension NotebookViewController {
    /// Shows a page callout for this notebook (one at a time; a newer one replaces it).
    func showPageCallout(_ msg: [String: Any]) {
        guard traitCollection.userInterfaceIdiom == .pad, let c = PageCallout.parse(JSONValue(any: msg)),
              c.notebookId == nil || c.notebookId == context.notebookId else { return }
        view.subviews.compactMap { $0 as? PageCalloutCard }.forEach { $0.removeFromSuperview() }
        let card = PageCalloutCard(c)
        card.onDismiss = { [weak card] in card?.removeFromSuperview() }
        card.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(card)
        NSLayoutConstraint.activate([
            card.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 64),
            card.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor, constant: -16),
        ])
    }
}
