import AppKit
import UniformTypeIdentifiers
import WebKit

/// The web app in a WKWebView, as a browser would show it, plus what the page asks of the app on the
/// `padsyncMac` message handler (src/lib/mac-app.ts). It uses its own handler name, not the iPad
/// app's `padsync`, so the page never mistakes it for the iPad app.
@MainActor
final class WebController: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler, WKDownloadDelegate {
    static let handlerName = "padsyncMac"
    /// The bridge script's version: what `window.padsyncMac.version` says.
    static let version = 1

    /// Lazily instantiated `WKWebView` so Native Mode never spawns WebKit XPC helper processes
    /// (`WebContent`, `GPU`, `Networking`) or pays WebKit RAM/launch overhead until a web surface is opened.
    private var _web: WKWebView?
    var web: WKWebView {
        if let existing = _web { return existing }
        let created = makeWebView()
        _web = created
        return created
    }
    var loadedWebView: WKWebView? { _web }
    /// A notification the page asked for (it only asks while nobody looks at the window).
    var onNotify: (PageNotice) -> Void = { _ in }
    var onCourseJobs: ([[String: Any]]) -> Void = { _ in }
    var onBadge: (Int) -> Void = { _ in }
    var onTitle: (String) -> Void = { _ in }

    private var covered = false
    private var focused = true
    private var titleObservation: NSKeyValueObservation?
    private var downloads: [WKDownload: URL] = [:]
    private var startTask: Task<Void, Never>?
    private(set) var hasStarted = false
    let artifacts = ArtifactMaker()
    let nativeBridge = NativeBridge()

    override init() {
        super.init()
    }

    private func makeWebView() -> WKWebView {
        let config = WKWebViewConfiguration()
        // A local Worker (the harness) gets a store of its own, so a run never touches the real one.
        config.websiteDataStore = Server.testBase == nil ? .default() : .nonPersistent()
        config.applicationNameForUserAgent = "padSync-Mac"
        // Native Library can run the course service without ever attaching this view.
        // Its timers must still collect results and push the edits back to the phone.
        config.preferences.inactiveSchedulingPolicy = .none
        // Dialogue mode plays the AI's voice as it arrives, with no click to start each sentence.
        config.mediaTypesRequiringUserActionForPlayback = []
        config.preferences.isElementFullscreenEnabled = true
        let web = WKWebView(frame: NSRect(x: 0, y: 0, width: 1400, height: 900), configuration: config)
        let scripts = config.userContentController
        scripts.add(WeakHandler(self), name: Self.handlerName)
        // Canonical layouts of printed pages, made here for the iPad (src/lib/artifact-producer.ts).
        scripts.addScriptMessageHandler(artifacts, contentWorld: .page, name: ArtifactMaker.handlerName)
        // Native PDFKit / Quartz offloads for PDF import, page rendering and vector export (src/lib/mac-native.ts).
        scripts.addScriptMessageHandler(nativeBridge, contentWorld: .page, name: NativeBridge.handlerName)
        scripts.addUserScript(WKUserScript(source: Self.bridgeScript, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        web.navigationDelegate = self
        web.uiDelegate = self
        web.isInspectable = true // Safari → Develop → padSync, to debug the page
        web.allowsBackForwardNavigationGestures = true
        web.allowsMagnification = true
        Occlusion.turnOff(web)
        titleObservation = web.observe(\.title, options: [.new]) { [weak self] web, _ in
            MainActor.assumeIsolated { self?.onTitle(web.title ?? "") }
        }
        return web
    }

    /// Tells the page it is in the Mac app, and that the app keeps it working out of sight.
    static let bridgeScript = """
    window.padsyncMac = Object.freeze({ version: \(version), awake: true });
    window.padsyncMacFocused = true;
    """

    func start(initialPath: String? = nil) async {
        if let existing = startTask, initialPath == nil {
            await existing.value
            return
        }
        hasStarted = true
        let task = Task { @MainActor in
            if let cookie = Server.testCookie {
                await web.configuration.websiteDataStore.httpCookieStore.setCookie(cookie)
            }
            let target = initialPath.map(Server.url) ?? Server.baseURL
            web.load(URLRequest(url: target))
        }
        if initialPath == nil { startTask = task }
        await task.value
    }

    /// Lazy start for scoped web views inside the Hybrid Native Shell: loads the target route on
    /// first mount and reuses SPA navigation (`padsyncNavigate`) on every subsequent switch.
    func ensureStartedAndShow(_ path: String) {
        if !hasStarted {
            Task { @MainActor [weak self] in
                await self?.start(initialPath: path)
            }
        } else {
            show(path)
        }
    }

    // MARK: Telling the page

    /// The window is parked out of sight (MainWindowController): the page isn't shown, so it stops
    /// its visual work, but it is still awake (src/lib/native.ts pageAwake).
    func setCovered(_ value: Bool) {
        guard value != covered else { return }
        covered = value
        tellState()
    }

    /// The window has the keyboard: notifications aren't needed while it does.
    func setFocused(_ value: Bool) {
        guard value != focused else { return }
        focused = value
        tellState()
    }

    /// Sent again after each load, since a new page starts uncovered and focused.
    /// Never instantiates the lazy WKWebView in Native Mode before a web surface is opened.
    private func tellState() {
        guard let web = _web else { return }
        web.evaluateJavaScript("""
        window.padsyncCovered = \(covered); window.padsyncMacFocused = \(focused);
        window.dispatchEvent(new CustomEvent('padsync-native-cover'));
        window.dispatchEvent(new CustomEvent('padsync-mac-focus'));
        """)
    }

    /// Moves the page to `path` the way a link would, without starting the app over; loads it when
    /// the page can't (still loading, or elsewhere). As WebScreen.show in the iPad app.
    func show(_ path: String) {
        let url = Server.url(path)
        guard !web.isLoading, let current = web.url, Server.isServer(current) else {
            web.load(URLRequest(url: url))
            return
        }
        Task { @MainActor [weak self] in
            guard let self else { return }
            let moved = try? await web.callAsyncJavaScript(
                "return typeof window.padsyncNavigate === 'function' && window.padsyncNavigate(path) === true",
                arguments: ["path": path], in: nil, contentWorld: .page) as? Bool
            if moved != true { web.load(URLRequest(url: url)) }
        }
    }

    func reload() {
        guard let web = _web else { return }
        guard let url = web.url, Server.isServer(url) else {
            web.load(URLRequest(url: Server.baseURL))
            return
        }
        guard web.window == nil, !web.isLoading else { web.reload(); return }
        // Native mode has no visible update banner. Reload Page must activate
        // a waiting build before another course command can be accepted.
        Task { @MainActor in
            do { try await updateCourseService(whileHidden: true) }
            catch {
                if web.window == nil, web.url == url, !web.isLoading { web.reload() }
            }
        }
    }

    // MARK: Messages from the page

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let frame = message.frameInfo.request.url, Server.isServer(frame) || frame.scheme == "about",
              let body = message.body as? [String: Any], let type = body["type"] as? String else { return }
        switch type {
        case "notify":
            if let notice = PageNotice(body) { onNotify(notice) }
        case "courseJobs":
            if let jobs = body["jobs"] as? [[String: Any]] { onCourseJobs(jobs) }
        case "badge":
            if let n = (body["count"] as? NSNumber)?.intValue { onBadge(max(0, n)) }
        default:
            break
        }
    }

    // MARK: Navigation

    func webView(_ web: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        if action.shouldPerformDownload { return .download }
        guard let url = action.request.url else { return .cancel }
        if Server.isServer(url) || url.host == "github.com" || ["about", "blob", "data"].contains(url.scheme ?? "") {
            return .allow
        }
        // Anything else (lecture links, docs, Canvas) opens in the default browser.
        if action.targetFrame?.isMainFrame != false, ["http", "https", "mailto"].contains(url.scheme ?? "") {
            NSWorkspace.shared.open(url)
            return .cancel
        }
        if url.scheme == "padsync", let path = Links.path(from: url) {
            show(path)
            return .cancel
        }
        return .allow
    }

    func webView(_ web: WKWebView, decidePolicyFor response: WKNavigationResponse) async -> WKNavigationResponsePolicy {
        response.canShowMIMEType ? .allow : .download
    }

    func webView(_ web: WKWebView, didFinish navigation: WKNavigation!) {
        if covered || !focused { tellState() }
    }

    func webViewWebContentProcessDidTerminate(_ web: WKWebView) {
        web.reload()
    }

    /// window.open and target=_blank: the same site stays here, the rest goes to the browser.
    func webView(_ web: WKWebView, createWebViewWith config: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url {
            if Server.isServer(url) { web.load(action.request) } else { NSWorkspace.shared.open(url) }
        }
        return nil
    }

    // MARK: Downloads (PDF exports, worksheets, chat files): saved to Downloads, as Safari does

    func webView(_ web: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ web: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String) async -> URL? {
        let folder = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask)[0]
        let url = Self.unusedURL(in: folder, name: suggestedFilename)
        downloads[download] = url
        return url
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let url = downloads.removeValue(forKey: download) else { return }
        // Bounces the Dock's Downloads stack, as Safari does.
        DistributedNotificationCenter.default().post(name: .init("com.apple.DownloadFileFinished"), object: url.path)
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        downloads.removeValue(forKey: download)
    }

    /// `name`, or `name 2`, `name 3`… so nothing already in Downloads is overwritten.
    nonisolated static func unusedURL(in folder: URL, name: String, exists: (String) -> Bool = { FileManager.default.fileExists(atPath: $0) }) -> URL {
        let clean = name.replacingOccurrences(of: "/", with: "-").replacingOccurrences(of: ":", with: "-")
        let base = clean.isEmpty ? "download" : clean
        var url = folder.appendingPathComponent(base)
        let stem = (base as NSString).deletingPathExtension, ext = (base as NSString).pathExtension
        var n = 2
        while exists(url.path) {
            url = folder.appendingPathComponent(ext.isEmpty ? "\(stem) \(n)" : "\(stem) \(n).\(ext)")
            n += 1
        }
        return url
    }

    // MARK: Panels the page asks for

    /// <input type=file>: imports, attachments, recordings.
    func webView(_ web: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo) async -> [URL]? {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.canChooseFiles = true
        guard let window = web.window else { return panel.runModal() == .OK ? panel.urls : nil }
        return await panel.beginSheetModal(for: window) == .OK ? panel.urls : nil
    }

    func webView(_ web: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async {
        _ = await PadDialog.present(message, parent: web.window)
    }

    func webView(_ web: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async -> Bool {
        await PadDialog.present(message, cancel: "Cancel", parent: web.window) != nil
    }

    func webView(_ web: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo) async -> String? {
        await PadDialog.present(prompt, cancel: "Cancel", prompt: defaultText ?? "", parent: web.window)
    }

    /// The microphone and camera, for padSync's own pages only. macOS still asks once, for the app.
    func webView(_ web: WKWebView, decideMediaCapturePermissionsFor origin: WKSecurityOrigin, initiatedBy frame: WKFrameInfo, type: WKMediaCaptureType) async -> WKPermissionDecision {
        origin.protocol == Server.baseURL.scheme && origin.host == Server.host ? .grant : .deny
    }
}

/// A notification the page asked for (src/lib/mac-app.ts notifyMac).
struct PageNotice: Equatable, Sendable {
    let kind: String
    let id: String
    let title: String
    let body: String
    let path: String?

    init?(_ body: [String: Any]) {
        guard let kind = body["kind"] as? String, ["reply", "notice", "cards"].contains(kind),
              let id = body["id"] as? String, !id.isEmpty, id.count <= 200,
              let title = body["title"] as? String, let text = body["body"] as? String else { return nil }
        self.kind = kind
        self.id = id
        self.title = String(title.prefix(120))
        self.body = String(text.prefix(240))
        self.path = Links.safePath(body["path"] as? String)
    }
}

/// WebKit's private switch that stops a covered window from counting as hidden
/// (docs/developer/06-mac-app.md). Checked before use: if a macOS update removes it, covered windows are
/// throttled like minimised ones and nothing else changes.
enum Occlusion {
    static let selector = NSSelectorFromString("_setWindowOcclusionDetectionEnabled:")

    @MainActor @discardableResult
    static func turnOff(_ web: WKWebView) -> Bool {
        guard web.responds(to: selector) else { return false }
        typealias Setter = @convention(c) (AnyObject, Selector, Bool) -> Void
        unsafeBitCast(web.method(for: selector), to: Setter.self)(web, selector, false)
        return true
    }
}

/// WKUserContentController retains its handlers; this keeps it from retaining the controller.
private final class WeakHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?

    init(_ target: WKScriptMessageHandler) {
        self.target = target
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(controller, didReceive: message)
    }
}
