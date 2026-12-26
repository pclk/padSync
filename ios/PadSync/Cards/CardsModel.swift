import Foundation
import UIKit
import GRDB
import Observation

/// Flashcards as the native screens show them (plan Phase 9): every card and review state in the
/// store, kept current from local writes and sync alike, the review queue over the chosen deck,
/// and the writes review and approval make, each as src/lib/cards.ts makes it so the Mac and the
/// web see the same rows: a `cardstate` row per prompt and a `card_review` event per answer,
/// written together in one transaction, so an answer is never half saved.
@MainActor @Observable
final class CardsModel {
    struct Snapshot: Sendable, Equatable {
        /// Live cards, oldest first (`liveCards`).
        var cards: [Entity] = []
        /// Live review states by id (`cardId:n`).
        var states: [String: Entity] = [:]
        /// Pre-parsed review cards and schedules so SwiftUI body passes don't re-decode JSON every render.
        var reviewCards: [ReviewCard] = []
        var schedules: [String: CardSchedule] = [:]
        var loaded = false
    }

    private(set) var snapshot = Snapshot()
    /// The clock the queue is built at: moves every 15 s, so learning steps come back on their own.
    private(set) var now = CardsModel.clock()
    /// Which notebook's cards ("" for every notebook).
    var deck: String {
        didSet { UserDefaults.standard.set(deck, forKey: Self.deckKey) }
    }
    var retention: Double {
        didSet {
            UserDefaults.standard.set(retention, forKey: Self.retentionKey)
            if retention != oldValue, !restoring { DeviceSettingsStore.shared.set(Self.retentionKey, .double(retention)) }
        }
    }
    var newPerDay: Int {
        didSet {
            CardReminders.storedNewPerDay = newPerDay
            if newPerDay != oldValue, !restoring { DeviceSettingsStore.shared.set(CardReminders.newPerDayKey, .int(Int64(newPerDay))) }
        }
    }
    /// Taking the server copy's values: not a change to send back.
    @ObservationIgnored private var restoring = false

    /// The card settings in this device's backed-up copy (plan 3.3: they're device settings), when
    /// it has them and they differ.
    func adopt(_ store: DeviceSettingsStore) {
        restoring = true
        defer { restoring = false }
        if let r = store.stored(Self.retentionKey)?.double, (0.7...0.99).contains(r), r != retention { retention = r }
        if let n = store.stored(CardReminders.newPerDayKey)?.int, (0...500).contains(n), Int(n) != newPerDay { newPerDay = Int(n) }
    }

    @ObservationIgnored private let database: AppDatabase
    @ObservationIgnored private let sync: SyncEngine
    @ObservationIgnored private var observation: Task<Void, Never>?
    @ObservationIgnored private var ticker: Task<Void, Never>?

    static let deckKey = "padsync.cards.deck"
    /// The web's key and default (src/lib/settings.ts CARD_RETENTION_KEY).
    static let retentionKey = "padsync.cards.retention"
    nonisolated static func clock() -> Int64 { Int64(Date.now.timeIntervalSince1970 * 1000) }

    init(database: AppDatabase, sync: SyncEngine) {
        self.database = database
        self.sync = sync
        deck = UserDefaults.standard.string(forKey: Self.deckKey) ?? ""
        let r = UserDefaults.standard.double(forKey: Self.retentionKey)
        retention = (0.7...0.99).contains(r) ? r : FSRS.defaultRetention
        newPerDay = CardReminders.storedNewPerDay
        observation = Task { [weak self, database] in
            // Gate on a lightweight stamp query so Apple Pencil strokes & presence heartbeats
            // never trigger full card/cardstate table reads + JSON decoding.
            let stamps = ValueObservation.trackingConstantRegion { db -> String in
                let row = try Row.fetchOne(db, sql: """
                    SELECT count(*) AS c, coalesce(max(hlc), '') AS m FROM entity
                    WHERE kind IN ('card', 'cardstate')
                    """)
                return "\(row?["c"] as Int? ?? 0)|\(row?["m"] as String? ?? "")"
            }.removeDuplicates().values(in: database.writer, bufferingPolicy: .bufferingNewest(1))
            do {
                for try await _ in stamps {
                    let value = try await database.writer.read { try Self.read($0) }
                    guard let self else { break }
                    if value != self.snapshot {
                        self.snapshotVersion &+= 1
                        self.snapshot = value
                    }
                }
            } catch {}
        }
        ticker = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(15))
                self?.now = Self.clock()
            }
        }
    }

    deinit {
        observation?.cancel()
        ticker?.cancel()
    }

    nonisolated static func read(_ db: Database) throws -> Snapshot {
        let cards = try Entity.fetchAll(db, sql: "SELECT * FROM entity WHERE kind = 'card' AND deleted = 0")
        let states = try Entity.fetchAll(db, sql: "SELECT * FROM entity WHERE kind = 'cardstate' AND deleted = 0")
        let sorted = cards.sorted { a, b in
            let (x, y) = (a.data["createdAt"]?.int ?? 0, b.data["createdAt"]?.int ?? 0)
            return x != y ? x < y : Library.codeUnitCompare(a.id, b.id) < 0
        }
        let stateMap = Dictionary(states.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        let reviewCards = sorted.map { ReviewCard(id: $0.id, notebookId: $0.notebookId, sectionId: $0.parentId, data: $0.data) }
        let schedules = stateMap.compactMapValues { CardSchedule(json: $0.data) }
        return Snapshot(cards: sorted, states: stateMap, reviewCards: reviewCards, schedules: schedules, loaded: true)
    }

    /// Moves the queue's clock to now (after an answer, or coming back to the screen).
    func tick() { now = Self.clock() }

    // MARK: Reading

    func review(_ e: Entity) -> ReviewCard { ReviewCard(id: e.id, notebookId: e.notebookId, sectionId: e.parentId, data: e.data) }

    /// Cards in the chosen deck.
    var deckCards: [Entity] { deck.isEmpty ? snapshot.cards : snapshot.cards.filter { $0.notebookId == deck } }

    var schedules: [String: CardSchedule] { snapshot.schedules }

    private struct QueueCacheKey: Equatable {
        var snapshotVersion: Int
        var deck: String
        var now: Int64
        var newPerDay: Int
    }
    @ObservationIgnored private var snapshotVersion: Int = 0
    @ObservationIgnored private var cachedQueueKey: QueueCacheKey?
    @ObservationIgnored private var cachedQueueValue: (queue: [QueueItem], counts: QueueCounts)?
    @ObservationIgnored private var cachedNextDueKey: QueueCacheKey?
    @ObservationIgnored private var cachedNextDueValue: Int64??

    private func currentCacheKey() -> QueueCacheKey {
        QueueCacheKey(
            snapshotVersion: snapshotVersion,
            deck: deck,
            now: now,
            newPerDay: newPerDay
        )
    }

    /// The prompt a review is showing (its `stateId`): it stays first in the queue until it's answered.
    @ObservationIgnored private var shown: String?
    /// The prompt Undo took back: it goes first once the snapshot has it again, and `shown` stays until then.
    @ObservationIgnored private var returning: String?
    func hold(_ stateId: String?) {
        shown = stateId
        if stateId == returning { returning = nil }
    }

    /// The queue now: the prompt on screen, then due, then new within the one daily allowance shared by every deck.
    var queue: (queue: [QueueItem], counts: QueueCounts) {
        let sorted = sortedQueue
        return (Cards.holding(returning, in: Cards.holding(shown, in: sorted.queue)), sorted.counts)
    }

    private var sortedQueue: (queue: [QueueItem], counts: QueueCounts) {
        let key = currentCacheKey()
        if let cached = cachedQueueValue, cachedQueueKey == key { return cached }
        let schedules = snapshot.schedules
        let introduced = Cards.introducedToday(schedules.values, now: now)
        let cards = deck.isEmpty ? snapshot.reviewCards : snapshot.reviewCards.filter { $0.notebookId == deck }
        let result = Cards.queue(cards, states: schedules, now: now, newPerDay: newPerDay, introducedToday: introduced)
        cachedQueueKey = key
        cachedQueueValue = result
        return result
    }

    /// When the next prompt in the deck comes due, if any is scheduled.
    var nextDue: Int64? {
        let key = currentCacheKey()
        if let cached = cachedNextDueValue, cachedNextDueKey == key { return cached }
        let live = Set(deckCards.filter { $0.data["suspended"]?.bool != true }.map(\.id))
        let result = snapshot.states.values.compactMap { e -> Int64? in
            guard live.contains(e.parentId), let s = snapshot.schedules[e.id], s.reps > 0, s.due > now else { return nil }
            return s.due
        }.min()
        cachedNextDueKey = key
        cachedNextDueValue = result
        return result
    }

    /// Notebooks with at least one live card, for the deck picker.
    var deckIds: [String] { Array(Set(snapshot.cards.map(\.notebookId))).sorted() }

    /// The cards waiting for a first look (`inView(c, "pending")`), by concept.
    var waiting: [Entity] { approvals(.pending) }
    var requests: [Entity] { approvals(.requests) }

    enum ApprovalView { case pending, requests }

    func approvals(_ view: ApprovalView) -> [Entity] {
        deckCards.filter { c in
            guard c.data["drafting"]?.bool != true, (c.data["status"]?.string ?? "approved") == "pending" else { return false }
            let feedback = !(c.data["feedback"]?.string ?? "").isEmpty
            return view == .pending ? !feedback : feedback
        }.sorted { a, b in
            Library.localeCompare(a.data["concept"]?.string ?? "", b.data["concept"]?.string ?? "") < 0
        }
    }

    /// What each answer would schedule next, from now.
    func preview(_ item: QueueItem) -> [Grade: Int64] {
        let at = Self.clock()
        guard let next = try? FSRS(retention: retention).preview(item.state, now: at) else { return [:] }
        return next.mapValues { $0.due - at }
    }

    // MARK: Writing

    @ObservationIgnored private var reminderTask: Task<Void, Never>?

    /// The phone's badge and reminders after an answer or undo, a few seconds after the last one.
    private func rescheduleReminders() {
        guard UIDevice.current.userInterfaceIdiom == .phone, ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil else { return }
        reminderTask?.cancel()
        reminderTask = Task { [database] in
            try? await Task.sleep(for: .seconds(5))
            guard !Task.isCancelled else { return }
            await CardReminders.schedule(database: database)
        }
    }

    /// What an answer replaced, so Undo can put it back.
    struct Answered: Sendable, Equatable {
        var stateId: String
        var notebookId: String
        var previous: Entity?
        var grade: Grade
    }

    /// Saves an answer (`answer` in cards.ts): the prompt's new state and the `card_review` event, together.
    @discardableResult
    func answer(_ item: QueueItem, _ grade: Grade, tookMs: Int64?) throws -> Answered {
        let at = Self.clock()
        let next = try FSRS(retention: retention).review(item.state, grade: grade, now: at)
        let id = item.stateId
        let card = item.card
        let before = item.state
        let retention = retention
        let previous = try database.writer.read { try Entity.filter(key: id).fetchOne($0) }
        var row = previous ?? Entity(id: id, kind: .cardstate, notebookId: card.notebookId, parentId: card.id, data: .null, hlc: "", deleted: false, dirty: true)
        row.data = next.json
        row.deleted = false
        var data: [String: JSONValue] = [
            "card": .string(card.id), "n": .int(Int64(item.n)), "rating": .int(Int64(grade.rawValue)), "retention": .number(retention),
            "before": before.map { b in .object(["due": .int(b.due), "lastAt": .int(b.lastAt), "reps": .int(Int64(b.reps))].merging(b.fsrs) { a, _ in a }) } ?? .null,
            "after": .object(["due": .int(next.due), "reps": .int(Int64(next.reps))].merging(next.fsrs) { a, _ in a }),
        ]
        if let tookMs { data["tookMs"] = .int(tookMs) }
        try database.saveAndLog([row], events: [event(card.notebookId, sectionId: card.sectionId.isEmpty ? nil : card.sectionId, "card_review", data, at: at)])
        returning = nil
        sync.requestSync(reason: "card review")
        tick()
        rescheduleReminders()
        return Answered(stateId: id, notebookId: card.notebookId, previous: previous, grade: grade)
    }

    /// Takes an answer back (`restoreState`): the previous row, or the prompt back to new.
    func undo(_ a: Answered) throws {
        guard var row = try database.writer.read({ try Entity.filter(key: a.stateId).fetchOne($0) }) else { return }
        if let previous = a.previous {
            row.data = previous.data
            row.deleted = previous.deleted
        } else {
            row.deleted = true
        }
        try database.saveAndLog([row], events: [event(a.notebookId, sectionId: nil, "card_review_undo", ["state": .string(a.stateId)])])
        // The card taken back is the one to answer now, wherever it sorts.
        if a.stateId != shown { returning = a.stateId }
        sync.requestSync(reason: "card review undo")
        tick()
        rescheduleReminders()
    }

    struct Changed: Error, LocalizedError {
        var errorDescription: String? { "This card changed on another device. Look at its latest version." }
    }

    /// A decision on a card as it was shown (`decideCard`): refused if another device changed it
    /// meanwhile. `nil` removes a field (the web's `undefined`). Returns the row before, for Undo.
    @discardableResult
    func decide(_ card: Entity, _ changes: [String: JSONValue?]) throws -> Entity {
        guard let current = try database.writer.read({ try Entity.filter(key: card.id).fetchOne($0) }), !current.deleted, current.hlc == card.hlc else {
            throw Changed()
        }
        var row = current
        guard case .object(var data) = row.data else { throw Changed() }
        for (k, v) in changes { data[k] = v }
        row.data = .object(data)
        try database.save([row])
        sync.requestSync(reason: "card decision")
        return current
    }

    /// Puts a card back as it was before a decision or an edit.
    func restore(_ before: Entity) throws {
        guard var row = try database.writer.read({ try Entity.filter(key: before.id).fetchOne($0) }) else { return }
        row.data = before.data
        row.deleted = before.deleted
        try database.save([row])
        sync.requestSync(reason: "card undo")
    }

    /// Saves an edit to a card as it now is (the Browse editor's save): the latest row with these
    /// fields changed, `nil` removing one. Nothing is written if nothing changed.
    func update(_ id: String, _ changes: [String: JSONValue?]) throws {
        guard var row = try database.writer.read({ try Entity.filter(key: id).fetchOne($0) }), !row.deleted,
              case .object(var data) = row.data else { return }
        let before = data
        for (k, v) in changes { data[k] = v }
        guard data != before else { return }
        row.data = .object(data)
        try database.save([row])
        sync.requestSync(reason: "card edit")
    }

    /// A new, empty card (`newCard`), saved; returns its id.
    func add(notebookId: String, sectionId: String = "") throws -> String {
        let id = newId()
        let row = Entity(id: id, kind: .card, notebookId: notebookId, parentId: sectionId,
                         data: .object(["type": .string("basic"), "front": .string(""), "back": .string(""), "createdAt": .int(Self.clock())]),
                         hlc: "", deleted: false, dirty: true)
        try database.save([row])
        sync.requestSync(reason: "card add")
        return id
    }

    /// Where a card stands (`stateLabel`): "suspended", "new", "due" or "in 4d".
    func stateLabel(_ card: Entity) -> String {
        if card.data["suspended"]?.bool == true { return "suspended" }
        let ns = Cards.prompts(review(card))
        let seen = ns.compactMap { snapshot.states[Cards.stateId(card.id, $0)].flatMap { CardSchedule(json: $0.data) } }.filter { $0.reps > 0 }
        guard let due = seen.map(\.due).min() else { return "new" }
        return due <= now ? "due" : "in \(Cards.formatInterval(due - now))"
    }

    func delete(_ card: Entity) throws -> Entity {
        guard let current = try database.writer.read({ try Entity.filter(key: card.id).fetchOne($0) }) else { throw Changed() }
        var row = current
        row.deleted = true
        try database.save([row])
        sync.requestSync(reason: "card delete")
        return current
    }

    private func event(_ notebookId: String, sectionId: String?, _ type: String, _ data: [String: JSONValue], at: Int64 = CardsModel.clock()) -> PadEvent {
        PadEvent(id: newId(), notebookId: notebookId, sectionId: sectionId, type: type, t: at, device: database.device, data: .object(data), synced: false)
    }
}

extension AppDatabase {
    /// Saves entities (fresh clock, dirty) and logs events in one transaction.
    func saveAndLog(_ entities: [Entity], events: [PadEvent]) throws {
        try writer.write { db in
            for var e in entities {
                e.hlc = hlc.now()
                e.dirty = true
                try e.save(db)
            }
            for event in events { try event.insert(db, onConflict: .ignore) }
        }
    }
}
