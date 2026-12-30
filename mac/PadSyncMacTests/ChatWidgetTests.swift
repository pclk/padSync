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
        <input id="a" type="range" min="0" max="180" step="45" value="0"
               style="display:block;width:100%;height:24px;margin:0">
        <script>
          const $ = id => document.getElementById(id);
          $('a').oninput = event => {
            const t = $('a').value * Math.PI / 180;
            $('x').setAttribute('x2', 20 * Math.cos(t));
            $('x').setAttribute('y2', -20 * Math.sin(t));
            if (event.isTrusted) parent.postMessage({vector: [
              $('a').value, Math.round($('x').getAttribute('x2')), Math.round($('x').getAttribute('y2')),
              getComputedStyle($('x')).stroke, getComputedStyle($('ax')).stroke
            ]}, '*');
          };
        </script>
        ```
        """#
        // Exercise the same nested hosting view and hit testing as a notebook conversation.
        let row = ConversationRow(id: "reply", gap: 0, value: [.string(reply)]) {
            AnyView(MacChatAnswer(markdown: reply, fontSize: 16).environment(\.colorScheme, .dark))
        }
        let host = NSHostingView(rootView: ConversationScroll(chat: "test", rows: [row], reader: ConversationReader(), onReview: nil))
        host.sizingOptions = []
        let window = NSWindow(contentRect: NSRect(x: 40, y: 40, width: 480, height: 600),
                              styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.alphaValue = 0
        window.contentView = host
        window.orderFrontRegardless()
        defer { window.close() }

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
            if let web = page(in: host), web.bounds.height > 400 { break }
        }
        let web = try XCTUnwrap(page(in: host))
        XCTAssertGreaterThan(web.bounds.height, 400)
        XCTAssertFalse(web.configuration.websiteDataStore.isPersistent)
        let sandboxed = try await web.evaluateJavaScript("""
            const frame = document.querySelector('iframe');
            window.vectors = [];
            addEventListener('message', e => {
                if (e.source === frame.contentWindow && e.data.vector) vectors.push(e.data.vector.join('|'));
            });
            frame.sandbox.value === 'allow-scripts' && !frame.contentDocument
            """)
        XCTAssertEqual(sandboxed as? Bool, true)

        // The slider ends 12 pt above the bottom of the page and is 24 pt tall.
        let bounds = web.convert(web.bounds, to: nil)
        func mouse(_ type: NSEvent.EventType, at fraction: CGFloat) async throws {
            let point = NSPoint(x: bounds.minX + fraction * bounds.width, y: bounds.minY + 24)
            let event = try XCTUnwrap(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
            NSApp.postEvent(event, atStart: true)
            let next = try XCTUnwrap(NSApp.nextEvent(matching: .any, until: .distantPast, inMode: .default, dequeue: true))
            if type == .leftMouseDown {
                let hit = try XCTUnwrap(host.hitTest(point))
                XCTAssertTrue(hit.isDescendant(of: web), "Slider press went to \(hit)")
                XCTAssertTrue(hit.acceptsFirstMouse(for: next))
            }
            window.sendEvent(next)
            try await Task.sleep(for: .milliseconds(40))
        }
        try await mouse(.leftMouseDown, at: 0.25)
        try await mouse(.leftMouseDragged, at: 0.5)
        try await mouse(.leftMouseDragged, at: 0.75)
        try await mouse(.leftMouseUp, at: 0.75)

        var vectors: [String] = []
        for _ in 0..<50 {
            vectors = try await web.evaluateJavaScript("vectors") as? [String] ?? []
            if vectors.last?.hasPrefix("135|") == true { break }
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertEqual(vectors.first, "45|14|-14|rgb(77, 171, 247)|rgb(81, 207, 102)")
        XCTAssertEqual(vectors.last, "135|-14|-14|rgb(77, 171, 247)|rgb(81, 207, 102)")
    }
}
