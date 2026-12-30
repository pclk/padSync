import SwiftUI

/// Keep the title and disclosure arrow tappable. Use the free part of the
/// answer row so there is no extra bar on the printed page.
final class PracticeControls: UIStackView {
    enum Action { case open, new, step }

    init(line: PageOpening.Line, action: @escaping (Action) -> Void) {
        super.init(frame: .zero)
        spacing = 6
        alignment = .center
        let available = line.x + line.w - max(line.end, line.x + 105) - 58
        let compact = available < 355
        func add(_ kind: Action, _ title: String, _ icon: String, short: Bool = false) {
            var config = UIButton.Configuration.plain()
            config.title = short ? nil : title
            config.image = UIImage(systemName: icon)
            config.imagePadding = 5
            config.baseForegroundColor = UIColor(hex: "#394abf")
            config.contentInsets = .init(top: 4, leading: 10, bottom: 4, trailing: 10)
            config.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer {
                var attrs = $0
                attrs.font = .systemFont(ofSize: 17, weight: .semibold)
                return attrs
            }
            let button = UIButton(configuration: config, primaryAction: UIAction { _ in action(kind) })
            button.accessibilityLabel = title
            button.accessibilityIdentifier = "question-\(kind)-\(line.n)"
            button.heightAnchor.constraint(equalToConstant: 44).isActive = true
            button.widthAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
            addArrangedSubview(button)
        }
        add(.open, "Practise", "rectangle.stack", short: compact)
        if line.open { add(.step, "Test a step", "scope", short: compact) }
        add(.new, "New", "plus", short: available < 210)
        let size = systemLayoutSizeFitting(UIView.layoutFittingCompressedSize)
        frame = CGRect(x: line.x + line.w - 44 - size.width, y: line.y + (line.h - 44) / 2, width: size.width, height: 44)
    }

    required init(coder: NSCoder) { fatalError("not used") }
}

/// Ancestor notebook gestures should not receive touches intended for a
/// practice control or use the normal page's selection tools on its pad.
final class PracticeContainer: UIView {
    private let host: UIHostingController<PracticeWorkspace>

    init(_ workspace: PracticeWorkspace) {
        host = UIHostingController(rootView: workspace)
        super.init(frame: .zero)
        host.view.frame = bounds
        host.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        addSubview(host.view)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    func setTool(_ tool: ToolState) {
        let old = host.rootView
        host.rootView = PracticeWorkspace(model: old.model, column: old.column, tool: tool, close: old.close)
    }

    static func owns(_ view: UIView?) -> Bool {
        var candidate = view
        while let v = candidate {
            if v is PracticeControls || v is PracticeContainer { return true }
            if v is SectionView { break }
            candidate = v.superview
        }
        return false
    }
}
