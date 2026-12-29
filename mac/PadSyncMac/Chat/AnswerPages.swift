import AppKit
import WebKit

/// The reader pages a conversation shares: a few already loaded, for the answers being scrolled to,
/// and one that is never shown, which says how tall an answer will be.
@MainActor final class AnswerPages {
    static let shared = AnswerPages()

    struct Size: Hashable {
        let text: String
        let font: CGFloat
        let width: CGFloat
        let streaming: Bool

        /// Near enough to lay out around for the moment before the real height is known.
        var guess: CGFloat {
            let line = max(10, (width > 0 ? width : 360) / (font * 0.5))
            let lines = text.split(separator: "\n", omittingEmptySubsequences: true)
                .reduce(0) { $0 + ceil(CGFloat($1.utf8.count) / line) }
            return max(24, lines * font * 1.7)
        }
    }

    // MARK: - Shown pages

    private var spare: [AnswerWebView] = []

    /// Starts the web processes before the first answer needs one.
    func warm() {
        guard AnswerPage.url != nil else { return }
        if spare.isEmpty { spare = [AnswerWebView(), AnswerWebView()] }
        if ruler?.page.failed != false { ruler = AnswerWebView() }
    }

    func take() -> AnswerWebView {
        spare.removeAll { $0.page.failed }
        return spare.popLast() ?? AnswerWebView()
    }

    func give(_ view: AnswerWebView) {
        view.page.release()
        guard view.page.ready, !view.page.failed else { return }
        // Emptied now, so the next answer never opens on this one's words.
        view.callAsyncJavaScript("updateAnswer('', 16, false, false)", arguments: [:], in: nil, in: .page) { [weak self] result in
            guard let self, case .success = result, self.spare.count < 4 else { return }
            self.spare.append(view)
        }
    }

    // MARK: - Heights

    private var ruler: AnswerWebView?
    private var known: [Size: CGFloat] = [:]
    private var waiting: [(size: Size, done: CheckedContinuation<CGFloat?, Never>)] = []
    private(set) var measuring = false

    /// Nil when the reader can't say.
    func height(_ size: Size) async -> CGFloat? {
        if let height = known[size] { return height }
        return await withCheckedContinuation { done in
            waiting.append((size, done))
            guard !measuring else { return }
            measuring = true
            Task { await measure() }
        }
    }

    private func measure() async {
        defer { measuring = false }
        if ruler?.page.failed != false { ruler = AnswerWebView() }
        while !waiting.isEmpty {
            // The last to ask are the end of the chat, which is what's on screen when it opens.
            let batch = Array(waiting.suffix(8))
            waiting.removeLast(batch.count)
            let heights = await heights(batch.map(\.size))
            for (index, item) in batch.enumerated() {
                let height = heights.map { CGFloat($0[index]) }
                if let height, !item.size.streaming {
                    if known.count >= 400 { known.removeAll() }
                    known[item.size] = height
                }
                item.done.resume(returning: height)
            }
        }
    }

    private func heights(_ sizes: [Size]) async -> [Double]? {
        guard let ruler else { return nil }
        for _ in 0..<500 where !ruler.page.ready && !ruler.page.failed { try? await Task.sleep(for: .milliseconds(10)) }
        guard ruler.page.ready, !ruler.page.failed else { return nil }
        let answers: [[String: Any]] = sizes.map {
            ["text": $0.text, "size": $0.font, "width": $0.width, "streaming": $0.streaming]
        }
        let result = try? await ruler.callAsyncJavaScript("return await measureAnswers(answers)",
                                                          arguments: ["answers": answers], in: nil, contentWorld: .page)
        guard let heights = result as? [Double], heights.count == sizes.count else { return nil }
        return heights
    }
}
