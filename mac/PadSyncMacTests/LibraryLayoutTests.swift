import Foundation
import XCTest
@testable import padSync

final class LibraryLayoutTests: XCTestCase {
    /// Courses, folders and notebooks keep the same columns, however many of each there are.
    func testTheGalleryIsOneGrid() {
        XCTAssertEqual(LibraryGridMetrics.sections(width: 1200, counts: [3, 1, 4], inset: 32).map(\.columns), [3, 3, 3])
        XCTAssertEqual(LibraryGridMetrics.sections(width: 800, counts: [3, 1, 4], inset: 32).map(\.columns), [2, 2, 2])
        XCTAssertEqual(LibraryGridMetrics.sections(width: 500, counts: [3, 1, 4], inset: 32).map(\.columns), [1, 1, 1])
    }

    func testACardShowsAWholeSlideUntilItWouldFillTheWindow() {
        XCTAssertEqual(LibraryGridMetrics.thumbnail(400), 300)
        XCTAssertEqual(LibraryGridMetrics.thumbnail(900), 330)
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
