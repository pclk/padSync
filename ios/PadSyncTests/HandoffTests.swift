import XCTest
@testable import padSync

/// What the Mac app reads (mac/PadSyncMac/App/Links.swift, `Links.path(activityType:…)`): the same
/// type, `notebookId` and `sectionId`, and the page's address on the site for Safari.
@MainActor
final class HandoffTests: XCTestCase {
    func testTheActivityNamesTheNotebookAndPage() {
        let activity = Handoff.activity(notebookId: "nb1", sectionId: "s2", title: "Lecture 4")
        XCTAssertEqual(activity.activityType, "com.weiheng.padsync.notebook")
        XCTAssertTrue(activity.isEligibleForHandoff)
        XCTAssertEqual(activity.userInfo as? [String: String], ["notebookId": "nb1", "sectionId": "s2"])
        XCTAssertEqual(activity.webpageURL?.path, "/notebook")
        XCTAssertEqual(activity.webpageURL?.query, "id=nb1")
        XCTAssertEqual(activity.webpageURL?.fragment, "section-s2")
        XCTAssertEqual(activity.title, "Lecture 4")
    }

    func testFollowsThePageAsItChanges() {
        let activity = Handoff.activity(notebookId: "nb1", sectionId: nil, title: "")
        XCTAssertEqual(activity.userInfo as? [String: String], ["notebookId": "nb1"])
        XCTAssertNil(activity.webpageURL?.fragment)
        Handoff.update(activity, notebookId: "nb1", sectionId: "s9")
        XCTAssertEqual(activity.userInfo?["sectionId"] as? String, "s9")
        XCTAssertEqual(activity.webpageURL?.fragment, "section-s9")
    }

    func testTheInfoPlistDeclaresIt() {
        let types = Bundle.main.object(forInfoDictionaryKey: "NSUserActivityTypes") as? [String]
        XCTAssertEqual(types, [Handoff.notebookType])
    }
}
