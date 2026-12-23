import AppKit
import PadData
import PadModel
import WebKit

/// What a drop-down on a printed page holds, in a popover by it: the page is drawn from its PDF with
/// its drop-downs closed (MacNotebookCanvas), so their pictures, maths and answers come from the page's
/// HTML. Drawn by the renderer that made the page (ios/renderer `padsyncFold`), so it looks the same.
@MainActor
final class NotebookFold: NSViewController, WKNavigationDelegate, NSPopoverDelegate {
    private let html: JSONValue
    private let index: Int
    private let room: CGFloat
    private weak var popover: NSPopover?
    private var web: WKWebView!
    /// Kept while it's open: the popover holds its controller, nothing else holds the popover.
    private static var open: (popover: NSPopover, key: String)?

    private init(html: JSONValue, index: Int, room: CGFloat) {
        self.html = html
        self.index = index
        self.room = room
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    /// Shows drop-down `n` of a page beside `rect`, or closes it when it's the one open.
    static func toggle(page: Entity, fold: ArtifactGeometry.Fold, from view: NSView, at rect: NSRect) {
        let key = "\(page.id)|\(page.hlc)|\(fold.n)"
        let was = open?.key
        close()
        if was == key { return }
        guard let html = page.data["html"] else { return }
        let popover = NSPopover()
        let card = NotebookFold(html: html, index: fold.n, room: (view.window?.screen?.visibleFrame.height ?? 900) * 0.7)
        card.popover = popover
        popover.contentViewController = card
        popover.contentSize = NSSize(width: 660, height: 240)
        // A click on the page closes it, a scroll doesn't: the page can be read beside it.
        popover.behavior = .semitransient
        popover.delegate = card
        open = (popover, key)
        popover.show(relativeTo: rect, of: view, preferredEdge: .maxY)
    }

    static var isOpen: Bool { open?.popover.isShown == true }
    /// Its closing animation still counts as shown, so it's let go here.
    static func close() {
        let was = open
        open = nil
        was?.popover.close()
    }
    /// The open card's page (tests).
    static var shown: WKWebView? { (open?.popover.contentViewController as? NotebookFold)?.web }

    override func loadView() {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        web = WKWebView(frame: NSRect(x: 0, y: 0, width: 660, height: 240), configuration: config)
        web.navigationDelegate = self
        web.appearance = NSAppearance(named: .aqua)
        view = web
        guard let dir = Bundle.main.url(forResource: "Renderer", withExtension: nil) else { return }
        web.loadFileURL(dir.appendingPathComponent("index.html"), allowingReadAccessTo: dir)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        let section = JSONValue.object(["data": .object(["html": html])])
        guard let text = String(data: section.serialized(), encoding: .utf8) else { return }
        Task { [weak self] in
            guard let self else { return }
            let made = try? await web.callAsyncJavaScript("return await padsyncFold(JSON.parse(section), n)",
                                                          arguments: ["section": text, "n": index], in: nil, contentWorld: .page) as? [String: Any]
            guard let made, let height = (made["height"] as? NSNumber)?.doubleValue else { popover?.close(); return }
            web.setAccessibilityLabel(made["title"] as? String)
            popover?.contentSize = NSSize(width: 660, height: min(max(height, 60), room))
        }
    }

    /// The card is the page's own HTML, cleaned as it was imported: a link opens in the browser.
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard action.navigationType == .linkActivated else { return .allow }
        if let url = action.request.url, ["http", "https"].contains(url.scheme) { NSWorkspace.shared.open(url) }
        return .cancel
    }

    func popoverDidClose(_ notification: Notification) {
        if Self.open?.popover === notification.object as? NSPopover { Self.open = nil }
    }
}
