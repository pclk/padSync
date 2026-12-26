import Foundation
import GRDB
import Testing
@testable import padSync

/// Native card review's writes (Cards/CardsModel.swift): an answer is a cardstate row and a
/// card_review event shaped as src/lib/cards.ts writes them, saved together; Undo puts the prompt
/// back; approval refuses a card another device changed.
@MainActor
struct CardsModelTests {
    private func setup() throws -> (AppDatabase, CardsModel) {
        let db = try AppDatabase.inMemory()
        let card = Entity(id: "c1", kind: .card, notebookId: "nb", parentId: "s1",
                          data: .object(["type": .string("basic"), "front": .string("Q"), "back": .string("A"), "createdAt": .int(1)]),
                          hlc: "", deleted: false, dirty: true)
        try db.save([card])
        return (db, CardsModel(database: db, sync: SyncEngine(db: db)))
    }

    private func item(_ db: AppDatabase) throws -> QueueItem {
        let snap = try db.writer.read { try CardsModel.read($0) }
        let schedules = snap.states.compactMapValues { CardSchedule(json: $0.data) }
        let cards = snap.cards.map { ReviewCard(id: $0.id, notebookId: $0.notebookId, sectionId: $0.parentId, data: $0.data) }
        return try #require(Cards.queue(cards, states: schedules, now: CardsModel.clock(), newPerDay: 20).queue.first)
    }

    @Test func anAnswerWritesTheStateAndTheEventTogether() throws {
        let (db, cards) = try setup()
        let first = try item(db)
        #expect(first.state == nil)
        let answered = try cards.answer(first, .good, tookMs: 4200)
        #expect(answered.previous == nil)
        let row = try #require(try db.writer.read { try Entity.filter(key: "c1:0").fetchOne($0) })
        #expect(row.kind == .cardstate && row.parentId == "c1" && row.notebookId == "nb" && row.dirty && !row.deleted)
        let schedule = try #require(CardSchedule(json: row.data))
        #expect(schedule.reps == 1 && schedule.firstAt > 0 && schedule.due > schedule.lastAt)
        let events = try db.writer.read { try PadEvent.fetchAll($0) }
        let review = try #require(events.first { $0.type == "card_review" })
        #expect(review.sectionId == "s1" && review.notebookId == "nb")
        #expect(review.data["card"]?.string == "c1" && review.data["n"]?.int == 0 && review.data["rating"]?.int == 3)
        #expect(review.data["tookMs"]?.int == 4200 && review.data["before"] == .null && review.data["after"]?["reps"]?.int == 1)
        #expect(review.data["retention"]?.jsNumber == 0.9)
    }

    @Test func undoPutsTheFirstAnswerBackToNew() throws {
        let (db, cards) = try setup()
        let a = try cards.answer(try item(db), .again, tookMs: nil)
        try cards.undo(a)
        let row = try #require(try db.writer.read { try Entity.filter(key: "c1:0").fetchOne($0) })
        #expect(row.deleted)
        #expect(try item(db).state == nil)
        let types = try db.writer.read { try PadEvent.fetchAll($0) }.map(\.type)
        #expect(types.contains("card_review_undo"))
    }

    @Test func undoOfALaterAnswerRestoresTheStateBefore() throws {
        let (db, cards) = try setup()
        try cards.answer(try item(db), .again, tookMs: nil)
        let before = try #require(try db.writer.read { try Entity.filter(key: "c1:0").fetchOne($0) })
        // The learning step comes due a minute later.
        var s = try #require(CardSchedule(json: before.data))
        s.due = CardsModel.clock() - 1
        var due = before
        due.data = s.json
        try db.save([due])
        let a = try cards.answer(try item(db), .good, tookMs: nil)
        try cards.undo(a)
        let row = try #require(try db.writer.read { try Entity.filter(key: "c1:0").fetchOne($0) })
        #expect(row.data == s.json && !row.deleted)
    }

    @Test func approvalRefusesACardChangedElsewhere() throws {
        let (db, cards) = try setup()
        let shown = try #require(try db.writer.read { try Entity.filter(key: "c1").fetchOne($0) })
        var other = shown
        other.data = .object(["type": .string("basic"), "front": .string("Q2"), "back": .string("A"), "status": .string("pending")])
        try db.save([other])
        #expect(throws: CardsModel.Changed.self) { try cards.decide(shown, ["status": .string("approved")]) }
        let latest = try #require(try db.writer.read { try Entity.filter(key: "c1").fetchOne($0) })
        let before = try cards.decide(latest, ["status": .string("approved"), "feedback": nil])
        #expect(try db.writer.read { try Entity.filter(key: "c1").fetchOne($0) }?.data["status"]?.string == "approved")
        try cards.restore(before)
        #expect(try db.writer.read { try Entity.filter(key: "c1").fetchOne($0) }?.data["status"]?.string == "pending")
    }

    // MARK: Interruptions

    private func until(_ what: String, _ ok: () throws -> Bool) async throws {
        let deadline = Date.now.addingTimeInterval(5)
        while try !ok() {
            guard Date.now < deadline else { Issue.record("never: \(what)"); return }
            try await Task.sleep(for: .milliseconds(10))
        }
    }

    /// An answered card's learning step comes due, as a minute later.
    private func comeDue(_ db: AppDatabase, _ id: String) throws {
        var row = try #require(try db.writer.read { try Entity.filter(key: id).fetchOne($0) })
        var s = try #require(CardSchedule(json: row.data))
        s.due = CardsModel.clock() - 1
        row.data = s.json
        try db.save([row])
    }

    /// The card you're reading stays when an earlier one comes due: the due one sorts first, but waits.
    @Test func aCardComingDueWaitsBehindTheOneOnScreen() async throws {
        let (db, cards) = try setup()
        try db.save((2...3).map { i in
            Entity(id: "c\(i)", kind: .card, notebookId: "nb", parentId: "", data: .object(["type": "basic", "front": .string("Q\(i)"), "back": "A", "createdAt": .int(Int64(i))]),
                   hlc: "", deleted: false, dirty: true)
        })
        var order: [String] { cards.queue.queue.map(\.stateId) }
        try await until("three cards") { order == ["c1:0", "c2:0", "c3:0"] }
        cards.hold("c1:0")
        try cards.answer(try #require(cards.queue.queue.first), .again, tookMs: nil)
        try await until("the second card") { order == ["c2:0", "c3:0"] }
        cards.hold("c2:0")
        let second = try cards.answer(try #require(cards.queue.queue.first), .good, tookMs: nil)
        try await until("the third card") { order == ["c3:0"] }
        cards.hold("c3:0")
        try comeDue(db, "c1:0")
        try await until("the first one due") { cards.tick(); return cards.queue.counts.due == 1 }
        #expect(order == ["c3:0", "c1:0"])

        // Undo: the card on screen stays until the one taken back arrives, and that one goes first.
        try cards.undo(second)
        #expect(order.first == "c3:0")
        try await until("the undo") { order.count == 3 }
        #expect(order.first == "c2:0")
    }

    /// Time away isn't time spent: a five-minute session outlasts a ten-minute call.
    @Test func aSessionCountsTheTimeOnCards() {
        let t: Int64 = 1_800_000_000_000, minute: Int64 = 60_000
        var clock = LookClock()
        clock.run(true, at: t)
        clock.run(false, at: t + minute)
        clock.run(false, at: t + 2 * minute)
        clock.run(true, at: t + 11 * minute)
        clock.run(true, at: t + 11 * minute + 30_000)
        #expect(clock.elapsed(at: t + 12 * minute) == 2 * minute)

        var session = ReviewSession(last: t)
        session.add(.good, took: 2 * minute, goal: .fiveMinutes, at: t + 12 * minute)
        #expect(!session.summary && session.spent == 2 * minute)
        session.add(.again, took: 3 * minute, goal: .fiveMinutes, at: t + 15 * minute)
        #expect(session.summary)

        // Left for half an hour: a new sitting, though the app never quit.
        #expect(session.current(at: t + 44 * minute) == session)
        #expect(session.current(at: t + 45 * minute) == ReviewSession(last: t + 45 * minute))
    }
}
