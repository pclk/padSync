import AppKit
import Foundation
import GRDB
import Observation
import PadData
import PadModel

/// Native macOS Flashcards & Keyboard Approval Queue model over GRDB `AppDatabase` + `PadModel.Cards` / `FSRS`.
@MainActor @Observable
final class MacCardsModel {
    struct Snapshot: Sendable, Equatable {
        var cards: [Entity] = []
        var states: [String: Entity] = [:]
        var reviewCards: [ReviewCard] = []
        var schedules: [String: CardSchedule] = [:]
        var loaded = false
    }

    struct UndoRecord {
        let stateId: String
        let previousState: Entity?
        let eventId: String
        let stamp: String
    }

    private(set) var snapshot = Snapshot()
    private(set) var now: Int64 = MacCardsModel.clock()
    /// One notebook's cards, a course's (its folder's id: every notebook in it), or all of them.
    var deckNotebookId: String = ""
    @ObservationIgnored var notebooksInCourse: (String) -> Set<String>? = { _ in nil }
    /// Asked for from ⌘K; the Cards screen answers when it's shown.
    enum Request: Equatable { case newCard, settings, edit(String) }
    var request: Request?
    var retention = UserDefaults.standard.object(forKey: "padsync.cards.retention") as? Double ?? FSRS.defaultRetention {
        didSet { UserDefaults.standard.set(retention, forKey: "padsync.cards.retention") }
    }
    var newPerDay = UserDefaults.standard.object(forKey: "padsync.cards.newPerDay") as? Int ?? 20 {
        didSet { UserDefaults.standard.set(newPerDay, forKey: "padsync.cards.newPerDay") }
    }
    var selectedID: String?
    var approvalFilter = "pending"
    var approvalIndex = 0
    var changeError: String?
    private(set) var decision: (before: Entity, stamp: String)?
    let remote = MacCardRemote()
    private(set) var reviewedInSession: Int = 0
    private(set) var lastUndo: UndoRecord?

    @ObservationIgnored private let database: AppDatabase
    @ObservationIgnored private let sync: SyncEngine
    @ObservationIgnored private var observation: Task<Void, Never>?
    @ObservationIgnored private var ticker: Task<Void, Never>?

    nonisolated static func clock() -> Int64 { Int64(Date.now.timeIntervalSince1970 * 1000) }

    init(database: AppDatabase, sync: SyncEngine) {
        self.database = database
        self.sync = sync
        observation = Task { [weak self, database] in
            // Only re-parse cards/cardstates when a card or cardstate row actually changed
            // (skips 100% of card decoding during iPad stroke sync bursts).
            let stamps = ValueObservation.tracking { db -> String in
                let row = try Row.fetchOne(
                    db,
                    sql: "SELECT count(*) AS c, coalesce(max(hlc), '') AS m, coalesce(sum(deleted), 0) AS d FROM entity WHERE kind IN ('card', 'cardstate')"
                )
                let c: Int = row?["c"] ?? 0
                let m: String = row?["m"] ?? ""
                let d: Int = row?["d"] ?? 0
                return "\(c)|\(m)|\(d)"
            }.removeDuplicates().values(in: database.writer, bufferingPolicy: .bufferingNewest(1))
            do {
                for try await _ in stamps {
                    let value = try await database.writer.read { try Self.read($0) }
                    guard let self else { break }
                    self.snapshotVersion &+= 1
                    self.snapshot = value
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

    func tick() { now = Self.clock() }

    // MARK: - Queues

    /// Where a new card goes when the deck is one notebook.
    var deckNotebook: String? { deckNotebookId.isEmpty || notebooksInCourse(deckNotebookId) != nil ? nil : deckNotebookId }

    /// The notebooks in the deck, or nil for all of them.
    var deckNotebooks: Set<String>? {
        deckNotebookId.isEmpty ? nil : notebooksInCourse(deckNotebookId) ?? [deckNotebookId]
    }

    var deckReviewCards: [ReviewCard] { cards(in: deckNotebooks) }

    private func cards(in deck: Set<String>?) -> [ReviewCard] {
        guard let deck else { return snapshot.reviewCards }
        return snapshot.reviewCards.filter { deck.contains($0.notebookId) }
    }

    private struct QueueCacheKey: Equatable {
        let snapshotVersion: Int
        let deck: Set<String>?
        let newPerDay: Int
        let now: Int64
    }
    @ObservationIgnored private var snapshotVersion: Int = 0
    @ObservationIgnored private var cachedQueueKey: QueueCacheKey?
    @ObservationIgnored private var cachedQueueValue: (queue: [QueueItem], counts: QueueCounts)?

    /// The prompt review is showing (its `stateId`): it stays first in the queue until it's answered.
    @ObservationIgnored private var shown: String?
    /// The prompt Undo took back: it goes first once the snapshot has it again, and `shown` stays until then.
    @ObservationIgnored private var returning: String?
    func hold(_ stateId: String?) {
        shown = stateId
        if stateId == returning { returning = nil }
    }

    var queueResult: (queue: [QueueItem], counts: QueueCounts) {
        let sorted = sortedQueue
        return (Cards.holding(returning, in: Cards.holding(shown, in: sorted.queue)), sorted.counts)
    }

    private var sortedQueue: (queue: [QueueItem], counts: QueueCounts) {
        let deck = deckNotebooks
        let key = QueueCacheKey(snapshotVersion: snapshotVersion, deck: deck, newPerDay: newPerDay, now: now)
        if let cached = cachedQueueValue, cachedQueueKey == key { return cached }
        let allIntroduced = Cards.introducedToday(snapshot.schedules.values, now: now)
        let result = Cards.queue(cards(in: deck), states: snapshot.schedules, now: now, newPerDay: newPerDay, introducedToday: allIntroduced)
        cachedQueueKey = key
        cachedQueueValue = result
        return result
    }

    var pendingCards: [ReviewCard] {
        deckReviewCards.filter { $0.needsApproval }
    }

    func browseCards(query: String) -> [ReviewCard] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return deckReviewCards }
        return deckReviewCards.filter {
            $0.front.lowercased().contains(q) || $0.back.lowercased().contains(q)
        }
    }

    func intervalLabel(for item: QueueItem, grade: Grade) -> String {
        let scheduler = FSRS(retention: retention)
        guard let next = try? scheduler.review(item.state, grade: grade, now: now) else { return "—" }
        return Cards.formatInterval(max(0, next.due - now))
    }

    // MARK: - Mutations

    /// Records a review rating atomically (cardstate + card_review event in one SQLite transaction).
    func answer(_ item: QueueItem, grade: Grade) throws {
        tick()
        let prev = snapshot.states[item.stateId]
        let scheduler = FSRS(retention: retention)
        let next = try scheduler.review(item.state, grade: grade, now: now)
        var stateEntity = Entity(
            id: item.stateId,
            kind: .cardstate,
            notebookId: item.card.notebookId,
            parentId: item.card.id,
            data: next.json,
            hlc: prev?.hlc ?? "",
            deleted: false,
            dirty: true
        )
        let eventId = MacLibraryModel.nanoid()
        let event = PadEvent(
            id: eventId,
            notebookId: item.card.notebookId,
            sectionId: item.card.sectionId.isEmpty ? nil : item.card.sectionId,
            type: "card_review",
            t: now,
            device: database.device,
            data: .object([
                "cardId": .string(item.card.id),
                "n": .int(Int64(item.n)),
                "rating": .int(Int64(grade.rawValue)),
                "due": .int(next.due),
            ]),
            synced: false
        )
        try database.writer.write { db in
            guard let original = try Entity.fetchOne(db, key: item.card.id), !original.deleted, original.data == item.card.data else {
                throw Conflict.changed
            }
            let current = try Entity.fetchOne(db, key: item.stateId)
            guard (current?.deleted == true ? nil : current?.hlc) == prev?.hlc else { throw Conflict.changed }
            stateEntity.hlc = database.hlc.now()
            stateEntity.dirty = true
            try stateEntity.save(db)
            try event.insert(db, onConflict: .ignore)
        }
        lastUndo = UndoRecord(stateId: item.stateId, previousState: prev, eventId: eventId, stamp: stateEntity.hlc)
        returning = nil
        reviewedInSession += 1
        applyLocalState(stateEntity, schedule: next)
        sync.requestEditSync()
    }

    /// Immediately reflects a locally committed `cardstate` row in `snapshot` so the next card renders
    /// without waiting for an async full-table GRDB `ValueObservation` re-read.
    private func applyLocalState(_ entity: Entity, schedule: CardSchedule? = nil) {
        var next = snapshot
        if entity.deleted {
            next.states.removeValue(forKey: entity.id)
            next.schedules.removeValue(forKey: entity.id)
        } else {
            next.states[entity.id] = entity
            if let s = schedule ?? CardSchedule(json: entity.data) {
                next.schedules[entity.id] = s
            }
        }
        snapshotVersion &+= 1
        snapshot = next
    }

    /// Immediately reflects a locally committed `card` row in `snapshot`.
    private func applyLocalCard(_ entity: Entity) {
        var next = snapshot
        if entity.deleted {
            if let idx = next.cards.firstIndex(where: { $0.id == entity.id }) {
                next.cards.remove(at: idx)
                next.reviewCards.remove(at: idx)
            }
        } else {
            let rc = ReviewCard(id: entity.id, notebookId: entity.notebookId, sectionId: entity.parentId, data: entity.data)
            if let idx = next.cards.firstIndex(where: { $0.id == entity.id }) {
                next.cards[idx] = entity
                next.reviewCards[idx] = rc
            } else {
                next.cards.append(entity)
                next.reviewCards.append(rc)
            }
        }
        snapshotVersion &+= 1
        snapshot = next
    }

    func undoLastAnswer() throws {
        guard let undo = lastUndo else { return }
        guard let shown = try fetchEntity(undo.stateId), shown.hlc == undo.stamp else { throw Conflict.changed }
        _ = try mutate(shown) { row in
            if let previous = undo.previousState { row = previous } else { row.deleted = true }
        }
        lastUndo = nil
        // The card taken back is the one to answer now, wherever it sorts.
        if undo.stateId != self.shown { returning = undo.stateId }
        reviewedInSession = max(0, reviewedInSession - 1)
    }

    // Validate against the exact version on screen inside the write transaction.
    // Undo is a fresh sync edit, including for a soft deletion.
    func change(_ card: ReviewCard, _ update: (inout Entity) -> Void) throws {
        guard let shown = snapshot.cards.first(where: { $0.id == card.id }), shown.data == card.data else {
            throw Conflict.changed
        }
        let saved = try mutate(shown, update)
        decision = (shown, saved.hlc)
    }

    enum Conflict: LocalizedError {
        case changed
        var errorDescription: String? { "This card changed. Review the latest version before saving." }
    }

    private func mutate(_ shown: Entity, _ update: (inout Entity) -> Void) throws -> Entity {
        let saved = try database.writer.write { db in
            guard var e = try Entity.fetchOne(db, key: shown.id), e.hlc == shown.hlc else { throw Conflict.changed }
            update(&e)
            e.hlc = database.hlc.now()
            e.dirty = true
            try e.save(db)
            return e
        }
        if saved.kind == .cardstate { applyLocalState(saved) }
        else if saved.kind == .card { applyLocalCard(saved) }
        sync.requestEditSync()
        return saved
    }

    func undoDecision() throws -> String? {
        guard let decision else { return nil }
        var current = decision.before
        current.hlc = decision.stamp
        _ = try mutate(current) { $0 = decision.before }
        self.decision = nil
        return current.id
    }

    func decide(_ card: ReviewCard, status: String, request: String? = nil) throws {
        guard !card.isDraft else { throw Conflict.changed }
        try change(card) { row in
            row.data["status"] = .string(status)
            row.data["feedback"] = request.map(JSONValue.string)
            if status == "approved" { row.data["revisionOf"] = nil }
        }
    }

    func edit(_ card: ReviewCard, data: JSONValue) throws -> ReviewCard {
        guard let original = try fetchEntity(card.id), !original.deleted, original.data == card.data else { throw Conflict.changed }
        let saved = try mutate(original) { $0.data = data }
        return ReviewCard(id: card.id, notebookId: card.notebookId, sectionId: card.sectionId, data: saved.data)
    }

    func setStatus(cardId: String, status: String) throws {
        guard var e = try fetchEntity(cardId) else { return }
        e.data["status"] = .string(status)
        let saved = try database.save([e])
        if let first = saved.first { applyLocalCard(first) }
        sync.requestEditSync()
    }

    func remove(_ id: String) throws {
        guard let shown = try fetchEntity(id), !shown.deleted else { return }
        _ = try mutate(shown) { $0.deleted = true }
    }

    private func fetchEntity(_ id: String) throws -> Entity? {
        try database.writer.read { db in try Entity.fetchOne(db, key: id) }
    }

    @discardableResult
    func createCard(notebookId: String, front: String, back: String, type: String = "basic", suspended: Bool = false, quote: String = "", cite: String = "") throws -> String {
        let id = MacLibraryModel.nanoid()
        let now = Self.clock()
        var card = Entity(
            id: id,
            kind: .card,
            notebookId: notebookId,
            parentId: "",
            data: .object([
                "type": .string(type),
                "front": .string(front),
                "back": .string(back),
                "status": .string("approved"),
                "createdAt": .int(now),
            ]),
            hlc: "",
            deleted: false,
            dirty: true
        )
        card.data["suspended"] = .bool(suspended)
        if !quote.isEmpty || !cite.isEmpty {
            card.data["source"] = .object(["quote": .string(quote), "cite": .string(cite)])
        }
        let saved = try database.save([card])
        if let first = saved.first { applyLocalCard(first) }
        sync.requestEditSync()
        return id
    }
}

extension ReviewCard {
    var isDraft: Bool { data["drafting"] != nil && data["drafting"] != .null && data["drafting"]?.bool != false }
    var changeRequest: String { data["feedback"]?.string ?? "" }
    var needsApproval: Bool { status == "pending" && !isDraft && changeRequest.isEmpty }
    var sourceQuote: String { data["source"]?["quote"]?.string ?? data["sourceQuote"]?.string ?? "" }
    var verdicts: [String] { data["warnings"]?.array?.compactMap(\.string) ?? [] }
    var issues: [String] {
        verdicts + Cards.checks(type: type, front: front, back: back, sourceQuote: sourceQuote, why: data["why"]?.string)
    }
}
