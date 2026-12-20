import AppKit

/// The bridge in the menu bar: whether it's running, signed in and which AI tools it found, with
/// Restart, Set Up and Open Log. Status comes from `status --json`, refreshed every minute and when
/// the menu opens.
@MainActor
final class BridgeMenu: NSObject, NSMenuDelegate {
    private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    private let menu = NSMenu()
    private(set) var status: Bridge.Status?
    private var checking = false
    private var restarting = false
    private var lastCheckedAt: ContinuousClock.Instant?
    private var lastError: String?
    private var timer: Timer?
    /// Makes a device token for this Mac through the signed-in page (AppDelegate).
    var makeToken: () async throws -> String = { throw BridgeError("not ready") }
    var showApp: () -> Void = {}

    static let repositoryKey = "bridgeRepository"
    private static let menuCacheTTL: Duration = .seconds(30)

    override init() {
        super.init()
        menu.delegate = self
        item.menu = menu
        item.button?.toolTip = "padSync bridge"
        setIcon(nil)
        timer = Timer.scheduledTimer(withTimeInterval: 60, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.refresh(force: true) }
        }
        // Defer the initial Node status spawn past the cold-launch critical path.
        Task(priority: .utility) { [weak self] in
            try? await Task.sleep(for: .milliseconds(400))
            self?.refresh(force: true)
        }
    }

    var location: Bridge.Location? {
        if let data = try? Data(contentsOf: Bridge.plistURL), let found = Bridge.Location.fromPlist(data) { return found }
        if let folder = UserDefaults.standard.string(forKey: Self.repositoryKey) { return Bridge.Location.inRepository(folder) }
        return nil
    }

    func refresh(force: Bool = false) {
        guard !checking else { return }
        if !force, let lastCheckedAt, ContinuousClock.now - lastCheckedAt < Self.menuCacheTTL, status != nil {
            return
        }
        let repo = UserDefaults.standard.string(forKey: Self.repositoryKey)
        checking = true
        Task {
            let loc = await Task.detached(priority: .utility) { () -> Bridge.Location? in
                if let data = try? Data(contentsOf: Bridge.plistURL), let found = Bridge.Location.fromPlist(data) { return found }
                if let repo { return Bridge.Location.inRepository(repo) }
                return nil
            }.value
            guard let loc else {
                checking = false
                status = nil
                lastError = "Choose the padSync folder in Set Up AI on This Mac…"
                setIcon(nil)
                return
            }
            let (parsed, result) = await Bridge.status(loc)
            checking = false
            lastCheckedAt = .now
            status = parsed
            lastError = status == nil ? "Couldn't read the bridge's status: " + String(result.output.suffix(200)) : nil
            setIcon(status?.health)
        }
    }

    private func setIcon(_ health: Bridge.Status.Health?) {
        let symbol: String, label: String
        switch health {
        case .working: symbol = "brain"; label = "AI is ready on this Mac"
        case .none: symbol = "brain"; label = "Checking AI on this Mac"
        default: symbol = "exclamationmark.triangle"; label = "AI on this Mac needs attention"
        }
        let image = NSImage(systemSymbolName: symbol, accessibilityDescription: label)
        image?.isTemplate = true
        item.button?.image = image
        item.button?.appearsDisabled = health == nil
    }

    // MARK: The menu

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        let lines = restarting
            ? ["Restarting AI on this Mac…"]
            : (status?.summary ?? [lastError ?? "Checking AI on this Mac…"])
        for (i, line) in lines.enumerated() {
            let entry = NSMenuItem(title: line, action: nil, keyEquivalent: "")
            entry.isEnabled = false
            if i == 0 { entry.attributedTitle = NSAttributedString(string: line, attributes: [.font: NSFont.menuFont(ofSize: 0).bold]) }
            menu.addItem(entry)
        }
        if checking && !restarting { menu.addItem(disabled: "Checking…") }
        menu.addItem(.separator())
        menu.addItem(action: "Show padSync", #selector(show), target: self)
        let restart = menu.addItem(action: "Restart AI on This Mac", #selector(restartBridge), target: self)
        restart.isEnabled = status?.installed == true && !restarting
        menu.addItem(action: status?.setUp == true ? "Reconfigure This Mac…" : "Set Up This Mac to Answer AI Requests…", #selector(setUp), target: self)
        let log = menu.addItem(action: "View Diagnostic Log", #selector(openLog), target: self)
        log.isEnabled = FileManager.default.fileExists(atPath: Bridge.logURL.path)
        menu.addItem(action: "Refresh Status", #selector(checkNow), target: self)
        refresh(force: false)
    }

    @objc private func show() { showApp() }

    @objc private func checkNow() { refresh(force: true) }

    @objc private func openLog() {
        NSWorkspace.shared.open(Bridge.logURL)
    }

    @objc private func restartBridge() {
        guard !restarting else { return }
        restarting = true
        setIcon(nil)
        Task {
            defer { restarting = false }
            let result = await Bridge.restart()
            if result.code != 0 { report("Couldn't restart AI on this Mac", result.output) }
            // Poll launchd/bridge readiness at 150 ms intervals instead of sleeping a flat 2,000 ms.
            let repo = UserDefaults.standard.string(forKey: Self.repositoryKey)
            let loc = await Task.detached(priority: .userInitiated) { () -> Bridge.Location? in
                if let data = try? Data(contentsOf: Bridge.plistURL), let found = Bridge.Location.fromPlist(data) { return found }
                if let repo { return Bridge.Location.inRepository(repo) }
                return nil
            }.value
            guard let loc else { refresh(force: true); return }
            for attempt in 0..<8 {
                if attempt > 0 { try? await Task.sleep(for: .milliseconds(150)) }
                let (parsed, _) = await Bridge.status(loc)
                if let parsed {
                    status = parsed
                    lastCheckedAt = .now
                    lastError = nil
                    setIcon(parsed.health)
                    if parsed.running { return }
                }
            }
            refresh(force: true)
        }
    }

    /// Makes a device token through the signed-in page, gives it to `setup` on stdin, then installs
    /// the launchd agent: nothing to copy or paste (docs/developer/08-bridge.md has the manual way).
    @objc func setUp() {
        Task {
            guard let location = await chooseLocation() else { return }
            let confirm = NSAlert()
            confirm.messageText = "Set up this Mac to answer AI requests?"
            confirm.informativeText = "padSync makes a device token for this Mac, saves it in ~/.config/padsync/bridge.json and installs the bridge as a background agent from \(location.repository)."
            confirm.addButton(withTitle: "Set Up")
            confirm.addButton(withTitle: "Cancel")
            guard confirm.runModal() == .alertFirstButtonReturn else { return }
            do {
                let token = try await makeToken()
                let result = await Bridge.setUp(location, server: Server.baseURL, token: token)
                report(result.title, result.detail, error: !result.ok)
            } catch {
                report("Couldn't make a token", error.localizedDescription + "\nSign in to padSync first.")
            }
            refresh()
        }
    }

    /// The installed agent's location, else a folder the person picks (remembered).
    private func chooseLocation() async -> Bridge.Location? {
        if let location { return location }
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.message = "Choose your padSync folder (the repository with bridge/ in it)."
        panel.prompt = "Choose"
        guard panel.runModal() == .OK, let folder = panel.url?.path else { return nil }
        guard let found = Bridge.Location.inRepository(folder) else {
            report("That isn't a padSync folder", "It has no bridge/padsync-bridge.ts.")
            return nil
        }
        UserDefaults.standard.set(folder, forKey: Self.repositoryKey)
        return found
    }

    private func report(_ title: String, _ detail: String, error: Bool = true) {
        let alert = NSAlert()
        alert.alertStyle = error ? .warning : .informational
        alert.messageText = title
        alert.informativeText = String(detail.suffix(800))
        alert.runModal()
    }
}

struct BridgeError: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

extension NSMenu {
    @discardableResult
    func addItem(action title: String, _ selector: Selector, target: AnyObject, key: String = "") -> NSMenuItem {
        let item = NSMenuItem(title: title, action: selector, keyEquivalent: key)
        item.target = target
        addItem(item)
        return item
    }

    func addItem(disabled title: String) {
        let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        item.isEnabled = false
        addItem(item)
    }
}

extension NSFont {
    var bold: NSFont { NSFontManager.shared.convert(self, toHaveTrait: .boldFontMask) }
}
