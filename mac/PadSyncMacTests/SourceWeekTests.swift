import PadModel
import XCTest
@testable import padSync

final class SourceWeekTests: XCTestCase {
    func testReprocessingSelectionIsExplicitAndVersionBound() {
        func item(_ id: String, _ state: String, _ fingerprint: String, sourceClass: String = "readable") -> MacSourcesModel.SourceItem {
            let row = Entity(id: id, kind: .source, notebookId: "course", parentId: "",
                             data: .object(["fingerprint": .string(fingerprint), "processed": .object(["units": .int(0)])]),
                             hlc: "", deleted: false, dirty: false)
            return .init(id: id, courseId: "course", name: id, path: id, state: state, sourceClass: sourceClass, sizeBytes: 1, raw: row)
        }
        let done = item("lecture", "processed", "one")
        let pending = item("notes", "new", "two")
        var selection = MacSourceSelection()
        XCTAssertTrue(done.noMatches)
        XCTAssertFalse(item("events", "processed", "schedule", sourceClass: "admin").noMatches)
        XCTAssertFalse(selection.includes(done))
        XCTAssertTrue(selection.includes(pending))
        selection.set(done, selected: true)
        selection.set(pending, selected: false)
        XCTAssertTrue(selection.includes(done))
        XCTAssertFalse(selection.includes(pending))
        let replacement = item("lecture", "processed", "replacement")
        XCTAssertFalse(selection.includes(replacement))
        selection.reconcile([replacement])
        XCTAssertEqual(selection, MacSourceSelection())
        selection.set(item("removed", "deleted", "three"), selected: true)
        XCTAssertTrue(selection.reprocess.isEmpty)
    }

    func testWeekLabels() {
        XCTAssertEqual(MacTeachingWeek.fileWeek("Week 09/Week 9 notes.pdf", lectures: false), 9)
        XCTAssertEqual(MacTeachingWeek.fileWeek("wk_04.pdf", lectures: false), 4)
        XCTAssertNil(MacTeachingWeek.fileWeek("Week 2-4.pdf", lectures: true))
        XCTAssertNil(MacTeachingWeek.fileWeek("Week 2/W3.pdf", lectures: true))
        XCTAssertNil(MacTeachingWeek.fileWeek("Tutorial 09.pdf", lectures: true))
        XCTAssertNil(MacTeachingWeek.fileWeek("Lecture 04.mp4", lectures: false))
        XCTAssertEqual(MacTeachingWeek.fileWeek("Lecture 04.mp4", lectures: true), 4)
        XCTAssertNil(MacTeachingWeek.fileWeek("W2026.pdf", lectures: true))
        XCTAssertNil(MacTeachingWeek.fileWeek("L1 notes.pdf", lectures: true))
    }

    func testCalendar() {
        XCTAssertEqual(MacTeachingWeek(id: 9, label: "", from: "2026-10-12").dates, "12 Oct – 18 Oct")
        XCTAssertEqual(MacTeachingWeek(id: 1, label: "", from: "").dates, "")
    }

    func testModelPhases() {
        XCTAssertEqual(MacRunStage(phase: "maths"), .read)
        XCTAssertEqual(MacRunStage(phase: "summary"), .write)
        XCTAssertEqual(MacRunStage(phase: "judge"), .verify)
        XCTAssertNil(MacRunStage(phase: ""))
    }
}
