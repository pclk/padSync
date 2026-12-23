import SwiftUI
import WebKit

/// Local document renderer. Neither a session nor the app's message bridge is installed.
struct MacStudyPreview: NSViewRepresentable {
    let markup: String
    var activity = false
    var highlight = ""
    var citation: ((String, Int?, Double?) -> Void)?

    func makeCoordinator() -> Reader { Reader() }

    func makeNSView(context: Context) -> WKWebView {
        makeReader(context.coordinator)
    }

    func makeReader(_ reader: Reader) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        reader.citation = citation
        reader.markup = markup
        reader.highlight = highlight
        if !activity {
            config.userContentController.add(reader, name: "cite")
            config.userContentController.addUserScript(WKUserScript(source: """
                window.fit = () => document.querySelectorAll('[data-html-page]').forEach(p => {
                  p.style.zoom = Math.min(1, document.documentElement.clientWidth / parseFloat(p.style.width));
                });
                addEventListener('resize', fit);
                addEventListener('click', e => {
                  // A drop-down opens where it is, also inside a cited source.
                  if (e.target.closest('summary')) return;
                  const el = e.target.closest('[data-source]');
                  if (!el) return;
                  e.preventDefault();
                  const {source, sourcePage, t} = el.dataset;
                  webkit.messageHandlers.cite.postMessage([source, sourcePage || '', t || '']);
                });
                """, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        }
        let view = WKWebView(frame: .zero, configuration: config)
        view.navigationDelegate = reader
        if activity {
            view.loadHTMLString("""
                <!doctype html><meta charset="utf-8">
                <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; form-action 'none'; base-uri 'none'">
                <style>body{font:16px/1.5 system-ui}input,button,select{font:inherit}</style>
                \(markup)
                """, baseURL: nil)
        } else if let page = Reader.page {
            view.loadFileURL(page, allowingReadAccessTo: page.deletingLastPathComponent())
        }
        return view
    }

    func updateNSView(_ view: WKWebView, context: Context) {
        let reader = context.coordinator
        reader.citation = citation
        guard !activity, reader.markup != markup || reader.highlight != highlight else { return }
        reader.highlight = highlight
        reader.markup = markup
        if reader.ready { reader.render(view) }
    }

    @MainActor final class Reader: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
        static let page = Bundle.main.url(forResource: "page", withExtension: "html", subdirectory: "MarkdownReader")
        var ready = false
        var markup = ""
        var highlight = ""
        var citation: ((String, Int?, Double?) -> Void)?

        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            guard let a = message.body as? [String], a.count == 3 else { return }
            citation?(a[0], Int(a[1]), Double(a[2]))
        }

        func render(_ view: WKWebView) {
            view.callAsyncJavaScript("""
                const y = scrollY;
                document.body.innerHTML = html;
                fit();
                scrollTo(0, y);
                if (source) {
                  const el = [...document.querySelectorAll('[data-source]')].find(e => e.dataset.source === source);
                  if (el) { el.style.outline = '2px solid #3478dd'; el.scrollIntoView({block:'center'}); }
                }
                """, arguments: ["html": markup, "source": highlight], in: nil, in: .page, completionHandler: nil)
        }

        func webView(_ view: WKWebView, didFinish navigation: WKNavigation!) {
            if view.url == Self.page { ready = true; render(view) }
        }

        func webView(_ view: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard action.targetFrame?.isMainFrame == true, let url = action.request.url,
                  url == Self.page || url.absoluteString == "about:blank" else { return .cancel }
            return .allow
        }
    }
}
