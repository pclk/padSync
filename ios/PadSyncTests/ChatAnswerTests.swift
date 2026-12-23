import SwiftUI
import WebKit
import XCTest
@testable import padSync

final class ChatAnswerTests: XCTestCase {
    @MainActor func testNotebookAnswerFitsAndUpdatesInPlace() async throws {
        let sample = #"""
        ## Solve for $x$

        :::key Check **both** rows
        $$\left[\begin{array}{cc|c}1&2&\red{5}\\3&7&17\end{array}\right]
        \xrightarrow{R_2-3R_1\to R_2}
        \left[\begin{array}{cc|c}1&2&5\\0&1&2\end{array}\right]$$
        :::

        [See p. 3](padsync-cite:c1)

        <script>window.unsafe = true</script>
        """#
        let content = ChatAnswer(markdown: sample).frame(width: 270).environment(\.colorScheme, .dark)
        #if os(macOS)
        let host = NSHostingView(rootView: content)
        host.frame = CGRect(x: 0, y: 0, width: 270, height: 600)
        typealias PlatformView = NSView
        #else
        let controller = UIHostingController(rootView: content)
        // iOS defers WebKit rendering until the hosting controller is on screen.
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = controller
        window.isHidden = false
        defer { window.isHidden = true }
        window.layoutIfNeeded()
        let host = try XCTUnwrap(controller.view)
        typealias PlatformView = UIView
        #endif
        func reader(in view: PlatformView) -> WKWebView? {
            if let web = view as? WKWebView { return web }
            for child in view.subviews {
                if let web = reader(in: child) { return web }
            }
            return nil
        }
        func layout() {
            #if os(macOS)
            host.layoutSubtreeIfNeeded()
            #else
            host.layoutIfNeeded()
            #endif
        }
        for _ in 0..<600 {
            layout()
            try await Task.sleep(for: .milliseconds(10))
            guard let web = reader(in: host), web.bounds.height > 100 else { continue }
            let valid = try await web.evaluateJavaScript("""
                document.querySelectorAll('.katex').length === 2 &&
                document.querySelector('.md-callout .katex .md-c-red') !== null &&
                document.querySelector('.chat-formula').scrollWidth > document.querySelector('.chat-formula').clientWidth &&
                document.querySelector('button[aria-label="Copy LaTeX"]') !== null &&
                document.querySelector('a').getAttribute('href') === 'padsync-cite:c1' &&
                document.documentElement.dataset.theme === 'dark' &&
                document.documentElement.scrollWidth <= innerWidth &&
                !document.querySelector('.katex-error') && !window.unsafe
                """)
            XCTAssertEqual(valid as? Bool, true)
            XCTAssertFalse(web.configuration.websiteDataStore.isPersistent)
            let firstHeight = web.bounds.height
            #if os(macOS)
            host.rootView = ChatAnswer(markdown: "Next $x^2$").frame(width: 270).environment(\.colorScheme, .light)
            #else
            controller.rootView = ChatAnswer(markdown: "Next $x^2$").frame(width: 270).environment(\.colorScheme, .light)
            #endif
            for _ in 0..<400 {
                try await Task.sleep(for: .milliseconds(10))
                layout()
                if web.bounds.height < firstHeight,
                   try await web.evaluateJavaScript("document.body.textContent.includes('Next') && document.documentElement.dataset.theme === 'light'") as? Bool == true {
                    return
                }
            }
            let state = try await web.evaluateJavaScript("[document.body.textContent.slice(0,20),document.documentElement.dataset.theme,document.querySelector('article').offsetHeight].join(',')")
            return XCTFail("A shorter reply must shrink and update its theme. First \(firstHeight), now \(web.bounds.height), DOM \(state ?? "missing")")
        }
        guard let web = reader(in: host) else { return XCTFail("The offline reader did not mount") }
        let state = try await web.evaluateJavaScript("[innerWidth,innerHeight,document.body.offsetHeight,typeof updateAnswer].join(',')")
        XCTFail("No reader height. Frame \(web.frame), DOM \(state ?? "missing")")
    }
}
