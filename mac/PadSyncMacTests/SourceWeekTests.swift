import PadData
import PadModel
import SwiftUI
import XCTest
@testable import padSync

final class SourceWeekTests: XCTestCase {
    @MainActor func testTopicRunsCheckForAnUpdatedCourseServiceBeforeSubmitting() {
        XCTAssertTrue(WebController.startsRun(["action": "assign"]))
        XCTAssertTrue(WebController.startsRun(["action": "weekTopics"]))
        XCTAssertTrue(WebController.startsRun(["action": "activities"]))
        XCTAssertTrue(WebController.startsRun(["action": "approve", "rewrite": true]))
        XCTAssertFalse(WebController.startsRun(["action": "approve", "rewrite": false]))
    }

    /// The ticks in the file list are the run. With nothing ticked the panel has nothing to choose or start.
    @MainActor func testNextRunIsWhatIsTicked() async throws {
        let db = try AppDatabase.inMemory()
        let files = ["Chapter1_2026_YIWS Week 1.pdf", "MATLAB Week 1_YISS-1.pdf", "Held.pdf", "Week 3.pdf"]
        try db.save(files.enumerated().map { i, name in
            Entity(id: "s\(i)", kind: .source, notebookId: "course", parentId: "",
                   data: .object(["path": .string(name), "state": .string("processed"), "fingerprint": .string("f\(i)")]),
                   hlc: "", deleted: false, dirty: false)
        })
        let model = MacSourcesModel(database: db)
        model.selectedCourseId = "course"
        for _ in 0..<100 where model.sourcesByCourse["course"] == nil { try await Task.sleep(for: .milliseconds(10)) }
        let sources = try XCTUnwrap(model.sourcesByCourse["course"])
        let data = try nextRunReview(selected: false)
        let selection = MacSourceSelection()
        let empty = MacRunDraft(files: sources, inspection: try XCTUnwrap(data.inspection), selection: selection)
        XCTAssertTrue(empty.rows.isEmpty && empty.waiting.isEmpty && empty.held == 0)
        // Ticking Week 1 reads its two files again. The review has their exact fingerprints before a job can start.
        var picked = selection
        picked.set(sources.filter { ["s0", "s1"].contains($0.id) }, selected: true, refused: [:])
        XCTAssertEqual(picked.reprocess, ["s0": "f0", "s1": "f1"])
        let ready = try nextRunReview(selected: true)
        let draft = MacRunDraft(files: sources, inspection: try XCTUnwrap(ready.inspection), selection: picked)
        XCTAssertTrue(draft.ready)
        XCTAssertEqual(draft.summary, "2 files · Week 1")
        XCTAssertEqual(draft.action(assisted: true), "Plan 2 files")
        XCTAssertEqual(draft.action(assisted: false), "Reprocess 2 files")
        var cleared = picked
        draft.clear(&cleared)
        XCTAssertEqual(cleared, MacSourceSelection())
        var outputs = MacRunOutputs(lesson: false, overview: false)
        XCTAssertTrue(outputs.valid)
        XCTAssertTrue(outputs.activitiesOnly)
        XCTAssertFalse(outputs.allLesson)
        XCTAssertEqual(outputs.summary, "Activities")
        XCTAssertEqual(outputs.request(), ["lesson": false, "overview": false, "practice": true])
        outputs.allLesson = true
        XCTAssertTrue(outputs.lesson && outputs.practice)
        outputs.allLesson = false
        XCTAssertFalse(outputs.valid)
        outputs.lesson = true
        XCTAssertEqual(outputs.summary, "Notebooks")
        XCTAssertFalse(outputs.practice)

        var heights: [CGFloat] = []
        for (name, width, data, selection) in [("sources-nothing-ticked", CGFloat(406), data, selection), ("sources-ready", 336, ready, picked)] {
            let panel = MacMaterialsView(model: model, web: WebController(), active: false, showEstimate: .constant(false),
                                         selection: .constant(selection), outputs: .constant(.init(overview: false)),
                                         topicWeek: .constant(nil), needsScan: false,
                                         showSettings: {}, manual: false, review: .constant(data))
                .foregroundStyle(Pad.text).padControls()
            let host = NSHostingController(rootView: panel)
            let size = host.sizeThatFits(in: CGSize(width: 336, height: 1600))
            XCTAssertLessThanOrEqual(size.width, 336)
            XCTAssertLessThanOrEqual(size.height, 500, "Past results and course setup must stay out of the draft")
            heights.append(size.height)
            if let path = ProcessInfo.processInfo.environment["PADSYNC_SHELL_SHOTS"] {
                let view = panel.frame(width: width).padding(12).background(Pad.chrome).environment(\.colorScheme, .dark)
                let image = ImageRenderer(content: view)
                image.scale = 2
                let png = try XCTUnwrap(image.cgImage)
                let bytes = try XCTUnwrap(NSBitmapImageRep(cgImage: png).representation(using: .png, properties: [:]))
                try bytes.write(to: URL(fileURLWithPath: path).appendingPathComponent(name + ".png"))
            }
        }
        XCTAssertLessThan(heights[0], heights[1] - 150, "Pages and the run button wait for a tick")
    }

    func testWaitingFilesAreSelectedAgainInsideOrOutsideTheAutomaticUpdate() throws {
        func file(_ id: String) -> MacSourcesModel.SourceItem {
            let row = Entity(id: id, kind: .source, notebookId: "course", parentId: "", data: .object(["fingerprint": .string("f-" + id)]), hlc: "", deleted: false, dirty: false)
            return .init(id: id, courseId: "course", name: id, path: id, state: "new", sourceClass: "readable", sizeBytes: 1, raw: row)
        }
        let inspection = try JSONDecoder().decode(SourceInspectionData.self, from: Data("""
        {"mode":"only","label":"Only Week 1","week":1,"count":1,"lectures":false,"available":[1,3],"rows":[],"refused":{"held":"On hold"},
         "runFiles":[{"id":"now","week":1,"reason":""},{"id":"later","week":3,"reason":"Outside selected weeks"},{"id":"held","week":1,"reason":"On hold"}]}
        """.utf8))
        var selection = MacSourceSelection(excluded: ["now", "later", "held"])
        let draft = MacRunDraft(files: ["now", "later", "held"].map(file), inspection: inspection, selection: selection)
        XCTAssertEqual(draft.waiting.map(\.id), ["now", "later"])
        XCTAssertEqual(draft.held, 1)
        draft.selectWaiting(&selection)
        XCTAssertEqual(selection, MacSourceSelection(excluded: ["held"], requested: ["later": "f-later"]))
    }

    func testProcessIncludesTopicsForOnlyTheTickedWeeksThatNeedThem() throws {
        let inspection = try JSONDecoder().decode(SourceInspectionData.self, from: Data("""
        {"mode":"only","label":"Only Week 1","week":1,"count":1,"lectures":false,"available":[1,4,5],"rows":[
         {"id":"old","path":"a","fingerprint":"a","reason":"","size":1,"week":1,"inferred":1,"choice":{},"warnings":[],"pdf":true,"duplicate":false},
         {"id":"lab","path":"b","fingerprint":"b","reason":"Outside selected weeks","size":1,"week":4,"inferred":4,"choice":{},"warnings":[],"pdf":true,"duplicate":false,"needsTopics":true},
         {"id":"deck","path":"c","fingerprint":"c","reason":"Outside selected weeks","size":1,"week":4,"inferred":4,"choice":{},"warnings":[],"pdf":true,"duplicate":false,"needsTopics":true},
         {"id":"later","path":"d","fingerprint":"d","reason":"Outside selected weeks","size":1,"week":5,"inferred":5,"choice":{},"warnings":[],"pdf":true,"duplicate":false,"needsTopics":true}]}
        """.utf8))
        let files = inspection.rows.map { row in
            let entity = Entity(id: row.id, kind: .source, notebookId: "course", parentId: "",
                                data: .object(["fingerprint": .string(row.fingerprint)]), hlc: "", deleted: false, dirty: false)
            return MacSourcesModel.SourceItem(id: row.id, courseId: "course", name: row.path, path: row.path,
                                              state: "new", sourceClass: "readable", sizeBytes: 1, raw: entity)
        }
        var selection = MacSourceSelection(excluded: ["old"], requested: ["lab": "b", "deck": "c"])
        let draft = MacRunDraft(files: files, inspection: inspection, selection: selection)
        XCTAssertTrue(draft.ready)
        XCTAssertEqual(draft.action(assisted: false), "Process 2 files")
        XCTAssertEqual(draft.topicWeeksNeeded, [4])
        selection.excluded.remove("old")
        let mixed = MacRunDraft(files: files, inspection: inspection, selection: selection)
        XCTAssertEqual(mixed.action(assisted: false), "Process 3 files")
        XCTAssertEqual(mixed.topicWeeksNeeded, [4])
    }

    func testWeekRanges() {
        XCTAssertEqual(MacRunDraft.weeks([0]), "")
        XCTAssertEqual(MacRunDraft.weeks([3, 3]), "Week 3")
        XCTAssertEqual(MacRunDraft.weeks([5, 1, 2, 3, 0]), "Weeks 1–3, 5")
        XCTAssertEqual(MacRunDraft.weeks([1, 2]), "Weeks 1–2")
    }

    /// Files sit under their week, the latest first. A textbook belongs to the course whatever its name says, and a week
    /// with a page keeps its heading once its files are gone.
    func testFilesAreGroupedByWeek() throws {
        func file(_ id: String, _ data: [String: JSONValue] = [:], kind: String = "readable") -> MacSourcesModel.SourceItem {
            let row = Entity(id: id, kind: .source, notebookId: "course", parentId: "", data: .object(data), hlc: "", deleted: false, dirty: false)
            return .init(id: id, courseId: "course", name: id, path: id, state: "processed", sourceClass: kind, sizeBytes: 1, raw: row)
        }
        let files = [file("slides"), file("lab"), file("book", ["isBook": .bool(true)]), file("syllabus", kind: "admin"), file("loose"),
                     file("extra", ["supplementary": .bool(true)])]
        let weeks = [MacTeachingWeek(id: 1, label: "Vectors", from: ""), MacTeachingWeek(id: 10, label: "Week 10", from: "")]
        let groups = MacSourceGroup.all(files, weeks: weeks, assigned: ["slides": 10, "lab": 1, "book": 1, "loose": 0, "extra": 1], pages: [2])
        XCTAssertEqual(groups.map(\.title), ["Week 10", "Week 2", "Week 1", "No week yet", "Whole course"])
        XCTAssertEqual(groups.map(\.detail), ["", "", "Vectors", "", ""])
        XCTAssertEqual(groups.map { $0.files.map(\.id) }, [["slides"], [], ["lab", "extra"], ["loose"], ["book", "syllabus"]])
        let inspection = try JSONDecoder().decode(SourceInspectionData.self, from: Data("""
        {"mode":"all","label":"All weeks","week":1,"count":0,"lectures":false,"available":[1,10],"rows":[],
         "runFiles":[{"id":"loose","week":0,"reason":"","canAssign":true,"choice":{"pages":"2-5"}},
                     {"id":"filtered","week":0,"reason":"","canAssign":true},
                     {"id":"manual","week":0,"reason":"","canAssign":false,"choice":{"week":0}}]}
        """.utf8))
        XCTAssertEqual(groups.flatMap { $0.sortable(inspection) }, ["loose"])
        let visible = MacSourceGroup.all([file("loose"), file("manual")], weeks: weeks, assigned: [:])
        XCTAssertEqual(visible.first?.sortable(inspection), ["loose"])
        let choice = try XCTUnwrap(inspection.runFiles?.first?.choice)
        let edit = choice.edit(id: "loose", fingerprint: "f", week: 10)
        XCTAssertEqual((edit["choice"] as? [String: Any])?["pages"] as? String, "2-5")
        XCTAssertEqual((edit["choice"] as? [String: Any])?["week"] as? Int, 10)
        XCTAssertTrue(MacSourceGroup.all([], weeks: weeks, assigned: [:]).isEmpty)
    }

    private func nextRunReview(selected: Bool) throws -> MaterialsReview {
        let rows = """
        [{"id":"s0","path":"slides","fingerprint":"f0","reason":"","size":1,"week":1,"inferred":1,"choice":{},"warnings":[],"pdf":true,"duplicate":false},
         {"id":"s1","path":"lab","fingerprint":"f1","reason":"","size":1,"week":1,"inferred":1,"choice":{},"warnings":[],"pdf":true,"duplicate":false}]
        """
        return try JSONDecoder().decode(MaterialsReview.self, from: Data("""
        {"courseModels":{"config":{"base":{"model":"opus","effort":"xhigh"},"roles":{"planner":{}},"fallbacks":[],"escalate":true},
           "inherited":false,"summary":"Opus 5.6 + 1","pipelineSummary":"Automatic"},
         "accounts":[],"recent":[],"fallback":false,"selected":"moderate","topics":80,"weeks":[1,3],"pending":[],"refresh":false,
         "orchestration":{"config":{"mode":"auto","strategy":"","instructions":"","roles":{},"useRoles":false,"escalate":true,
           "locked":false,"rounds":0,"criteria":[]},"defaults":[],"models":[{"id":"opus","label":"Opus","name":"Opus 5.6",
           "account":"Claude · Personal","quota":"","effortOptions":["low","medium","high","xhigh","max"],"defaultEffort":"medium"}]},
         "presets":[{"id":"moderate","label":"Moderate","model":"opus","effort":"xhigh","efforts":[],"commentary":true,
           "fullBooks":false,"smallParts":false,"plainFirst":false,"custom":false,"estimate":{"minutes":[],"calls":[],
           "inputTokens":[3500,20100],"outputTokens":[1500,5900],"sourceTokens":0,"writingCalls":0,"mathsTokens":{"input":0,"output":0}}}],
         "inspection":{"mode":"only","label":"Only Week 1","week":1,"count":\(selected ? 2 : 0),"lectures":false,"available":[1,3],
           "rows":\(selected ? rows : "[]"),"refused":{"s2":"On hold"},"runFiles":[{"id":"s0","week":1,"reason":""},{"id":"s1","week":1,"reason":""},
           {"id":"s2","week":1,"reason":"On hold"},{"id":"s3","week":3,"reason":"Outside selected weeks"}]},
         "scan":"2 new · 5 as before","last":"Week 3 Lesson unchanged",
         "warningSummary":{"issues":[],"advice":["Source notes for 1 topic."],"details":["Week 3 note"]}}
        """.utf8))
    }

    @MainActor func testTopicsAndApprovalFitTheNarrowUpdatePanel() throws {
        let data = try JSONDecoder().decode(MaterialsReview.self, from: Data("""
        {"courseModels":{"config":{"base":{},"roles":{},"fallbacks":[],"escalate":true},"inherited":true,"summary":"","pipelineSummary":""},
         "accounts":[],"recent":[],"fallback":false,"selected":"saver","presets":[],
         "weeks":[3],"topicWeeks":[3,4],"topics":1,"pending":[],"refresh":false,
         "weekProposals":[{"week":3,"eligible":3,"previous":{"input":24567,"output":8901}}],
         "proposal":{"id":"job","week":3,"concepts":[],"added":[],
          "weekTopics":[{"id":"C1","label":"Solving systems using elementary row operations","covers":"Slides 1–20","from":["Systems"]}]}}
        """.utf8))
        let size = CGSize(width: 300, height: 1600)
        let actions = MacTopicActions(data: data) { _, _ in XCTFail("Opening must not submit a job") }
        let approval = MacTopicReview(proposal: try XCTUnwrap(data.proposal)) { _, _ in XCTFail("Opening must not approve") }
        for view in [AnyView(actions), AnyView(approval)] {
            let fit = NSHostingController(rootView: view.padControls()).sizeThatFits(in: size)
            XCTAssertLessThanOrEqual(fit.width, size.width)
            XCTAssertGreaterThan(fit.height, 100)
        }
    }

    func testConceptSelectionKeepsNestedTopicsWithTheirParents() throws {
        let proposal = try JSONDecoder().decode(MaterialsReview.Proposal.self, from: Data("""
        {"id":"p","added":["A","B","C","D"],"concepts":[{"id":"A","label":"A"},{"id":"B","label":"B","parent":"A"},
          {"id":"C","label":"C","parent":"B"},{"id":"D","label":"D"}]}
        """.utf8))
        let all = proposal.selection(["D"], setting: "C", on: true)
        XCTAssertEqual(all, ["A", "B", "C", "D"])
        XCTAssertEqual(proposal.selection(all, setting: "A", on: false), ["D"])
    }

    func testPreviewNamesItsWeeksAndFlagsSectionsLeavingThePage() throws {
        let second = JSONValue.object(["weeks": .array([.int(3), .int(2)])])
        XCTAssertEqual(MacReviewImpact.scope(second), "Weeks 2, 3")
        let page = try JSONValue.parse(Data("""
        {"sections":[{"action":"update"},{"action":"orphan","ink":4},{"action":"update"},{"action":"delete"},{"action":"unchanged"}]}
        """.utf8))
        XCTAssertEqual(MacReviewImpact.summary(page), "2 updated · 1 moved to the orphan tray · 1 removed · 1 unchanged")
        let warnings = MacReviewImpact.attention(.object(["pages": .array([page])]))
        XCTAssertEqual(warnings.count, 2)
        XCTAssertTrue(warnings.first?.contains("orphan tray") == true)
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
        XCTAssertEqual(selection.batch(done.map { row($0.id) }).map(\.id), ["slides", "notes"])
        selection.set(done, selected: false, refused: [:])
        XCTAssertEqual(selection, MacSourceSelection())

        let week = done + [item("quiz", "new"), item("copy", "new"), item("sheet", "processed", ["supplementary": .bool(true)]), item("gone", "deleted")]
        selection.set(week, selected: true, refused: ["copy": "Duplicate of slides"])
        XCTAssertEqual(week.filter(selection.includes).map(\.id), ["slides", "notes", "quiz"])
        // The review leaves out a missing file and gives a supplementary one a reason: neither joins a batch.
        XCTAssertEqual(selection.batch(week.filter(\.selectable).map { row($0.id) }).map(\.id), ["slides", "notes", "quiz"])
        selection.set(week, selected: false, refused: [:])
        XCTAssertTrue(week.filter(selection.includes).isEmpty)
    }

    func testBatchIncludesExplicitUnscheduledPick() {
        func row(_ id: String, _ fingerprint: String, _ week: Int) -> SourceInspectionData.Row {
            .init(id: id, path: id, fingerprint: fingerprint, reason: week == 0 ? "Assign a week" : "",
                  size: 1, week: week, inferred: week, assignment: nil, choice: .init(week: nil, role: nil, pages: nil),
                  warnings: [], pdf: true, duplicate: false)
        }
        let rows = [row("book", "b", 0), row("slides", "s", 1), row("next", "n", 2)]
        var selection = MacSourceSelection()
        XCTAssertEqual(selection.batch(rows).map(\.id), ["slides", "next"])
        selection.requested["book"] = "b"
        XCTAssertEqual(selection.batch(rows).map(\.id), ["book", "slides", "next"])
        selection.requested["book"] = "old"
        XCTAssertEqual(selection.batch(rows).map(\.id), ["slides", "next"])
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

    /// You choose a run by when it started here and how it went. It's stored with a UTC time and the pipeline's word.
    @MainActor func testARunIsNamedInLocalTimeAndPlainWords() throws {
        let stamp = "2026-12-25T16:01:40.000Z"
        let started = try XCTUnwrap(ISO8601DateFormatter.padChat.date(from: stamp))
        let run: JSONValue = .object(["id": .string("a1"), "time": .string(stamp), "status": .string("error"), "title": .string("Week 3")])
        XCTAssertEqual(MacRunWords.title(run, now: started.addingTimeInterval(30)), "Just now · Failed · Week 3")
        XCTAssertFalse(MacRunWords.title(run, now: started.addingTimeInterval(7_200)).contains("2026-12"))
        let exact = try XCTUnwrap(MacRunWords.exact(run))
        XCTAssertTrue(exact.contains(started.formatted(date: .omitted, time: .shortened)), exact)
        XCTAssertEqual(["queued", "running", "done", "cancelled"].map(MacRunWords.status), ["Waiting", "Running", "Finished", "Stopped"])
        XCTAssertEqual(MacRunWords.title(.object(["status": .string("done")])), "Finished")
    }

    /// Run details say this in one line, with the model's raw output folded under it.
    func testTheStepsAtHandReadAsOneLine() {
        func step(_ title: String, _ status: String) -> JSONValue { .object(["title": .string(title), "status": .string(status), "output": .string("{}")]) }
        XCTAssertEqual(MacRunWords.summary([step("Read the maths", "running"), step("Writing the draft", "running")], live: true),
                       "Running · Read the maths · Writing the draft")
        XCTAssertEqual(MacRunWords.summary([step("Week 3", "error")], live: false), "Failed · Week 3")
        XCTAssertEqual(MacRunWords.summary([], live: true), "Waiting for the first step")
        XCTAssertEqual(MacRunWords.summary([], live: false), "Nothing is running")
    }

    func testModelPhases() {
        XCTAssertEqual(MacRunStage(phase: "maths"), .read)
        XCTAssertEqual(MacRunStage(phase: "summary"), .write)
        XCTAssertEqual(MacRunStage(phase: "judge"), .verify)
        XCTAssertNil(MacRunStage(phase: ""))
    }
}
