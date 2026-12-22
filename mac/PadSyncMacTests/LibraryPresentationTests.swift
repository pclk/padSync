import Foundation
import PadModel
import XCTest
@testable import padSync

final class LibraryPresentationTests: XCTestCase {
    func testBlankCoverYieldsToContentUnlessUserSelectedArtwork() {
        var state = LibraryPersonalization()
        XCTAssertEqual(state.cover(for: "math", blank: true), LibraryPersonalization.index("math"))
        XCTAssertNil(state.cover(for: "math", blank: false))
        state.covers["math"] = 6
        XCTAssertEqual(state.cover(for: "math", blank: false), 6)
        XCTAssertEqual(state.cover(for: "math", blank: true), 6)
    }

    func testPreferencesRoundTripAndUnpin() throws {
        let suite = "padSync.test.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        var state = LibraryPersonalization()
        state.togglePin("one")
        state.togglePin("two")
        state.covers["two"] = 7
        state.layouts["course"] = "preview"
        state.save(defaults)
        var restored = LibraryPersonalization.read(defaults)
        XCTAssertEqual(restored, state)
        XCTAssertEqual(restored.pins, ["two", "one"])
        restored.togglePin("two")
        XCTAssertEqual(restored.pins, ["one"])
        XCTAssertEqual(restored.covers["two"], 7)
        XCTAssertEqual(restored.layout(in: "course", fallback: "list"), "preview")
        XCTAssertEqual(restored.layout(in: "other", fallback: "list"), "list")
    }

    func testExistingPinsAndCoversSurviveLayoutUpgrade() {
        let old = Data(#"{"pins":["a","b"],"covers":{"b":4}}"#.utf8)
        let saved = LibraryPersonalization.read(old)
        XCTAssertEqual(saved.pins, ["a", "b"])
        XCTAssertEqual(saved.covers, ["b":4])
        XCTAssertEqual(saved.layout(in: "a", fallback: "preview"), "preview")
    }

    func testInvalidAppearancePreferencesFallBackSafely() throws {
        let suite = "padSync.test.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        var state = LibraryPersonalization()
        state.covers = ["valid": 0, "old": -1, "unknown": 8]
        state.layouts["course"] = "unknown"
        state.save(defaults)
        let loaded = LibraryPersonalization.read(defaults)
        XCTAssertEqual(loaded.covers, ["valid": 0])
        XCTAssertEqual(loaded.layout(in: "course", fallback: "list"), "grid")
        defaults.set(Data([0xFF]), forKey: LibraryPersonalization.key)
        XCTAssertEqual(LibraryPersonalization.read(defaults), LibraryPersonalization())
    }

    func testScopedSearchPreservesOrderWithinEachGroup() {
        let folders = [
            "course": LibraryFolder(id: "course", name: "Math", folderId: nil),
            "week": LibraryFolder(id: "week", name: "Week 1", folderId: "course"),
            "other": LibraryFolder(id: "other", name: "Java", folderId: nil)
        ]
        func book(_ id: String, _ folder: String?) -> LibraryNotebook {
            LibraryNotebook(id: id, title: "Revision", createdAt: 1, folderId: folder, reading: nil)
        }
        let matches = [book("a", nil), book("b", "week"), book("c", "other"), book("d", "course"), book("e", "missing")]
        let scoped = LibraryPersonalization.splitSearch(matches, in: "course", folders: folders)
        XCTAssertEqual(scoped.local.map(\.id), ["b", "d"])
        XCTAssertEqual(scoped.elsewhere.map(\.id), ["a", "c", "e"])
        let root = LibraryPersonalization.splitSearch(matches, in: "", folders: folders)
        XCTAssertEqual(root.local.map(\.id), matches.map(\.id))
        XCTAssertTrue(root.elsewhere.isEmpty)
    }

    func testPreviewIgnoresStaleSelectionAndMissingAnchor() {
        func focus(_ selection: Set<String>, _ anchor: String?) -> String? {
            LibraryPersonalization.previewID(order: ["a", "b", "c"], selection: selection, anchor: anchor)
        }
        XCTAssertEqual(focus([], nil), "a")
        XCTAssertEqual(focus(["b", "c"], "c"), "c")
        XCTAssertEqual(focus(["b"], "a"), "b")
        XCTAssertEqual(focus(["gone", "b"], "gone"), "b")
        XCTAssertEqual(focus(["gone"], "gone"), "a")
        XCTAssertNil(LibraryPersonalization.previewID(order: [], selection: ["a"], anchor: "a"))
    }

    func testDaysLeftAtRetentionBoundaries() {
        let day: Int64 = 86_400_000
        XCTAssertEqual(LibraryGridMetrics.daysRemaining(deletedAt: 10, now: 0), 30)
        XCTAssertEqual(LibraryGridMetrics.daysRemaining(deletedAt: 0, now: day - 1), 30)
        XCTAssertEqual(LibraryGridMetrics.daysRemaining(deletedAt: 0, now: 30 * day - 1), 1)
        XCTAssertEqual(LibraryGridMetrics.daysRemaining(deletedAt: 0, now: 30 * day), 0)
        XCTAssertEqual(LibraryGridMetrics.daysRemaining(deletedAt: 0, now: 35 * day), 0)
    }

    func testGalleryScalesWithAvailableSpace() {
        XCTAssertEqual(LibraryGridMetrics.columns(width: 250, count: 20), 1)
        XCTAssertEqual(LibraryGridMetrics.columns(width: 700, count: 20), 2)
        XCTAssertEqual(LibraryGridMetrics.columns(width: 1152, count: 20), 3)
        XCTAssertEqual(LibraryGridMetrics.columns(width: 1152, count: 2), 2)
        XCTAssertEqual(LibraryGridMetrics.columns(width: 1152, count: 10, inFolder: true), 2)
    }
}
