import Foundation
import GRDB
import Observation

/// Today on the iPad (plan 6.5, the 3.6 adapter): the day's study plan worked out on this device
/// as src/lib/daily-session.ts does (PadModel `Today.plan`), with what's done or skipped kept for
/// the day in this device's meta (`daily-session:<date>`, as the web keeps it), and the newest
/// place another device left (`Today.remoteSession`) as a separate, opt-in Continue.
@MainActor @Observable
final class TodayModel {
    private(set) var plan: JSONValue = .null
    private(set) var remote: JSONValue?
    private(set) var loaded = false
    /// Per practice activity, the course's own untried problem page to open (corpus first, as the web's
    /// findPracticeProblem in src/lib/transfer-practice.ts); none: the Mac writes a new one.
    private(set) var practicePages: [String: (notebookId: String, sectionId: String)] = [:]

    @ObservationIgnored private let database: AppDatabase
    @ObservationIgnored private let sync: SyncEngine
    @ObservationIgnored private var lastRefreshKey: (dateKey: String, newPerDay: Int, newestHlc: String, count: Int)?

    init(database: AppDatabase, sync: SyncEngine) {
        self.database = database
        self.sync = sync
    }

    var activities: [DailyActivity] { (plan["activities"]?.array ?? []).map(DailyActivity.init(json:)) }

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
        // Notebooks inside each course folder (any depth), books aside (`courseNotebooks`).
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
        if !all.isEmpty {
            let chunkSize = 400
            var start = 0
            while start < all.count {
                let end = min(start + chunkSize, all.count)
                let slice = Array(all[start..<end])
                let placeholders = Array(repeating: "?", count: slice.count).joined(separator: ",")
                for row in try Row.fetchAll(db, sql: """
                    SELECT id, notebookId, json_extract(data, '$.html.concept') AS concept FROM entity
                    WHERE kind = 'section' AND deleted = 0 AND notebookId IN (\(placeholders))
                    """, arguments: StatementArguments(slice)) {
                    let nb: String = row["notebookId"]
                    guard let concept = row["concept"] as String?, !concept.isEmpty else { continue }
                    sections[nb, default: []].append((row["id"], concept))
                }
                start = end
            }
            for nb in sections.keys {
                sections[nb]?.sort { $0.id < $1.id }
            }
        }
        let cards = try Entity.fetchAll(db, sql: "SELECT * FROM entity WHERE kind = 'card' AND deleted = 0 ORDER BY id")
            .map { ReviewCard(id: $0.id, notebookId: $0.notebookId, sectionId: $0.parentId, data: $0.data) }
        let states = try Entity.fetchAll(db, sql: "SELECT * FROM entity WHERE kind = 'cardstate' AND deleted = 0")
        return DailyInputs(courses: courses, notebooks: notebooks, study: study, conceptSections: sections, cards: cards,
                           states: Dictionary(states.compactMap { e in CardSchedule(json: e.data).map { (e.id, $0) } }, uniquingKeysWith: { a, _ in a }))
    }

    /// Works the plan out again (opening Today, coming back to it, after sync).
    /// Runs the heavy read + planning inside a concurrent read transaction so ink saves and sync are never blocked,
    /// and skips recomputation when no entity has changed since the last refresh for the same day.
    func refresh(newPerDay: Int) async {
        let now = Self.clock()
        let dateKey = Today.dateKey(now)
        let device = database.device
        let cachedKey = lastRefreshKey
        let computed = try? await database.writer.read { db -> (stamp: (String, Int, String, Int), plan: JSONValue, saved: JSONValue?, remote: JSONValue?, practice: [String: (notebookId: String, sectionId: String)])? in
            // O(1) seek via entity_hlc index + fast count check: skip full scan when store hasn't changed.
            let newestHlc = (try String.fetchOne(db, sql: "SELECT hlc FROM entity ORDER BY hlc DESC LIMIT 1")) ?? ""
            let count = (try Int.fetchOne(db, sql: "SELECT count(*) FROM entity")) ?? 0
            let stamp = (dateKey, newPerDay, newestHlc, count)
            if let c = cachedKey, c.dateKey == dateKey && c.newPerDay == newPerDay && c.newestHlc == newestHlc && c.count == count {
                return nil
            }
            let input = Today.withRecall(try Self.inputs(db), now: now)
            let saved = try AppDatabase.meta(db, Self.key(dateKey))
            let plan = Today.merge(Today.plan(input, now: now, newPerDay: newPerDay), saved: saved, now: now)
            let rows = try Entity.fetchAll(db, sql: "SELECT * FROM entity WHERE kind = 'presence' ORDER BY id")
                .map { Today.PresenceRow(id: $0.id, notebookId: $0.notebookId, deleted: $0.deleted, data: $0.data) }
            var practice: [String: (notebookId: String, sectionId: String)] = [:]
            for a in (plan["activities"]?.array ?? []).map(DailyActivity.init(json:)) where a.kind == "practice" {
                guard let concept = a.json["conceptId"]?.string else { continue }
                let record = input.study[a.courseId]?.first { !$0.deleted && $0.data["concept"]?.string == concept }?.data
                if let page = try Self.untriedProblem(db, notebooks: input.notebooks[a.courseId] ?? [], concept: concept, exam: a.json["examMode"] == .bool(true), record: record) { practice[a.id] = page }
            }
            return (stamp, plan, saved, Today.remoteSession(rows, me: device, now: now), practice)
        }
        if let result = computed {
            if result.plan != result.saved {
                try? await database.writer.write { db in try AppDatabase.setMeta(db, Self.key(dateKey), result.plan) }
            }
            (plan, remote, practicePages) = (result.plan, result.remote, result.practice)
            lastRefreshKey = (result.stamp.0, result.stamp.1, result.stamp.2, result.stamp.3)
        }
        loaded = true
    }

    /// Marks an activity started, done or skipped for today; done is logged as the web logs it.
    func mark(_ activity: DailyActivity, _ status: String) {
        let now = Self.clock()
        let next = Today.mark(plan, id: activity.id, status: status, now: now)
        let key = Self.key(next["dateKey"]?.string ?? Today.dateKey(now))
        plan = next
        lastRefreshKey = nil
        try? database.writer.write { db in try AppDatabase.setMeta(db, key, next) }
        if status == "done" {
            let event = PadEvent(id: UUID().uuidString.lowercased(), notebookId: activity.courseId, sectionId: nil, type: "daily_activity_completed", t: now,
                                 device: database.device, data: .object(["kind": .string(activity.kind), "id": .string(activity.id)]), synced: false)
            try? database.log(event)
            sync.requestSync(reason: "today")
        }
    }

    /// The course's first problem page about `concept` with no ink yet: one written for a gap still
    /// open on the concept's `record`, then tutorial and past-paper pages before generated ones
    /// (practice, follow-ups), with an exam near those with marks first. A page whose gaps are all
    /// closed, or whose delayed check is over, isn't offered (src/lib/study-file.ts practiceOver).
    nonisolated static func untriedProblem(_ db: Database, notebooks: [String], concept: String, exam: Bool, record: JSONValue? = nil) throws -> (notebookId: String, sectionId: String)? {
        guard !notebooks.isEmpty else { return nil }
        let openGaps = Set((record?["gaps"]?.array ?? []).filter { ($0["closedAt"]?.jsNumber ?? 0) == 0 }.compactMap { $0["id"]?.string })
        let marks = Array(repeating: "?", count: notebooks.count).joined(separator: ",")
        var found: [(nb: String, id: String, aimed: Bool, generated: Bool, marked: Bool, order: Double)] = []
        for e in try Entity.fetchAll(db, sql: "SELECT * FROM entity WHERE kind = 'section' AND deleted = 0 AND json_extract(data, '$.kind') = 'problem' AND notebookId IN (\(marks))", arguments: StatementArguments(notebooks)) {
            guard ConceptContext.conceptOf(e.data) == concept else { continue }
            let targets = (e.data["targetGaps"]?.array ?? []).compactMap(\.string)
            let aimed = targets.contains { openGaps.contains($0) }
            if let check = e.data["followUp"], check != .null {
                guard FollowUps.isActive(record?["followUps"]?.array?.first { $0["id"]?.string == check["checkId"]?.string }) else { continue }
            } else if !targets.isEmpty && !aimed { continue }
            let inked = try Bool.fetchOne(db, sql: "SELECT EXISTS(SELECT 1 FROM entity WHERE kind = 'stroke' AND deleted = 0 AND \(FoldRow.onPage))", arguments: StatementArguments(FoldRow.onPage(e.id))) ?? false
            if inked { continue }
            let generated = e.data["transferMeta"].map { $0 != .null } == true || e.data["followUp"].map { $0 != .null } == true
                || (e.data["tags"]?.array ?? []).contains(.string("practice"))
            found.append((e.notebookId, e.id, aimed, generated, e.data["marks"]?.jsNumber != nil, e.data["order"]?.jsNumber ?? 0))
        }
        found.sort { a, b in
            if a.aimed != b.aimed { return a.aimed }
            if a.generated != b.generated { return !a.generated }
            if exam && a.marked != b.marked { return a.marked }
            if a.order != b.order { return a.order < b.order }
            return a.id < b.id
        }
        return found.first.map { ($0.nb, $0.id) }
    }

    /// Where an activity goes on the iPad (the per-device route adapter, plan 3.6): a notebook page,
    /// a course notebook for exam preparation, or a reason it stays elsewhere.
    enum Destination: Equatable {
        case notebook(String, RouteTarget?)
        case phone(String)
        case mac(String)
    }

    func destination(_ a: DailyActivity, library: LibraryModel) -> Destination {
        if let nb = a.notebookId, library.notebook(nb) != nil {
            return .notebook(nb, a.sectionId.map { RouteTarget(sectionId: $0) })
        }
        switch a.kind {
        case "cards":
            return .phone("Review these cards on your iPhone.")
        case "exam-prep":
            // An existing paper or course notebook to practise in; making new ones is the Mac's.
            let inCourse = library.snapshot.notebooks.filter { nb in
                !nb.onShelf && Library.folderPath(nb.folderId ?? "", folders: library.folderMap).contains { $0.id == a.courseId }
            }
            if let paper = inCourse.first(where: \.isExam) ?? inCourse.first { return .notebook(paper.id, nil) }
            return .mac("Prepare on your Mac: it makes the practice papers.")
        case "follow-up":
            return .mac("Your Mac makes this check's fresh problem; it appears here once made.")
        case "practice":
            if let page = practicePages[a.id] { return .notebook(page.notebookId, RouteTarget(sectionId: page.sectionId)) }
            return .mac("Your Mac writes a practice problem in a new setting; it appears here once made.")
        case "diagnostic":
            return .mac("Your Mac runs this diagnostic; its exercise for the gap it finds appears here.")
        default:
            return .mac("Open this course on your Mac.")
        }
    }

    /// The other device's session restored as far as this iPad can: notebook, page and offset;
    /// what can't come back (a lecture, a deleted page) is named.
    func resolveRemote(library: LibraryModel) async -> (notebookId: String?, target: RouteTarget?, notice: String?)? {
        guard let remote else { return nil }
        let notebookId = remote["notebookId"]?.string ?? ""
        let sections = (try? await database.writer.read { db in try AppDatabase.liveSections(db, notebookId: notebookId).map(\.id) }) ?? []
        let facts = Today.SessionFacts(notebookExists: library.notebook(notebookId) != nil, sections: sections, chatExists: true, lectureReachable: false)
        let restore = Today.restore(remote, facts: facts)
        let target = restore["sectionId"]?.string.map { RouteTarget(sectionId: $0, offsetY: restore["offsetY"]?.double ?? 0) }
        return (restore["notebookId"]?.string, target, Today.restoreNotice(restore))
    }
}
