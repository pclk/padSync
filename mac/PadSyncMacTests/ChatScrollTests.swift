import AppKit
import PadData
import PadModel
import SwiftUI
import WebKit
import XCTest
@testable import padSync

/// The Mac chat's scrolling, with the real view, reader pages and wheel events.
@MainActor
final class ChatScrollTests: XCTestCase {
    private struct StubTransport: SyncTransport {
        func send(_ method: String, _ path: String, body: Data?) async throws -> (Data, Int) { (Data("{}".utf8), 200) }
    }

    /// What the server would answer with next.
    private final class Served: @unchecked Sendable {
        private let lock = NSLock()
        private var stored = ""
        var turns: String {
            get { lock.withLock { stored } }
            set { lock.withLock { stored = newValue } }
        }
    }

    private var window: NSWindow!
    private var chat: MacChatModel!
    private let served = Served()

    static func answer(_ i: Int) -> String {
        switch i % 4 {
        case 0: return (0..<(6 + i)).map { "Paragraph \($0) of a plain answer. It has a few sentences so that it wraps over several lines in a narrow column beside the page. Nothing here needs typesetting." }.joined(separator: "\n\n")
        case 1: return "## Eigenvalues\n\n" + (0..<(8 + i)).map { "Step \($0): take $\\lambda_\($0)$ and expand along the first row.\n\n$$\\det(A - \\lambda I) = \\begin{vmatrix} a & b \\\\ c & d \\end{vmatrix} = \($0)$$" }.joined(separator: "\n\n")
        case 2: return "Here is a list:\n\n" + (0..<14).map { "- Item \($0) says something about **convergence** and why it holds" }.joined(separator: "\n") + "\n\n```python\n" + (0..<20).map { "print(\($0))" }.joined(separator: "\n") + "\n```"
        default: return "| Case | Result |\n| --- | --- |\n" + (0..<12).map { "| \($0) | $x^\($0)$ |" }.joined(separator: "\n")
        }
    }

    nonisolated static let picture: Data = {
        let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 40, pixelsHigh: 40, bitsPerSample: 8, samplesPerPixel: 4,
                                   hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        return rep.representation(using: .png, properties: [:])!
    }()

    static func turn(_ i: Int, status: String = "done", output: String? = nil, rev: Int = 1, sent: String = "") -> String {
        let text = String(decoding: try! JSONSerialization.data(withJSONObject: [output ?? answer(i)]), as: UTF8.self).dropFirst().dropLast()
        return #"{"turn":\#(i),"jobId":"job\#(i)","status":"\#(status)","question":"Question number \#(i), about this page?","output":\#(text),"rev":\#(rev),"outputRev":1,"thinkingRev":1,"createdAt":"2026-12-29T10:00:00.000Z"\#(sent)\#(status == "done" ? #","finishedAt":"2026-12-29T10:00:20.000Z""# : "")}"#
    }

    private func open(turns: Int, live: Bool = false, last: String? = nil) async throws {
        let served = served
        served.turns = (1...turns).map { $0 == turns ? last ?? Self.turn($0, status: live ? "running" : "done") : Self.turn($0) }.joined(separator: ",")
        chat = MacChatModel(scopeId: "book", client: MacChatClient(transport: { request in
            let path = request.url?.path ?? ""
            if path.hasSuffix("/file") {
                try await Task.sleep(for: .milliseconds(400))
                return (Self.picture, 200)
            }
            let reply = path == "/api/chat/threads" ? #"{"threads":[{"id":"t1","title":"Long chat"}]}"#
                : path.hasPrefix("/api/chat/threads/") ? #"{"turns":[\#(served.turns)],"rev":1,"now":"2026-12-29T10:00:00.000Z"}"# : "{}"
            return (Data(reply.utf8), 200)
        }))
        let settings = MacSettingsModel(store: MacStore(database: try .inMemory(), transport: StubTransport()))
        let host = NSHostingView(rootView: MacChatView(model: chat).environment(settings))
        host.sizingOptions = []
        window = NSWindow(contentRect: NSRect(x: 40, y: 40, width: 420, height: 760), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderFrontRegardless()
    }

    override func tearDown() async throws { window?.close(); window = nil; chat = nil }

    private func views<T: NSView>(_ type: T.Type, in view: NSView? = nil) -> [T] {
        let root = view ?? window.contentView!
        return ([root] as [NSView]).compactMap { $0 as? T } + root.subviews.flatMap { views(type, in: $0) }
    }
    private var scroll: NSScrollView? { views(NSScrollView.self).max { $0.frame.height < $1.frame.height } }
    private var state: (y: CGFloat, height: CGFloat, gap: CGFloat) {
        guard let s = scroll, let d = s.documentView else { return (0, 0, 0) }
        let v = s.documentVisibleRect
        return (v.minY, d.frame.height, d.frame.height - v.maxY)
    }
    private var rows: [NSView] { scroll?.documentView?.subviews ?? [] }
    /// Where each visible row's top is in the window.
    private var onScreen: [ObjectIdentifier: CGFloat] {
        guard let s = scroll else { return [:] }
        return Dictionary(uniqueKeysWithValues: rows.filter { $0.frame.intersects(s.documentVisibleRect) }
            .map { (ObjectIdentifier($0), $0.convert($0.bounds, to: nil).maxY) })
    }

    /// Phases as Core Graphics numbers them: 1 began, 2 changed, 4 ended, 128 fingers resting. None is a mouse wheel.
    private func wheel(_ dy: Int32, across dx: Int32 = 0, phase: Int64 = 0, at point: NSPoint = NSPoint(x: 200, y: 450)) {
        let cg = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0)!
        cg.setIntegerValueField(.scrollWheelEventScrollPhase, value: phase)
        cg.setIntegerValueField(.scrollWheelEventIsContinuous, value: phase == 0 ? 0 : 1)
        window.contentView!.hitTest(point)?.scrollWheel(with: NSEvent(cgEvent: cg)!)
    }
    private func nap(_ ms: Int) async { try? await Task.sleep(for: .milliseconds(ms)) }

    /// Waits until heights are known and the layout has stopped changing.
    private func settle() async throws {
        var last = state, still = 0
        for _ in 0..<500 {
            await nap(10)
            let now = state
            still = now == last && now.height > 0 && !AnswerPages.shared.measuring ? still + 1 : 0
            last = now
            if still > 30 { return try await assertRowsFit() }
        }
        XCTFail("The conversation never settled")
    }

    /// Every row is exactly as tall as what's in it, and a reader page as tall as its text.
    private func assertRowsFit() async throws {
        for (i, row) in rows.enumerated() { XCTAssertEqual(row.frame.height, ceil(row.intrinsicContentSize.height), "row \(i)") }
        for web in views(WKWebView.self) {
            let text = try await web.evaluateJavaScript("document.querySelector('article').getBoundingClientRect().height") as? Double
            XCTAssertEqual(web.frame.height, ceil(try XCTUnwrap(text)), "a reader page")
        }
    }

    /// A trackpad gesture: fingers down, moves, and the lift that has no movement of its own.
    private func swipe(_ moves: [(x: Int32, y: Int32)]) async {
        wheel(0, phase: 128)
        for (i, move) in moves.enumerated() {
            wheel(move.y, across: move.x, phase: i == 0 ? 1 : 2)
            await nap(8)
        }
        wheel(0, phase: 4)
        await nap(8)
    }

    private func say(_ text: String, rev: Int) throws {
        let json = String(decoding: try JSONSerialization.data(withJSONObject: [text]), as: UTF8.self).dropFirst().dropLast()
        let turn = chat.turns.count
        XCTAssertTrue(chat.applyStreamDelta(try JSONValue.parse(Data(#"{"jobId":"job\#(turn)","turn":\#(turn),"rev":\#(rev),"status":"running","updatedAt":"2026-12-29T10:00:01.000Z","outputRev":\#(rev),"thinkingRev":1,"output":{"offset":0,"text":\#(json)},"thinking":{"offset":0,"text":""}}"#.utf8))))
    }

    /// The whole chat is measured before you scroll it, so nothing on screen or in the scroller jumps.
    func testScrollingUpMovesTheTextByWhatTheFingersMoved() async throws {
        try await open(turns: 14)
        try await settle()
        let start = state
        XCTAssertEqual(start.gap, 0, accuracy: 1, "opens at its end")
        var pages = 0
        wheel(0, phase: 1)
        for step in 0..<260 {
            let before = onScreen
            let from = state.y
            wheel(40, phase: 2)
            // AppKit may keep a movement for the next frame.
            for _ in 0..<5 where state.y == from { await nap(8) }
            let after = onScreen
            for (id, y) in before { if let now = after[id] { XCTAssertEqual(now - y, -40, accuracy: 1, "step \(step)") } }
            XCTAssertEqual(state.height, start.height, "step \(step): the scroller")
            pages = max(pages, views(WKWebView.self).count)
        }
        wheel(0, phase: 4)
        XCTAssertEqual(state.y, start.y - 260 * 40, accuracy: 1)
        XCTAssertLessThanOrEqual(pages, 5, "only the answers near the view hold a web page")
    }

    func testArrivingTextLeavesTheReaderWhereTheyAre() async throws {
        try await open(turns: 6, live: true)
        try await settle()
        var text = Self.answer(6), rev = 2
        func more(_ count: Int) async throws {
            for _ in 0..<count {
                text += "\n\nMore words arrive in this answer and it wraps to another line as they do, twice."
                try say(text, rev: rev)
                rev += 1
                await nap(50)
            }
            await nap(150)
        }
        let start = state
        try await more(4)
        XCTAssertGreaterThan(state.height, start.height + 100)
        XCTAssertEqual(state.gap, 0, accuracy: 1, "follows the reply")

        // One notch of a mouse wheel, less than the old 24 pt before following stopped.
        wheel(10)
        await nap(20)
        let mouse = state.y
        try await more(4)
        XCTAssertEqual(state.y, mouse, accuracy: 1, "a mouse wheel stops following")

        // Back to the end with the trackpad: the end of that gesture lands on the answer's web page.
        await swipe(Array(repeating: (0, -200), count: 8))
        for _ in 0..<100 where abs(state.gap) > 1 { await nap(10) }
        try await more(3)
        XCTAssertEqual(state.gap, 0, accuracy: 1, "follows again from the end")

        // The spring at the end can swallow the first of it.
        for _ in 0..<20 where state.gap < 5 { await swipe([(0, 6)]); await nap(20) }
        XCTAssertLessThan(state.gap, 24)
        let track = state.y
        try await more(3)
        XCTAssertEqual(state.y, track, accuracy: 1, "a trackpad stops following")
    }

    /// The activity above a reply folds up when it finishes. The line being read in it stays.
    func testAFinishedReplyStaysWhereItWasRead() async throws {
        try await open(turns: 5, live: true)
        try await settle()
        let asked = rows[rows.count - 2], reply = rows[rows.count - 1]
        for _ in 0..<200 where state.y > reply.frame.minY + 60 { wheel(40); await nap(8) }
        XCTAssertGreaterThan(state.y, reply.frame.minY)
        let height = asked.frame.height, y = reply.convert(reply.bounds, to: nil).maxY
        served.turns = Self.turn(5, rev: 2)
        await chat.refreshSelectedThread()
        try await settle()
        XCTAssertNotEqual(asked.frame.height, height, "the activity above changed")
        XCTAssertEqual(reply.convert(reply.bounds, to: nil).maxY, y, accuracy: 1)
    }

    /// The pictures a question was sent with load after the chat opens, and scroll sideways themselves.
    func testSentPicturesDoNotGetInTheWay() async throws {
        let files = (0..<6).map { #"{"path":"renders/0\#($0).png","mime":"image/png","size":900}"# }.joined(separator: ",")
        try await open(turns: 5, last: Self.turn(5, output: "A short answer.", sent: #","attachments":[\#(files)]"#))
        for _ in 0..<200 where rows.count < 10 { await nap(10) }
        let asked = try XCTUnwrap(rows.dropLast().last)
        await nap(60)
        let before = asked.frame.height
        try await settle()
        await nap(500)
        XCTAssertGreaterThan(asked.frame.height, before + 60, "the pictures arrived")
        XCTAssertEqual(state.gap, 0, accuracy: 1, "still at the end")
        let strip = try XCTUnwrap(views(NSScrollView.self, in: asked).first)
        let over = strip.convert(NSPoint(x: strip.bounds.midX, y: strip.bounds.midY), to: nil)
        let from = state.y
        wheel(0, phase: 128, at: over)
        wheel(10, phase: 1, at: over)
        for _ in 0..<3 { await nap(8); wheel(10, phase: 2, at: over) }
        wheel(0, phase: 4, at: over)
        await nap(60)
        // AppKit may use up the first movement deciding which way the gesture goes.
        XCTAssertLessThanOrEqual(state.y, from - 30, "up, with the pointer over them")
        XCTAssertGreaterThanOrEqual(state.y, from - 40)
        let mouse = state.y
        wheel(20, at: strip.convert(NSPoint(x: strip.bounds.midX, y: strip.bounds.midY), to: nil))
        await nap(60)
        XCTAssertEqual(state.y, mouse - 20, accuracy: 1, "and with a mouse wheel")
    }

    func testJumpToLatestIsAboveTheAnswers() async throws {
        try await open(turns: 5)
        try await settle()
        for _ in 0..<10 { wheel(100); await nap(8) }
        await nap(100)
        XCTAssertGreaterThan(state.gap, 900)
        let area = try XCTUnwrap(scroll)
        let place = NSPoint(x: 210, y: area.convert(area.bounds, to: nil).minY + 22)
        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
            window.sendEvent(try XCTUnwrap(NSEvent.mouseEvent(with: type, location: place, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1)))
        }
        await nap(200)
        XCTAssertEqual(state.gap, 0, accuracy: 1)
    }

    func testAGestureKeepsToOneDirection() async throws {
        try await open(turns: 14)
        try await settle()
        let start = state.y
        await swipe([(30, 4), (40, 20), (40, 45), (10, 30)])
        XCTAssertEqual(state.y, start, accuracy: 1, "sideways, for a wide equation")
        await swipe([(4, 30), (45, 40), (30, 20)])
        XCTAssertEqual(state.y, start - 90, accuracy: 1, "up, for the chat")
    }

    /// Whatever changes size above or around it, the line at the top of the view stays there.
    func testThePlaceIsKept() async throws {
        try await open(turns: 9, live: true)
        try await settle()
        for _ in 0..<12 { wheel(100); await nap(8) }
        let reply = try XCTUnwrap(rows.first { $0.frame.maxY > state.y && $0.frame.height > 700 })
        func share() -> CGFloat { (state.y - reply.frame.minY) / reply.frame.height }
        let before = share(), height = state.height
        XCTAssertGreaterThan(before, 0)
        for width in stride(from: 420, through: 360, by: -10) as StrideThrough<CGFloat> {
            window.setContentSize(NSSize(width: width, height: 760))
            await nap(16)
        }
        try await settle()
        XCTAssertGreaterThan(state.height, height, "every row has its new lines, near or not")
        XCTAssertEqual(share(), before, accuracy: 0.02, "narrower")
    }

    /// Prints what a long chat costs. The limits only catch a change of kind.
    func testALongChatStaysQuick() async throws {
        try await open(turns: 60)
        let opened = Date()
        try await settle()
        print("CHAT open and measured \(Int(Date().timeIntervalSince(opened) * 1000) - 310) ms, \(rows.count) rows")
        func time(_ work: () -> Void) -> Double { let t = CACurrentMediaTime(); work(); window.contentView!.layoutSubtreeIfNeeded(); CATransaction.flush(); return (CACurrentMediaTime() - t) * 1000 }
        var steps: [Double] = []
        for _ in 0..<200 { steps.append(time { wheel(60) }); await nap(8) }
        steps.sort()
        print("CHAT scroll step median \(steps[100]) ms, p95 \(steps[190]) ms, worst \(steps[199]) ms")
        var sizes: [Double] = []
        for i in 1...10 { sizes.append(time { window.setContentSize(NSSize(width: 420 - CGFloat(i) * 5, height: 760)) }); await nap(16) }
        print("CHAT resize step \(sizes.map { Int($0) }) ms")
        let resized = Date()
        try await settle()
        print("CHAT resized \(Int(Date().timeIntervalSince(resized) * 1000) - 310) ms")
        XCTAssertLessThan(steps[190], 16)
    }
}
