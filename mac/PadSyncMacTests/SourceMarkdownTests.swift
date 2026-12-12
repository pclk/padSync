import WebKit
import XCTest
@testable import padSync

final class SourceMarkdownTests: XCTestCase {
    @MainActor
    func testBundledReaderTypesetsDocumentAndSanitizesHTML() async throws {
        let page = try XCTUnwrap(SourceMarkdownView.Coordinator.page)
        let reader = SourceMarkdownView.Coordinator(text: """
        # Course notes

        | Topic | Weight |
        | --- | --- |
        | $x^2$ | 25% |

        <script>window.unsafe = true</script>
        """, onFailure: { XCTFail("Reader fell back to plain text") })
        let view = WKWebView(frame: NSRect(x: 0, y: 0, width: 420, height: 600))
        view.navigationDelegate = reader
        view.loadFileURL(page, allowingReadAccessTo: page.deletingLastPathComponent())
        for _ in 0..<100 {
            try await Task.sleep(for: .milliseconds(50))
            if reader.ready, try await view.evaluateJavaScript("!!document.querySelector('article .katex')") as? Bool == true {
                let valid = try await view.evaluateJavaScript("""
                document.querySelector('h1').textContent === 'Course notes' &&
                parseFloat(getComputedStyle(document.querySelector('h1')).fontSize) > 20 &&
                document.querySelector('td:last-child').textContent === '25%' &&
                !document.querySelector('article script') && !window.unsafe
                """)
                XCTAssertEqual(valid as? Bool, true)
                return
            }
        }
        XCTFail("The bundled reader did not render the document")
    }
}
