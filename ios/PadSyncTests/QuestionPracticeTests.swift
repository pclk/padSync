import GRDB
import PencilKit
import Testing
import UIKit
@testable import padSync

@MainActor
struct QuestionPracticeTests {
    private let source = PracticeSource(key: "practice:n:s:a", question: "What fraction of swimmers play tennis?",
                                        answer: "4 of the 10 swimmers, or $2/5$.")

    @MainActor final class Jobs {
        var posts: [JSONValue] = []
        var results: [String] = []

        func client() -> ChatClient {
            var client = ChatClient()
            client.transport = { [self] req in
                switch req.url?.path {
                case "/api/prefs":
                    return (Data(#"{"prefs":{"chat.defaultModel":{"agent":"codex","options":{"effort":"medium"}}}}"#.utf8), 200)
                case "/api/jobs":
                    posts.append(try JSONValue.parse(#require(req.httpBody)))
                    return (Data(#"{"job":{"id":"p1"}}"#.utf8), 200)
                case "/api/jobs/p1":
                    let result = try #require(results.first)
                    results.removeFirst()
                    let file: JSONValue = .object(["path": .string("out/practice.json"), "text": .string(result)])
                    let reply: JSONValue = .object(["job": .object(["status": .string("done"), "resultFiles": .array([file])])])
                    return (reply.serialized(), 200)
                default: return (Data(), 404)
                }
            }
            return client
        }
    }

    private func waitForResult(_ model: QuestionPractice) async throws {
        for _ in 0..<100 where model.working { try await Task.sleep(for: .milliseconds(10)) }
        #expect(!model.working)
    }

    private func context() throws -> EditorContext {
        let db = try AppDatabase.inMemory()
        return EditorContext(notebookId: "n", database: db, sync: SyncEngine(db: db))
    }

    @Test func versionsAndInkSurviveSwitchDeleteUndoAndReopen() async throws {
        let c = try context(), jobs = Jobs()
        jobs.results = [#"{"question":"What fraction of the 16 tennis players swim if 4 do both?","answer":"1/4"}"#,
                        #"{"question":"What fraction of the 30 students do both?","answer":"4/30"}"#]
        let model = try QuestionPractice(source: source, section: "s", context: c, client: jobs.client())
        model.deleteVersion()
        #expect(model.undoText == nil)
        model.generate()
        model.generate()
        try await waitForResult(model)
        #expect(jobs.posts.count == 1)
        #expect(jobs.posts.first?["agent"]?.string == "codex")
        #expect(jobs.posts.first?["options"]?["allowEdits"]?.bool == true)
        let a = try #require(model.book.versions.first)
        #expect(a.label == "A" && !model.revealed)
        let key = model.padKey
        let writer = PracticePad.Coordinator(database: c.database, key: key) { _ in Issue.record("Ink write failed") }
        let canvas = QuietCanvasView()
        writer.load(canvas)
        let points = (0...6).map { i in
            PKStrokePoint(location: CGPoint(x: i * 5, y: 30), timeOffset: Double(i) / 10, size: CGSize(width: 2, height: 2),
                          opacity: 1, force: 1, azimuth: 0, altitude: .pi / 2)
        }
        canvas.drawing = PKDrawing(strokes: [PKStroke(ink: PKInk(.pen, color: .black), path: PKStrokePath(controlPoints: points, creationDate: .now))])
        writer.save(canvas)
        model.showAnswer()
        model.tryAgain()
        #expect(!model.revealed && model.padKey != key)
        model.tryAgain()
        #expect(model.padKey == key)
        model.generate()
        try await waitForResult(model)
        #expect(model.version.label == "B" && model.padKey != key)
        model.select(a.id)
        model.deleteVersion()
        #expect(model.version.label == "B")
        let deletedInk = try await c.database.writer.read { try AppDatabase.meta($0, key) }
        #expect(deletedInk == nil)
        let saved = try QuestionPractice(source: source, section: "s", context: c)
        #expect(saved.book.versions.map(\.label) == ["B"])
        model.undo()
        #expect(model.padKey == key)
        let reopened = try QuestionPractice(source: source, section: "s", context: c)
        reopened.select(a.id)
        let other = QuietCanvasView()
        let reader = PracticePad.Coordinator(database: c.database, key: reopened.padKey) { _ in Issue.record("Ink read failed") }
        reader.load(other)
        #expect(other.drawing.strokes.count == 1)
        #expect(reopened.book.versions.map(\.label) == ["A", "B"])
        let count = try await c.database.writer.read { try Entity.fetchCount($0) }
        #expect(count == 0)
    }

    @Test func checksAreOptionalScopedValidatedAndUndoable() async throws {
        let c = try context(), jobs = Jobs()
        jobs.results = [#"{"question":"Reverse the condition. What is the denominator?","choices":["10","16"],"correct":1,"answer":"There are 16 tennis players."}"#,
                        #"{"question":"Incomplete?","choices":["10","10"],"correct":3,"answer":"Bad"}"#]
        let model = try QuestionPractice(source: source, section: "s", context: c, client: jobs.client())
        model.chooseStep()
        #expect(jobs.posts.isEmpty)
        #expect(PracticeSource.steps("4 of the 10 swimmers, or $2/5$.").contains("$2/5$"))
        model.test("10 swimmers")
        try await waitForResult(model)
        let check = try #require(model.check)
        #expect(jobs.posts.first?["files"]?.array?.first?["text"]?.string?.contains("10 swimmers") == true)
        model.pick(0)
        #expect(model.choice != check.correct)
        model.pick(1)
        #expect(model.choice == check.correct)
        model.test("10 swimmers", replace: true)
        try await waitForResult(model)
        #expect(model.failure != nil && model.check == check)
        model.stop()
        model.deleteCheck()
        #expect(model.check == nil && model.version.checks.isEmpty)
        model.undo()
        #expect(model.check == check)
        let reopened = try QuestionPractice(source: source, section: "s", context: c, client: jobs.client())
        reopened.test("10 swimmers")
        #expect(!reopened.working && reopened.check == check)
        c.refusal = { _ in "Exam" }
        reopened.generate()
        reopened.pick(0)
        #expect(!reopened.working && reopened.choice == nil)
    }

    @Test func practiceUsesTheRightAnswerAndLeavesNoSpacerOrFoldWrites() async throws {
        let c = try context(), id = UUID().uuidString
        let section = Entity(id: id, kind: .section, notebookId: "n", parentId: "", data: .object([
            "order": .int(1), "html": .object(["width": .double(0.5), "body": .string("<p>\(id)</p>")])
        ]), hlc: "", deleted: false, dirty: false)
        let keys = PageOpening.keys(["Answer", "Answer"])
        func geometry(sheet: Bool) -> ArtifactGeometry {
            var g = ArtifactGeometry(producer: "test", width: 1376, contentHeight: 850, snapshotHeight: 850)
            for i in 0...1 {
                let top = 50 + Double(i) * (sheet ? 260 : 180)
                g.actions.append(.init(kind: "spacing", x: 0, y: top, w: 0, h: 0, data: .object(["key": .string("5ace0000-\(i)")])))
                g.text.append(.init(x: 40, y: top + 12, w: 250, h: 20, t: "Question \(i)"))
                var data: JSONValue = .object(["text": .string("Answer"), "row": .bool(true)])
                if sheet {
                    data["fold"] = SheetFold(key: keys[i], y: top + 124, h: 80).json
                    g.text.append(.init(x: 40, y: top + 140, w: 250, h: 20, t: "Explanation \(i)"))
                }
                g.actions.append(.init(kind: "fold", x: 40, y: top + 80, w: 600, h: 44, data: data))
            }
            return g
        }
        let rev = LayoutRevision.revision(section.data, index: 0)
        let sheet = FoldSheet.revision(of: rev)
        let pdf = UIGraphicsPDFRenderer(bounds: CGRect(x: 0, y: 0, width: 1376, height: 850)).pdfData { $0.beginPage() }
        try LayoutArtifacts.store(rev, pdf: pdf, geometry: geometry(sheet: false))
        try LayoutArtifacts.store(sheet, pdf: pdf, geometry: geometry(sheet: true))
        defer { LayoutArtifacts.removeAll(rev); LayoutArtifacts.removeAll(sheet) }
        _ = try c.database.save([section])
        let v = SectionView(section: section, index: 0, context: c)
        defer { v.teardown() }
        let opening = try #require(v.opening)
        let second = try #require(v.lines.last)
        let origin = try #require(PracticeSource.find(second, opening: opening, section: section))
        #expect(origin.question == "Question 1" && origin.answer == "Explanation 1")
        let row = try #require(v.subviews.compactMap { $0 as? PracticeControls }.first)
        #expect(row.frame.width > 0 && row.frame.minX > 100 && row.frame.maxX < 640)
        v.practise(keys[0], action: .open)
        for _ in 0..<100 where v.practiceView?.superview == nil { try await Task.sleep(for: .milliseconds(20)) }
        #expect(v.practiceView?.frame.height == CGFloat(PracticeFrame.minimum))
        #expect(v.lines.last?.y == second.y + PracticeFrame.minimum - 180)
        v.closePractice()
        for _ in 0..<100 where v.lines.last?.y != second.y { try await Task.sleep(for: .milliseconds(20)) }
        #expect(v.lines.last?.y == second.y)
        let rows = try await c.database.writer.read { try Entity.fetchAll($0) }
        #expect(rows.allSatisfy { $0.kind == .section })
        c.refusal = { _ in "Exam" }
        v.practise(keys[0], action: .open)
        #expect(v.practiceView == nil)
    }
}
