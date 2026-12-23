import SwiftUI
import WebKit

/// Shared by notebook chat on Mac and the reply sheet on iOS. Plain text
/// stays native. Only a visible rich answer loads the offline reader.
struct ChatAnswer: View {
    let markdown: String
    var fontSize: CGFloat = 17
    var streaming = false
    @Environment(\.colorScheme) private var scheme
    @Environment(\.openURL) private var openURL
    @State private var height: CGFloat = 24
    @State private var failed = false

    private static let rich = try! NSRegularExpression(
        pattern: #"\$|\\(?:[\(\[]|begin\{)|(?m:^\s*(?:#{1,6} |:::|>|[-+*] |\d+[.)] |~~~))|\||```|\]\("#
    )

    var body: some View {
        if !failed, let page = AnswerReader.page,
           Self.rich.firstMatch(in: markdown, range: NSRange(markdown.startIndex..., in: markdown)) != nil {
            AnswerReader(pageURL: page, text: markdown, size: fontSize, dark: scheme == .dark,
                         streaming: streaming, height: $height, failed: $failed, openURL: openURL)
                .frame(maxWidth: .infinity)
                .frame(height: height)
        } else {
            #if os(macOS)
            MacRichTextView(markdown: markdown, fontSize: fontSize).lineSpacing(4)
            #else
            RichText(markdown: markdown, fontSize: fontSize).textSelection(.enabled)
            #endif
        }
    }
}

#if os(macOS)
private typealias AnswerRepresentable = NSViewRepresentable

/// Vertical scrolling belongs to the conversation. Horizontal gestures still
/// reach WebKit's individual tables, equations and code samples.
private final class AnswerWebView: WKWebView {
    override func scrollWheel(with event: NSEvent) {
        if abs(event.scrollingDeltaY) > abs(event.scrollingDeltaX) {
            nextResponder?.scrollWheel(with: event)
        } else {
            super.scrollWheel(with: event)
        }
    }
}
#else
private typealias AnswerRepresentable = UIViewRepresentable
private typealias AnswerWebView = WKWebView
#endif

private struct AnswerReader: AnswerRepresentable {
    static let page = Bundle.main.url(forResource: "index", withExtension: "html", subdirectory: "ChatReader")
    let pageURL: URL
    let text: String
    let size: CGFloat
    let dark: Bool
    let streaming: Bool
    @Binding var height: CGFloat
    @Binding var failed: Bool
    let openURL: OpenURLAction

    #if os(macOS)
    func makeNSView(context: Context) -> WKWebView { makeView(context) }
    func updateNSView(_ view: WKWebView, context: Context) { context.coordinator.update(self, in: view) }
    #else
    func makeUIView(context: Context) -> WKWebView { makeView(context) }
    func updateUIView(_ view: WKWebView, context: Context) { context.coordinator.update(self, in: view) }
    #endif

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    private func makeView(_ context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.userContentController.add(context.coordinator, name: "answer")
        let view = AnswerWebView(frame: .zero, configuration: config)
        #if os(macOS)
        view.setValue(false, forKey: "drawsBackground")
        #else
        view.isOpaque = false
        view.scrollView.isScrollEnabled = false
        view.scrollView.contentInsetAdjustmentBehavior = .never
        #endif
        view.navigationDelegate = context.coordinator
        view.loadFileURL(pageURL, allowingReadAccessTo: pageURL.deletingLastPathComponent())
        return view
    }

    @MainActor final class Coordinator: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
        private var answer: AnswerReader
        private var ready = false
        init(_ answer: AnswerReader) { self.answer = answer }

        func update(_ value: AnswerReader, in view: WKWebView) {
            let changed = answer.text != value.text || answer.size != value.size ||
                answer.dark != value.dark || answer.streaming != value.streaming
            answer = value
            if ready && changed { render(view) }
        }

        private func render(_ view: WKWebView) {
            view.callAsyncJavaScript("updateAnswer(text, size, dark, streaming)", arguments: [
                "text": answer.text, "size": answer.size, "dark": answer.dark, "streaming": answer.streaming
            ], in: nil, in: .page) { [weak self] result in
                if case .failure = result { self?.answer.failed = true }
            }
        }

        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.frameInfo.isMainFrame, let data = message.body as? [String: Any] else { return }
            if let h = data["height"] as? Double, h.isFinite, h > 0, h != answer.height { answer.height = h }
            if let source = data["copy"] as? String {
                #if os(macOS)
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(source, forType: .string)
                #else
                UIPasteboard.general.string = source
                #endif
            }
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            ready = true
            render(webView)
        }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard let url = action.request.url else { return .cancel }
            if url == answer.pageURL && action.targetFrame?.isMainFrame == true { return .allow }
            if action.navigationType == .linkActivated, ["https", "http", "padsync-cite"].contains(url.scheme ?? "") {
                answer.openURL(url)
            }
            return .cancel
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { answer.failed = true }
        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { answer.failed = true }
        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { answer.failed = true }
    }
}
