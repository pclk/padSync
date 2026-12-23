import AppKit
import Carbon.HIToolbox
import Observation
import SwiftUI

/// ⌘K over any app: a shortcut for the whole Mac, and the panel it opens above what you're doing.
/// The panel takes the keys without bringing padSync forward, so reading something up, asking or
/// adding a card leaves you where you were. RegisterEventHotKey needs no permission.
@MainActor @Observable
final class GlobalPalette: NSObject, NSWindowDelegate {
    static let shared = GlobalPalette()
    static let key = "padsync.palette.shortcut"

    enum Keys: String, CaseIterable {
        case optionCommandK = "option-command-k", controlOptionK = "control-option-k", controlOptionSpace = "control-option-space", off

        var title: String {
            switch self {
            case .optionCommandK: "⌥⌘K"
            case .controlOptionK: "⌃⌥K"
            case .controlOptionSpace: "⌃⌥Space"
            case .off: "Off"
            }
        }
        var code: (key: Int, modifiers: Int)? {
            switch self {
            case .optionCommandK: (kVK_ANSI_K, optionKey | cmdKey)
            case .controlOptionK: (kVK_ANSI_K, controlKey | optionKey)
            case .controlOptionSpace: (kVK_Space, controlKey | optionKey)
            case .off: nil
            }
        }

        @MainActor static var saved: Keys { MacAppModel.places.string(forKey: key).flatMap(Keys.init) ?? .optionCommandK }
    }

    /// Why the shortcut doesn't work, for Settings.
    private(set) var problem: String?
    @ObservationIgnored private weak var app: MacAppModel?
    @ObservationIgnored private var window: () -> NSWindow? = { nil }
    @ObservationIgnored private var hotKey: EventHotKeyRef?
    @ObservationIgnored private var handler: EventHandlerRef?
    @ObservationIgnored private var registered: Keys = .off
    @ObservationIgnored private var panel: Panel?
    @ObservationIgnored private var watching: (any NSObjectProtocol)?

    private final class Panel: NSPanel {
        override var canBecomeKey: Bool { true }
        override var canBecomeMain: Bool { false }
    }

    /// Called once the app has its window. A check runs without the shortcut, which is the installed app's.
    func start(app: MacAppModel, shortcut: Bool = true, window: @escaping () -> NSWindow?, present: @escaping () -> Void) {
        self.app = app
        self.window = window
        app.palette.presentWindow = present
        app.palette.onClose = { [weak self] in self?.hide() }
        app.palette.onReceipt = { [weak self] in self?.show(key: false) }
        guard shortcut else { return }
        register(.saved)
        // Settings writes the choice; this follows it.
        watching = NotificationCenter.default.addObserver(forName: UserDefaults.didChangeNotification, object: MacAppModel.places, queue: .main) { _ in
            MainActor.assumeIsolated { GlobalPalette.shared.register(.saved) }
        }
    }

    private func register(_ keys: Keys) {
        guard keys != registered || (hotKey == nil && keys != .off && problem == nil) else { return }
        if let hotKey { UnregisterEventHotKey(hotKey) }
        hotKey = nil
        registered = keys
        problem = nil
        guard let code = keys.code else { return }
        if handler == nil {
            var kind = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
            InstallEventHandler(GetApplicationEventTarget(), { _, _, _ in
                // Carbon calls on the main thread.
                MainActor.assumeIsolated { GlobalPalette.shared.pressed() }
                return noErr
            }, 1, &kind, nil, &handler)
        }
        let id = EventHotKeyID(signature: OSType(0x7061_6453), id: 1) // "padS"
        let result = RegisterEventHotKey(UInt32(code.key), UInt32(code.modifiers), id, GetApplicationEventTarget(), 0, &hotKey)
        if result != noErr {
            hotKey = nil
            problem = "Another app already uses \(keys.title). Choose a different one."
        }
    }

    private func pressed() {
        guard let app else { return }
        // In padSync itself, it's ⌘K.
        if NSApp.isActive, let window = window(), window.isKeyWindow || window.attachedSheet != nil {
            app.paletteOpen.toggle()
        } else { toggle() }
    }

    func toggle() {
        guard let app else { return }
        if panel?.isVisible == true, app.palette.isOpen, !app.palette.done { return app.palette.close() }
        app.paletteOpen = false
        app.palette.open(floating: true)
        show(key: true)
    }

    private func show(key: Bool) {
        guard let app else { return }
        let panel = panel ?? make(app)
        self.panel = panel
        // On the screen you're looking at, where Spotlight opens.
        let mouse = NSEvent.mouseLocation
        if let area = (NSScreen.screens.first { NSMouseInRect(mouse, $0.frame, false) } ?? NSScreen.main)?.visibleFrame {
            panel.setFrameOrigin(NSPoint(x: area.midX - panel.frame.width / 2, y: area.maxY - area.height * 0.16 - panel.frame.height))
        }
        if key { panel.makeKeyAndOrderFront(nil) } else { panel.orderFrontRegardless() }
    }

    private func make(_ app: MacAppModel) -> Panel {
        // Room for the shadow. The rest is clear, and clicks go through it.
        let size = NSSize(width: PaletteView.width + 80, height: 640)
        let panel = Panel(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: true)
        panel.isFloatingPanel = true
        panel.level = .modalPanel
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient, .ignoresCycle]
        panel.backgroundColor = .clear
        panel.isOpaque = false
        panel.hasShadow = false
        panel.animationBehavior = .utilityWindow
        panel.delegate = self
        panel.contentView = NSHostingView(rootView: GlobalPaletteContent(app: app))
        return panel
    }

    var shown: NSWindow? { panel?.isVisible == true ? panel : nil }
    private func hide() { panel?.orderOut(nil) }

    /// Clicking anywhere else puts it away.
    func windowDidResignKey(_ notification: Notification) {
        guard let palette = app?.palette, palette.floating, !palette.done else { return }
        palette.close()
    }
}

private struct GlobalPaletteContent: View {
    let app: MacAppModel
    var body: some View {
        VStack {
            if app.palette.isOpen, app.palette.floating { PaletteView(model: app.palette) }
            Spacer(minLength: 0)
        }
        .padding(.top, 24)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .padControls()
        .environment(app.settings)
    }
}
