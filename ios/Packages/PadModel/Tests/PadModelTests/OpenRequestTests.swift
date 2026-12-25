import XCTest
@testable import PadModel

final class OpenRequestTests: XCTestCase {
    private let now: Int64 = 1_800_000_000_000

    private func row(_ device: String, _ notebook: String, at: Int64, section: String? = nil) -> Entity {
        OpenRequest.row(device: device, notebook: notebook, section: section, offset: 41.6, now: at)
    }

    func testTheNewestRequestFromAnotherDeviceOpensOnce() throws {
        let rows = [row("mac", "older", at: now - 5000), row("mac2", "newer", at: now - 1000, section: "p3"), row("ipad", "mine", at: now)]
        let found = try XCTUnwrap(OpenRequest.pending(rows, me: "ipad", handled: 0, now: now))
        XCTAssertEqual(found, OpenRequest(notebookId: "newer", sectionId: "p3", offsetY: 42, at: now - 1000))
        XCTAssertNil(OpenRequest.pending(rows, me: "ipad", handled: found.at, now: now))
    }

    func testAnOldOrRemovedRequestIsLeftAlone() {
        var gone = row("mac", "a", at: now)
        gone.deleted = true
        XCTAssertNil(OpenRequest.pending([gone, row("mac2", "b", at: now - OpenRequest.lifetime)], me: "ipad", handled: 0, now: now))
        XCTAssertNil(OpenRequest.pending([row("mac", "b", at: now + 3_600_000)], me: "ipad", handled: 0, now: now))
    }

    /// Following, resuming and capture look for the iPad's, the Mac's or a session's rows.
    func testOtherReadersOfPresenceSkipIt() {
        let request = row("mac", "a", at: now, section: "p")
        let presence = StudySession.PresenceRow(id: request.id, notebookId: request.notebookId, deleted: false, data: request.data)
        XCTAssertNil(StudySession.remoteSession([presence], me: "ipad", now: now))
    }
}
