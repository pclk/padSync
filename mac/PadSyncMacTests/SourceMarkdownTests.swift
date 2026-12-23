import WebKit
import XCTest
@testable import padSync

final class SourceMarkdownTests: XCTestCase {
    @MainActor
    func testNativePageFollowsCitationsAndReplacesDraftInPlace() async throws {
        var citation = ""
        let preview = MacStudyPreview(markup: """
            <div data-html-page class="html-page" style="width:700px"><p data-source="lecture" data-source-page="4">Draft</p></div>
            """) { id, page, _ in citation = id + String(page ?? 0) }
        let reader = preview.makeCoordinator()
        let view = preview.makeReader(reader)
        view.frame = NSRect(x: 0, y: 0, width: 400, height: 600)
        for _ in 0..<600 {
            try await Task.sleep(for: .milliseconds(10))
            if reader.ready, try await view.evaluateJavaScript("!!document.querySelector('[data-source]')") as? Bool == true {
                _ = try await view.evaluateJavaScript("document.querySelector('[data-source]').click()")
                reader.markup = "<p>Reviewed</p>"
                reader.render(view)
                let text = try await view.evaluateJavaScript("document.body.textContent")
                XCTAssertEqual(text as? String, "Reviewed")
                XCTAssertEqual(citation, "lecture4")
                XCTAssertFalse(view.configuration.websiteDataStore.isPersistent)
                return
            }
        }
        XCTFail("The bundled study page did not render")
    }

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
        for _ in 0..<500 {
            try await Task.sleep(for: .milliseconds(10))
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
