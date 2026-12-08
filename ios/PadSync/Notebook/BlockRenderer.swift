import CryptoKit
import PadData
import PadModel
import UIKit
import WebKit

/// Renders a section's header and blocks (Markdown, KaTeX, code, study blocks) with the web's own
/// components: an offscreen WKWebView loads the bundled renderer (`Renderer/`, built from
/// ios/renderer by scripts/build-ios-renderer.mjs) and the result is snapshotted to an image that
/// sits behind the PencilKit canvas. Images are cached in memory and on disk by section id + hlc.
@MainActor
final class BlockRenderer: NSObject, WKNavigationDelegate {
    static let shared = BlockRenderer()
    /// Phase 12 sets this when the WebKit renderer leaves the app; the native layout takes over.
    static let removed = false

    struct Rendered {
        let image: UIImage
        /// The content column's height (`contentH` in SectionView.tsx); the section is at least this + 80.
        let contentHeight: CGFloat
    }

    private struct Meta: Codable { let contentHeight: Double }

    private var webView: WKWebView?
    /// The web view in use (tests).
    var currentWebView: WKWebView? { webView }
    private var loaded: CheckedContinuation<Void, Error>?
    private var ready = false
    /// One render at a time: the web view holds one section.
    private var queue: Task<Void, Never>?
    private let memory = NSCache<NSString, UIImage>()
    private var heights: [String: CGFloat] = [:]
    private let directory: URL = {
        let dir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("blocks", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }()

    /// Changes whenever any file of the bundled renderer does (its script, styles, page, fonts), so
    /// old snapshots are never reused after an update.
    private static let version: String = {
        "2-\(Bundle.main.url(forResource: "Renderer", withExtension: nil).map(resourceDigest(in:)) ?? "missing")"
    }()

    /// A digest of every file under `directory`: their paths (sorted, so the order is fixed) and
    /// their bytes.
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

    /// Whether the section has anything for the renderer: a header or blocks (PDF pages have neither).
    static func hasContent(_ section: Entity) -> Bool {
        let d = section.data
        if d["pdf"] != nil { return !(d["blocks"]?.array?.isEmpty ?? true) || d["margin"] != nil }
        if d["html"] != nil { return true } // a padSync HTML page (src/lib/html-page.ts)
        let header = ["title", "marks", "timeLimitMinutes", "kind"].contains { d[$0] != nil && d[$0] != .null }
            || !(d["objectives"]?.array?.isEmpty ?? true) || !(d["sources"]?.array?.isEmpty ?? true)
        return header || !(d["blocks"]?.array?.isEmpty ?? true) || d["margin"] != nil
    }

    private func key(_ section: Entity, index: Int) -> String {
        let digest = SHA256.hash(data: Data("\(Self.version)|\(section.id)|\(section.hlc)|\(index)".utf8))
        return digest.prefix(16).map { String(format: "%02x", $0) }.joined()
    }

    /// The content height from an earlier render, without rendering, so the column can lay out
    /// unmounted sections at their real height.
    func cachedContentHeight(_ section: Entity, index: Int) -> CGFloat? {
        let k = key(section, index: index)
        if let h = heights[k] { return h }
        guard let data = try? Data(contentsOf: directory.appendingPathComponent("\(k).json")),
              let meta = try? JSONDecoder().decode(Meta.self, from: data) else { return nil }
        heights[k] = meta.contentHeight
        return meta.contentHeight
    }

    func render(_ section: Entity, index: Int) async throws -> Rendered {
        let k = key(section, index: index)
        if let image = memory.object(forKey: k as NSString), let h = cachedContentHeight(section, index: index) {
            return Rendered(image: image, contentHeight: h)
        }
        let png = directory.appendingPathComponent("\(k).png")
        if let h = cachedContentHeight(section, index: index), let image = UIImage(contentsOfFile: png.path) {
            memory.setObject(image, forKey: k as NSString)
            return Rendered(image: image, contentHeight: h)
        }
        // Serialise renders through the one web view.
        let previous = queue
        let task = Task { () throws -> Rendered in
            await previous?.value
            return try await self.renderNow(section, index: index)
        }
        queue = Task { _ = try? await task.value }
        let rendered = try await task.value
        memory.setObject(rendered.image, forKey: k as NSString)
        heights[k] = rendered.contentHeight
        if let data = rendered.image.pngData() {
            try? data.write(to: png)
            try? JSONEncoder().encode(Meta(contentHeight: rendered.contentHeight)).write(to: directory.appendingPathComponent("\(k).json"))
        }
        return rendered
    }

    /// A section's printed content as a canonical artifact (plan 4.3): the vector PDF of this very
    /// layout and its geometry. The iPad's WebKit makes one for a page with ink that has none yet, so
    /// the layout the ink was written on becomes the one every device draws (the backfill, until
    /// Phase 12 removes this renderer; the Mac app makes the rest).
    struct Produced {
        let pdf: Data
        let geometry: ArtifactGeometry
    }

    /// Who lays out with this renderer: the engine and the bundle's digest.
    static var producer: String { "webkit-ios:\(version)" }

    func produceArtifact(_ section: Entity, index: Int) async throws -> Produced {
        let previous = queue
        let task = Task { () throws -> Produced in
            await previous?.value
            return try await self.produceNow(section, index: index)
        }
        queue = Task { _ = try? await task.value }
        return try await task.value
    }

    private func produceNow(_ section: Entity, index: Int) async throws -> Produced {
        let web = try await prepare()
        let entity = String(decoding: JSONValue.object(["id": .string(section.id), "kind": .string("section"), "hlc": .string(section.hlc), "data": section.data]).serialized(), as: UTF8.self)
        let result = try await web.callAsyncJavaScript("return await padsyncRender(JSON.parse(entity), index)",
                                                        arguments: ["entity": entity, "index": index], contentWorld: .page)
        guard let dict = result as? [String: Any], let snap = (dict["snapshotHeight"] as? NSNumber)?.doubleValue else {
            throw CocoaError(.coderReadCorrupt)
        }
        let height = max(1, CGFloat(snap))
        web.frame.size.height = height
        web.layoutIfNeeded()
        _ = try? await web.callAsyncJavaScript("await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))", contentWorld: .page)
        let measured = try await web.callAsyncJavaScript("return JSON.stringify(padsyncGeometry(producer, snap))",
                                                          arguments: ["producer": Self.producer, "snap": snap], contentWorld: .page)
        guard let text = measured as? String, let json = try? JSONValue.parse(Data(text.utf8)), let geometry = ArtifactGeometry(json: json) else {
            throw CocoaError(.coderReadCorrupt)
        }
        let config = WKPDFConfiguration()
        config.rect = CGRect(x: 0, y: 0, width: SectionView.pageWidth, height: height)
        let pdf = try await web.pdf(configuration: config)
        return Produced(pdf: pdf, geometry: geometry)
    }

    private func renderNow(_ section: Entity, index: Int) async throws -> Rendered {
        let web = try await prepare()
        let entity = String(decoding: JSONValue.object(["id": .string(section.id), "kind": .string("section"), "hlc": .string(section.hlc), "data": section.data]).serialized(), as: UTF8.self)
        let result = try await web.callAsyncJavaScript("return await padsyncRender(JSON.parse(entity), index)",
                                                        arguments: ["entity": entity, "index": index], contentWorld: .page)
        guard let dict = result as? [String: Any], let content = (dict["contentHeight"] as? NSNumber)?.doubleValue,
              let snap = (dict["snapshotHeight"] as? NSNumber)?.doubleValue else {
            throw CocoaError(.coderReadCorrupt)
        }
        let height = max(1, CGFloat(snap))
        web.frame.size.height = height
        web.layoutIfNeeded()
        // Let WebKit paint at the new size before the snapshot.
        _ = try? await web.callAsyncJavaScript("await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))", contentWorld: .page)
        let config = WKSnapshotConfiguration()
        config.rect = CGRect(x: 0, y: 0, width: SectionView.pageWidth, height: height)
        config.afterScreenUpdates = true
        let image = try await web.takeSnapshot(configuration: config)
        return Rendered(image: image, contentHeight: CGFloat(content))
    }

    /// Loads the renderer page once. The web view lives off screen in the key window: WebKit
    /// doesn't paint (or snapshot) a view that isn't in a window.
    private func prepare() async throws -> WKWebView {
        if let webView, ready { return webView }
        // One left half started (its start failed or was abandoned): begin again.
        if webView != nil { resetWebView(failingWith: Failure.processTerminated) }
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let web = WKWebView(frame: CGRect(x: -SectionView.pageWidth - 400, y: 0, width: SectionView.pageWidth, height: 1000), configuration: config)
        web.isOpaque = false
        web.backgroundColor = .clear
        web.scrollView.backgroundColor = .clear
        web.scrollView.isScrollEnabled = false
        web.scrollView.contentInsetAdjustmentBehavior = .never
        web.isUserInteractionEnabled = false
        web.overrideUserInterfaceStyle = .light
        web.navigationDelegate = self
        let window = UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow }.first
        window?.insertSubview(web, at: 0)
        webView = web
        guard let dir = Bundle.main.url(forResource: "Renderer", withExtension: nil) else { throw CocoaError(.fileNoSuchFile) }
        try await withCheckedThrowingContinuation { (c: CheckedContinuation<Void, Error>) in
            loaded = c
            web.loadFileURL(dir.appendingPathComponent("index.html"), allowingReadAccessTo: dir)
        }
        ready = true
        return web
    }

    enum Failure: LocalizedError {
        case processTerminated
        var errorDescription: String? { "The page renderer stopped; it starts again with the next page." }
    }

    /// Drops the web view, and fails a start still waiting on it (once: the continuation is taken
    /// first), so the queue behind it moves on and the next job starts a fresh one.
    private func resetWebView(failingWith error: Error) {
        ready = false
        webView?.removeFromSuperview()
        webView = nil
        let waiting = loaded
        loaded = nil
        waiting?.resume(throwing: error)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard webView === self.webView else { return }
        let waiting = loaded
        loaded = nil
        waiting?.resume()
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        guard webView === self.webView else { return }
        resetWebView(failingWith: error)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        self.webView(webView, didFail: navigation, withError: error)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        // An old web view, already replaced, says nothing about the current one.
        guard webView === self.webView else { return }
        resetWebView(failingWith: Failure.processTerminated)
    }
}
