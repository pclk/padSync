import Foundation
import GRDB
import Testing
@testable import padSync

/// Native job completion (Cards/JobCollector.swift, plan 8.6), as mistake-cards.ts and
/// concept-cards.ts do it in a web client.
@MainActor
struct JobCollectorTests {
    private func card(_ id: String, _ data: [String: JSONValue], nb: String = "nb") -> Entity {
        Entity(id: id, kind: .card, notebookId: nb, parentId: "s1", data: .object(data), hlc: "", deleted: false, dirty: false)
    }

    @Test func parsesADraftAsTheWebDoes() {
        #expect(JobCollector.parseDraft("```json\n{\"front\":\" Q \",\"back\":\"A\",\"why\":\"\"}\n```") == ["front": "Q", "back": "A"])
        #expect(JobCollector.parseDraft(#"{"cards":[{"front":"Q","back":"A","concept":"c1"}]}"#) == ["front": "Q", "back": "A", "concept": "c1"])
        #expect(JobCollector.parseDraft(#"{"front":"Q"}"#) == nil)
        #expect(JobCollector.parseDraft("not json") == nil)
    }

    @Test func fillsDraftsWhenTheirJobsEnd() async throws {
        let db = try AppDatabase.inMemory()
        try db.save([
            card("done", ["front": .string(""), "back": .string(""), "status": .string("pending"), "drafting": .object(["jobId": .string("j1")])]),
            card("failed", ["front": .string(""), "back": .string(""), "drafting": .object(["jobId": .string("j2")])]),
            card("running", ["front": .string(""), "back": .string(""), "drafting": .object(["jobId": .string("j3")])]),
            card("written", ["front": .string("Mine"), "back": .string(""), "drafting": .object(["jobId": .string("j1")])]),
        ])
        let jobs: [String: (Int, JSONValue?)] = [
            "j1": (200, .object(["status": .string("done"), "resultFiles": .array([.object(["path": .string("out/card.json"), "text": .string(#"{"front":"Why?","back":"Because.","why":"Tests it"}"#)])])])),
            "j2": (404, nil),
            "j3": (200, .object(["status": .string("running")])),
        ]
        let collector = JobCollector(database: db, sync: SyncEngine(db: db)) { id in jobs[id].map { ($0.0, $0.1) } }
        let filled = await collector.collectMistakeDrafts()
        #expect(Set(filled) == ["done", "failed", "written"])
        let rows = try await db.writer.read { db in try Dictionary(uniqueKeysWithValues: Entity.fetchAll(db).map { ($0.id, $0) }) }
        #expect(rows["done"]?.data["front"]?.string == "Why?" && rows["done"]?.data["why"]?.string == "Tests it" && rows["done"]?.data["drafting"] == nil)
        #expect(rows["written"]?.data["front"]?.string == "Mine" && rows["written"]?.data["back"]?.string == "Because.")
        #expect(rows["failed"]?.data["warnings"]?.array?.first?.string == "The card job ended before it drafted the card.")
        #expect(rows["running"]?.data["drafting"] != nil)
        #expect(await collector.collectMistakeDrafts() == [], "nothing twice")
    }

    @Test func appliesACardJobTheOldScreensStarted() async throws {
        let db = try AppDatabase.inMemory()
        try db.save([
            Entity(id: "s1", kind: .section, notebookId: "nb", parentId: "", data: .object(["order": .int(1), "html": .object(["concept": .string("c1"), "body": .string("<p>A relation is <b>reflexive</b> when every element relates to itself.</p>")])]), hlc: "", deleted: false, dirty: false),
        ])
        let job: JSONValue = .object(["id": .string("job9"), "mode": .string("make"), "notebook": .string("nb"), "section": .string("s1"), "concept": .string("c1"), "versions": .object([:]), "at": .int(1)])
        try await db.writer.write { try AppDatabase.setMeta($0, LegacyMigration.collectorsKey, .object(["padsync.conceptCards.job.job9": .string(String(decoding: job.serialized(), as: UTF8.self))])) }
        let payload = #"{"cards":[{"type":"basic","front":"When is a relation reflexive?","back":"Every element relates to itself.","why":"Tests the definition","source":{"quote":"when every element relates to itself."}},{"front":"Bad quote?","back":"x","source":{"quote":"not there"}}]}"#
        let collector = JobCollector(database: db, sync: SyncEngine(db: db)) { _ in (200, .object(["status": .string("done"), "resultFiles": .array([.object(["path": .string("out/cards.json"), "text": .string(payload)])])])) }
        await collector.collectLegacyCardJobs()
        let a = try #require(try await db.writer.read { try Entity.filter(key: "card-job9-0").fetchOne($0) })
        #expect(a.data["status"]?.string == "pending" && a.data["concept"]?.string == "c1" && a.parentId == "s1")
        #expect(a.data["warnings"]?.array == [])
        let b = try #require(try await db.writer.read { try Entity.filter(key: "card-job9-1").fetchOne($0) })
        #expect(b.data["warnings"]?.array?.compactMap(\.string).contains("Its source quote isn't in the Reference: check it.") == true)
        #expect(try await db.writer.read { try AppDatabase.meta($0, LegacyMigration.collectorsKey) }?.object?.isEmpty == true, "the job is forgotten")
    }
}
