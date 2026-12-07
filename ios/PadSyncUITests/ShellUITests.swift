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
