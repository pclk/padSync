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

/// The Mac app (`docs/developer/06-mac-app.md`):
/// SwiftUI and AppKit workspaces over PadData and PadModel. WebKit is loaded lazily for
/// document content, the background job service, the writing editor and Web Mode.
@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuItemValidation {
    static var shared: AppDelegate?

    let web = WebController()
    let store = MacStore()
    let notifier = Notifier()
    private(set) var appModel: MacAppModel!
    private(set) var window: MainWindowController!
    private(set) var bridge: BridgeMenu?
    private var pending: [String] = []
    private var started = false
    private var activity: NSObjectProtocol?

    func applicationWillFinishLaunching(_ notification: Notification) {
        NSApp.mainMenu = MainMenu.build(target: self)
    }

    /// Unit tests run inside the app: no window, page, store sync or bridge then.
    static let underTest = ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil

    /// Default launch mode: Hybrid Native Shell.
    /// Legacy web E2E harness (`-testControlPort` without `-nativeShell`) or explicit `-webShell`
    /// boots directly into full Web Mode so `scripts/two-device/mac-app.mjs` stays 100% compatible.
    static func initialShellMode(arguments: [String] = ProcessInfo.processInfo.arguments) -> MainWindowController.ShellMode {
        if arguments.contains("-nativeShell") { return .native }
        if arguments.contains("-webShell") { return .web }
        if arguments.contains("-testControlPort") { return .web }
        return .native
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        guard !Self.underTest else { return }

        appModel = MacAppModel(store: store, webController: web)
        let mode = Self.initialShellMode()
        window = MainWindowController(webController: web, appModel: appModel, initialMode: mode)
        window.onSignIn = { [weak self] in
            guard let self else { return }
            Task { await MacAccount.shared.signIn(anchor: self.window.window) }
        }

        // Notifications & Dock badge: in Native mode, GRDB MacStore drives badge & card notices
        // directly; in Web mode (or scoped web views), WebController messages also forward cleanly.
        web.onNotify = { [weak self] in self?.notifier.post($0) }
        web.onBadge = { [weak self] count in
            guard let self, self.window.shellMode == .web else { return }
            self.notifier.setBadge(count)
        }
        store.onBadgeCount = { [weak self] count in
            guard let self, self.window.shellMode == .native else { return }
            self.notifier.setBadge(count)
        }
        store.onPendingCardsAdded = { [weak self] added, total in
            guard let self, self.window.shellMode == .native else { return }
            if self.window.window?.isKeyWindow == true && !self.window.parked { return }
            if let notice = PageNotice([
                "kind": "cards",
                "id": "cards-\(total)",
                "title": "Cards to review",
                "body": "\(added) new card\(added == 1 ? "" : "s") waiting for approval (\(total) in all).",
                "path": "/cards?tab=approve",
            ]) {
                self.notifier.post(notice)
            }
        }
        MacAccount.shared.onChange = { [weak self] _ in
            self?.store.restartForSessionChange()
        }

        notifier.onOpen = { [weak self] path in self?.window.present(path: path) }
        activity = ProcessInfo.processInfo.beginActivity(
            options: [.userInitiatedAllowingIdleSystemSleep],
            reason: "padSync keeps listening for the iPad and the AI"
        )

        if !ProcessInfo.processInfo.arguments.contains("-noBridgeMenu") {
            let bridge = BridgeMenu()
            bridge.showApp = { [weak self] in self?.window.present() }
            bridge.makeToken = { [weak self] in try await self?.makeToken() ?? "" }
            self.bridge = bridge
        }

        #if DEBUG
        TestControlServer.startIfRequested(app: self)
        #endif

        // A test's app must not take a key from the one you use.
        let checking = ProcessInfo.processInfo.arguments.contains("-testControlPort")
        if mode == .native {
            GlobalPalette.shared.start(app: appModel, shortcut: !checking, window: { [weak self] in self?.window.window }, present: { [weak self] in self?.window.present() })
        }
        if mode == .native, !checking {
            // Reads the pages' words before the first ⌘K, then again a few times a day.
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(20))
                while let self {
                    self.appModel.palette.search.prepare()
                    try? await Task.sleep(for: .seconds(3 * 3600))
                }
            }
        }

        // Native GRDB store starts immediately in native mode (<5 ms); WebKit loads eagerly only in web mode.
        if mode == .native {
            store.start()
            if (Server.testBase == nil && UserDefaults.standard.bool(forKey: "courseWake")) || ProcessInfo.processInfo.arguments.contains("-courseWake") {
                Task { if !web.hasStarted { await web.start() } }
            }
            started = true
            for path in pending { window.present(path: path) }
            pending = []
        } else {
            Task {
                await web.start()
                started = true
                for path in pending { window.present(path: path) }
                pending = []
            }
        }
        if ProcessInfo.processInfo.arguments.contains("-courseWake") {
            window.park(scheduledLaunch: true)
        } else {
            window.showWindow(nil)
            NSApp.activate()
        }
    }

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

    /// ⌘K (P-12).
    @objc func openPalette(_ sender: Any?) {
        window.present()
        appModel.paletteOpen.toggle()
    }

    /// Help → Set Up padSync…: the first-run steps again (P-32).
    @objc func showSetup(_ sender: Any?) {
        window.present()
        appModel.showSetup = true
    }

    /// ⌘/: every shortcut in one sheet.
    @objc func showShortcuts(_ sender: Any?) {
        window.present()
        appModel.shortcutsOpen = true
    }

    /// ⌃⌘S. The shell reads the same default through @AppStorage.
    @objc func runCommand(_ sender: NSMenuItem) {
        guard let key = sender.representedObject as? String, let command = MacCommand(rawValue: key) else { return }
        command.run(appModel)
    }

    @objc func toggleSidebar(_ sender: Any?) {
        let d = UserDefaults.standard
        let visible = d.object(forKey: "padsync.sidebar.visible") as? Bool ?? true
        d.set(!visible, forKey: "padsync.sidebar.visible")
    }

    /// Kept for the test control server's `shell` action; no menu item or button offers it (P-14).
    @objc func toggleShellMode(_ sender: Any?) {
        window?.toggleShellMode()
        if window?.shellMode == .native { store.start() }
    }

    @objc func reloadPage(_ sender: Any?) {
        if window?.shellMode == .native {
            store.sync.requestSync(after: 0, reason: "reload")
        }
        if web.hasStarted { web.reload() }
    }

    @objc func goBack(_ sender: Any?) {
        if window?.shellMode == .native { appModel.goBack() } else { web.web.goBack() }
    }

    @objc func goForward(_ sender: Any?) {
        if window?.shellMode == .native { appModel.goForward() } else { web.web.goForward() }
    }

    @objc func hidePadSync(_ sender: Any?) { window.park() }

    @objc func showPadSync(_ sender: Any?) { window.present() }

    @objc func setUpBridge(_ sender: Any?) { bridge?.setUp() }

    @objc func zoomIn(_ sender: Any?) {
        if window?.shellMode == .native, case .notebook(let id, _) = appModel.route {
            let nb = appModel.notebookModel(for: id)
            nb.fitsWidth = false
            nb.zoom = min(4, nb.zoom + 0.1)
        } else if web.hasStarted {
            web.web.pageZoom = min(3, web.web.pageZoom + 0.1)
        }
    }

    @objc func zoomOut(_ sender: Any?) {
        if window?.shellMode == .native, case .notebook(let id, _) = appModel.route {
            let nb = appModel.notebookModel(for: id)
            nb.fitsWidth = false
            nb.zoom = max(0.25, nb.zoom - 0.1)
        } else if web.hasStarted {
            web.web.pageZoom = max(0.5, web.web.pageZoom - 0.1)
        }
    }

    @objc func actualSize(_ sender: Any?) {
        if window?.shellMode == .native, case .notebook(let id, _) = appModel.route {
            let nb = appModel.notebookModel(for: id)
            nb.fitsWidth = false
            nb.zoom = 1
        } else if web.hasStarted {
            web.web.pageZoom = 1
        }
    }

    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        switch item.action {
        case #selector(runCommand(_:)):
            guard window?.shellMode == .native, let raw = item.representedObject as? String else { return false }
            return MacCommand(rawValue: raw)?.enabled(appModel) == true
        case #selector(goBack(_:)): return window?.shellMode == .native ? appModel.canGoBack : web.hasStarted && web.web.canGoBack
        case #selector(goForward(_:)): return window?.shellMode == .native ? appModel.canGoForward : web.hasStarted && web.web.canGoForward
        case #selector(setUpBridge(_:)): return bridge != nil
        case #selector(toggleShellMode(_:)):
            item.title = window?.shellMode == .native ? "Switch to Web Mode" : "Switch to Native Mode"
            return true
        default: return true
        }
    }

    // MARK: Bridge set-up

    /// Creates a new device token for this Mac's bridge using either native `Server.request`
    /// (when signed in natively) or the WebView session fallback.
    func makeToken() async throws -> String {
        let name = "\(Host.current().localizedName ?? "Mac") bridge"
        if await Server.signedIn() {
            var req = await Server.request("/api/tokens")
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONSerialization.data(withJSONObject: ["name": name])
            let (data, res) = try await URLSession.shared.data(for: req)
            let obj = (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
            if (res as? HTTPURLResponse)?.statusCode == 200,
               let token = obj["token"] as? String, token.hasPrefix("psd_") {
                return token
            }
        }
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
