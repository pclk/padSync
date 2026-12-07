import AppKit

@main
enum Main {
    static func main() {
        MainActor.assumeIsolated {
            let app = NSApplication.shared
            let delegate = AppDelegate()
            AppDelegate.shared = delegate
            app.delegate = delegate
            app.setActivationPolicy(.regular)
            app.run()
        }
    }
}

/// The Mac app (docs/mac-app-plan.md): the web app in one window that stays working while it's out
/// of sight, with notifications, a Dock badge, the bridge in the menu bar, and padsync:// links and
/// Handoff from the iPad.
@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuItemValidation {
    static var shared: AppDelegate?

    let web = WebController()
    let notifier = Notifier()
    private(set) var window: MainWindowController!
    private(set) var bridge: BridgeMenu?
    /// Links that arrived before the page's first load started; opened right after it.
    private var pending: [String] = []
    private var started = false
    /// Kept while padSync runs, so macOS doesn't nap the app's own timers (the bridge menu, links).
    private var activity: NSObjectProtocol?

    func applicationWillFinishLaunching(_ notification: Notification) {
        NSApp.mainMenu = MainMenu.build(target: self)
    }

    /// Unit tests run inside the app: no window, page or bridge then.
    static let underTest = ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil

    func applicationDidFinishLaunching(_ notification: Notification) {
        guard !Self.underTest else { return }
        window = MainWindowController(webController: web)
        web.onNotify = { [weak self] in self?.notifier.post($0) }
        web.onBadge = { [weak self] in self?.notifier.setBadge($0) }
        notifier.onOpen = { [weak self] path in self?.window.present(path: path) }
        activity = ProcessInfo.processInfo.beginActivity(options: [.userInitiatedAllowingIdleSystemSleep], reason: "padSync keeps listening for the iPad and the AI")
        if !ProcessInfo.processInfo.arguments.contains("-noBridgeMenu") {
            let bridge = BridgeMenu()
            bridge.showApp = { [weak self] in self?.window.present() }
            bridge.makeToken = { [weak self] in try await self?.makeToken() ?? "" }
            self.bridge = bridge
        }
        #if DEBUG
        TestControlServer.startIfRequested(app: self)
        #endif
        Task {
            await web.start()
            started = true
            for path in pending { window.present(path: path) }
            pending = []
        }
        window.showWindow(nil)
        NSApp.activate()
    }

    /// Clicking the Dock icon brings the parked window back.
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        window?.present()
        return false
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool { true }

    // MARK: Links and Handoff

    func application(_ application: NSApplication, open urls: [URL]) {
        for url in urls {
            guard let path = Links.path(from: url) else { continue }
            open(path)
        }
    }

    func application(_ application: NSApplication, willContinueUserActivityWithType userActivityType: String) -> Bool {
        userActivityType == Links.notebookActivity
    }

    func application(_ application: NSApplication, continue userActivity: NSUserActivity, restorationHandler: @escaping ([any NSUserActivityRestoring]) -> Void) -> Bool {
        guard let path = Links.path(activityType: userActivity.activityType, userInfo: userActivity.userInfo,
                                    webpageURL: userActivity.webpageURL, isServer: Server.isServer) else { return false }
        open(path)
        return true
    }

    func open(_ path: String) {
        if !started { pending.append(path) } else { window.present(path: path) }
    }

    // MARK: Menu actions

    @objc func go(_ sender: NSMenuItem) {
        if let path = sender.representedObject as? String { window.present(path: path) }
    }

    @objc func reloadPage(_ sender: Any?) { web.reload() }

    @objc func goBack(_ sender: Any?) { web.web.goBack() }

    @objc func goForward(_ sender: Any?) { web.web.goForward() }

    /// ⌘H parks the window, like minimising: hiding the app would put the page to sleep.
    @objc func hidePadSync(_ sender: Any?) { window.park() }

    @objc func showPadSync(_ sender: Any?) { window.present() }

    @objc func setUpBridge(_ sender: Any?) { bridge?.setUp() }

    @objc func zoomIn(_ sender: Any?) { web.web.pageZoom = min(3, web.web.pageZoom + 0.1) }

    @objc func zoomOut(_ sender: Any?) { web.web.pageZoom = max(0.5, web.web.pageZoom - 0.1) }

    @objc func actualSize(_ sender: Any?) { web.web.pageZoom = 1 }

    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        switch item.action {
        case #selector(goBack(_:)): return web.web.canGoBack
        case #selector(goForward(_:)): return web.web.canGoForward
        case #selector(setUpBridge(_:)): return bridge != nil
        default: return true
        }
    }

    // MARK: Bridge set-up

    /// A new device token for this Mac's bridge, made by the signed-in page with the same API as
    /// Settings → Mac bridge tokens (src/components/DeviceTokens.tsx).
    func makeToken() async throws -> String {
        let name = "\(Host.current().localizedName ?? "Mac") bridge"
        let result = try await web.web.callAsyncJavaScript("""
            const res = await fetch("/api/tokens", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name }) });
            const data = await res.json().catch(() => ({}));
            return res.ok && typeof data.token === "string" ? data.token : "error:" + (data.error ?? res.status);
            """, arguments: ["name": name], in: nil, contentWorld: .page)
        guard let token = result as? String, token.hasPrefix("psd_") else {
            throw BridgeError((result as? String)?.replacingOccurrences(of: "error:", with: "padSync said: ") ?? "No token came back.")
        }
        return token
    }
}
