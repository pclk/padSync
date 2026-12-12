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
    }

    private(set) var snapshot = Snapshot()
    private(set) var now: Int64 = MacCardsModel.clock()
    var deckNotebookId: String = ""
    var retention: Double = FSRS.defaultRetention
    var newPerDay: Int = 20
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
            }.removeDuplicates().values(in: database.writer)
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

    var deckReviewCards: [ReviewCard] {
        deckNotebookId.isEmpty ? snapshot.reviewCards : snapshot.reviewCards.filter { $0.notebookId == deckNotebookId }
    }

    private struct QueueCacheKey: Equatable {
        let snapshotVersion: Int
        let deckNotebookId: String
        let newPerDay: Int
        let now: Int64
    }
    @ObservationIgnored private var snapshotVersion: Int = 0
    @ObservationIgnored private var cachedQueueKey: QueueCacheKey?
    @ObservationIgnored private var cachedQueueValue: (queue: [QueueItem], counts: QueueCounts)?

    var queueResult: (queue: [QueueItem], counts: QueueCounts) {
        let key = QueueCacheKey(snapshotVersion: snapshotVersion, deckNotebookId: deckNotebookId, newPerDay: newPerDay, now: now)
        if let cached = cachedQueueValue, cachedQueueKey == key { return cached }
        let allIntroduced = Cards.introducedToday(snapshot.schedules.values, now: now)
        let result = Cards.queue(deckReviewCards, states: snapshot.schedules, now: now, newPerDay: newPerDay, introducedToday: allIntroduced)
        cachedQueueKey = key
        cachedQueueValue = result
        return result
    }

    var pendingCards: [ReviewCard] {
        deckReviewCards.filter { $0.status == "pending" }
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
            stateEntity.hlc = database.hlc.now()
            stateEntity.dirty = true
            try stateEntity.save(db)
            try event.insert(db, onConflict: .ignore)
        }
        lastUndo = UndoRecord(stateId: item.stateId, previousState: prev, eventId: eventId)
        reviewedInSession += 1
        sync.requestEditSync()
    }

    func undoLastAnswer() throws {
        guard let undo = lastUndo else { return }
        if var prev = undo.previousState {
            prev.dirty = true
            try database.save([prev])
        } else if var current = try fetchEntity(undo.stateId) {
            current.deleted = true
            try database.save([current])
        }
        lastUndo = nil
        reviewedInSession = max(0, reviewedInSession - 1)
        sync.requestEditSync()
    }

    func setStatus(cardId: String, status: String) throws {
        guard var e = try fetchEntity(cardId) else { return }
        e.data["status"] = .string(status)
        try database.save([e])
        sync.requestEditSync()
    }

    func deleteCard(cardId: String) throws {
        guard var e = try fetchEntity(cardId) else { return }
        e.deleted = true
        try database.save([e])
        sync.requestEditSync()
    }

    func updateCard(cardId: String, front: String, back: String) throws {
        guard var e = try fetchEntity(cardId) else { return }
        e.data["front"] = .string(front)
        e.data["back"] = .string(back)
        try database.save([e])
        sync.requestEditSync()
    }

    private func fetchEntity(_ id: String) throws -> Entity? {
        try database.writer.read { db in try Entity.fetchOne(db, key: id) }
    }

    @discardableResult
    func createCard(notebookId: String, front: String, back: String, type: String = "basic") throws -> String {
        let id = MacLibraryModel.nanoid()
        let now = Self.clock()
        let card = Entity(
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
        try database.save([card])
        sync.requestEditSync()
        return id
    }
}
