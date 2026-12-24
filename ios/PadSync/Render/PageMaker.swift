import OSLog
import UIKit
import WebKit

/// Lays a page out on this device when no other has: a page of HTML, or what its drop-downs hold (its fold
/// sheet), with the renderer the Mac uses (PageRenderer), so a lesson reads and opens with no Mac near and
/// offline. One page at a time, in a web view off to the side of the window that goes once nothing has
/// needed it for a while. `PrintedContent.make` keeps what it makes and offers it to the other devices.
@MainActor
final class PageMaker: NSObject, WKNavigationDelegate {
    static let shared = PageMaker()
    private static let log = Logger(subsystem: "dev.siew.padsync", category: "page-maker")
    /// How long the web view waits for another page: it holds a process of its own.
    private static let idle: Duration = .seconds(30)
    private static let tooLong: Duration = .seconds(30)

    private var web: WKWebView?
    private var ready = false
    private var loaded: CheckedContinuation<Void, Error>?
    private var busy = false
    private var waiting: [(rev: String, go: CheckedContinuation<Void, Never>)] = []
    /// What someone is looking at or has tapped: made before pages made ahead.
    private var wanted: Set<String> = []
    private var rest: Task<Void, Never>?
    private var producer: String?

    /// Makes this one before the others waiting.
    func hurry(_ rev: String) { wanted.insert(rev) }

    /// The page, or with `sheet` its fold sheet. Nil when it can't be laid out here (no window yet, or the
    /// web view stopped): asked again later, it starts a new one.
    func make(_ section: Entity, index: Int, rev: String, sheet: Bool) async -> (pdf: Data, geometry: ArtifactGeometry)? {
        if busy { await withCheckedContinuation { waiting.append((rev, $0)) } }
        busy = true
        rest?.cancel()
        defer { next(after: rev) }
        let text = await Task.detached(priority: .userInitiated) { PageRenderer.json(section) }.value
        let timeout = Task { [weak self] in
            do { try await Task.sleep(for: Self.tooLong) } catch { return }
            self?.reset(URLError(.timedOut))
        }
        defer { timeout.cancel() }
        let made: PageRenderer.Made
        do {
            let web = try await prepare(), name = await name()
            made = try await PageRenderer.render(text, index: index, sheet: sheet, producer: name, in: web) { height in
                web.frame.size.height = height
                web.layoutIfNeeded()
            }
            guard self.web === web else { return nil }
        } catch {
            Self.log.error("\(sheet ? "sheet" : "page", privacy: .public) not made: \(String(describing: error), privacy: .public)")
            return nil
        }
        return await Task.detached(priority: .userInitiated) {
            guard let json = try? JSONValue.parse(Data(made.geometry.utf8)), let geometry = ArtifactGeometry(json: json) else { return nil }
            return (made.pdfData, geometry)
        }.value
    }

    private func next(after rev: String) {
        wanted.remove(rev)
        if let i = waiting.firstIndex(where: { wanted.contains($0.rev) }) ?? waiting.indices.first {
            // Still busy: its turn now.
            return waiting.remove(at: i).go.resume()
        }
        busy = false
        rest = Task { [weak self] in
            do { try await Task.sleep(for: Self.idle) } catch { return }
            self?.release()
        }
    }

    /// Lets the web view go, unless it's at work (a memory warning; nothing to make for a while).
    func release() {
        guard !busy else { return }
        rest?.cancel()
        reset(CancellationError())
    }

    private func name() async -> String {
        if let producer { return producer }
        let made = await Task.detached(priority: .userInitiated) { PageRenderer.producer("webkit-ios") }.value
        producer = made
        return made
    }

    /// The web view with the renderer open in it. It lives in the window, off to its side: WebKit doesn't
    /// lay out or paint a view that isn't in one.
    private func prepare() async throws -> WKWebView {
        if let web, ready { return web }
        // One left half started: begin again.
        reset(CancellationError())
        guard let folder = PageRenderer.folder,
              let window = UIApplication.shared.connectedScenes.lazy.compactMap({ ($0 as? UIWindowScene)?.keyWindow }).first else { throw CocoaError(.fileNoSuchFile) }
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let web = WKWebView(frame: CGRect(x: -PageRenderer.width - 400, y: 0, width: PageRenderer.width, height: 1000), configuration: config)
        web.isOpaque = false
        web.backgroundColor = .clear
        web.scrollView.backgroundColor = .clear
        web.scrollView.isScrollEnabled = false
        web.scrollView.contentInsetAdjustmentBehavior = .never
        web.isUserInteractionEnabled = false
        web.accessibilityElementsHidden = true
        web.overrideUserInterfaceStyle = .light
        web.navigationDelegate = self
        window.insertSubview(web, at: 0)
        self.web = web
        try await withCheckedThrowingContinuation { (c: CheckedContinuation<Void, Error>) in
            loaded = c
            web.loadFileURL(folder.appendingPathComponent("index.html"), allowingReadAccessTo: folder)
        }
        ready = true
        return web
    }

    /// Drops the web view, and fails a start still waiting on it: the next page starts a new one.
    private func reset(_ error: Error) {
        ready = false
        web?.navigationDelegate = nil
        web?.stopLoading()
        web?.removeFromSuperview()
        web = nil
        let waiting = loaded
        loaded = nil
        waiting?.resume(throwing: error)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard webView === web else { return }
        let waiting = loaded
        loaded = nil
        waiting?.resume()
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        if webView === web { reset(error) }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if webView === web { reset(error) }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        if webView === web { reset(CocoaError(.executableLoad)) }
    }
}
