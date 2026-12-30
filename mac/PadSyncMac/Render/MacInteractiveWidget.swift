import SwiftUI
import WebKit

struct MacInteractiveWidget: View {
    let title: String
    let html: String
    @Environment(\.colorScheme) private var scheme
    @State private var height: CGFloat = 48

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if !title.isEmpty {
                Text(title).font(Pad.smMedium).foregroundStyle(Pad.textBody)
                    .padding(.horizontal, 12).padding(.top, 10)
            }
            InteractiveWidgetWebView(html: html, dark: scheme == .dark, height: $height)
                .frame(maxWidth: .infinity).frame(height: height)
        }
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Color(nsColor: .separatorColor)))
    }
}

/// PadHostView takes a mouse-down for itself when a child declines activation clicks.
/// Keep the press and the following drag together in WebKit, even on the first click.
private final class WidgetWebView: WKWebView {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

/// A separate, ephemeral page for each widget. Only the bundled host can report its size.
/// The answer itself runs inside the same scripts-only sandbox as in the web chat.
private struct InteractiveWidgetWebView: NSViewRepresentable {
    let html: String
    let dark: Bool
    @Binding var height: CGFloat

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeNSView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.userContentController.add(context.coordinator, name: "widget")
        let web = WidgetWebView(frame: .zero, configuration: config)
        web.setValue(false, forKey: "drawsBackground")
        web.navigationDelegate = context.coordinator
        if let url = Coordinator.page {
            web.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
        }
        return web
    }

    func updateNSView(_ web: WKWebView, context: Context) {
        let coordinator = context.coordinator
        let changed = coordinator.widget.html != html || coordinator.widget.dark != dark
        coordinator.widget = self
        if changed && coordinator.ready { coordinator.render(web) }
    }

    @MainActor final class Coordinator: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
        static let page = Bundle.main.url(forResource: "widget", withExtension: "html", subdirectory: "MarkdownReader")
        var widget: InteractiveWidgetWebView
        var ready = false
        init(_ widget: InteractiveWidgetWebView) { self.widget = widget }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard let url = action.request.url, let frame = action.targetFrame else { return .cancel }
            if frame.isMainFrame { return url == Self.page ? .allow : .cancel }
            return url.absoluteString == "about:srcdoc" || url.absoluteString == "about:blank" ? .allow : .cancel
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            ready = true
            render(webView)
        }

        func render(_ web: WKWebView) {
            web.callAsyncJavaScript("ChatWidget.render(html, dark)", arguments: ["html": widget.html, "dark": widget.dark],
                                    in: nil, in: .page, completionHandler: nil)
        }

        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.frameInfo.isMainFrame, let height = message.body as? Double, height.isFinite,
                  height > 0, height != widget.height else { return }
            widget.height = height
        }
    }
}
