import XCTest

/// The native shell end to end (plan 5.0, 5.2, 6.1): launch without the web view, make a folder and
/// a notebook, open it in the editor, come back, rename and delete with undo, Recently deleted.
final class ShellUITests: XCTestCase {
    private func launch() -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-uiTesting", "-noResume"]
        app.launch()
        return app
    }

    private func toolCircle(_ app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH 'Tools'")).firstMatch
    }

    private func openMore(_ app: XCUIApplication) {
        let circle = toolCircle(app)
        XCTAssertTrue(circle.waitForExistence(timeout: 10), "the tool circle")
        circle.tap()
        app.buttons["More"].firstMatch.tap()
    }

    /// The Library button is in More on iPad and the reader bar on iPhone.
    private func closeEditor(_ app: XCUIApplication) {
        if isPad { openMore(app) }
        let back = app.buttons.matching(NSPredicate(format: "label == 'Library' OR label == 'Back to the library'")).allElementsBoundByIndex.first { $0.isHittable }
        XCTAssertNotNil(back, "the editor's Library button")
        back?.tap()
    }

    /// A notebook's card in the grid (not its Continue entry).
    private func card(_ app: XCUIApplication, _ title: String) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: "notebook:\(title)").firstMatch
    }

    private var isPad: Bool { UIDevice.current.userInterfaceIdiom == .pad }

    @MainActor
    func testLibraryNotebookRoundTrip() throws {
        try XCTSkipUnless(isPad, "Making and organising notebooks is the iPad's")
        let app = launch()
        if !isPad { openPhoneLibrary(app) }
        XCTAssertTrue(app.navigationBars["Library"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["Nothing here yet"].waitForExistence(timeout: 5))

        // New folder.
        app.buttons["New"].tap()
        app.buttons["New folder"].tap()
        let name = app.alerts.textFields.firstMatch
        XCTAssertTrue(name.waitForExistence(timeout: 5))
        name.typeText("Week 5")
        app.alerts.buttons["Save"].tap()
        XCTAssertTrue(app.otherElements["folder:Week 5"].firstMatch.waitForExistence(timeout: 5) || app.staticTexts["Week 5"].firstMatch.waitForExistence(timeout: 5))

        // New notebook, which opens in the editor.
        app.buttons["New"].tap()
        app.buttons["New notebook"].tap()
        let title = app.textFields["Title"]
        XCTAssertTrue(title.waitForExistence(timeout: 5))
        title.tap()
        title.typeText("Equivalence relations")
        app.buttons["Lecture notes"].tap()
        app.buttons["Create"].tap()
        // The editor covers the library; back to it.
        closeEditor(app)
        XCTAssertTrue(card(app, "Equivalence relations").waitForExistence(timeout: 10))

        // Delete, then undo.
        card(app, "Equivalence relations").press(forDuration: 1.2)
        let delete = app.buttons["Delete"].firstMatch
        XCTAssertTrue(delete.waitForExistence(timeout: 5))
        delete.tap()
        XCTAssertTrue(app.buttons["Undo"].waitForExistence(timeout: 5))
        app.buttons["Undo"].tap()
        XCTAssertTrue(card(app, "Equivalence relations").waitForExistence(timeout: 5))
    }

    @MainActor
    func testCourseOpensOriginalPDF() throws {
        try XCTSkipUnless(isPad, "Course study on iPad")
        let app = XCUIApplication()
        app.launchArguments = ["-uiTesting", "-noResume", "-seedLibrary", "-seedCoursePDF"]
        app.launch()
        let folder = app.descendants(matching: .any).matching(identifier: "folder:CS1231S").firstMatch
        XCTAssertTrue(folder.waitForExistence(timeout: 10))
        folder.tap()
        let sources = app.buttons["course-sources"]
        XCTAssertTrue(sources.waitForExistence(timeout: 10))
        func shot(_ name: String) {
            Thread.sleep(forTimeInterval: 0.6)
            let picture = XCTAttachment(screenshot: app.screenshot())
            picture.name = name
            picture.lifetime = .keepAlways
            add(picture)
        }
        shot("course")
        sources.tap()
        let slide = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Slides.pdf' AND label CONTAINS 'Downloaded'")).firstMatch
        XCTAssertTrue(slide.waitForExistence(timeout: 10))
        slide.tap()
        XCTAssertTrue(app.navigationBars["Slides.pdf"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.descendants(matching: .any)["source-preview"].waitForExistence(timeout: 10))
        app.navigationBars["Slides.pdf"].buttons.firstMatch.tap()

        // Choose files: this one is here already, so it can be removed or written on.
        let select = app.buttons["sources-select"]
        XCTAssertTrue(select.waitForExistence(timeout: 10))
        shot("sources")
        select.tap()
        let tick = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Slides.pdf'")).firstMatch
        XCTAssertTrue(tick.waitForExistence(timeout: 5))
        tick.tap()
        shot("choose-files")
        XCTAssertTrue(tick.isSelected)
        XCTAssertFalse(app.buttons["sources-download"].isEnabled)
        app.buttons["New notebook…"].firstMatch.tap()
        // How its slides go on the page is asked first.
        let half = app.buttons["slides-half"]
        XCTAssertTrue(half.waitForExistence(timeout: 5))
        half.tap()
        shot("slides")
        app.buttons["slides-create"].tap()
        // Sources closes and the notebook opens to write on.
        XCTAssertTrue(toolCircle(app).waitForExistence(timeout: 15))
        shot("notebook")
    }

    @MainActor
    func testNotebookKeepsConnectionControlsOffCanvas() throws {
        try XCTSkipUnless(isPad, "The iPad publishes live ink and scrolling")
        let app = XCUIApplication()
        app.launchArguments = ["-uiTesting", "-noResume", "-seedLibrary"]
        app.launch()
        let sketch = card(app, "Sketches")
        XCTAssertTrue(sketch.waitForExistence(timeout: 10))
        sketch.tap()
        XCTAssertTrue(toolCircle(app).waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["notebook.contents"].exists)
        XCTAssertFalse(app.buttons["Show notebook controls"].exists)
        let route = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Notebook connection,'")).firstMatch
        XCTAssertFalse(route.exists)
        closeEditor(app)
    }

    @MainActor
    func testListOpensNotebookAndContentsFiltersPages() throws {
        try XCTSkipUnless(isPad, "The notebook layout switch and pen panel are on iPad")
        let app = XCUIApplication()
        app.launchArguments = ["-uiTesting", "-noResume", "-seedLibrary"]
        app.launch()
        let list = app.buttons["List"].firstMatch
        XCTAssertTrue(list.waitForExistence(timeout: 10))
        list.tap()
        XCTAssertTrue(list.isSelected)
        let sketches = card(app, "Sketches")
        XCTAssertTrue(sketches.waitForExistence(timeout: 5))
        sketches.tap()
        openMore(app)
        app.buttons["Contents"].firstMatch.tap()
        let search = app.textFields["Page number or heading"]
        XCTAssertTrue(search.waitForExistence(timeout: 5))
        search.tap()
        search.typeText("zzz")
        XCTAssertTrue(app.staticTexts["No matching headings"].waitForExistence(timeout: 5))
        app.buttons["Clear search"].tap()
        XCTAssertTrue(app.buttons["Page 1"].firstMatch.waitForExistence(timeout: 5))
        search.tap()
        search.typeText("1")
        app.buttons["Go to page 1"].tap()
        XCTAssertTrue(search.waitForNonExistence(timeout: 5))
        openMore(app)
        app.buttons["Contents"].firstMatch.tap()
        XCTAssertTrue(app.buttons["Return to last position"].firstMatch.waitForExistence(timeout: 5))
        app.buttons["Return to last position"].firstMatch.tap()
        XCTAssertTrue(search.waitForNonExistence(timeout: 5))
        closeEditor(app)
        XCTAssertTrue(list.waitForExistence(timeout: 5))
        XCTAssertTrue(list.isSelected)
        app.buttons["Grid"].firstMatch.tap()
        XCTAssertTrue(sketches.exists)
    }

    @MainActor
    func testSearchFindsByTitle() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-uiTesting", "-noResume", "-seedLibrary"]
        app.launch()
        if !isPad { openPhoneLibrary(app) }
        let search = app.searchFields.firstMatch
        XCTAssertTrue(search.waitForExistence(timeout: 5))
        search.tap()
        search.typeText("zzz")
        XCTAssertTrue(app.staticTexts["No matches"].waitForExistence(timeout: 5))
        search.buttons.firstMatch.tap()
        search.tap()
        search.typeText("tutor")
        XCTAssertTrue(card(app, "Tutorial 5").waitForExistence(timeout: 5))
    }
}

extension ShellUITests {
    /// The iPhone: browse a folder, read a notebook, come back (plan §5: browse and read only).
    @MainActor
    func testPhoneBrowsesAndReads() throws {
        try XCTSkipIf(isPad, "The iPhone's library")
        let app = XCUIApplication()
        app.launchArguments = ["-uiTesting", "-noResume", "-seedLibrary"]
        app.launch()
        openPhoneLibrary(app)
        XCTAssertFalse(app.buttons["New"].exists, "no making notebooks on the phone")
        let folder = app.descendants(matching: .any).matching(identifier: "folder:CS1231S").firstMatch
        XCTAssertTrue(folder.waitForExistence(timeout: 10))
        folder.tap()
        let notebook = card(app, "Lecture 9 notes")
        XCTAssertTrue(notebook.waitForExistence(timeout: 5))
        notebook.tap()
        closeEditor(app)
        XCTAssertTrue(card(app, "Lecture 9 notes").waitForExistence(timeout: 5))
    }
}

/// Cards on the iPhone (plan Phase 9): review by tap and swipe, the session's progress, Undo, and
/// approval by swipe.
final class PhoneCardsUITests: XCTestCase {
    private var isPad: Bool { UIDevice.current.userInterfaceIdiom == .pad }

    /// Whether the card comes to say `value` (its question, or its answer shown) within a few seconds.
    @MainActor
    private func shows(_ card: XCUIElement, _ value: String) -> Bool {
        let done = expectation(for: NSPredicate(format: "value == %@", value), evaluatedWith: card)
        return XCTWaiter.wait(for: [done], timeout: 3) == .completed
    }

    @MainActor
    func testReviewAndApproveBySwipe() throws {
        try XCTSkipIf(isPad, "Review by swipe is the iPhone's")
        let app = XCUIApplication()
        app.launchArguments = ["-uiTesting", "-noResume", "-seedCards"]
        app.launch()
        let card = app.descendants(matching: .any).matching(identifier: "phone-card").firstMatch
        XCTAssertTrue(card.waitForExistence(timeout: 10), "the first card")
        XCTAssertEqual(card.value as? String, "Question")
        XCTAssertTrue(app.staticTexts["3 left"].exists)
        card.tap()
        XCTAssertTrue(shows(card, "Answer shown"), "the answer")
        card.swipeRight(velocity: .fast)
        XCTAssertTrue(app.staticTexts["2 left"].waitForExistence(timeout: 5), "answered Good")
        app.buttons["Undo"].tap()
        XCTAssertTrue(app.staticTexts["3 left"].waitForExistence(timeout: 5), "taken back")
        for _ in 0..<3 {
            card.tap()
            card.swipeLeft(velocity: .fast)
            _ = shows(card, "Question")
        }
        // Again puts each card in its first learning step: nothing more due now.
        XCTAssertTrue(app.staticTexts["All caught up"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Approve 2 waiting"].exists)
        app.buttons["Approve 2 waiting"].tap()
        XCTAssertTrue(app.staticTexts["2 waiting"].waitForExistence(timeout: 5))
        card.swipeRight(velocity: .fast)
        XCTAssertTrue(app.staticTexts["1 waiting"].waitForExistence(timeout: 5))
        card.swipeLeft(velocity: .fast)
        XCTAssertTrue(app.staticTexts["Nothing waiting"].waitForExistence(timeout: 5))
    }
}

/// Cards on the iPad (H-082): the remote's big screen first, and a read-only list to look cards up.
final class PadCardsUITests: XCTestCase {
    @MainActor
    func testDisplayAndBrowse() throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .pad, "The big screen is the iPad's")
        let app = XCUIApplication()
        app.launchArguments = ["-uiTesting", "-noResume", "-seedCards"]
        app.launch()
        // The sidebar, shown if the iPad is upright.
        let cards = app.staticTexts["Cards"].firstMatch
        if !cards.waitForExistence(timeout: 5) {
            app.buttons.matching(NSPredicate(format: "label CONTAINS 'Sidebar' OR identifier == 'ToggleSidebar'")).firstMatch.tap()
        }
        XCTAssertTrue(cards.waitForExistence(timeout: 5))
        cards.tap()
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'iPhone'")).firstMatch.waitForExistence(timeout: 5), "the remote's display")
        app.buttons["Browse"].tap()
        XCTAssertTrue(app.buttons["All 5"].waitForExistence(timeout: 5), "every card in the deck")
        XCTAssertTrue(app.buttons["New 5"].exists)
        app.staticTexts["Euler’s identity?"].firstMatch.tap()
        XCTAssertTrue(app.descendants(matching: .any).matching(identifier: "card.preview").firstMatch.waitForExistence(timeout: 5))
        XCTAssertFalse(app.descendants(matching: .any).matching(identifier: "card.Front").firstMatch.exists, "no editor on the iPad")
    }
}

/// Capture on the iPhone (plan 10.2, H-093): no page open elsewhere, so the photo (the simulator's
/// stand-in) goes to Quick captures at once, then Move sends it to a page picked after.
final class PhoneCaptureUITests: XCTestCase {
    @MainActor
    func testQuickCaptureThenMove() throws {
        try XCTSkipIf(UIDevice.current.userInterfaceIdiom == .pad, "Capture is the iPhone's")
        let app = XCUIApplication()
        app.launchArguments = ["-uiTesting", "-noResume", "-seedCards", "-captureTestPhoto"]
        app.launch()
        app.tabBars.buttons["Capture"].tap()
        let shutter = app.buttons["capture.shutter"]
        XCTAssertTrue(shutter.waitForExistence(timeout: 10))
        shutter.tap()
        let status = app.staticTexts["capture.status"]
        XCTAssertTrue(status.waitForExistence(timeout: 5))
        XCTAssertTrue(status.label.hasPrefix("Photo saved for Quick captures"), status.label)
        app.buttons["capture.move"].tap()
        XCTAssertTrue(app.buttons["Deck"].waitForExistence(timeout: 5))
        app.buttons["Deck"].tap()
        XCTAssertTrue(app.buttons["Page 1"].waitForExistence(timeout: 5))
        app.buttons["Page 1"].tap()
        let moved = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Moved to Deck · Page 1'")).firstMatch
        XCTAssertTrue(moved.waitForExistence(timeout: 5), status.label)
    }
}

/// Opening a notebook shows the page at once (owner's answer P-10): no slide-up to wait through.
/// Measures tap → the tool circle hittable and still, three times, and prints the times.
final class NotebookOpenTimingUITests: XCTestCase {
    @MainActor
    func testOpenIsInstant() throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .pad, "The iPad's editor")
        let app = XCUIApplication()
        app.launchArguments = ["-uiTesting", "-noResume", "-seedLibrary"]
        app.launch()
        let tile = app.descendants(matching: .any).matching(identifier: "notebook:Reading list").firstMatch
        let circle = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH 'Tools'")).firstMatch
        var times: [Double] = []
        for _ in 0..<3 {
            XCTAssertTrue(tile.waitForExistence(timeout: 15))
            let start = Date()
            tile.tap()
            var last = CGRect.null
            while Date().timeIntervalSince(start) < 5 {
                if circle.exists, circle.isHittable {
                    let f = circle.frame
                    if f == last { break }
                    last = f
                }
            }
            times.append(Date().timeIntervalSince(start))
            circle.tap()
            app.buttons["More"].firstMatch.tap()
            let back = app.buttons.matching(NSPredicate(format: "label == 'Library' OR label == 'Back to Library'")).allElementsBoundByIndex.first { $0.isHittable }
            XCTAssertNotNil(back)
            back?.tap()
        }
        let ms = times.map { Int($0 * 1000) }
        print("notebook-open-ms: \(ms)")
        XCTContext.runActivity(named: "notebook-open-ms \(ms)") { _ in }
    }
}

/// The phone's library is behind the Account button on Cards (P-43).
@MainActor
func openPhoneLibrary(_ app: XCUIApplication) {
    let account = app.buttons["Account"].firstMatch
    XCTAssertTrue(account.waitForExistence(timeout: 10), "the Account button")
    account.tap()
    let library = app.buttons["Library"].firstMatch
    XCTAssertTrue(library.waitForExistence(timeout: 5))
    library.tap()
}
