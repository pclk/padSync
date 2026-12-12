import SwiftUI
import WebKit

/// A local, isolated document reader. Only the bundled page is allowed to navigate.
struct SourceMarkdownView: NSViewRepresentable {
    let text: String
    let onFailure: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(text: text, onFailure: onFailure) }

    func makeNSView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let view = WKWebView(frame: .zero, configuration: config)
        view.navigationDelegate = context.coordinator
        if let page = Coordinator.page {
            view.loadFileURL(page, allowingReadAccessTo: page.deletingLastPathComponent())
        } else {
            DispatchQueue.main.async { onFailure() }
        }
        return view
    }

    func updateNSView(_ view: WKWebView, context: Context) {
        let reader = context.coordinator
        guard reader.text != text else { return }
        reader.text = text
        if reader.ready { reader.render(in: view) }
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate {
        static let page = Bundle.main.url(forResource: "index", withExtension: "html", subdirectory: "MarkdownReader")
        var text: String
        var ready = false
        let onFailure: () -> Void

        init(text: String, onFailure: @escaping () -> Void) {
            self.text = text
            self.onFailure = onFailure
        }

        func render(in view: WKWebView) {
            Task {
                do {
                    _ = try await view.callAsyncJavaScript("renderSource(text)", arguments: ["text": text], in: nil, contentWorld: .page)
                } catch {
                    onFailure()
                }
            }
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            ready = true
            render(in: webView)
        }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard let url = action.request.url else { return .cancel }
            if url == Self.page && action.targetFrame?.isMainFrame == true { return .allow }
            if action.navigationType == .linkActivated && url.scheme == "https" {
                NSWorkspace.shared.open(url)
            }
            return .cancel
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { onFailure() }
        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { onFailure() }
        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { onFailure() }
    }
}
