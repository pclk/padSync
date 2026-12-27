import AppKit
import SwiftUI

/// The one window, hosting either the Hybrid Native Shell (SwiftUI/AppKit over GRDB `PadData` with
/// a lazy scoped `WKWebView` for Chat/Sources/Settings) or full Web Mode.
///
/// - In Web Mode (or when a scoped WebKit view is active), minimize/close/hide parks the window so
///   WebKit keeps streaming replies and dialogue audio without throttling.
/// - In pure Native Mode (before WebKit starts), native `MacStore` stays awake via `URLSession` &
///   GRDB without needing any transparent-window parking hack.
@MainActor
final class MainWindowController: NSWindowController, NSWindowDelegate {
    enum ShellMode: String, Sendable {
        case native
        case web
    }

    let webController: WebController
    let appModel: MacAppModel
    private(set) var shellMode: ShellMode
    private(set) var parked = false
    private var parkAfterFullScreen = false
    private var behaviourBeforePark: NSWindow.CollectionBehavior = []
    private var nativeHost: NSHostingView<MacShellView>?
    var onSignIn: () -> Void = {}

    /// The name macOS keeps the window's size and place under. The unit tests and the Mac app check share
    /// the installed app's preferences, so they use another name and leave your window as you had it.
    static let frameName = AppDelegate.underTest || Server.testBase != nil ? "padSync.check" : "padSync.main"

    init(webController: WebController, appModel: MacAppModel, initialMode: ShellMode, frameName: String = MainWindowController.frameName) {
        self.webController = webController
        self.appModel = appModel
        self.shellMode = initialMode
        // The shell's full-height style comes before the saved frame. Added after it, the style takes the
        // title bar's 32 pt off the window, and that shorter window is saved for the next launch.
        var style: NSWindow.StyleMask = [.titled, .closable, .miniaturizable, .resizable]
        if initialMode == .native { style.insert(.fullSizeContentView) }
        let window = ParkingWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1400, height: 900),
            styleMask: style, backing: .buffered, defer: false)
        window.title = "padSync"
        window.minSize = NSSize(width: 720, height: 480)
        window.tabbingMode = .disallowed
        window.isReleasedWhenClosed = false
        super.init(window: window)
        window.delegate = self
        window.parkHandler = { [weak self] in self?.park() }
        if !window.setFrameUsingName(frameName) { window.center() }
        window.setFrameAutosaveName(frameName)
        webController.onTitle = { [weak self] title in
            guard let self, self.shellMode == .web else { return }
            self.window?.title = title.isEmpty ? "padSync" : title
        }
        applyShellMode(initialMode)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    /// The end of the responder chain. Fields, menus and the page get their keys first.
    override func keyDown(with event: NSEvent) {
        guard shellMode == .native, !parked, !appModel.paletteOpen, !appModel.showSetup,
              appModel.tool == nil, appModel.notice == nil, !appModel.shortcutsOpen,
              let window, event.window === window, window.attachedSheet == nil,
              (window.firstResponder as? NSText)?.isEditable != true,
              event.modifierFlags.isDisjoint(with: [.command, .control, .option]),
              let text = event.characters, text.count == 1, let key = text.first,
              key.isLetter || key.isNumber, let book = appModel.currentNotebook,
              book.editor.draft == nil else {
            super.keyDown(with: event)
            return
        }
        book.typeInChat(text)
    }

    func setShellMode(_ mode: ShellMode) {
        guard mode != shellMode else { return }
        let currentWebPath = appModel.webPath
        shellMode = mode
        applyShellMode(mode)
        if mode == .web {
            webController.ensureStartedAndShow(currentWebPath)
        }
    }

    func toggleShellMode() {
        setShellMode(shellMode == .native ? .web : .native)
    }

    private func applyShellMode(_ mode: ShellMode) {
        guard let window else { return }
        appModel.parked = parked || mode == .web
        switch mode {
        case .native:
            let host = nativeHost ?? NSHostingView(rootView: MacShellView(
                app: appModel,
                onSignIn: { [weak self] in self?.onSignIn() }
            ))
            // Keep the user’s frame when a long card or a hidden split view changes its ideal size.
            host.sizingOptions = []
            nativeHost = host
            // Like the web page, the native shell reaches the top of the window: the title bar is
            // transparent and untitled, its traffic lights over the sidebar.
            window.styleMask.insert(.fullSizeContentView)
            window.titlebarAppearsTransparent = true
            window.titleVisibility = .hidden
            window.contentView = host
            window.title = "padSync"
        case .web:
            webController.web.removeFromSuperview()
            window.styleMask.remove(.fullSizeContentView)
            window.titlebarAppearsTransparent = false
            window.titleVisibility = .visible
            window.contentView = webController.web
            window.title = webController.web.title?.isEmpty == false ? webController.web.title! : "padSync"
        }
    }

    /// Brings the window forward, and, with a path, opens it in the active shell.
    func present(path: String? = nil) {
        let wasParked = parked
        if let path {
            switch shellMode {
            case .native:
                appModel.navigate(to: path)
            case .web:
                webController.ensureStartedAndShow(path)
            }
        }
        unpark()
        if wasParked || !NSApp.isActive || window?.isKeyWindow != true {
            NSApp.activate()
            window?.makeKeyAndOrderFront(nil)
        }
    }

    // MARK: Parking

    func park(scheduledLaunch: Bool = false) {
        appModel.parked = true
        guard let window, !parked else { return }
        if window.styleMask.contains(.fullScreen) {
            parkAfterFullScreen = true
            window.toggleFullScreen(nil)
            return
        }
        parked = true
        (window as? ParkingWindow)?.scheduledLaunch = scheduledLaunch
        behaviourBeforePark = window.collectionBehavior
        window.collectionBehavior = [.transient, .ignoresCycle]
        window.isExcludedFromWindowsMenu = true
        window.ignoresMouseEvents = true
        window.alphaValue = 0
        window.orderBack(nil)
        if webController.hasStarted {
            webController.setCovered(true)
            webController.setFocused(false)
        }
        if NSApp.isActive { NSApp.deactivate() }
    }

    func unpark() {
        appModel.parked = shellMode == .web
        guard let window, parked else { return }
        parked = false
        (window as? ParkingWindow)?.scheduledLaunch = false
        window.collectionBehavior = behaviourBeforePark
        window.isExcludedFromWindowsMenu = false
        window.ignoresMouseEvents = false
        window.alphaValue = 1
        if webController.hasStarted {
            webController.setCovered(false)
        }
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
        if webController.hasStarted {
            webController.setFocused(true)
        }
    }

    func windowDidResignKey(_ notification: Notification) {
        if webController.hasStarted {
            webController.setFocused(false)
        }
    }
}

/// Minimise (the yellow button, ⌘M and the Window menu) parks the window instead.
final class ParkingWindow: NSWindow {
    // AppKit may activate a newly ordered window after launch. A scheduled
    // wake stays in the background until present() handles a Dock click,
    // notification or deep link. Ordinary minimize keeps its usual behavior.
    var scheduledLaunch = false
    override var canBecomeKey: Bool { !scheduledLaunch && super.canBecomeKey }
    override var canBecomeMain: Bool { !scheduledLaunch && super.canBecomeMain }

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
