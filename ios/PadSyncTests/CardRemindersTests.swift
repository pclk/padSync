import Foundation
import Testing
@testable import padSync

/// The iPhone's cards reminders (Cards/CardReminders.swift): what a card asks, and how many wait.
struct CardRemindersTests {
    private var calendar: Calendar {
        var c = Calendar(identifier: .gregorian)
        c.timeZone = TimeZone(identifier: "Asia/Singapore")!
        return c
    }
    /// 2 Dec 2026, 20:00 in Singapore.
    private var now: Date { calendar.date(from: DateComponents(year: 2026, month: 12, day: 2, hour: 20))! }

    private func card(_ id: String, front: String, cloze: Bool = false, suspended: Bool = false, status: String? = nil) -> Entity {
        var data: [String: JSONValue] = ["type": .string(cloze ? "cloze" : "basic"), "front": .string(front), "back": .string("")]
        if suspended { data["suspended"] = .bool(true) }
        if let status { data["status"] = .string(status) }
        return Entity(id: id, kind: .card, notebookId: "nb", parentId: "", data: .object(data), hlc: "", deleted: false, dirty: false)
    }

    private func state(_ id: String, due: Date, first: Date) -> Entity {
        Entity(id: id, kind: .cardstate, notebookId: "nb", parentId: String(id.split(separator: ":")[0]),
               data: .object(["due": .double(due.timeIntervalSince1970 * 1000), "firstAt": .double(first.timeIntervalSince1970 * 1000), "reps": .int(1)]),
               hlc: "", deleted: false, dirty: false)
    }

    @Test func clozeCardsAskEachNumberOnce() {
        #expect(CardReminders.prompts(front: "{{c1::a}} {{c2::b}} {{c1::c::hint}}", cloze: true) == [1, 2])
        #expect(CardReminders.prompts(front: "no blanks", cloze: true) == [0])
        #expect(CardReminders.prompts(front: "{{c1::a}}", cloze: false) == [0])
    }

    @Test func countsDueAndTodaysNewCards() {
        let tomorrow = now.addingTimeInterval(12 * 3600) // 8:00 the next morning
        // Pending and excluded cards (the approval queue) are no more asked than suspended ones.
        let cards = [card("a", front: "Q"), card("b", front: "{{c1::x}} {{c2::y}}", cloze: true), card("c", front: "Q", suspended: true),
                     card("d", front: "Q", status: "pending"), card("e", front: "Q", status: "excluded"), card("f", front: "Q", status: "approved")]
        let states = ["a:0": state("a:0", due: tomorrow, first: now.addingTimeInterval(-3600)), "c:0": state("c:0", due: now, first: now)]
        let prompts = CardReminders.prompts(cards: cards, states: states)
        #expect(prompts.count == 4)
        // Now: a isn't due; b's two clozes and f are new (the allowance is 20, one already used today).
        #expect(CardReminders.waiting(prompts, at: now, now: now, calendar: calendar) == 3)
        // Tomorrow at 9: a is due by then, plus the two new.
        let plan = CardReminders.plan(prompts, now: now, calendar: calendar)
        #expect(plan.first?.id == "padsync.cards.1")
        #expect(plan.first?.count == 4)
        #expect(calendar.component(.hour, from: plan.first!.at) == CardReminders.hour)
        #expect(plan.count == CardReminders.days - 1)
    }

    @Test func noRemindersWithoutCards() {
        #expect(CardReminders.plan([], now: now, calendar: calendar).isEmpty)
    }
}
