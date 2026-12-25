import Foundation
import GRDB
import Testing
@testable import padSync

/// The iPad as the iPhone remote's display (Cards/Remote.swift, plan 9.4): it answers a probe and
/// a find, applies an act on the current token once, and a repeated or stale act does nothing.
@MainActor
struct RemoteDisplayTests {
    final class Sent { var frames: [[String: Any]] = [] }

    private func setup() async throws -> (RemoteDisplayModel, Sent, CardsModel, AppDatabase) {
        let db = try AppDatabase.inMemory()
        for (i, front) in ["First?", "Second?"].enumerated() {
            try db.save([Entity(id: "c\(i)", kind: .card, notebookId: "nb", parentId: "", data: .object(["type": "basic", "front": .string(front), "back": "A", "createdAt": .int(Int64(i + 1))]),
                                hlc: "", deleted: false, dirty: true)])
        }
        let cards = CardsModel(database: db, sync: SyncEngine(db: db))
        while !cards.snapshot.loaded || cards.snapshot.cards.count < 2 { try await Task.sleep(for: .milliseconds(10)) }
        let sent = Sent()
        let display = RemoteDisplayModel(cards: cards) { sent.frames.append($0) }
        return (display, sent, cards, db)
    }

    private func lastOffer(_ sent: Sent) -> [String: Any]? { sent.frames.last { $0["kind"] as? String == "offer" } }

    @Test func probeAndFindAreAnswered() async throws {
        let (display, sent, _, _) = try await setup()
        display.received(["t": "cards", "kind": "probe"])
        #expect(sent.frames.last?["kind"] as? String == "here")
        display.received(["t": "cards", "kind": "find"])
        let offer = try #require(lastOffer(sent))
        #expect(offer["stage"] as? String == "question" && (offer["labels"] as? [String: String])?["tap"] == "Show answer")
        #expect(offer["snippet"] as? String == "First?")
    }

    @Test func anActWorksOnceOnItsToken() async throws {
        let (display, sent, cards, db) = try await setup()
        display.received(["kind": "find"])
        let question = try #require(lastOffer(sent)?["token"] as? String)
        display.received(["kind": "act", "token": question, "action": "tap"])
        #expect(display.revealed)
        let answer = try #require(lastOffer(sent))
        #expect(answer["stage"] as? String == "answer" && answer["token"] as? String != question)
        // A late repeat of the question's tap, and an action the step doesn't offer, do nothing.
        display.received(["kind": "act", "token": question, "action": "right"])
        display.received(["kind": "act", "token": answer["token"] as! String, "action": "easy"])
        #expect(try await db.writer.read { try Entity.filter(Column("kind") == "cardstate").fetchCount($0) } == 0)
        display.received(["kind": "act", "token": answer["token"] as! String, "action": "right"])
        display.received(["kind": "act", "token": answer["token"] as! String, "action": "right"])
        let states = try await db.writer.read { try Entity.filter(Column("kind") == "cardstate").fetchAll($0) }
        #expect(states.count == 1 && states[0].parentId == "c0", "graded once, the card shown")
        let events = try await db.writer.read { try PadEvent.fetchAll($0) }.filter { $0.type == "card_review" }
        #expect(events.count == 1)
        // The next card comes as a fresh question with Undo.
        while cards.queue.queue.first?.card.id != "c1" { try await Task.sleep(for: .milliseconds(10)) }
        display.refresh()
        let next = try #require(lastOffer(sent))
        #expect(next["snippet"] as? String == "Second?" && (next["labels"] as? [String: String])?["undo"] == "Undo")
        display.received(["kind": "act", "token": next["token"] as! String, "action": "undo"])
        let undone = try await db.writer.read { try Entity.filter(key: "c0:0").fetchOne($0) }
        #expect(undone?.deleted == true)
    }

    /// Another device takes the card away while its answer shows: the next one is a question.
    @Test func theNextCardNeverArrivesWithItsAnswerShowing() async throws {
        let (display, _, cards, db) = try await setup()
        display.received(["kind": "act", "token": display.token, "action": "tap"])
        #expect(display.revealed)
        var gone = try #require(try await db.writer.read { try Entity.filter(key: "c0").fetchOne($0) })
        gone.deleted = true
        try db.save([gone])
        while cards.queue.queue.first?.card.id != "c1" { try await Task.sleep(for: .milliseconds(10)) }
        display.refresh()
        #expect(!display.revealed && display.offer().stage == "question")
    }
}
