import SwiftUI
import UIKit

/// The one compact side panel over the iPad page (owner's answer P-42): Contents, Paper, Page
/// history and Material all open here, at the right edge, one at a time, leaving most of the page
/// visible and writable. It appears in ≤160 ms and never holds the Pencil up (P-10).
extension EnvironmentValues {
    /// Closes the side panel the view is in. Views shown there call this instead of `dismiss()`,
    /// which only closes modal presentations.
    @Entry var closePanel: (() -> Void)? = nil
}

extension NotebookViewController {
    /// Shows `content` in the side panel, replacing whatever it showed.
    func presentSidePanel<Content: View>(_ content: Content, width: CGFloat = 400) {
        closeSidePanel(animated: false)
        let host = UIHostingController(rootView: AnyView(content.environment(\.closePanel, { [weak self] in self?.closeSidePanel(animated: true) })))
        host.overrideUserInterfaceStyle = .light
        let container = UIView()
        container.layer.shadowColor = UIColor.black.cgColor
        container.layer.shadowOpacity = 0.18
        container.layer.shadowRadius = 18
        container.layer.shadowOffset = CGSize(width: 0, height: 6)
        container.translatesAutoresizingMaskIntoConstraints = false
        host.view.frame = container.bounds
        host.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        host.view.layer.cornerRadius = 16
        host.view.layer.cornerCurve = .continuous
        host.view.clipsToBounds = true
        addChild(host)
        container.addSubview(host.view)
        view.addSubview(container)
        // Keep the panel legible when the window narrows and follow the safe area on rotation.
        let safe = view.safeAreaLayoutGuide
        let preferred = container.widthAnchor.constraint(equalTo: safe.widthAnchor, multiplier: 0.45)
        preferred.priority = .defaultHigh
        let readable = container.widthAnchor.constraint(greaterThanOrEqualToConstant: min(320, width))
        readable.priority = .init(999)
        NSLayoutConstraint.activate([
            container.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -12),
            container.leadingAnchor.constraint(greaterThanOrEqualTo: safe.leadingAnchor, constant: 12),
            container.topAnchor.constraint(equalTo: safe.topAnchor, constant: 12),
            container.bottomAnchor.constraint(equalTo: safe.bottomAnchor, constant: -12),
            container.widthAnchor.constraint(lessThanOrEqualToConstant: width), preferred, readable
        ])
        view.layoutIfNeeded()
        host.didMove(toParent: self)
        sidePanel = (host, container)
        guard !UIAccessibility.isReduceMotionEnabled else { return }
        container.alpha = 0
        container.transform = CGAffineTransform(translationX: 24, y: 0)
        UIView.animate(withDuration: 0.16, delay: 0, options: [.curveEaseOut, .allowUserInteraction]) {
            container.alpha = 1
            container.transform = .identity
        }
    }

    func closeSidePanel(animated: Bool) {
        guard let (host, container) = sidePanel else { return }
        sidePanel = nil
        host.willMove(toParent: nil)
        let finish = {
            host.view.removeFromSuperview()
            host.removeFromParent()
            container.removeFromSuperview()
        }
        guard animated, !UIAccessibility.isReduceMotionEnabled else { return finish() }
        UIView.animate(withDuration: 0.12, delay: 0, options: [.curveEaseIn, .allowUserInteraction], animations: {
            container.alpha = 0
            container.transform = CGAffineTransform(translationX: 24, y: 0)
        }, completion: { _ in finish() })
    }
}
