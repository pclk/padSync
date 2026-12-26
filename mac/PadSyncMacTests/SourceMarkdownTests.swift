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

    /// A study page is white paper in both appearances: its text, quotes and code have to read on it.
    @MainActor
    func testStudyPageReadsOnItsPaperInDarkMode() async throws {
        let preview = MacStudyPreview(markup: """
            <div data-html-page class="html-page" style="width:700px"><h2>Heading</h2><p>Body <code>x = 1</code></p><blockquote>Quote</blockquote></div>
            """)
        let reader = preview.makeCoordinator()
        let view = preview.makeReader(reader)
        view.frame = NSRect(x: 0, y: 0, width: 400, height: 600)
        for dark in [true, false] {
            view.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
            var contrast: Double?
            for _ in 0..<600 where contrast == nil {
                try await Task.sleep(for: .milliseconds(10))
                guard reader.ready else { continue }
                contrast = try await view.evaluateJavaScript("""
                (() => {
                  if (matchMedia('(prefers-color-scheme: dark)').matches !== \(dark)) return null;
                  const parts = c => c.match(/[\\d.]+/g).map(Number);
                  const light = c => {
                    const [r, g, b] = parts(c).map(v => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
                    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
                  };
                  const behind = e => { const c = getComputedStyle(e).backgroundColor; return parts(c)[3] === 0 ? behind(e.parentElement) : c; };
                  const text = [...document.querySelectorAll('h2, p, code, blockquote')];
                  return text.length < 4 ? null : Math.min(...text.map(e => {
                    const [a, b] = [light(getComputedStyle(e).color), light(behind(e))].sort((x, y) => y - x);
                    return (a + 0.05) / (b + 0.05);
                  }));
                })()
                """) as? Double
            }
            XCTAssertGreaterThanOrEqual(try XCTUnwrap(contrast, "The page never took the \(dark ? "dark" : "light") appearance"), 4.5)
        }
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
