import AppKit

/// The one window. It is never really minimised, hidden or closed: those **park** it instead, fully
/// transparent and click-through but still on screen as far as WebKit can tell, so the page keeps
/// its sync socket and hears the iPad's ink and the AI's replies at once. A truly minimised window's
/// page is throttled hard after about four minutes (docs/mac-app-plan.md, 4.1 and 7). The Dock icon,
/// the menu-bar item, a notification or a link brings it back, already up to date.
@MainActor
final class MainWindowController: NSWindowController, NSWindowDelegate {
    let webController: WebController
    private(set) var parked = false
    /// Parking was asked for in full screen: it happens once the window is out of it.
    private var parkAfterFullScreen = false
    private var behaviourBeforePark: NSWindow.CollectionBehavior = []

    init(webController: WebController) {
        self.webController = webController
        let window = ParkingWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1400, height: 900),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered, defer: false)
        window.title = "padSync"
        window.minSize = NSSize(width: 720, height: 480)
        window.contentView = webController.web
        window.tabbingMode = .disallowed
        window.isReleasedWhenClosed = false
        super.init(window: window)
        window.delegate = self
        window.parkHandler = { [weak self] in self?.park() }
        // Remembered across launches; centred the first time.
        if !window.setFrameUsingName("padSync.main") { window.center() }
        window.setFrameAutosaveName("padSync.main")
        webController.onTitle = { [weak window] title in
            window?.title = title.isEmpty ? "padSync" : title
        }
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    /// Brings the window forward, and, with a path, opens it there.
    func present(path: String? = nil) {
        if let path { webController.show(path) }
        unpark()
        NSApp.activate()
        window?.makeKeyAndOrderFront(nil)
    }

    // MARK: Parking

    func park() {
        guard let window, !parked else { return }
        if window.styleMask.contains(.fullScreen) {
            parkAfterFullScreen = true
            window.toggleFullScreen(nil)
            return
        }
        parked = true
        behaviourBeforePark = window.collectionBehavior
        // Out of Mission Control, the window cycle (⌘`) and the Window menu while parked.
        window.collectionBehavior = [.transient, .ignoresCycle]
        window.isExcludedFromWindowsMenu = true
        window.ignoresMouseEvents = true
        window.alphaValue = 0
        window.orderBack(nil)
        webController.setCovered(true)
        webController.setFocused(false)
        // Give the keyboard back to whatever was in front before padSync.
        if NSApp.isActive { NSApp.deactivate() }
    }

    func unpark() {
        guard let window, parked else { return }
        parked = false
        window.collectionBehavior = behaviourBeforePark
        window.isExcludedFromWindowsMenu = false
        window.ignoresMouseEvents = false
        window.alphaValue = 1
        webController.setCovered(false)
    }

    // MARK: NSWindowDelegate

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        park()
        return false
    }

    func windowDidExitFullScreen(_ notification: Notification) {
        if parkAfterFullScreen {
            parkAfterFullScreen = false
            park()
        }
    }

    func windowDidBecomeKey(_ notification: Notification) {
        if parked { unpark() }
        webController.setFocused(true)
    }

    func windowDidResignKey(_ notification: Notification) {
        webController.setFocused(false)
    }
}

/// Minimise (the yellow button, ⌘M and the Window menu) parks the window instead.
final class ParkingWindow: NSWindow {
    var parkHandler: () -> Void = {}

    override func performMiniaturize(_ sender: Any?) {
        parkHandler()
    }

    override func miniaturize(_ sender: Any?) {
        parkHandler()
    }

    /// The Window menu's Minimize item stays enabled: it parks.
    override func validateMenuItem(_ item: NSMenuItem) -> Bool {
        if item.action == #selector(performMiniaturize(_:)) || item.action == #selector(miniaturize(_:)) { return true }
        return super.validateMenuItem(item)
    }
}
