import AppKit
import SwiftUI

/// SwiftUI content in an AppKit layout: beside the library grid, and each row of a conversation. A hosting view
/// inside another one refuses a click that also brings the window forward, whatever `allowsWindowActivationEvents`
/// says, so every button in the library's header and pinned row was dead then.
@MainActor
final class PadHostView: NSHostingView<AnyView> {
    private var content = AnyView(EmptyView())
    private var width: CGFloat?

    required init(rootView: AnyView) {
        super.init(rootView: rootView)
        sizingOptions = [.intrinsicContentSize]
    }
    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    /// The pinned row's scroll view has views of its own that refuse it too.
    override func hitTest(_ point: NSPoint) -> NSView? {
        let hit = super.hitTest(point)
        guard let hit, hit !== self, let event = NSApp.currentEvent, event.type == .leftMouseDown, !hit.acceptsFirstMouse(for: event) else { return hit }
        return self
    }

    func show(_ view: AnyView) {
        content = AnyView(view.padControls())
        rootView = AnyView(content.frame(width: width))
    }

    func height(width: CGFloat) -> CGFloat {
        if width != self.width {
            self.width = width
            rootView = AnyView(content.frame(width: width))
        }
        return ceil(intrinsicContentSize.height)
    }
}
