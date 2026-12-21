import Foundation
import XCTest
@testable import padSync

final class LibraryLayoutTests: XCTestCase {
    func testGalleryFitsFoldersAndSmallCollections() {
        XCTAssertEqual(LibraryGridMetrics.columns(width: 500, count: 8), 1)
        XCTAssertEqual(LibraryGridMetrics.columns(width: 1200, count: 4), 2)
        XCTAssertEqual(LibraryGridMetrics.columns(width: 1200, count: 6), 3)
        XCTAssertLessThanOrEqual(LibraryGridMetrics.thumbnail(600), 240)
    }

    func testRetention() {
        let day: Int64 = 86_400_000
        XCTAssertEqual(LibraryGridMetrics.daysRemaining(deletedAt: 0, now: 23 * day), 7)
        XCTAssertEqual(LibraryGridMetrics.daysRemaining(deletedAt: 0, now: 30 * day - 1), 1)
        XCTAssertEqual(LibraryGridMetrics.daysRemaining(deletedAt: 0, now: 31 * day), 0)
    }

    func testPinsPreserveOrderAndCover() throws {
        var prefs = LibraryPersonalization.read(Data())
        prefs.togglePin("a")
        prefs.togglePin("b")
        prefs.covers["a"] = 2
        let encoded = try JSONEncoder().encode(prefs)
        XCTAssertEqual(LibraryPersonalization.read(encoded).pins, ["b", "a"])
        prefs.togglePin("a")
        XCTAssertEqual(prefs.pins, ["b"])
        XCTAssertEqual(prefs.covers["a"], 2)
    }
}
