import SwiftUI
import WebKit
import XCTest
@testable import padSync

@MainActor
final class ChatWidgetTests: XCTestCase {
    func testTitledWidgetsKeepTheirPlaceAmongMathAndCode() {
        let before = "Rotate $x$ and watch $Ax$.\n\n"
        let block = "```interactive Rotate x → Ax\n<svg></svg>\n```"
        let next = "~~~ interactive\n<canvas></canvas>\n~~~~"
        let after = "\n\nTry 45° and 135°."
        let answer = before + block + "\n" + next + after
        XCTAssertEqual(MacChatAnswer.parts(answer), [.text(before), .widget(block), .widget(next), .text(after)])
        XCTAssertEqual(MacMarkdownParser.blocks(block), [.interactiveWidget(title: "Rotate x → Ax", html: "<svg></svg>")])
        XCTAssertEqual(MacMarkdownParser.blocks(next), [.interactiveWidget(title: "", html: "<canvas></canvas>")])
    }

    func testOnlyCompletedWidgetsRun() {
        let partial = "```interactive Rotate a vector\r\n<script>draw()"
        XCTAssertEqual(MacChatAnswer.parts("Try it\r\n" + partial, streaming: true),
                       [.text("Try it\r\n"), .pending("Rotate a vector")])
        XCTAssertEqual(MacChatAnswer.parts(partial), [.text(partial)])
        XCTAssertEqual(MacMarkdownParser.blocks(partial), [.code(lang: "interactive rotate a vector", body: "<script>draw()")])
        let block = partial + "</script>\r\n```"
        XCTAssertEqual(MacChatAnswer.parts(block, streaming: true), [.widget(block)])
        for sample in ["```html\n<script>draw()</script>\n```", "```interactiveExample\n<svg/>\n```",
                       "````markdown\n" + block + "\n````", "````markdown\n" + block] {
            XCTAssertEqual(MacChatAnswer.parts(sample, streaming: true), [.text(sample)])
            XCTAssertFalse(MacMarkdownParser.blocks(sample).contains { if case .interactiveWidget = $0 { true } else { false } })
        }
    }

    func testDiagramFitsAndSliderMovesTheColoredVector() async throws {
        let reply = #"""
        ```interactive Rotate x
        <svg viewBox="-110 -110 220 220" style="width:100%;max-width:380px;display:block">
          <line id="ax" style="stroke:var(--green)" x2="60" y2="-20"/>
          <line id="x" style="stroke:var(--blue)" x2="20" y2="0"/>
        </svg>
        <input id="a" type="range" min="0" max="360" value="0">
        <script>
          const $ = id => document.getElementById(id);
          $('a').oninput = () => {
            const t = $('a').value * Math.PI / 180;
            $('x').setAttribute('y2', -20 * Math.sin(t));
          };
          addEventListener('message', e => {
            if (e.data !== 'try-angle') return;
            $('a').value = 45;
            $('a').dispatchEvent(new Event('input'));
            parent.postMessage({result: [
              getComputedStyle($('x')).stroke, getComputedStyle($('ax')).stroke,
              Math.round($('x').getAttribute('y2')), $('a').getBoundingClientRect().bottom <= innerHeight
            ]}, '*');
          });
        </script>
        ```
        """#
        let host = NSHostingView(rootView: MacChatAnswer(markdown: reply, fontSize: 16)
            .frame(width: 420).environment(\.colorScheme, .dark))
        host.frame = NSRect(x: 0, y: 0, width: 420, height: 600)
        func page(in view: NSView) -> WKWebView? {
            if let web = view as? WKWebView { return web }
            for subview in view.subviews {
                if let web = page(in: subview) { return web }
            }
            return nil
        }
        for _ in 0..<500 {
            host.layoutSubtreeIfNeeded()
            try await Task.sleep(for: .milliseconds(10))
            guard let web = page(in: host), web.bounds.height > 400 else { continue }
            XCTAssertFalse(web.configuration.websiteDataStore.isPersistent)
            let result = try await web.callAsyncJavaScript("""
                const frame = document.querySelector('iframe');
                if (!frame || frame.sandbox.value !== 'allow-scripts' || frame.contentDocument) return 'Missing sandbox';
                return new Promise(resolve => {
                    addEventListener('message', e => {
                        if (e.source === frame.contentWindow && e.data.result) resolve(e.data.result.join('|'));
                    });
                    frame.contentWindow.postMessage('try-angle', '*');
                    setTimeout(() => resolve('No slider response'), 1500);
                });
                """, arguments: [:], in: nil, contentWorld: .page)
            XCTAssertEqual(result as? String, "rgb(77, 171, 247)|rgb(81, 207, 102)|-14|true")
            return
        }
        XCTFail("The titled diagram and slider never reached their full height. Page: \\(String(describing: page(in: host)))")
    }
}
