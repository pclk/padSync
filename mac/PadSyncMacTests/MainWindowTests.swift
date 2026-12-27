import AppKit
import PadData
import XCTest
@testable import padSync

/// The window's size and place, from one launch to the next.
@MainActor
final class MainWindowTests: XCTestCase {
    private struct StubTransport: SyncTransport {
        func send(_ method: String, _ path: String, body: Data?) async throws -> (Data, Int) { (Data("{}".utf8), 200) }
    }

    private let frameName = "padSync.MainWindowTests"

    override func tearDown() async throws { NSWindow.removeFrame(usingName: frameName) }

    /// It opened 32 pt shorter each time: 900, 868, 836, down to 448, below its own minimum.
    func testTheWindowOpensAsItWasLeft() throws {
        let screen = try XCTUnwrap(NSScreen.main).visibleFrame
        for size in [NSSize(width: 1000, height: 640), NSSize(width: 960, height: 480)] {
            let left = NSRect(origin: NSPoint(x: screen.minX + 40, y: screen.minY + 40), size: size)
            try launch { $0.setFrame(left, display: false) }
            for time in 1...3 {
                try launch { XCTAssertEqual($0.frame, left, "launch \(time) at \(Int(size.height)) pt") }
            }
        }
    }

    /// At the window's 480 pt minimum a run's log hid the page and original it was writing.
    func testAShortWindowShowsThePageBeforeARunsDetails() {
        func shows(_ choice: Bool? = nil, live: Bool = true, warning: Bool = false, height: CGFloat) -> Bool {
            MacPipelineWorkspace.showsDetails(choice, live: live, warning: warning, queued: false, height: height)
        }
        XCTAssertTrue(shows(height: 700))
        XCTAssertFalse(shows(height: 330))
        XCTAssertTrue(shows(warning: true, height: 330))
        XCTAssertFalse(shows(live: false, height: 700))
        // Once you open or close them, that stands at any height.
        XCTAssertTrue(shows(true, height: 330))
        XCTAssertFalse(shows(false, height: 700))
    }

    /// A test or check that resizes its window leaves the installed app's as it was.
    func testChecksKeepTheirOwnWindow() {
        XCTAssertEqual(MainWindowController.frameName, "padSync.check")
    }

    private func launch(_ use: (NSWindow) -> Void) throws {
        let web = WebController()
        let app = MacAppModel(store: MacStore(database: try .inMemory(), transport: StubTransport()), webController: web)
        let window = try XCTUnwrap(MainWindowController(webController: web, appModel: app, initialMode: .native, frameName: frameName).window)
        use(window)
        window.setFrameAutosaveName("") // one window at a time can hold the name
        window.close()
    }
}
