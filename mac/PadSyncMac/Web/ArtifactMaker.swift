import AppKit
import CryptoKit
import PadData
import PadModel
import WebKit

/// Makes canonical layout artifacts (native app plan §6.2, step 4.3) for the page: an
/// offscreen WKWebView pool loads the same renderer the iPad app bundles (ios/renderer, built into
/// ios/PadSync/Renderer and copied into this app), lays a section out at the page's width, measures
/// it (src/lib/artifact-geometry.ts) and prints it to a vector PDF. The page asks on the
/// `padsyncMacArtifact` handler and gets `{pdf: base64, geometry}` back (src/lib/artifact-producer.ts).
@MainActor
final class ArtifactMaker: NSObject, WKScriptMessageHandlerWithReply {
    static let handlerName = "padsyncMacArtifact"
    static let pageWidth: CGFloat = 1376
    /// The tallest PDF page WebKit makes; past it a section is taken in strips.
    static let tallestPage: CGFloat = 14_400
    static let stripHeight: CGFloat = 8_000
    private static let poolSize = 2

    private var slots: [Slot] = []
    private var waiters: [CheckedContinuation<Slot, Error>] = []
    private static var producerTask: Task<String, Never>?

    /// The engine and the renderer bundle's digest (the iPad's is "webkit-ios:" with the same digest).
    static var producer: String {
        if let cached = cachedProducer { return cached }
        let val = computeProducerSync()
        cachedProducer = val
        return val
    }
    private static var cachedProducer: String?

    private nonisolated static func computeProducerSync() -> String {
        "webkit-mac:2-\(Bundle.main.url(forResource: "Renderer", withExtension: nil).map(resourceDigest(in:)) ?? "missing")"
    }

    private static func producerAsync() async -> String {
        if let cached = cachedProducer { return cached }
        if let existing = producerTask { return await existing.value }
        let task = Task.detached(priority: .userInitiated) { computeProducerSync() }
        producerTask = task
        let val = await task.value
        cachedProducer = val
        return val
    }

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
        guard let made = try? await make(sectionJSON: text, index: index, sheet: body["sheet"] as? Bool == true), let geometry = try? JSONSerialization.jsonObject(with: Data(made.geometry.utf8)) else {
            return (nil, "could not lay the page out")
        }
        return (["pdf": made.pdf, "geometry": geometry], nil)
    }

    struct Made: Sendable {
        /// Raw PDF bytes (avoids base64 encode→decode round-trip for native callers).
        let pdfData: Data
        /// Base64 of the vector PDF (for WebKit JS bridge callers).
        var pdf: String { pdfData.base64EncodedString() }
        /// The geometry's JSON text.
        let geometry: String
    }

    /// The page's artifact, or with `sheet` its fold sheet: the page with every drop-down open, which its
    /// lines open out of (PadData.PageOpening).
    func make(sectionJSON: String, index: Int, sheet: Bool = false) async throws -> Made {
        try Task.checkCancellation()
        let slot = try await acquireSlot()
        defer { releaseSlot(slot) }
        return try await slot.render(sectionJSON: sectionJSON, index: index, producer: await Self.producerAsync(), sheet: sheet)
    }

    /// The page after a page in an exported PDF: what its drop-downs hold, laid out open (a PDF can't
    /// open them). Nil when it has none.
    func opened(_ section: Entity, index: Int) async throws -> (pdf: Data, height: Double)? {
        guard case .object(var data) = section.data, case .object(var html)? = data["html"], html["body"]?.string?.contains("<details") == true else { return nil }
        func json(_ data: [String: JSONValue]) -> String {
            String(decoding: JSONValue.object(["id": .string(section.id), "kind": .string("section"), "hlc": .string(section.hlc), "data": .object(data)]).serialized(), as: UTF8.self)
        }
        try Task.checkCancellation()
        let slot = try await acquireSlot()
        defer { releaseSlot(slot) }
        guard let body = try await slot.openedBody(sectionJSON: json(data)) else { return nil }
        html["body"] = .string(body)
        html["semantic"] = nil
        data["html"] = .object(html)
        let made = try await slot.render(sectionJSON: json(data), index: index, producer: await Self.producerAsync())
        guard let geometry = ArtifactGeometry(json: try JSONValue.parse(Data(made.geometry.utf8))) else { return nil }
        return (made.pdfData, geometry.snapshotHeight)
    }

    private func acquireSlot() async throws -> Slot {
        if let idle = slots.first(where: { !$0.busy }) {
            idle.busy = true
            return idle
        }
        if slots.count < Self.poolSize {
            let slot = Slot()
            slot.busy = true
            slots.append(slot)
            return slot
        }
        return try await withCheckedThrowingContinuation { cont in
            waiters.append(cont)
        }
    }

    private func releaseSlot(_ slot: Slot) {
        if !waiters.isEmpty {
            let next = waiters.removeFirst()
            next.resume(returning: slot)
        } else {
            slot.busy = false
        }
    }

    /// One offscreen WKWebView worker in the pool.
    @MainActor
    private final class Slot: NSObject, WKNavigationDelegate {
        var busy = false
        private var web: WKWebView?
        private var window: NSWindow?
        private var loaded: CheckedContinuation<Void, Error>?
        private var ready = false

        func render(sectionJSON: String, index: Int, producer: String, sheet: Bool = false) async throws -> Made {
            let timeout = Task { [weak self] in
                do { try await Task.sleep(for: .seconds(30)) } catch { return }
                self?.reset(URLError(.timedOut))
            }
            defer { timeout.cancel() }
            let web = try await prepare()
            let result = try await web.callAsyncJavaScript("return await padsyncRender(JSON.parse(entity), index)",
                                                            arguments: ["entity": sectionJSON, "index": index], in: nil, contentWorld: .page)
            guard let dict = result as? [String: Any], var snap = (dict["snapshotHeight"] as? NSNumber)?.doubleValue else { throw CocoaError(.coderReadCorrupt) }
            if sheet {
                let open = try await web.callAsyncJavaScript("return await padsyncSheet()", in: nil, contentWorld: .page) as? [String: Any]
                guard let tall = (open?["height"] as? NSNumber)?.doubleValue else { throw CocoaError(.coderValueNotFound) }
                snap = tall.rounded(.up)
            }
            let height = max(1, CGFloat(snap))
            web.setFrameSize(NSSize(width: ArtifactMaker.pageWidth, height: height))
            // Single animation frame after resize is enough for WebKit layout/paint commit.
            _ = try? await web.callAsyncJavaScript("await new Promise(r => requestAnimationFrame(r))", in: nil, contentWorld: .page)
            let geometry = try await web.callAsyncJavaScript("return JSON.stringify(\(sheet ? "padsyncSheetGeometry(producer)" : "padsyncGeometry(producer, snap)"))",
                                                              arguments: ["producer": producer, "snap": snap], in: nil, contentWorld: .page)
            guard let text = geometry as? String else { throw CocoaError(.coderReadCorrupt) }
            let pdf = try await onePage(web, height: height)
            guard self.web === web else { throw URLError(.timedOut) }
            return Made(pdfData: pdf, geometry: text)
        }

        func openedBody(sectionJSON: String) async throws -> String? {
            let web = try await prepare()
            return try await web.callAsyncJavaScript("return padsyncOpened(JSON.parse(entity))", arguments: ["entity": sectionJSON], in: nil, contentWorld: .page) as? String
        }

        /// The web view as a PDF of one page, however tall. WebKit starts a second page at 14,400
        /// units, and every reader of an artifact draws its first: a chapter's slides on one section
        /// would end there. It also leaves out the top of a picture that crosses that line, so a tall
        /// section is taken in strips and the strips are drawn under one another.
        private func onePage(_ web: WKWebView, height: CGFloat) async throws -> Data {
            let width = ArtifactMaker.pageWidth
            func strip(_ y: CGFloat, _ h: CGFloat) async throws -> Data {
                let config = WKPDFConfiguration()
                config.rect = CGRect(x: 0, y: y, width: width, height: h)
                return try await web.pdf(configuration: config)
            }
            guard height > ArtifactMaker.tallestPage else { return try await strip(0, height) }
            let out = NSMutableData()
            var box = CGRect(x: 0, y: 0, width: width, height: height)
            guard let consumer = CGDataConsumer(data: out), let ctx = CGContext(consumer: consumer, mediaBox: &box, nil) else { throw CocoaError(.fileWriteUnknown) }
            ctx.beginPDFPage(nil)
            var y: CGFloat = 0
            while y < height {
                let h = min(ArtifactMaker.stripHeight, height - y)
                let part = try await strip(y, h)
                guard let provider = CGDataProvider(data: part as CFData), let page = CGPDFDocument(provider)?.page(at: 1) else { throw CocoaError(.coderReadCorrupt) }
                ctx.saveGState()
                ctx.translateBy(x: 0, y: height - y - h)
                ctx.drawPDFPage(page)
                ctx.restoreGState()
                y += h
            }
            ctx.endPDFPage()
            ctx.closePDF()
            return out as Data
        }

        private func prepare() async throws -> WKWebView {
            if let web, ready { return web }
            let config = WKWebViewConfiguration()
            config.websiteDataStore = .nonPersistent()
            let web = WKWebView(frame: NSRect(x: 0, y: 0, width: ArtifactMaker.pageWidth, height: 1000), configuration: config)
            web.navigationDelegate = self
            web.setValue(false, forKey: "drawsBackground")
            let window = NSWindow(contentRect: NSRect(x: -10_000, y: -10_000, width: ArtifactMaker.pageWidth, height: 1000), styleMask: [.borderless], backing: .buffered, defer: false)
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
}
