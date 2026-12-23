import SwiftUI
import XCTest
@testable import padSync

@MainActor
final class PadControlsTests: XCTestCase {
    func testCompactControlsKeepTheirHitArea() {
        func size(_ control: some View) -> CGSize {
            NSHostingView(rootView: control.padControls().fixedSize()).fittingSize
        }
        XCTAssertGreaterThanOrEqual(size(Button("Choose pages…") {}).height, 32)
        XCTAssertGreaterThanOrEqual(size(Toggle("Review before publishing", isOn: .constant(true))).height, 32)
        XCTAssertGreaterThanOrEqual(size(PadStepper("Week 1", value: .constant(1), in: 0...999)).height, 32)
        XCTAssertGreaterThanOrEqual(size(PadSelect(selection: .constant(1), options: [(1, "Week 1")], small: true)).height, 32)
        XCTAssertGreaterThanOrEqual(size(PadMenu("Actions") { Button("Edit text…") {} }).height, 32)
        XCTAssertGreaterThanOrEqual(size(DisclosureGroup("Raw usage") { Text("Details") }).height, 32)
    }

    func testInspectorControlsFitNarrowPane() {
        let name = String(repeating: "Long lecture title ", count: 12)
        let row = HStack {
            PadSelect(selection: .constant("file"), options: [("file", name)], small: true, expands: true)
            Toggle("Auto", isOn: .constant(true))
            Button("Details…") {}
        }.padControls()
        let host = NSHostingController(rootView: row)
        let size = host.sizeThatFits(in: CGSize(width: 300, height: 80))
        XCTAssertLessThanOrEqual(size.width, 300)
        XCTAssertLessThanOrEqual(size.height, 38)
    }

    func testNarrowPaneKeepsNavigationAndActionsReadable() {
        let navigation = PadSegmented(selection: .constant("Sources"), items:
            ["Overview", "Sources", "Live activity", "Review", "Study"].map {
                .init(value: $0, label: $0, icon: nil, help: $0)
            })
        let tabs = NSHostingController(rootView: navigation.padControls())
        let narrow = CGSize(width: 180, height: 400)
        XCTAssertLessThanOrEqual(tabs.sizeThatFits(in: narrow).width, narrow.width)

        let actions = NSHostingController(rootView: PadActions {
            Button("Practice exam") {}
            Button("Timed mock exam") {}
        }.padControls())
        XCTAssertGreaterThanOrEqual(actions.sizeThatFits(in: narrow).height, 64)
        XCTAssertLessThanOrEqual(actions.sizeThatFits(in: CGSize(width: 600, height: 400)).height, 36)
    }

    func testCommandListUsesPaddedRowsAndScrollsLongLists() {
        func size(_ count: Int) -> CGSize {
            NSHostingView(rootView: PadMenuList(close: {}) {
                ForEach(0..<count, id: \.self) { i in Button("Item \(i)") {} }
            }.padControls()).fittingSize
        }
        XCTAssertGreaterThanOrEqual(size(2).height, 64)
        XCTAssertGreaterThan(size(30).height, size(2).height)
        XCTAssertLessThanOrEqual(size(30).height, 456)
    }

    func testMenuIgnoresDisabledCommandsAndClosesBeforeRunningAnAction() async throws {
        var events: [String] = []
        let host = NSHostingView(rootView: PadMenuList(close: { events.append("close") }) {
            Button("Unavailable") { events.append("disabled") }.disabled(true)
            Button("Inspect sources") { events.append("inspect") }
        }.padControls())
        let rect = NSRect(origin: NSPoint(x: -10_000, y: -10_000), size: host.fittingSize)
        let window = NSWindow(contentRect: rect, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderFrontRegardless()
        defer { window.close() }
        host.layoutSubtreeIfNeeded()
        try await Task.sleep(for: .milliseconds(100))

        func click(_ y: CGFloat) throws {
            for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
                let event = try XCTUnwrap(NSEvent.mouseEvent(with: type, location: NSPoint(x: rect.width / 2, y: y),
                    modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                    context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
                window.sendEvent(event)
            }
        }
        try click(rect.height * 0.75)
        XCTAssertTrue(events.isEmpty)
        try click(rect.height * 0.25)
        XCTAssertEqual(events, ["close", "inspect"])
    }
}
