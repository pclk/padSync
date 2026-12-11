import XCTest
@testable import padSync

final class WebTests: XCTestCase {
    func testPageNoticesAreChecked() {
        let ok = PageNotice(["kind": "reply", "id": "reply-j1", "title": "Lecture 4", "body": "Because.", "path": "/cards"])
        XCTAssertEqual(ok?.path, "/cards")
        XCTAssertNil(PageNotice(["kind": "spam", "id": "x", "title": "t", "body": "b"]))
        XCTAssertNil(PageNotice(["kind": "reply", "id": "", "title": "t", "body": "b"]))
        XCTAssertNil(PageNotice(["kind": "reply", "id": "x", "title": "t", "body": "b", "path": "//evil"])?.path)
        XCTAssertEqual(PageNotice(["kind": "notice", "id": "x", "title": String(repeating: "t", count: 500), "body": "b"])?.title.count, 120)
    }

    func testDownloadsNeverOverwrite() {
        let folder = URL(fileURLWithPath: "/d")
        let taken: Set<String> = ["/d/Notes.pdf", "/d/Notes 2.pdf"]
        XCTAssertEqual(WebController.unusedURL(in: folder, name: "Notes.pdf", exists: { taken.contains($0) }).path, "/d/Notes 3.pdf")
        XCTAssertEqual(WebController.unusedURL(in: folder, name: "a/b:c", exists: { _ in false }).path, "/d/a-b-c")
        XCTAssertEqual(WebController.unusedURL(in: folder, name: "", exists: { _ in false }).path, "/d/download")
    }

    @MainActor
    func testStateUpdatesDoNotEagerlyInstantiateWebView() {
        let controller = WebController()
        XCTAssertNil(controller.loadedWebView)
        controller.setCovered(true)
        controller.setFocused(false)
        controller.setCovered(false)
        controller.setFocused(true)
        controller.reload()
        XCTAssertNil(controller.loadedWebView)
    }
}
