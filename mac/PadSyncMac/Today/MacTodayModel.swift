import Foundation
import GRDB
import Observation
import PadData
import PadModel

/// Today's study session on the Mac (src/components/DailySession.tsx, src/lib/daily-session.ts):
/// the day's plan worked out natively with PadModel `Today.plan` from the same rows the iPad reads
/// (ios/PadSync/Today/TodayModel.swift), what's started, done or skipped kept for the day in this
/// device's meta, and the newest place another device left (`Today.remoteSession`) for the
/// "Continue where you were" banner (ResumeBanner.tsx).
@MainActor @Observable
final class MacTodayModel {
    private(set) var plan: JSONValue = .null
    private(set) var remote: JSONValue?
    private(set) var loaded = false

    @ObservationIgnored private let database: AppDatabase
    @ObservationIgnored private let sync: SyncEngine
    @ObservationIgnored private var observation: Task<Void, Never>?
    @ObservationIgnored private var lastKey: String?
    @ObservationIgnored var newPerDay: () -> Int = { 20 }

    init(database: AppDatabase, sync: SyncEngine) {
        self.database = database
        self.sync = sync
        // Courses, notebooks, study records, and cards feed the plan; ink and presence heartbeats don't.
        observation = Task(priority: .utility) { [weak self, database] in
            await Task.yield()
            let stamps = ValueObservation.tracking { db -> String in
                let row = try Row.fetchOne(db, sql: """
                    SELECT count(*) AS c, coalesce(max(hlc), '') AS m FROM entity
                    WHERE kind IN ('folder', 'notebook', 'study', 'card', 'cardstate')
                    """)
                return "\(row?["c"] as Int? ?? 0)|\(row?["m"] as String? ?? "")"
            }.removeDuplicates().values(in: database.writer, bufferingPolicy: .bufferingNewest(1))
            do {
                for try await _ in stamps {
                    guard let self else { break }
                    await self.refresh()
                }
            } catch {}
        }
    }

    deinit { observation?.cancel() }

    var activities: [DailyActivity] { (plan["activities"]?.array ?? []).map(DailyActivity.init(json:)) }
    var left: [DailyActivity] { activities.filter { $0.status != "done" && $0.status != "skipped" } }
    var minutesLeft: Int { left.reduce(0) { $0 + $1.estimatedMinutes } }

    nonisolated static func key(_ dateKey: String) -> String { "daily-session:\(dateKey)" }
    nonisolated static func clock() -> Int64 { Int64(Date.now.timeIntervalSince1970 * 1000) }

    /// Inputs read in one transaction: courses, their notebooks, study records and concept pages, cards.
    nonisolated static func inputs(_ db: Database) throws -> DailyInputs {
        var courses: [DailyInputs.Course] = []
        var parents: [String: String] = [:]
        var folders: [String: LibraryFolder] = [:]
        for row in try Row.fetchAll(db, sql: "SELECT id, data, deleted FROM entity WHERE kind = 'folder'") {
            let data = (try? JSONValue.parse(row["data"] as Data)) ?? .null
            let deleted: Bool = row["deleted"]
            if !deleted {
                parents[row["id"]] = data["folderId"]?.string ?? ""
                folders[row["id"]] = LibraryFolder(id: row["id"], data: data)
            }
            if data["course"]?.object != nil { courses.append(.init(id: row["id"], deleted: deleted, data: data)) }
        }
        // An archived course is over: nothing from it is suggested.
        let archived = Library.archivedFolders(folders)
        courses.removeAll { archived.contains($0.id) }
        var notebooks: [String: [String]] = [:]
        let courseIds = Set(courses.filter { !$0.deleted }.map(\.id))
        for row in try Row.fetchAll(db, sql: "SELECT id, data FROM entity WHERE kind = 'notebook' AND deleted = 0") {
            let data = (try? JSONValue.parse(row["data"] as Data)) ?? .null
            let nb = LibraryNotebook(id: row["id"], data: data)
            guard !nb.onShelf else { continue }
            var seen = Set<String>()
            var at = nb.folderId
            while let id = at, !id.isEmpty, !seen.contains(id) {
                if courseIds.contains(id) { notebooks[id, default: []].append(nb.id) }
                seen.insert(id)
                at = parents[id]
            }
        }
        var study: [String: [DailyInputs.Study]] = [:]
        for row in try Row.fetchAll(db, sql: "SELECT id, notebookId, data, deleted FROM entity WHERE kind = 'study'") {
            guard courseIds.contains(row["notebookId"] as String) else { continue }
            study[row["notebookId"], default: []].append(.init(id: row["id"], deleted: row["deleted"], data: (try? JSONValue.parse(row["data"] as Data)) ?? .null))
        }
        var sections: [String: [(id: String, concept: String)]] = [:]
        let all = Array(Set(notebooks.values.flatMap { $0 }))
        var start = 0
        while start < all.count {
            let slice = Array(all[start..<min(start + 400, all.count)])
            let marks = Array(repeating: "?", count: slice.count).joined(separator: ",")
            for row in try Row.fetchAll(db, sql: """
                SELECT id, notebookId, json_extract(data, '$.html.concept') AS concept FROM entity
                WHERE kind = 'section' AND deleted = 0 AND notebookId IN (\(marks))
                """, arguments: StatementArguments(slice)) {
                guard let concept = row["concept"] as String?, !concept.isEmpty else { continue }
                sections[row["notebookId"], default: []].append((row["id"], concept))
            }
            start += 400
        }
        for nb in sections.keys { sections[nb]?.sort { $0.id < $1.id } }
        let cards = try Entity.fetchAll(db, sql: "SELECT * FROM entity WHERE kind = 'card' AND deleted = 0 ORDER BY id")
            .map { ReviewCard(id: $0.id, notebookId: $0.notebookId, sectionId: $0.parentId, data: $0.data) }
        let states = try Entity.fetchAll(db, sql: "SELECT * FROM entity WHERE kind = 'cardstate' AND deleted = 0")
        return DailyInputs(courses: courses, notebooks: notebooks, study: study, conceptSections: sections, cards: cards,
                           states: Dictionary(states.compactMap { e in CardSchedule(json: e.data).map { (e.id, $0) } }, uniquingKeysWith: { a, _ in a }))
    }

    /// Works the plan out again; the store's observation calls it after each relevant change.
    func refresh() async {
        let now = Self.clock()
        let dateKey = Today.dateKey(now)
        let device = database.device
        let perDay = newPerDay()
        let result = try? await database.writer.read { db -> (plan: JSONValue, saved: JSONValue?, remote: JSONValue?) in
            let input = Today.withRecall(try Self.inputs(db), now: now)
            let saved = try AppDatabase.meta(db, Self.key(dateKey))
            let plan = Today.merge(Today.plan(input, now: now, newPerDay: perDay), saved: saved, now: now)
            let rows = try Entity.fetchAll(db, sql: "SELECT * FROM entity WHERE kind = 'presence' ORDER BY id")
                .map { Today.PresenceRow(id: $0.id, notebookId: $0.notebookId, deleted: $0.deleted, data: $0.data) }
            return (plan, saved, Today.remoteSession(rows, me: device, now: now))
        }
        if let result {
            if result.plan != result.saved {
                try? await database.writer.write { db in try AppDatabase.setMeta(db, Self.key(dateKey), result.plan) }
            }
            plan = result.plan
            remote = result.remote
        }
        loaded = true
    }

    /// Marks an activity started, done or skipped for today; done is logged as the web logs it.
    func mark(_ activity: DailyActivity, _ status: String) {
        let now = Self.clock()
        let next = Today.mark(plan, id: activity.id, status: status, now: now)
        let key = Self.key(next["dateKey"]?.string ?? Today.dateKey(now))
        plan = next
        try? database.writer.write { db in try AppDatabase.setMeta(db, key, next) }
        if status == "done" {
            let event = PadEvent(id: UUID().uuidString.lowercased(), notebookId: activity.courseId, sectionId: nil, type: "daily_activity_completed", t: now,
                                 device: database.device, data: .object(["kind": .string(activity.kind), "id": .string(activity.id)]), synced: false)
            try? database.log(event)
            sync.requestSync(reason: "today")
        }
    }

    // MARK: Resume (ResumeBanner.tsx)

    /// "iPad", "iPhone" or "Mac": where the remote session was left.
    var remoteDeviceName: String {
        switch remote?["sourceDeviceKind"]?.string {
        case "ipad": "iPad"
        case "phone": "iPhone"
        default: "Mac"
        }
    }

    /// "chat, lecture" when the remote session had them open.
    var remoteExtras: [String] {
        guard let r = remote else { return [] }
        var out: [String] = []
        if let c = r["chatThreadId"], c != .null { out.append("chat") }
        if let l = r["lecture"], l != .null { out.append("lecture") }
        if let p = r["selectedPassage"], p != .null { out.append("selection") }
        return out
    }

    /// The session's key, so "Not now" hides this one for the rest of the visit.
    var remoteKey: String? {
        guard let r = remote, let device = r["device"]?.string else { return nil }
        return "\(device):\(r["at"]?.jsNumber ?? 0)"
    }

    /// Where to go to resume it: the notebook and page, when they still exist.
    func resolveRemote(_ remote: JSONValue, notebookExists: Bool) async -> JSONValue {
        let notebookId = remote["notebookId"]?.string ?? ""
        let sections = (try? await database.writer.read { db in try AppDatabase.liveSections(db, notebookId: notebookId).map(\.id) }) ?? []
        var chatExists = false
        if let thread = remote["chatThreadId"]?.string, !thread.isEmpty {
            chatExists = (try? await MacChatClient().getThread(id: thread)) != nil
        }
        return Today.restore(remote, facts: .init(notebookExists: notebookExists, sections: sections,
                                                  chatExists: chatExists, lectureReachable: MacRecording.anchor(remote["lecture"]) != nil))
    }

    /// The page number of the remote session's section in its notebook (1-based), if known.
    func remotePage() async -> Int? {
        guard let remote, let nb = remote["notebookId"]?.string, let sec = remote["sectionId"]?.string else { return nil }
        let ids = (try? await database.writer.read { db in try AppDatabase.liveSections(db, notebookId: nb).map(\.id) }) ?? []
        return ids.firstIndex(of: sec).map { $0 + 1 }
    }
}
