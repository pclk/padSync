import Foundation
import GRDB
import Testing
@testable import padSync

/// Timed papers on the iPad (Notebook/ExamBar.swift, plan 7.4): Start keeps the first start, time
/// running out submits once with the summary, and a question queued for that notebook waits.
@MainActor
struct ExamWritesTests {
    private func seed(started: Int64?) throws -> AppDatabase {
        let db = try AppDatabase.inMemory()
        var exam: [String: JSONValue] = ["courseId": "course", "mode": "timed-mock", "createdAt": 1, "durationMinutes": 60,
                                         "questions": .array([.object(["sectionId": "s1", "conceptIds": .array(["C1"]), "marks": 10])])]
        if let started { exam["startedAt"] = .int(started) }
        try db.save([
            Entity(id: "course", kind: .folder, notebookId: "course", parentId: "", data: .object(["name": "Calc", "course": .object(["code": "MA1", "concepts": .array([.object(["id": "C1", "label": "Limits"])])])]), hlc: "", deleted: false, dirty: true),
            Entity(id: "paper", kind: .notebook, notebookId: "paper", parentId: "", data: .object(["title": "Mock", "folderId": "course", "exam": .object(exam)]), hlc: "", deleted: false, dirty: true),
        ])
        return db
    }

    private func exam(_ db: AppDatabase) throws -> JSONValue? { try db.writer.read { try Entity.filter(key: "paper").fetchOne($0)?.data["exam"] } }

    @Test func startIsKeptOnceAndExpirySubmitsOnce() throws {
        let db = try seed(started: nil)
        try ExamWrites.start(db, notebookId: "paper")
        let first = try #require(try exam(db)?["startedAt"]?.int)
        try ExamWrites.start(db, notebookId: "paper")
        #expect(try exam(db)?["startedAt"]?.int == first)
        #expect(!ExamWrites.expireIfDue(db, notebookId: "paper", exam: try exam(db)), "time isn't up")

        let late = try seed(started: ExamWrites.clock() - 61 * 60_000)
        #expect(ExamWrites.expireIfDue(late, notebookId: "paper", exam: try exam(late)))
        let submitted = try #require(try exam(late))
        #expect(submitted["submittedAt"]?.int != nil)
        #expect(submitted["summary"]?["revisit"]?.array?.first?["label"]?.string == "Limits")
        #expect(!ExamWrites.expireIfDue(late, notebookId: "paper", exam: submitted), "submitted once")
        let events = try late.writer.read { try PadEvent.fetchAll($0) }.filter { $0.type == "exam_submitted" }
        #expect(events.count == 1)
    }

    @Test func aQueuedQuestionWaitsDuringThePaper() async throws {
        let db = try seed(started: ExamWrites.clock())
        try AskOutbox.enqueue(.init(clientRequestId: "ask-x", notebookId: "paper", sectionId: nil, threadId: "t", body: .object(["question": "x"]), newThread: .object([:])), in: db)
        var sent = 0
        var c = ChatClient()
        c.transport = { _ in sent += 1; return (Data(#"{"turn":{}}"#.utf8), 201) }
        #expect(await AskOutbox.drain(database: db, client: c).isEmpty)
        #expect(sent == 0)
        #expect(try AskOutbox.items(in: db).map(\.status) == ["queued"])
    }
}
