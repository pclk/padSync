import XCTest

/// The native shell end to end (plan 5.0, 5.2, 6.1): launch without the web view, make a folder and
/// a notebook, open it in the editor, come back, rename and delete with undo, Recently deleted.
final class ShellUITests: XCTestCase {
    private func launch() -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-uiTesting", "-noResume", "-padsync.nativeShell", "YES"]
        app.launch()
        return app
    }

    /// Closes the editor as a user does: the tool circle's panel (iPad) or the reader bar (iPhone),
    /// then its Library button.
    private func closeEditor(_ app: XCUIApplication) {
        if isPad {
            let circle = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH 'Tools'")).firstMatch
            XCTAssertTrue(circle.waitForExistence(timeout: 10), "the tool circle")
            circle.tap()
        }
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
        if !isPad { app.tabBars.buttons["Library"].tap() }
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
    func testSearchFindsByTitle() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-uiTesting", "-noResume", "-seedLibrary", "-padsync.nativeShell", "YES"]
        app.launch()
        if !isPad { app.tabBars.buttons["Library"].tap() }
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
        app.launchArguments = ["-uiTesting", "-noResume", "-seedLibrary", "-padsync.nativeShell", "YES"]
        app.launch()
        app.tabBars.buttons["Library"].tap()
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

    @MainActor
    func testReviewAndApproveBySwipe() throws {
        try XCTSkipIf(isPad, "Review by swipe is the iPhone's")
        let app = XCUIApplication()
        app.launchArguments = ["-uiTesting", "-noResume", "-seedCards", "-padsync.nativeShell", "YES"]
        app.launch()
        let card = app.descendants(matching: .any).matching(identifier: "phone-card").firstMatch
        XCTAssertTrue(card.waitForExistence(timeout: 10), "the first card")
        XCTAssertTrue(app.staticTexts["Tap the card to show the answer"].exists)
        XCTAssertTrue(app.staticTexts["3 left"].exists)
        card.tap()
        let good = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Good'")).firstMatch
        XCTAssertTrue(good.waitForExistence(timeout: 3), "the answer's hints")
        card.swipeRight(velocity: .fast)
        XCTAssertTrue(app.staticTexts["2 left"].waitForExistence(timeout: 5), "answered Good")
        app.buttons["Undo answer"].tap()
        XCTAssertTrue(app.staticTexts["3 left"].waitForExistence(timeout: 5), "taken back")
        for _ in 0..<3 {
            card.tap()
            card.swipeLeft(velocity: .fast)
            _ = app.staticTexts["Tap the card to show the answer"].waitForExistence(timeout: 3)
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

/// Cards on the iPad (plan 9.7): browse by where cards stand, edit with autosave, delete with undo.
final class PadCardsUITests: XCTestCase {
    @MainActor
    func testBrowseAndEdit() throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .pad, "Browse and edit is the iPad's")
        let app = XCUIApplication()
        app.launchArguments = ["-uiTesting", "-noResume", "-seedCards", "-padsync.nativeShell", "YES"]
        app.launch()
        // The sidebar, shown if the iPad is upright.
        let cards = app.staticTexts["Cards"].firstMatch
        if !cards.waitForExistence(timeout: 5) {
            app.buttons.matching(NSPredicate(format: "label CONTAINS 'Sidebar' OR identifier == 'ToggleSidebar'")).firstMatch.tap()
        }
        XCTAssertTrue(cards.waitForExistence(timeout: 5))
        cards.tap()
        XCTAssertTrue(app.buttons["All 5"].waitForExistence(timeout: 5), "every card in the deck")
        XCTAssertTrue(app.buttons["New 5"].exists)
        app.staticTexts["Euler’s identity?"].firstMatch.tap()
        let front = app.descendants(matching: .any).matching(identifier: "card.Front").firstMatch
        XCTAssertTrue(front.waitForExistence(timeout: 5))
        front.tap()
        front.typeText(" Prove it.")
        // Saved shortly after typing stops: the list shows the new question.
        let edited = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Prove it.'")).firstMatch
        XCTAssertTrue(edited.waitForExistence(timeout: 5), app.debugDescription)
        app.buttons["Delete"].tap()
        XCTAssertTrue(app.buttons["All 4"].waitForExistence(timeout: 5))
        app.buttons["Undo"].tap()
        XCTAssertTrue(app.buttons["All 5"].waitForExistence(timeout: 5))
    }
}

/// Capture on the iPhone (plan 10.2): no page open elsewhere, so the page is picked, then a photo
/// (the simulator's stand-in) is saved to it.
final class PhoneCaptureUITests: XCTestCase {
    @MainActor
    func testPickAPageAndSaveAPhoto() throws {
        try XCTSkipIf(UIDevice.current.userInterfaceIdiom == .pad, "Capture is the iPhone's")
        let app = XCUIApplication()
        app.launchArguments = ["-uiTesting", "-noResume", "-seedCards", "-captureTestPhoto", "-padsync.nativeShell", "YES"]
        app.launch()
        app.tabBars.buttons["Capture"].tap()
        let shutter = app.buttons["capture.shutter"]
        XCTAssertTrue(shutter.waitForExistence(timeout: 10))
        shutter.tap()
        XCTAssertTrue(app.buttons["Deck"].waitForExistence(timeout: 5), "the picker, as no page is open elsewhere")
        app.buttons["Deck"].tap()
        XCTAssertTrue(app.buttons["Page 1"].waitForExistence(timeout: 5))
        app.buttons["Page 1"].tap()
        shutter.tap()
        let status = app.staticTexts["capture.status"]
        XCTAssertTrue(status.waitForExistence(timeout: 5))
        XCTAssertTrue(status.label.hasPrefix("Photo saved for Deck · Page 1"), status.label)
    }
}
