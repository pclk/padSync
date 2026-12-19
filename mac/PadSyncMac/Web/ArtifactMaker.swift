import AppKit
import CryptoKit
import WebKit

/// Makes canonical layout artifacts (docs/native-app-plan.md §6.2, step 4.3) for the page: an
/// offscreen WKWebView loads the same renderer the iPad app bundles (ios/renderer, built into
/// ios/PadSync/Renderer and copied into this app), lays a section out at the page's width, measures
/// it (src/lib/artifact-geometry.ts) and prints it to a vector PDF. The page asks on the
/// `padsyncMacArtifact` handler and gets `{pdf: base64, geometry}` back (src/lib/artifact-producer.ts).
@MainActor
final class ArtifactMaker: NSObject, WKScriptMessageHandlerWithReply, WKNavigationDelegate {
    static let handlerName = "padsyncMacArtifact"
    static let pageWidth: CGFloat = 1376

    private var web: WKWebView?
    private var window: NSWindow?
    private var loaded: CheckedContinuation<Void, Error>?
    private var ready = false
    private var queue: Task<Void, Never>?

    /// The engine and the renderer bundle's digest (the iPad's is "webkit-ios:" with the same digest).
    static let producer: String = {
        "webkit-mac:2-\(Bundle.main.url(forResource: "Renderer", withExtension: nil).map(resourceDigest(in:)) ?? "missing")"
    }()

    /// As BlockRenderer.resourceDigest in the iPad app: every file's relative path and bytes.
    nonisolated static func resourceDigest(in directory: URL) -> String {
        let root = directory.standardizedFileURL.path
        var files: [(String, URL)] = []
        let walk = FileManager.default.enumerator(at: directory, includingPropertiesForKeys: [.isRegularFileKey])
        while let url = walk?.nextObject() as? URL {
            guard (try? url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true else { continue }
            let path = url.standardizedFileURL.path
            files.append((path.hasPrefix(root) ? String(path.dropFirst(root.count)) : path, url))
        }
        var hasher = SHA256()
        for (relative, url) in files.sorted(by: { $0.0 < $1.0 }) {
            hasher.update(data: Data(relative.utf8) + Data([0]))
            if let bytes = try? Data(contentsOf: url, options: .mappedIfSafe) { hasher.update(data: bytes) }
            hasher.update(data: Data([0]))
        }
        return hasher.finalize().prefix(16).map { String(format: "%02x", $0) }.joined()
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) async -> (Any?, String?) {
        guard let frame = message.frameInfo.request.url, Server.isServer(frame),
              let body = message.body as? [String: Any], let section = body["section"], let index = (body["index"] as? NSNumber)?.intValue,
              let json = try? JSONSerialization.data(withJSONObject: section), let text = String(data: json, encoding: .utf8) else {
            return (nil, "bad request")
        }
        guard let made = try? await make(sectionJSON: text, index: index), let geometry = try? JSONSerialization.jsonObject(with: Data(made.geometry.utf8)) else {
            return (nil, "could not lay the page out")
        }
        return (["pdf": made.pdf, "geometry": geometry], nil)
    }

    struct Made: Sendable {
        /// Base64 of the vector PDF.
        let pdf: String
        /// The geometry's JSON text.
        let geometry: String
    }

    func make(sectionJSON: String, index: Int) async throws -> Made {
        // Both native warming and the script handler share this single-page renderer.
        // Serialize the whole render, including print, across MainActor suspension points.
        let previous = queue
        let task = Task {
            await previous?.value
            try Task.checkCancellation()
            return try await render(sectionJSON: sectionJSON, index: index)
        }
        queue = Task { _ = await task.result }
        return try await withTaskCancellationHandler { try await task.value } onCancel: { task.cancel() }
    }

    private func render(sectionJSON: String, index: Int) async throws -> Made {
        let timeout = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(30)) } catch { return }
            self?.reset(URLError(.timedOut))
        }
        defer { timeout.cancel() }
        let web = try await prepare()
        let result = try await web.callAsyncJavaScript("return await padsyncRender(JSON.parse(entity), index)",
                                                        arguments: ["entity": sectionJSON, "index": index], in: nil, contentWorld: .page)
        guard let dict = result as? [String: Any], let snap = (dict["snapshotHeight"] as? NSNumber)?.doubleValue else { throw CocoaError(.coderReadCorrupt) }
        let height = max(1, CGFloat(snap))
        web.setFrameSize(NSSize(width: Self.pageWidth, height: height))
        _ = try? await web.callAsyncJavaScript("await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))", in: nil, contentWorld: .page)
        let geometry = try await web.callAsyncJavaScript("return JSON.stringify(padsyncGeometry(producer, snap))",
                                                          arguments: ["producer": Self.producer, "snap": snap], in: nil, contentWorld: .page)
        guard let text = geometry as? String else { throw CocoaError(.coderReadCorrupt) }
        let config = WKPDFConfiguration()
        config.rect = CGRect(x: 0, y: 0, width: Self.pageWidth, height: height)
        let pdf = try await web.pdf(configuration: config)
        guard self.web === web else { throw URLError(.timedOut) }
        return Made(pdf: pdf.base64EncodedString(), geometry: text)
    }

    /// The renderer page, loaded once, in a window that is never shown (WebKit lays out and prints
    /// a view in a window).
    private func prepare() async throws -> WKWebView {
        if let web, ready { return web }
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let web = WKWebView(frame: NSRect(x: 0, y: 0, width: Self.pageWidth, height: 1000), configuration: config)
        web.navigationDelegate = self
        web.setValue(false, forKey: "drawsBackground")
        let window = NSWindow(contentRect: NSRect(x: -10_000, y: -10_000, width: Self.pageWidth, height: 1000), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = web
        window.appearance = NSAppearance(named: .aqua)
        // On screen as far as WebKit knows (off the display, fully transparent, never key), so it
        // paints and runs animation frames; a window never ordered in, or occluded, would stall
        // the renderer's settling.
        window.alphaValue = 0
        window.ignoresMouseEvents = true
        window.orderFrontRegardless()
        Occlusion.turnOff(web)
        self.web = web
        self.window = window
        guard let dir = Bundle.main.url(forResource: "Renderer", withExtension: nil) else { throw CocoaError(.fileNoSuchFile) }
        try await withCheckedThrowingContinuation { (c: CheckedContinuation<Void, Error>) in
            loaded = c
            web.loadFileURL(dir.appendingPathComponent("index.html"), allowingReadAccessTo: dir)
        }
        ready = true
        return web
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard web === webView else { return }
        let c = loaded; loaded = nil; c?.resume()
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        reset(error)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        reset(error)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { reset(CocoaError(.executableLoad)) }

    private func reset(_ error: Error) {
        web?.navigationDelegate = nil
        web?.stopLoading()
        window?.orderOut(nil)
        ready = false
        web = nil
        window = nil
        let c = loaded; loaded = nil; c?.resume(throwing: error)
    }
}
