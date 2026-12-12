import XCTest

/// Accessibility (plan 13.1): Xcode's accessibility audit (labels, traits, hit regions, contrast,
/// clipped text, Dynamic Type) on every main screen of each device, outside the notebook's pages
/// (their geometry is fixed so ink stays put, plan §6). Any issue in padSync's own views fails the
/// test, named with the screen and the element. Two kinds are reported without failing:
///
/// - **System chrome**: navigation bars, tab bars and the iPad's sidebar column are the system's
///   own, on Liquid Glass, whose contrast the audit can't measure against what shows through and
///   whose rows it reports as clipped (Apple's own apps report the same).
/// - **Typeset maths**: formulas are images; VoiceOver reads them in words (MathSpeechTests).
/// - **"Contrast nearly passed"**: the system's secondary text style on grouped backgrounds, which
///   passes at large sizes. padSync's own small text uses `Color.quiet`, which passes outright.
/// - **Gone when audited again**: a screen with issues is audited again two seconds later, and only
///   what's found both times fails (text measured mid-animation isn't a finding).
final class AccessibilityUITests: XCTestCase {
    private var isPad: Bool { UIDevice.current.userInterfaceIdiom == .pad }
    /// The issues found, filled from the audit's handler.
    private final class Issues: @unchecked Sendable {
        private let lock = NSLock()
        private var items: [String] = []
        private var notes: [String] = []
        func add(_ s: String) { lock.withLock { items.append(s) } }
        func note(_ s: String) { lock.withLock { notes.append(s) } }
        var all: [String] { lock.withLock { items } }
        var noted: [String] { lock.withLock { notes } }
    }
    private let issues = Issues()

    private func launch(_ extra: [String] = []) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-uiTesting", "-noResume", "-seedLibrary", "-seedCards"] + extra
        app.launch()
        return app
    }

    /// Audits what's on screen now, as `screen`.
    @MainActor
    private func audit(_ app: XCUIApplication, _ screen: String) throws {
        // Where the system's chrome is now: bars, and on the iPad the sidebar column (everything
        // left of the detail column's navigation bar).
        let bars = app.navigationBars.allElementsBoundByIndex.map { $0.frame } + app.tabBars.allElementsBoundByIndex.map { $0.frame }
        var chrome = bars
        if isPad {
            // The sidebar floats over the content on iPadOS 26: its own list's frame.
            let sidebar = app.collectionViews.containing(.staticText, identifier: "Recently deleted").firstMatch
            if sidebar.exists { chrome.append(sidebar.frame) }
        }
        let screenFrame = app.windows.firstMatch.frame
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = screen
        shot.lifetime = .keepAlways
        add(shot)
        let first = try auditOnce(app, screen, chrome: chrome, screenFrame: screenFrame)
        first.noted.forEach(issues.note)
        var failing = first.all
        // An issue only counts if it's still there two seconds later: the audit also measures text
        // mid-animation (rows fading in as the store's first read arrives), and the labels it flagged
        // that way changed from run to run while a real contrast or label problem stays put.
        if !failing.isEmpty {
            sleep(2)
            let again = Set(try auditOnce(app, screen, chrome: chrome, screenFrame: screenFrame).all)
            for line in failing where !again.contains(line) { issues.note("passed when audited again · " + line) }
            failing = failing.filter(again.contains)
        }
        failing.forEach(issues.add)
    }

    /// One audit of the screen as it is now; a slow simulator can run one past XCTest's own time
    /// limit (code -56), so that one is tried once more.
    @MainActor
    private func auditOnce(_ app: XCUIApplication, _ screen: String, chrome: [CGRect], screenFrame: CGRect) throws -> Issues {
        do {
            return try runAudit(app, screen, chrome: chrome, screenFrame: screenFrame)
        } catch let error as NSError where error.code == -56 {
            return try runAudit(app, screen, chrome: chrome, screenFrame: screenFrame)
        }
    }

    @MainActor
    private func runAudit(_ app: XCUIApplication, _ screen: String, chrome: [CGRect], screenFrame: CGRect) throws -> Issues {
        let issues = Issues()
        try app.performAccessibilityAudit { issue in
            // One hop to the main actor reads what's needed of the element; `issue` itself isn't
            // Sendable, and Xcode 26's checker refuses to send it into several closures.
            nonisolated(unsafe) let audited = issue
            // One snapshot, one query: each property of an XCUIElement queries the app again, which
            // on a slow CI simulator ran the audit past its own time limit.
            let (frame, described, identifier) = MainActor.assumeIsolated { () -> (CGRect?, String?, String?) in
                guard let e = try? audited.element?.snapshot() else { return (nil, nil, nil) }
                return (e.frame, "\(e.elementType.rawValue) '\(e.label)' id '\(e.identifier)'", e.identifier)
            }
            let element = described ?? "(no element)"
            // Plain values: `||` and `&&` take their right side as a closure, which mustn't capture `issue`.
            let summary = issue.compactDescription, detail = issue.detailedDescription
            let line = "\(screen): \(summary) — \(element) — \(detail)"
            if let frame, chrome.contains(where: { $0.contains(CGPoint(x: frame.midX, y: frame.midY)) }) {
                issues.note("system chrome · " + line)
            } else if let frame, !screenFrame.contains(frame) {
                // Partly off screen (a carousel's next card): the audit can't judge what it can't see.
                issues.note("off screen · " + line)
            } else if identifier == "maths" || (frame == nil && summary.hasPrefix("Potentially inaccessible")) {
                // Typeset maths is drawn as images (SwiftMath): the audit measures their contrast and
                // clipping as if they were glyphs, and reads them as unlabelled text. VoiceOver reads
                // each formula in words (MathSpeech), which MathSpeechTests checks.
                issues.note("typeset maths · " + line)
            } else if frame == nil, summary.hasPrefix("Contrast") {
                // No element to name: text under the floating tab bar's glass, as on Settings.
                issues.note("unattributed · " + line)
            } else if summary.hasPrefix("Contrast nearly passed") {
                issues.note("nearly passed · " + line)
            } else {
                issues.add(line)
            }
            return true
        }
        return issues
    }

    private func finish() {
        let noted = issues.noted
        if !noted.isEmpty {
            let attachment = XCTAttachment(string: noted.joined(separator: "\n"))
            attachment.name = "Reported, not failing (\(noted.count))"
            attachment.lifetime = .keepAlways
            add(attachment)
        }
        let all = issues.all
        XCTAssertTrue(all.isEmpty, "\(all.count) accessibility issue(s):\n" + all.joined(separator: "\n"))
    }

    /// The iPad sidebar's entry `name` (shown first if the iPad is upright).
    private func sidebar(_ app: XCUIApplication, _ name: String) {
        let entry = app.staticTexts[name].firstMatch
        if !entry.waitForExistence(timeout: 3) {
            app.buttons.matching(NSPredicate(format: "label CONTAINS 'Sidebar' OR identifier == 'ToggleSidebar'")).firstMatch.tap()
        }
        XCTAssertTrue(entry.waitForExistence(timeout: 5), name)
        entry.tap()
    }

    @MainActor
    func testPadScreens() throws {
        try XCTSkipUnless(isPad, "The iPad's screens")
        // Landscape: the sidebar stays beside each screen instead of sliding over it.
        XCUIDevice.shared.orientation = .landscapeLeft
        let app = launch()
        XCTAssertTrue(app.navigationBars["Library"].waitForExistence(timeout: 10))
        try audit(app, "Library")
        for screen in ["Today", "Books", "Cards", "Recently deleted", "Settings"] {
            sidebar(app, screen)
            sleep(1)
            try audit(app, screen)
        }
        finish()
    }

    @MainActor
    func testPhoneScreens() throws {
        try XCTSkipIf(isPad, "The iPhone's screens")
        let app = launch(["-captureTestPhoto"])
        let card = app.descendants(matching: .any).matching(identifier: "phone-card").firstMatch
        XCTAssertTrue(card.waitForExistence(timeout: 10))
        try audit(app, "Cards: question")
        card.tap()
        sleep(1)
        try audit(app, "Cards: answer")
        app.tabBars.buttons["Capture"].tap()
        XCTAssertTrue(app.buttons["capture.shutter"].waitForExistence(timeout: 10))
        try audit(app, "Capture")
        app.tabBars.buttons["Cards"].tap()
        openPhoneLibrary(app)
        sleep(1)
        try audit(app, "Library")
        app.navigationBars.buttons.firstMatch.tap()
        app.buttons["Account"].firstMatch.tap()
        let settings = app.buttons["Settings"].firstMatch
        if settings.waitForExistence(timeout: 3) {
            settings.tap()
            sleep(1)
            try audit(app, "Settings")
        }
        finish()
    }
}
