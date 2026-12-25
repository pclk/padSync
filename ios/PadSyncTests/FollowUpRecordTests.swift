import Foundation
import GRDB
import Testing
@testable import padSync

/// A delayed check's page records how the attempt went (FT-027), as recordFollowUpAttempt does.
struct FollowUpRecordTests {
    private func store() throws -> AppDatabase {
        let db = try AppDatabase.inMemory()
        let check: JSONValue = .object(["id": .string("fu-g1-100"), "gapId": .string("g1"), "gapText": .string("limits"), "correctedAt": .int(100),
                                        "dueAt": .int(200), "intervalDays": .int(3), "status": .string("ready"), "attempts": .array([])])
        try db.save([Entity(id: "study-C-C3.1", kind: .study, notebookId: "C", parentId: "", data: .object([
            "concept": .string("C3.1"), "questions": .array([]), "conversations": .array([]),
            "gaps": .array([.object(["id": .string("g1"), "text": .string("limits"), "at": .int(1), "misconception": .bool(true), "closedAt": .int(100)])]),
            "followUps": .array([check]),
        ]), hlc: "", deleted: false, dirty: false)])
        return db
    }

    private func row(_ db: AppDatabase) throws -> Entity { try #require(try db.writer.read { try Entity.filter(key: "study-C-C3.1").fetchOne($0) }) }

    @Test func solvedOnYourOwnPassesAndSchedulesOneMore() throws {
        let db = try store()
        #expect(FollowUps.record(database: db, courseId: "C", concept: "C3.1", checkId: "fu-g1-100", solved: true, hintsUsed: 0, revealedBeforeSubmit: false, now: 1000) == "passed")
        let checks = try row(db).data["followUps"]?.array ?? []
        #expect(checks.count == 2 && checks[0]["status"]?.string == "passed" && checks[1]["status"]?.string == "scheduled")
        let events = try db.writer.read { try PadEvent.fetchAll($0) }
        #expect(events.first?.type == "follow_up_attempt" && events.first?.data["independent"] == .bool(true))
        // The page opened again still has its buttons: no second check from them.
        #expect(FollowUps.record(database: db, courseId: "C", concept: "C3.1", checkId: "fu-g1-100", solved: true, hintsUsed: 0, revealedBeforeSubmit: false, now: 2000) == nil)
        #expect(try row(db).data["followUps"]?.array?.count == 2)
    }

    @Test func notSolvedReopensTheMisconceptionAndDismissesItsChecks() throws {
        let db = try store()
        #expect(FollowUps.record(database: db, courseId: "C", concept: "C3.1", checkId: "fu-g1-100", solved: false, hintsUsed: 1, revealedBeforeSubmit: true, now: 1000) == "failed")
        let d = try row(db).data
        #expect(d["gaps"]?.array?.first?["closedAt"] == nil)
        #expect((d["followUps"]?.array ?? []).allSatisfy { !["scheduled", "ready"].contains($0["status"]?.string ?? "") })
    }

    @Test func aCheckThatsGoneRecordsNothing() throws {
        #expect(FollowUps.record(database: try store(), courseId: "C", concept: "C3.1", checkId: "nope", solved: true, hintsUsed: 0, revealedBeforeSubmit: false) == nil)
    }
}
