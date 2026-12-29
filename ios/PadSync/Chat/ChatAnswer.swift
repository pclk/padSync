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
    #if os(macOS)
    /// The conversation row it's in. Outside a conversation there is none, and the answer is simply shown.
    @Environment(\.conversationPlace) private var place
    @State private var width: CGFloat = 0
    @State private var sized = false
    #endif

    private static let rich = try! NSRegularExpression(
        pattern: #"\$|\\(?:[\(\[]|begin\{)|(?m:^\s*(?:#{1,6} |:::|>|[-+*] |\d+[.)] |~~~))|\||```|\]\("#
    )

    var body: some View {
        if !failed, AnswerPage.url != nil,
           Self.rich.firstMatch(in: markdown, range: NSRange(markdown.startIndex..., in: markdown)) != nil {
            #if os(macOS)
            measured
            #else
            reader
            #endif
        } else {
            plain
        }
    }

    private var reader: some View {
        AnswerReader(text: markdown, size: fontSize, dark: scheme == .dark,
                     streaming: streaming, height: $height, failed: $failed, openURL: openURL)
            .frame(maxWidth: .infinity)
            .frame(height: height)
    }

    @ViewBuilder private var plain: some View {
        #if os(macOS)
        MacRichTextView(markdown: markdown, fontSize: fontSize).lineSpacing(4)
        #else
        RichText(markdown: markdown, fontSize: fontSize).textSelection(.enabled)
        #endif
    }

    #if os(macOS)
    /// In a conversation the height comes first and the page only when the row is near, so nothing
    /// changes size as it scrolls into view and a long chat doesn't run a web process for every answer.
    private var measured: some View {
        let shown = place.map { $0.near && sized } ?? true
        let size = AnswerPages.Size(text: markdown, font: fontSize, width: width, streaming: streaming)
        return Group {
            if shown { reader }
            // A reply that has just turned to Markdown stays readable until its page is ready.
            else if streaming && !sized { plain }
            else { Color.clear.frame(height: sized ? height : size.guess) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        .task(id: Unseen(size: size, shown: shown)) {
            guard !shown, size.width > 0 else { return }
            let next = await AnswerPages.shared.height(size)
            guard !Task.isCancelled else { return }
            if let next { height = next }
            sized = true
        }
    }

    private struct Unseen: Equatable {
        let size: AnswerPages.Size
        let shown: Bool
    }
    #endif
}

/// What the reader page calls back. The page can outlive the answer in it: the Mac hands a loaded
/// one to the next answer scrolled to.
@MainActor final class AnswerPage: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
    static let url = Bundle.main.url(forResource: "index", withExtension: "html", subdirectory: "ChatReader")
    private(set) var ready = false
    private(set) var failed = false
    var onReady: (() -> Void)?
    var onHeight: ((CGFloat) -> Void)?
    var onFail: (() -> Void)?
    var openURL: ((URL) -> Void)?

    func release() { onReady = nil; onHeight = nil; onFail = nil; openURL = nil }

    private func fail() {
        failed = true
        onFail?()
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, let data = message.body as? [String: Any] else { return }
        if let height = data["height"] as? Double, height.isFinite, height > 0,
           let width = data["width"] as? Double, let view = message.webView, abs(width - view.bounds.width) <= 1 {
            onHeight?(height)
        }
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
        onReady?()
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = action.request.url else { return .cancel }
        if url == Self.url && action.targetFrame?.isMainFrame == true { return .allow }
        if action.navigationType == .linkActivated, ["https", "http", "padsync-cite"].contains(url.scheme ?? "") {
            openURL?(url)
        }
        return .cancel
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { fail() }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { fail() }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { fail() }
}

final class AnswerWebView: WKWebView {
    let page = AnswerPage()

    init() {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.userContentController.add(page, name: "answer")
        super.init(frame: .zero, configuration: config)
        #if os(macOS)
        setValue(false, forKey: "drawsBackground")
        #else
        isOpaque = false
        scrollView.isScrollEnabled = false
        scrollView.contentInsetAdjustmentBehavior = .never
        #endif
        navigationDelegate = page
        if let url = AnswerPage.url { loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent()) }
    }
    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    #if os(macOS)
    private enum Way { case conversation, sideways }
    private var way: Way?
    private var held: NSEvent?

    /// Vertical scrolling belongs to the conversation. A sideways gesture reaches WebKit's own tables,
    /// equations and code samples. A gesture goes one way from its first movement to the end of its
    /// momentum: split between the two, neither learns that the fingers were lifted.
    override func scrollWheel(with event: NSEvent) {
        let across = abs(event.scrollingDeltaX), along = abs(event.scrollingDeltaY)
        let turn: Way? = across == along && across == 0 ? nil : across > along ? .sideways : .conversation
        // A mouse wheel has no gesture to belong to.
        if event.phase.isEmpty && event.momentumPhase.isEmpty { return send(event, turn ?? .conversation) }
        if !event.phase.isDisjoint(with: [.mayBegin, .began]) { way = nil; held = nil }
        if way == nil, let turn {
            way = turn
            if let held { send(held, turn) }
            held = nil
        }
        if way == nil && event.phase == .began { held = event; return }
        if way == nil, let held { send(held, .conversation); self.held = nil }
        send(event, way ?? .conversation)
    }

    private func send(_ event: NSEvent, _ way: Way) {
        switch way {
        case .sideways: super.scrollWheel(with: event)
        case .conversation: (enclosingScrollView ?? nextResponder)?.scrollWheel(with: event)
        }
    }
    #endif
}

#if os(macOS)
private typealias AnswerRepresentable = NSViewRepresentable
#else
private typealias AnswerRepresentable = UIViewRepresentable
#endif

private struct AnswerReader: AnswerRepresentable {
    let text: String
    let size: CGFloat
    let dark: Bool
    let streaming: Bool
    @Binding var height: CGFloat
    @Binding var failed: Bool
    let openURL: OpenURLAction

    #if os(macOS)
    func makeNSView(context: Context) -> AnswerWebView { context.coordinator.adopt(AnswerPages.shared.take()) }
    func updateNSView(_ view: AnswerWebView, context: Context) { context.coordinator.update(self, in: view) }
    static func dismantleNSView(_ view: AnswerWebView, coordinator: Coordinator) { AnswerPages.shared.give(view) }
    #else
    func makeUIView(context: Context) -> AnswerWebView { context.coordinator.adopt(AnswerWebView()) }
    func updateUIView(_ view: AnswerWebView, context: Context) { context.coordinator.update(self, in: view) }
    #endif

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    @MainActor final class Coordinator {
        private var answer: AnswerReader
        init(_ answer: AnswerReader) { self.answer = answer }

        func adopt(_ view: AnswerWebView) -> AnswerWebView {
            view.page.onReady = { [weak self, weak view] in if let view { self?.render(view) } }
            view.page.onHeight = { [weak self] in self?.fit($0) }
            view.page.onFail = { [weak self] in self?.answer.failed = true }
            view.page.openURL = { [weak self] in self?.answer.openURL($0) }
            if view.page.ready { render(view) }
            return view
        }

        func update(_ value: AnswerReader, in view: AnswerWebView) {
            let changed = answer.text != value.text || answer.size != value.size ||
                answer.dark != value.dark || answer.streaming != value.streaming
            answer = value
            if view.page.ready && changed { render(view) }
        }

        private func fit(_ height: CGFloat) {
            if height != answer.height { answer.height = height }
        }

        private func render(_ view: AnswerWebView) {
            view.callAsyncJavaScript("updateAnswer(text, size, dark, streaming)", arguments: [
                "text": answer.text, "size": answer.size, "dark": answer.dark, "streaming": answer.streaming
            ], in: nil, in: .page) { [weak self] result in
                if case .failure = result { self?.answer.failed = true }
            }
        }
    }
}
