import PadModel
import XCTest
@testable import padSync

final class SourceWeekTests: XCTestCase {
    @MainActor func testTopicRunsCheckForAnUpdatedCourseServiceBeforeSubmitting() {
        XCTAssertTrue(WebController.startsRun(["action": "weekTopics"]))
        XCTAssertTrue(WebController.startsRun(["action": "approve", "rewrite": true]))
        XCTAssertFalse(WebController.startsRun(["action": "approve", "rewrite": false]))
    }

    func testWeekPagesUseNumericWeeksAndKeepTheStoredDocumentID() throws {
        let lesson = try XCTUnwrap(MacWeekPage(doc: "linalg/w01/reference"))
        XCTAssertEqual(lesson.week, 1)
        XCTAssertEqual(lesson.kind, .reference)
        XCTAssertEqual(lesson.name, "Week 1 Lesson")
        XCTAssertEqual(lesson, MacWeekPage(doc: "linalg/w1/reference"))
        XCTAssertNotEqual(lesson, MacWeekPage(doc: "linalg/w10/reference"))
        XCTAssertEqual(MacWeekPage(doc: "linalg/w01/overview")?.name, "Week 1 Overview")
        XCTAssertEqual(MacWeekPage(doc: "linalg/w00/reference")?.name, "Unscheduled Lesson")
        XCTAssertNil(MacWeekPage(doc: "linalg/w01/custom-worksheet"))
        XCTAssertNil(MacWeekPage(doc: "linalg/overview"))
        XCTAssertNil(MacWeekPage(doc: "linalg/w01/reference/more"))
    }

    func testOldReferenceTitlesOnlyChangeOnGeneratedLessons() {
        func title(_ title: String, _ doc: String) -> String {
            MacWeekPage.title(.object(["title": .string(title), "doc": .string(doc)]))
        }
        let old = "LinAlg · Week 1 Reference · Vectors"
        XCTAssertEqual(title(old, "linalg/w01/reference"), "LinAlg · Week 1 Lesson · Vectors")
        XCTAssertEqual(title(old, "linalg/w01/overview"), old)
        XCTAssertEqual(title("My Reference", "linalg/w01/reference"), "My Reference")
    }

    /// The sidebar's count and the course banner: files that need you, and why.
    func testPendingFilesCountNewChangedAndFailed() {
        func files(_ states: [String]) -> [MacSourcesModel.SourceItem] {
            states.enumerated().map { i, state in
                let row = Entity(id: "\(i)", kind: .source, notebookId: "course", parentId: "", data: .object([:]), hlc: "", deleted: false, dirty: false)
                return .init(id: row.id, courseId: "course", name: row.id, path: row.id, state: state, sourceClass: "readable", sizeBytes: 1, raw: row)
            }
        }
        let pending = MacSourcesModel.pendingFiles(files(["failed", "new", "processed", "new", "deleted"]))
        XCTAssertEqual(pending.count, 3)
        XCTAssertEqual(pending.reasons, ["2 new", "1 failed"])
        XCTAssertEqual(MacSourcesModel.pendingFiles(files(["processed", "deleted"])).count, 0)
    }

    /// A textbook the Mac recognised, and a file marked supplementary, never wait to be processed.
    func testSupplementaryFilesAreNeverPending() {
        func file(_ data: [String: JSONValue], state: String = "new") -> MacSourcesModel.SourceItem {
            let row = Entity(id: "f", kind: .source, notebookId: "course", parentId: "", data: .object(data), hlc: "", deleted: false, dirty: false)
            return .init(id: row.id, courseId: "course", name: "f.pdf", path: "f.pdf", state: state, sourceClass: "readable", sizeBytes: 1, raw: row)
        }
        let book = file(["fingerprint": .string("a"), "textbook": .string("a")])
        let marked = file(["fingerprint": .string("b"), "supplementary": .bool(true)])
        XCTAssertEqual([book, marked].map(\.statusLabel), ["Textbook", "Supplementary"])
        XCTAssertEqual(MacSourcesModel.pendingFiles([book, marked]).count, 0)
        XCTAssertFalse(MacSourceSelection().includes(book) || MacSourceSelection().includes(marked))
        // Another edition of the book is a new file until the Mac has looked at it.
        XCTAssertTrue(file(["fingerprint": .string("a2"), "textbook": .string("a")]).needsProcessing)
        XCTAssertEqual(file(["supplementary": .bool(true)], state: "deleted").statusLabel, "Missing")
        // Your word counts over the Mac's.
        XCTAssertTrue(file(["fingerprint": .string("a"), "textbook": .string("a"), "isBook": .bool(false)]).needsProcessing)
        XCTAssertEqual(file(["isBook": .bool(true)]).statusLabel, "Textbook")
    }

    /// The review lists a textbook beside the waiting files. It isn't a reread, so it doesn't make the
    /// review look out of date ("Course files are still syncing").
    func testReviewWithTextbookIsUpToDate() throws {
        func file(_ id: String, _ data: [String: JSONValue], state: String) -> MacSourcesModel.SourceItem {
            let row = Entity(id: id, kind: .source, notebookId: "course", parentId: "", data: .object(data.merging(["fingerprint": .string("f-" + id)]) { a, _ in a }), hlc: "", deleted: false, dirty: false)
            return .init(id: id, courseId: "course", name: id, path: id, state: state, sourceClass: "readable", sizeBytes: 1, raw: row)
        }
        func row(_ id: String) throws -> SourceInspectionData.Row {
            try JSONDecoder().decode(SourceInspectionData.Row.self, from: Data("""
            {"id":"\(id)","path":"\(id)","fingerprint":"f-\(id)","reason":"","size":1,"week":0,"inferred":0,"choice":{},"warnings":[],"pdf":true,"duplicate":false}
            """.utf8))
        }
        let files = [file("slides", [:], state: "new"), file("book", ["textbook": .string("f-book")], state: "new"),
                     file("sheet", ["supplementary": .bool(true)], state: "new"), file("read", [:], state: "processed")]
        var selection = MacSourceSelection()
        let rows = try ["slides", "book", "sheet"].map(row)
        XCTAssertTrue(selection.matches(pending: ["slides"], rows: rows, files: files))
        XCTAssertFalse(selection.matches(pending: ["slides", "late"], rows: rows, files: files))
        XCTAssertFalse(selection.matches(pending: ["slides"], rows: try rows + [row("read")], files: files))
        selection.reprocess = ["read": "f-read"]
        XCTAssertTrue(selection.matches(pending: ["slides"], rows: try rows + [row("read")], files: files))
    }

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

    /// Select all in a week: the processed files are ticked with the pending ones, and what a run
    /// refuses (here a copy) isn't, so the batch it makes can start.
    func testSelectAllInAWeekTakesProcessedFilesAndLeavesRefusedOnes() {
        func item(_ id: String, _ state: String, _ data: [String: JSONValue] = [:]) -> MacSourcesModel.SourceItem {
            let row = Entity(id: id, kind: .source, notebookId: "course", parentId: "",
                             data: .object(data.merging(["fingerprint": .string("f-" + id)]) { a, _ in a }), hlc: "", deleted: false, dirty: false)
            return .init(id: id, courseId: "course", name: id, path: id, state: state, sourceClass: "readable", sizeBytes: 1, raw: row)
        }
        func row(_ id: String) -> SourceInspectionData.Row {
            .init(id: id, path: id, fingerprint: "f-" + id, reason: "", size: 1, week: 1, inferred: 1, assignment: nil,
                  choice: .init(week: nil, role: nil, pages: nil), warnings: [], pdf: true, duplicate: false)
        }
        let done = [item("slides", "processed"), item("notes", "processed")]
        var selection = MacSourceSelection()
        selection.set(done, selected: true, refused: [:])
        XCTAssertTrue(done.allSatisfy(selection.includes))
        XCTAssertEqual(selection.batch(done.map { row($0.id) }, browsing: 1).map(\.id), ["slides", "notes"])
        selection.set(done, selected: false, refused: [:])
        XCTAssertEqual(selection, MacSourceSelection())

        let week = done + [item("quiz", "new"), item("copy", "new"), item("sheet", "processed", ["supplementary": .bool(true)]), item("gone", "deleted")]
        selection.set(week, selected: true, refused: ["copy": "Duplicate of slides"])
        XCTAssertEqual(week.filter(selection.includes).map(\.id), ["slides", "notes", "quiz"])
        // The review leaves out a missing file and gives a supplementary one a reason: neither joins a batch.
        XCTAssertEqual(selection.batch(week.filter(\.selectable).map { row($0.id) }, browsing: 1).map(\.id), ["slides", "notes", "quiz"])
        selection.set(week, selected: false, refused: [:])
        XCTAssertTrue(week.filter(selection.includes).isEmpty)
    }

    func testBatchIncludesExplicitUnscheduledPickAndRespectsTheWeekBeingViewed() {
        func row(_ id: String, _ fingerprint: String, _ week: Int) -> SourceInspectionData.Row {
            .init(id: id, path: id, fingerprint: fingerprint, reason: week == 0 ? "Assign a week" : "",
                  size: 1, week: week, inferred: week, assignment: nil, choice: .init(week: nil, role: nil, pages: nil),
                  warnings: [], pdf: true, duplicate: false)
        }
        let rows = [row("book", "b", 0), row("slides", "s", 1), row("next", "n", 2)]
        var selection = MacSourceSelection()
        XCTAssertEqual(selection.batch(rows, browsing: nil).map(\.id), ["slides", "next"])
        selection.requested["book"] = "b"
        XCTAssertEqual(selection.batch(rows, browsing: nil).map(\.id), ["book", "slides", "next"])
        XCTAssertEqual(selection.batch(rows, browsing: 1).map(\.id), ["slides"])
        selection.requested["book"] = "old"
        XCTAssertEqual(selection.batch(rows, browsing: nil).map(\.id), ["slides", "next"])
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
