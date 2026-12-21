import XCTest
@testable import padSync

final class SourceWeekTests: XCTestCase {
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
