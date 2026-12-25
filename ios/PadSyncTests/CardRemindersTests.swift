import Foundation
import Testing
import UserNotifications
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
        let cards = [card("a", front: "{{c1::a}} {{c2::b}} {{c1::c::hint}} {{c3::unfinished", cloze: true),
                     card("b", front: "no blanks", cloze: true), card("c", front: "{{c1::a}}")]
        let prompts = CardReminders.prompts(cards: cards, states: ["a:2": state("a:2", due: now, first: now)])
        #expect(prompts.count == 4 && prompts.unseen == 3)
        #expect(CardReminders.waiting(prompts, at: now, now: now, calendar: calendar, newPerDay: 1) == 1)
    }

    @Test func countsDueAndTodaysNewCards() {
        let tomorrow = now.addingTimeInterval(12 * 3600) // 8:00 the next morning
        // Pending and excluded cards (the approval queue) are no more asked than suspended ones.
        let cards = [card("a", front: "Q"), card("b", front: "{{c1::x}} {{c2::y}}", cloze: true), card("c", front: "Q", suspended: true),
                     card("d", front: "Q", status: "pending"), card("e", front: "Q", status: "excluded"), card("f", front: "Q", status: "approved")]
        let states = ["a:0": state("a:0", due: tomorrow, first: now.addingTimeInterval(-3600)), "c:0": state("c:0", due: now, first: now)]
        let prompts = CardReminders.prompts(cards: cards, states: states)
        #expect(prompts.count == 4)
        // Both a and the now suspended c used today's allowance, but neither is due.
        #expect(CardReminders.waiting(prompts, at: now, now: now, calendar: calendar, newPerDay: 2) == 0)
        #expect(CardReminders.waiting(prompts, at: now, now: now, calendar: calendar) == 3)
        // Tomorrow at 9: a is due by then, plus the two new.
        let plan = CardReminders.plan(prompts, now: now, calendar: calendar)
        #expect(plan.first?.id == "padsync.cards.1")
        #expect(plan.first?.count == 4)
        #expect(calendar.component(.hour, from: plan.first!.at) == CardReminders.hour)
        #expect(plan.count == CardReminders.days - 1)
    }

    @Test func noRemindersWithoutCards() {
        #expect(CardReminders.plan(.init(), now: now, calendar: calendar).isEmpty)
    }

    /// PS-005: the web's daily new-card limit, not a fixed 20.
    @Test func countsNewCardsWithTheDailyLimit() {
        let cards = (0..<20).map { card("n\($0)", front: "Q") } + [card("old1", front: "Q"), card("old2", front: "Q"), card("seen1", front: "Q"), card("seen2", front: "Q")]
        let later = now.addingTimeInterval(30 * 86400)
        var states = ["old1:0": state("old1:0", due: now.addingTimeInterval(-60), first: now.addingTimeInterval(-86400 * 3)),
                      "old2:0": state("old2:0", due: now.addingTimeInterval(-60), first: now.addingTimeInterval(-86400 * 3))]
        let prompts = CardReminders.prompts(cards: cards, states: states)
        #expect(CardReminders.waiting(prompts, at: now, now: now, calendar: calendar, newPerDay: 5) == 2 + 5)
        #expect(CardReminders.waiting(prompts, at: now, now: now, calendar: calendar, newPerDay: 0) == 2)
        // Two introduced today: three more today, five again tomorrow.
        states["seen1:0"] = state("seen1:0", due: later, first: now.addingTimeInterval(-600))
        states["seen2:0"] = state("seen2:0", due: later, first: now.addingTimeInterval(-600))
        let introduced = CardReminders.prompts(cards: cards, states: states)
        #expect(CardReminders.waiting(introduced, at: now, now: now, calendar: calendar, newPerDay: 5) == 2 + 3)
        #expect(CardReminders.plan(introduced, now: now, calendar: calendar, newPerDay: 5).first?.count == 2 + 5)
        // Review only, nothing due: no reminders.
        let onlyNew = CardReminders.prompts(cards: (0..<20).map { card("n\($0)", front: "Q") }, states: [:])
        #expect(CardReminders.plan(onlyNew, now: now, calendar: calendar, newPerDay: 0).isEmpty)
    }
}

/// A notification center that records what reminders did with it.
final class FakeCenter: ReminderCenter, @unchecked Sendable {
    var pending: [String]
    var badge: Int
    var authorized: Bool
    var asked = 0
    var added: [UNNotificationRequest] = []
    init(pending: [String] = [], badge: Int = 0, authorized: Bool = true) {
        self.pending = pending
        self.badge = badge
        self.authorized = authorized
    }
    func pendingIds() async -> [String] { pending }
    func removePending(_ ids: [String]) { pending.removeAll { ids.contains($0) } }
    func add(_ request: UNNotificationRequest) async throws { added.append(request); pending.append(request.identifier) }
    func setBadge(_ count: Int) async throws { badge = count }
    func isAuthorized() async -> Bool { authorized }
    func requestAuthorization() async throws -> Bool { asked += 1; return authorized }
}

/// PS-004: scheduling against the store: the last card gone clears reminders, a broken store changes nothing.
struct CardReminderSchedulingTests {
    private func store(cards: Int) throws -> AppDatabase {
        let db = try AppDatabase.inMemory()
        let rows = (0..<cards).map { i in
            Entity(id: "c\(i)", kind: .card, notebookId: "nb", parentId: "", data: .object(["type": .string("basic"), "front": .string("Q"), "back": .string("")]),
                   hlc: "1000000000000-000\(i)-web", deleted: false, dirty: false)
        }
        _ = try db.applySync(sent: .init(since: 0, entities: [], events: []), changes: rows, cursor: 1)
        return db
    }

    @Test func theLastCardGoneClearsRemindersAndTheBadgeWithoutAsking() async throws {
        let center = FakeCenter(pending: ["padsync.cards.0", "padsync.cards.1", "padsync.signing"], badge: 5, authorized: false)
        await CardReminders.schedule(database: try store(cards: 0), center: center)
        #expect(center.pending == ["padsync.signing"])
        #expect(center.badge == 0)
        #expect(center.asked == 0)
        // Never asked and nothing of ours pending: the badge isn't touched either.
        let fresh = FakeCenter(badge: 0, authorized: false)
        await CardReminders.schedule(database: try store(cards: 0), center: fresh)
        #expect(fresh.asked == 0)
    }

    @Test func deniedNotificationsScheduleNothingAndLeaveNothingOfOursPending() async throws {
        // Cards waiting, but notifications denied (or turned off after reminders were queued).
        let center = FakeCenter(pending: ["padsync.cards.0", "padsync.cards.1", "padsync.signing"], badge: 0, authorized: false)
        await CardReminders.schedule(database: try store(cards: 6), center: center, newPerDay: 5)
        // Scheduling never asks: only turning the reminder on in Settings does (plan 9.5).
        #expect(center.asked == 0)
        #expect(center.added.isEmpty)
        #expect(center.pending == ["padsync.signing"])
    }

    @Test func aStoreThatCantBeReadChangesNothing() async throws {
        let db = try AppDatabase.inMemory()
        try await db.writer.write { try $0.execute(sql: "DROP TABLE entity") }
        let center = FakeCenter(pending: ["padsync.cards.0"], badge: 5)
        await CardReminders.schedule(database: db, center: center)
        #expect(center.pending == ["padsync.cards.0"])
        #expect(center.badge == 5)
    }

    @Test func cardsAreScheduledWithTheLimit() async throws {
        let center = FakeCenter(pending: ["padsync.cards.6"], badge: 0)
        await CardReminders.schedule(database: try store(cards: 20), center: center, newPerDay: 5, enabled: true)
        #expect(center.asked == 0)
        #expect(center.badge == 5)
        #expect(!center.added.isEmpty)
        #expect(center.added.allSatisfy { ($0.content.badge as? Int) == 5 })
        // Generic words on the Lock Screen, with Review now and Remind me later.
        #expect(center.added.allSatisfy { $0.content.body == "Some cards are waiting for you." && $0.content.categoryIdentifier == CardReminders.category })
        #expect(!center.pending.contains("padsync.cards.6") || center.added.contains { $0.identifier == "padsync.cards.6" })
    }

    @Test func turnedOffKeepsTheBadgeButSchedulesNothing() async throws {
        let center = FakeCenter(pending: ["padsync.cards.0"], badge: 0)
        await CardReminders.schedule(database: try store(cards: 20), center: center, newPerDay: 5, enabled: false)
        #expect(center.added.isEmpty && center.pending.isEmpty && center.badge == 5)
    }

    @Test func turningOnAsksOnce() async throws {
        let center = FakeCenter(authorized: true)
        let saved = UserDefaults.standard.object(forKey: CardReminders.enabledKey)
        defer { UserDefaults.standard.set(saved, forKey: CardReminders.enabledKey) }
        #expect(await CardReminders.turnOn(database: try store(cards: 3), center: center))
        #expect(center.asked == 1 && !center.added.isEmpty)
    }
}

extension CardRemindersTests {
    /// The Review widget's snapshot (plan 10.5): the count now and for each hour ahead, read at any
    /// time as the last point before it.
    @Test func theWidgetsSnapshotCountsAheadAndIsReadAtAnyTime() {
        let snap = ReviewSnapshot(made: now, points: [.init(at: now, count: 2), .init(at: now.addingTimeInterval(3600), count: 5)])
        #expect(snap.count(at: now.addingTimeInterval(1800)) == 2)
        #expect(snap.count(at: now.addingTimeInterval(7200)) == 5)
        #expect(snap.count(at: now.addingTimeInterval(-60)) == 2)
        guard AppGroup.folder != nil else { return } // no group container in this run
        let tomorrow = now.addingTimeInterval(12 * 3600)
        let list = CardReminders.prompts(cards: [card("a", front: "Q")], states: ["a:0": state("a:0", due: tomorrow, first: now.addingTimeInterval(-3600))])
        CardReminders.publishSnapshot(list, now: now, newPerDay: 10)
        let saved = ReviewSnapshot.load()
        #expect(saved?.points.count == 25)
        #expect(saved?.count(at: now) == 0 && saved?.count(at: tomorrow) == 1)
        ReviewSnapshot.clear()
        #expect(ReviewSnapshot.load() == nil)
    }
}
