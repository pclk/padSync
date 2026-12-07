import XCTest
@testable import padSync

final class LinksTests: XCTestCase {
    func testNotebookLinksMatchTheIPadWidget() {
        XCTAssertEqual(Links.path(from: URL(string: "padsync://notebook/abc_12-x")!), "/notebook?id=abc_12-x")
        XCTAssertEqual(Links.path(from: URL(string: "padsync://notebook/nb1?section=s9")!), "/notebook?id=nb1#section-s9")
        XCTAssertEqual(Links.path(from: URL(string: "padsync://notebook?id=nb1")!), "/notebook?id=nb1")
    }

    func testScreens() {
        XCTAssertEqual(Links.path(from: URL(string: "padsync://library")!), "/")
        XCTAssertEqual(Links.path(from: URL(string: "padsync://cards")!), "/cards")
        XCTAssertEqual(Links.path(from: URL(string: "PADSYNC://Settings")!), "/settings")
        XCTAssertEqual(Links.path(from: URL(string: "padsync://open?path=/sources?course%3Dc1")!), "/sources?course=c1")
    }

    func testRefusesAnythingOffTheSite() {
        XCTAssertNil(Links.path(from: URL(string: "padsync://open?path=//evil.example/x")!))
        XCTAssertNil(Links.path(from: URL(string: "padsync://open?path=https://evil.example")!))
        XCTAssertNil(Links.path(from: URL(string: "padsync://notebook/..%2Fx")!))
        XCTAssertNil(Links.path(from: URL(string: "padsync://nope")!))
        XCTAssertNil(Links.path(from: URL(string: "https://p.siew.dev/notebook?id=1")!))
        XCTAssertNil(Links.safePath("/a\u{0}b"))
        XCTAssertNil(Links.safePath("/a\\b"))
    }

    func testHandoffFromTheIPad() {
        let isServer: (URL) -> Bool = { $0.host == "p.siew.dev" }
        XCTAssertEqual(Links.path(activityType: Links.notebookActivity, userInfo: ["notebookId": "nb1", "sectionId": "s2"], webpageURL: nil, isServer: isServer), "/notebook?id=nb1#section-s2")
        // An activity without ids still has its page on the site.
        XCTAssertEqual(Links.path(activityType: "other", userInfo: nil, webpageURL: URL(string: "https://p.siew.dev/notebook?id=nb1#section-s2"), isServer: isServer), "/notebook?id=nb1#section-s2")
        XCTAssertNil(Links.path(activityType: "other", userInfo: nil, webpageURL: URL(string: "https://evil.example/notebook?id=1"), isServer: isServer))
    }
}
