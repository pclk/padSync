import AppKit
import SwiftUI

/// A bar kept out of sight, with the window's own buttons, so a page can fill the window. Resting the
/// pointer on the top edge (or the corner the window's buttons are in) slides it over the page, as a
/// full-screen app's menu bar does, and it leaves with the pointer. It stays while `pinned` (something
/// opened from it is showing) and always with VoiceOver, which has no pointer to bring it.
struct TopEdgeBar<Content: View>: View {
    var height: CGFloat = 56
    var pinned = false
    @ViewBuilder let content: Content

    @State private var near = false
    @Environment(\.isEnabled) private var enabled
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let shown = near || pinned || voiceOver
        content
            .shadow(color: shown ? Pad.shadow : .clear, radius: 8, y: 2)
            .offset(y: shown ? 0 : -height - 12)
            .allowsHitTesting(shown)
            .animation(reduceMotion ? nil : .easeOut(duration: 0.16), value: shown)
            .frame(height: height)
            .overlay { TopEdge(enabled: enabled, shown: shown) { near = $0 } }
    }
}

/// Watches the pointer over the bar's place without taking its clicks, and hides the window's buttons
/// while the bar is away.
private struct TopEdge: NSViewRepresentable {
    let enabled: Bool
    let shown: Bool
    let onNear: (Bool) -> Void

    func makeNSView(context: Context) -> EdgeView { EdgeView() }
    func updateNSView(_ view: EdgeView, context: Context) {
        view.onNear = onNear
        view.enabled = enabled
        view.shown = shown
        view.apply()
    }

    final class EdgeView: NSView {
        var onNear: (Bool) -> Void = { _ in }
        var enabled = false
        var shown = false
        private var near = false
        private var timer: Timer?
        /// The view that hid its window's buttons, so one on its way out can't undo the next one's work.
        private static weak var holder: EdgeView?

        /// How long the pointer rests on the edge first, so passing over it does nothing.
        private static let dwell = 0.12
        private static let edge: CGFloat = 5
        private static let buttonsCorner = CGSize(width: 84, height: 34)

        override var isFlipped: Bool { true }
        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        override func updateTrackingAreas() {
            super.updateTrackingAreas()
            trackingAreas.forEach(removeTrackingArea)
            addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseMoved, .mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self))
        }

        override func mouseEntered(with event: NSEvent) { moved() }
        override func mouseMoved(with event: NSEvent) { moved() }

        private var pointer: CGPoint? {
            window.map { convert($0.mouseLocationOutsideOfEventStream, from: nil) }
        }

        private func atEdge() -> Bool {
            guard let p = pointer, bounds.contains(p) else { return false }
            return p.y <= Self.edge || (p.x <= Self.buttonsCorner.width && p.y <= Self.buttonsCorner.height)
        }

        private func moved() {
            guard enabled, !near, timer == nil, atEdge() else { return }
            timer = Timer.scheduledTimer(withTimeInterval: Self.dwell, repeats: false) { [weak self] _ in
                MainActor.assumeIsolated {
                    guard let self else { return }
                    self.timer = nil
                    if self.enabled, self.atEdge() { self.setNear(true) }
                }
            }
        }

        /// A look now and then rather than the exit event, which a menu opened from the bar swallows.
        /// Those menus are popovers, windows of their own below the bar, so it waits for them to close.
        private func setNear(_ next: Bool) {
            near = next
            timer?.invalidate()
            timer = nil
            onNear(next)
            guard next else { return }
            timer = Timer.scheduledTimer(withTimeInterval: 0.3, repeats: true) { [weak self] _ in
                MainActor.assumeIsolated {
                    guard let self else { return }
                    if self.enabled, let p = self.pointer, self.bounds.contains(p) { return }
                    if self.enabled, self.window?.childWindows?.contains(where: \.isVisible) == true { return }
                    self.setNear(false)
                }
            }
        }

        func apply() {
            guard let window else { return }
            let hide = enabled && !shown
            if hide { Self.holder = self } else if let holder = Self.holder, holder !== self { return }
            Self.setButtons(of: window, hidden: hide)
        }

        private static func setButtons(of window: NSWindow, hidden: Bool) {
            for kind in [NSWindow.ButtonType.closeButton, .miniaturizeButton, .zoomButton] {
                window.standardWindowButton(kind)?.isHidden = hidden
            }
        }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            apply()
        }

        override func viewWillMove(toWindow next: NSWindow?) {
            super.viewWillMove(toWindow: next)
            guard next == nil else { return }
            timer?.invalidate()
            timer = nil
            near = false
            if let window, Self.holder === self {
                Self.holder = nil
                Self.setButtons(of: window, hidden: false)
            }
        }
    }
}
