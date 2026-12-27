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

    /// The first row's titles show in a short window, and a taller one keeps the whole slide.
    func testAShortWindowTrimsTheCardsPreviewToShowItsTitle() {
        // The last is the smallest window: 480 pt, less the 108 pt above the page.
        let short: [(top: CGFloat, window: CGFloat)] = [(208, 492), (64, 330), (208, 408), (208, 372)]
        for (top, window) in short {
            let preview = LibraryGridMetrics.thumbnail(368, top: top, window: window)
            XCTAssertLessThan(preview, 276)
            XCTAssertLessThanOrEqual(top + preview + LibraryGridMetrics.caption, window)
        }
        XCTAssertEqual(LibraryGridMetrics.thumbnail(368, top: 208, window: 700), 276)
        // A row under courses and folders is further than trimming reaches. It stays the size it has without them.
        XCTAssertEqual(LibraryGridMetrics.thumbnail(368, top: 600, window: 700), 276)
        XCTAssertEqual(LibraryGridMetrics.thumbnail(368, top: 208, window: 0), 104)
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
