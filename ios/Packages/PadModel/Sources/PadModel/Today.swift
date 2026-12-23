import Foundation

// Today's study session (src/lib/daily-session.ts `planActivities`, `mergePlan`), resuming another
// device's session (src/lib/study-session.ts `pickRemoteSession`, `resolveSessionRestore`,
// `restoreNotice`) and follow-up attempts (src/lib/follow-ups.ts `applyAttempt`). Goldens:
// tests/golden/today.golden.ts. Activities and sessions stay JSON (`JSONValue`) so a plan saved by
// one runtime reads the same in the other.

/// One thing to do today (`DailyActivity`), over its JSON.
public struct DailyActivity: Sendable, Hashable, Identifiable {
    public var json: JSONValue
    public init(json: JSONValue) { self.json = json }

    public var id: String { json["id"]?.string ?? "" }
    public var kind: String { json["kind"]?.string ?? "" }
    public var courseId: String { json["courseId"]?.string ?? "" }
    public var courseCode: String { json["courseCode"]?.string ?? "" }
    public var title: String { json["title"]?.string ?? "" }
    public var reason: String { json["reason"]?.string ?? "" }
    public var estimatedMinutes: Int { Int(json["estimatedMinutes"]?.int ?? 0) }
    /// pending, active, done or skipped.
    public var status: String { json["status"]?.string ?? "pending" }
    public var route: String { json["target"]?["route"]?.string ?? "/" }
    public var notebookId: String? { json["target"]?["notebookId"]?.string }
    public var sectionId: String? { json["target"]?["sectionId"]?.string }
    public var checkId: String? { json["target"]?["checkId"]?.string }
}

/// What a day's plan is worked out from (`DailyInputs`).
public struct DailyInputs: Sendable {
    public struct Course: Sendable { public var id: String; public var deleted: Bool; public var data: JSONValue
        public init(id: String, deleted: Bool, data: JSONValue) { (self.id, self.deleted, self.data) = (id, deleted, data) } }
    public struct Study: Sendable { public var id: String; public var deleted: Bool; public var data: JSONValue
        public init(id: String, deleted: Bool, data: JSONValue) { (self.id, self.deleted, self.data) = (id, deleted, data) } }
    public var courses: [Course]
    /// Each course's notebooks (ids).
    public var notebooks: [String: [String]]
    public var study: [String: [Study]]
    /// Per notebook, its live sections that are a concept's page (id, concept).
    public var conceptSections: [String: [(id: String, concept: String)]]
    /// Live cards, in id order.
    public var cards: [ReviewCard]
    public var states: [String: CardSchedule]
    /// Per course, each concept's card recall now (Priority.cardMastery); empty: dialogues only.
    public var recall: [String: [String: Double]]

    public init(courses: [Course], notebooks: [String: [String]], study: [String: [Study]], conceptSections: [String: [(id: String, concept: String)]],
                cards: [ReviewCard], states: [String: CardSchedule], recall: [String: [String: Double]] = [:]) {
        (self.courses, self.notebooks, self.study, self.conceptSections, self.cards, self.states, self.recall) = (courses, notebooks, study, conceptSections, cards, states, recall)
    }
}

public enum Today {
    static let day: Int64 = 86_400_000

    /// `dateKey`: the local calendar day, "2026-12-07".
    public static func dateKey(_ now: Int64, zone: TimeZone = .current) -> String {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = zone
        let c = cal.dateComponents([.year, .month, .day], from: Date(timeIntervalSince1970: Double(now) / 1000))
        return String(format: "%04d-%02d-%02d", c.year ?? 0, c.month ?? 0, c.day ?? 0)
    }

    private static func sortedById<T>(_ xs: [T], _ id: (T) -> String) -> [T] {
        xs.sorted { Library.codeUnitCompare(id($0), id($1)) < 0 }
    }

    /// `Date.parse` for the ISO dates assessments carry; nil for what JavaScript reads as NaN.
    public static func parseDate(_ s: String) -> Int64? {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let d = f.date(from: s) { return Int64((d.timeIntervalSince1970 * 1000).rounded()) }
        f.formatOptions = [.withInternetDateTime]
        if let d = f.date(from: s) { return Int64((d.timeIntervalSince1970 * 1000).rounded()) }
        f.formatOptions = [.withFullDate]
        if let d = f.date(from: s) { return Int64((d.timeIntervalSince1970 * 1000).rounded()) }
        return nil
    }

    /// `dueFollowUps`: the delayed checks due by `now`, oldest first.
    public static func dueFollowUps(_ rows: [JSONValue], now: Int64) -> [(concept: String, check: JSONValue)] {
        let all = rows.flatMap { r in
            (r["followUps"]?.array ?? []).filter { c in
                let s = c["status"]?.string
                return (s == "scheduled" || s == "ready") && (c["dueAt"]?.double ?? .infinity) <= Double(now)
            }.map { (concept: r["concept"]?.string ?? "", check: $0) }
        }
        return all.enumerated().sorted { a, b in
            let x = a.element.check["dueAt"]?.double ?? 0, y = b.element.check["dueAt"]?.double ?? 0
            return x != y ? x < y : a.offset < b.offset
        }.map(\.element)
    }

    private static func activity(_ fields: [String: JSONValue]) -> DailyActivity {
        var o = fields
        o["status"] = .string("pending")
        return DailyActivity(json: .object(o))
    }

    static let diagnosticCooldown: Double = 7 * 86_400_000
    static let practiceStale: Double = 4 * 86_400_000
    static let heavyDueCards = 30

    /// `encodeURIComponent`.
    static func encodeURIComponent(_ s: String) -> String {
        var allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()")
        allowed.remove(charactersIn: "")
        return s.addingPercentEncoding(withAllowedCharacters: allowed) ?? s
    }

    private struct Candidate { var courseId: String; var code: String; var concept: String; var priority: Double; var mastery: Double?; var open: Int; var exam: Bool }

    private static func rank(_ a: Candidate, _ b: Candidate) -> Bool {
        if a.priority != b.priority { return a.priority > b.priority }
        let c = Library.codeUnitCompare(a.courseId, b.courseId)
        if c != 0 { return c < 0 }
        return Library.codeUnitCompare(a.concept, b.concept) < 0
    }

    /// `planActivities`: the day's activities in order — follow-up checks, a diagnostic, due cards,
    /// the concept with the most open gaps, practice in a new setting, exam preparation — or one
    /// onboarding step when there's nothing.
    public static func plan(_ input: DailyInputs, now: Int64, newPerDay: Int = 20, zone: TimeZone = .current) -> [DailyActivity] {
        let courses = sortedById(input.courses.filter { !$0.deleted && ($0.data["course"]?.object != nil) }, \.id)
        let cardsByNotebook = Dictionary(grouping: input.cards, by: \.notebookId)
        let introducedToday = Cards.introducedToday(input.states.values, now: now, zone: zone)
        var followUps: [DailyActivity] = [], due: [DailyActivity] = [], gaps: [DailyActivity] = [], exams: [DailyActivity] = []
        var diagnosable: [Candidate] = [], practicable: [Candidate] = []
        var gapLists: [(course: DailyInputs.Course, code: String, nbs: [String], open: [(concept: String, open: Int, reopened: Bool)])] = []
        var dueCards = 0
        for course in courses {
            let code = course.data["course"]?["code"]?.string ?? ""
            let nbs = sortedById(input.notebooks[course.id] ?? [], { $0 })
            let study = sortedById((input.study[course.id] ?? []).filter { !$0.deleted }, \.id)
            let dueChecks = dueFollowUps(study.map(\.data), now: now)
            for (concept, check) in dueChecks {
                let correctedAt = check["correctedAt"]?.double ?? 0
                let days = max(1, Int(jsRound((Double(now) - correctedAt) / Double(day))))
                let checkId = check["id"]?.string ?? ""
                let target: JSONValue
                if let nb = check["notebookId"]?.string, !nb.isEmpty {
                    let sec = check["sectionId"]?.string ?? "undefined"
                    target = .object(["route": .string("/notebook?id=\(nb)#section-\(sec)"), "notebookId": .string(nb), "sectionId": check["sectionId"] ?? .null, "checkId": .string(checkId)])
                } else {
                    target = .object(["route": .string("/sources?course=\(course.id)"), "checkId": .string(checkId)])
                }
                followUps.append(activity(["id": .string("fu:\(checkId)"), "kind": "follow-up", "courseId": .string(course.id), "courseCode": .string(code),
                                           "conceptId": .string(concept), "title": .string("\(code) · Check on \(concept)"),
                                           "reason": .string("Misconception check due (\(days) days since corrected)"), "estimatedMinutes": 10, "target": target]))
            }
            var deck: [ReviewCard] = []
            if let direct = cardsByNotebook[course.id] { deck.append(contentsOf: direct) }
            for nb in nbs {
                if let cs = cardsByNotebook[nb] { deck.append(contentsOf: cs) }
            }
            if deck.count > 1 && nbs.count > 0 {
                deck.sort { Library.codeUnitCompare($0.id, $1.id) < 0 }
            }
            let counts = Cards.queue(deck, states: input.states, now: now, newPerDay: newPerDay, introducedToday: introducedToday, zone: zone).counts
            dueCards += counts.due
            let n = counts.due + counts.fresh
            if n > 0 {
                due.append(activity(["id": .string("cards:\(course.id)"), "kind": "cards", "courseId": .string(course.id), "courseCode": .string(code),
                                     "title": .string("\(code) · Review cards"), "reason": .string("\(counts.due) due\(counts.fresh > 0 ? ", \(counts.fresh) new" : "")"),
                                     "estimatedMinutes": .int(Int64(min(15, max(3, Int((Double(n) * 0.5).rounded(.up)))))), "target": .object(["route": "/cards"])]))
            }
            let open = study.map { r -> (concept: String, open: Int, reopened: Bool) in
                let reopened = r.data["reopened"].map { $0 != .null && $0 != .bool(false) } ?? false
                return (r.data["concept"]?.string ?? "", ConceptContext.openItems(r.data["gaps"]).count, reopened)
            }.filter { $0.open > 0 || $0.reopened }
                .enumerated().sorted { $0.element.open != $1.element.open ? $0.element.open > $1.element.open : $0.offset < $1.offset }.map(\.element)
            gapLists.append((course, code, nbs, open))
            let assessments = (course.data["course"]?["assessments"]?.array ?? []).compactMap { a -> (a: JSONValue, at: Int64)? in
                let start: String = a["start"]?.string ?? a["start"].map { "\($0)" } ?? ""
                guard let at = parseDate(start), at > now, at - now <= 14 * day else { return nil }
                return (a, at)
            }.enumerated().sorted { $0.element.at != $1.element.at ? $0.element.at < $1.element.at : $0.offset < $1.offset }.map(\.element)
            let soon = assessments.first
            if let soon {
                let title = soon.a["title"]?.string ?? ""
                let days = Int((Double(soon.at - now) / Double(day)).rounded(.up))
                exams.append(activity(["id": .string("exam:\(course.id):\(soon.a["key"]?.string ?? "")"), "kind": "exam-prep", "courseId": .string(course.id), "courseCode": .string(code),
                                       "title": .string("\(code) · Prepare for \(title)"), "reason": .string("\(title) in \(days) days"),
                                       "estimatedMinutes": 25, "target": .object(["route": .string("/sources?course=\(course.id)")])]))
            }
            // Diagnostic and practice candidates: the course's concepts, by priority.
            let courseData = course.data["course"] ?? .null
            let concepts = courseData["concepts"]?.array ?? []
            if concepts.isEmpty { continue }
            let imp = Priority.importance(courseData)
            var records: [String: JSONValue] = [:]
            for r in study { records[r.data["concept"]?.string ?? ""] = r.data }
            let recall = input.recall[course.id] ?? [:]
            let checkDue = Set(dueChecks.map(\.concept))
            for c in concepts {
                guard let id = c["id"]?.string else { continue }
                let d = records[id]
                let mastery = ConceptContext.blend(recall[id], ConceptContext.dialogueMastery(d))
                let priority = (imp[id] ?? 0) * Priority.urgency(c, course: courseData, now: now, zone: zone) * (1 - (mastery ?? 0))
                let openGaps = d.map { ConceptContext.openItems($0["gaps"]).count } ?? 0
                let cand = Candidate(courseId: course.id, code: code, concept: id, priority: priority, mastery: mastery, open: openGaps, exam: soon != nil)
                let lately = (d?["diagnostics"]?.array ?? []).contains { Double(now) - ($0["at"]?.jsNumber ?? -.infinity) < diagnosticCooldown }
                if (mastery == nil || mastery! < ConceptContext.solid) && openGaps >= 2 && !lately { diagnosable.append(cand) }
                let ready = (mastery != nil && mastery! >= ConceptContext.solid) || d?["satisfied"]?["ai"] == .bool(true)
                let settled = d == nil || Double(now) - (d?["updatedAt"]?.jsNumber ?? .nan) > practiceStale || !checkDue.contains(id)
                if ready && settled { practicable.append(cand) }
            }
        }
        func pct(_ m: Double?) -> String { m.map { "mastery \(Int64(jsRound($0 * 100)))%" } ?? "not yet measured" }
        var diagnostics: [DailyActivity] = []
        var taken = Set<String>()
        if let d = diagnosable.sorted(by: rank).first {
            taken.insert("\(d.courseId)|\(d.concept)")
            diagnostics.append(activity(["id": .string("diag:\(d.courseId):\(d.concept)"), "kind": "diagnostic", "courseId": .string(d.courseId), "courseCode": .string(d.code),
                                         "conceptId": .string(d.concept), "title": .string("\(d.code) · Diagnose \(d.concept)"),
                                         "reason": .string("\(d.open) open gaps, \(pct(d.mastery)): find the one underneath"), "estimatedMinutes": 10,
                                         "target": .object(["route": .string("/sources?course=\(d.courseId)&tool=diagnostic&concept=\(encodeURIComponent(d.concept))")])]))
        }
        for g in gapLists {
            guard let top = g.open.first(where: { !taken.contains("\(g.course.id)|\($0.concept)") }) else { continue }
            taken.insert("\(g.course.id)|\(top.concept)")
            var ref: (notebookId: String, sectionId: String)?
            for nb in g.nbs {
                if let s = (input.conceptSections[nb] ?? []).first(where: { $0.concept == top.concept }) { ref = (nb, s.id); break }
            }
            let target: JSONValue = ref.map { .object(["route": .string("/notebook?id=\($0.notebookId)#section-\($0.sectionId)"), "notebookId": .string($0.notebookId), "sectionId": .string($0.sectionId)]) }
                ?? .object(["route": .string("/sources?course=\(g.course.id)")])
            gaps.append(activity(["id": .string("gap:\(g.course.id):\(top.concept)"), "kind": "recite-gap", "courseId": .string(g.course.id), "courseCode": .string(g.code),
                                  "conceptId": .string(top.concept), "title": .string("\(g.code) · Work on \(top.concept)"),
                                  "reason": .string(top.reopened && top.open == 0 ? "New material since you studied it" : "\(top.open) open gap\(top.open == 1 ? "" : "s")"),
                                  "estimatedMinutes": 15, "target": target]))
        }
        let practiceMax = dueCards > heavyDueCards ? 1 : 2
        let practice = practicable.sorted(by: rank).filter { !taken.contains("\($0.courseId)|\($0.concept)") }.prefix(practiceMax).map { c -> DailyActivity in
            var f: [String: JSONValue] = ["id": .string("practice:\(c.courseId):\(c.concept)"), "kind": "practice", "courseId": .string(c.courseId), "courseCode": .string(c.code),
                                          "conceptId": .string(c.concept), "title": .string("\(c.code) · Practise \(c.concept)"),
                                          "reason": .string("\(c.mastery.flatMap { $0 >= ConceptContext.solid ? "Solid (\(Int64(jsRound($0 * 100)))%)" : nil } ?? "You explained it"): try it somewhere new\(c.exam ? ", exam style" : "")"),
                                          "estimatedMinutes": 15,
                                          "target": .object(["route": .string("/sources?course=\(c.courseId)&tool=practice&concept=\(encodeURIComponent(c.concept))\(c.exam ? "&exam=1" : "")")])]
            if c.exam { f["examMode"] = .bool(true) }
            return activity(f)
        }
        let all = followUps + diagnostics + due + gaps + Array(practice) + exams
        if !all.isEmpty { return all }
        let first = courses.first
        return [activity(["id": "onboarding", "kind": "onboarding", "courseId": .string(first?.id ?? ""), "courseCode": .string(first?.data["course"]?["code"]?.string ?? ""),
                          "title": .string(first != nil ? "Scan your course folder and make this week's Overview" : "Make a course: a folder of its files"),
                          "reason": "Nothing to review yet", "estimatedMinutes": 10, "target": .object(["route": .string(first.map { "/sources?course=\($0.id)" } ?? "/")])])]
    }

    /// The inputs with each course's card recall by concept now (Priority.cardMastery, as the web's
    /// buildDailySession does with priority.ts mastery): the cards in the course folder and its notebooks.
    public static func withRecall(_ input: DailyInputs, now: Int64) -> DailyInputs {
        var out = input
        let byNotebook = Dictionary(grouping: input.cards, by: \.notebookId)
        for course in input.courses where !course.deleted {
            let concepts = course.data["course"]?["concepts"]?.array ?? []
            guard !concepts.isEmpty else { continue }
            let deck = ([course.id] + (input.notebooks[course.id] ?? [])).flatMap { byNotebook[$0] ?? [] }
            guard !deck.isEmpty else { continue }
            out.recall[course.id] = Priority.cardMastery(concepts: concepts, cards: deck, states: input.states, now: now).mapValues(\.mastery)
        }
        return out
    }

    /// `mergePlan`: today's plan with what's already done or skipped today kept. `saved` is the
    /// stored plan (`{dateKey, createdAt, activities}`) or nil.
    public static func merge(_ activities: [DailyActivity], saved: JSONValue?, now: Int64, zone: TimeZone = .current) -> JSONValue {
        let savedActivities = saved?["activities"]?.array ?? []
        var was: [String: JSONValue] = [:]
        var order: [String] = []
        for a in savedActivities {
            let id = a["id"]?.string ?? ""
            if was[id] == nil { order.append(id) }
            was[id] = a
        }
        var list: [JSONValue] = activities.map { a in
            guard let w = was[a.id] else { return a.json }
            var o = a.json
            o["status"] = w["status"] ?? .null
            if let c = w["completedAt"], c != .null, c.double != 0 { o["completedAt"] = c }
            return o
        }
        let ids = Set(activities.map(\.id))
        for id in order where !ids.contains(id) {
            let w = was[id]!
            if w["status"]?.string == "done" || w["status"]?.string == "skipped" { list.append(w) }
        }
        return .object(["dateKey": .string(dateKey(now, zone: zone)), "createdAt": saved?["createdAt"] ?? .int(now), "activities": .array(list)])
    }

    /// `markActivity`: one activity started, done or skipped; starting one puts any other active one back.
    public static func mark(_ plan: JSONValue, id: String, status: String, now: Int64) -> JSONValue {
        var p = plan
        p["activities"] = .array((plan["activities"]?.array ?? []).map { a in
            var o = a
            if a["id"]?.string == id {
                o["status"] = .string(status)
                if status == "done" { o["completedAt"] = .int(now) }
            } else if a["status"]?.string == "active" && status == "active" {
                o["status"] = "pending"
            }
            return o
        })
        return p
    }

    // MARK: Resuming another device's session

    public static let sessionPrefix = "session-"
    public static let resumeWindow: Int64 = 12 * 3_600_000
    static let skew: Int64 = 5 * 60_000

    /// A presence row of any sort (its id, notebook, deletion and data).
    public struct PresenceRow: Sendable {
        public var id: String; public var notebookId: String; public var deleted: Bool; public var data: JSONValue
        public init(id: String, notebookId: String, deleted: Bool, data: JSONValue) { (self.id, self.notebookId, self.deleted, self.data) = (id, notebookId, deleted, data) }
    }

    /// `pickRemoteSession`: the newest session another device left within the window — its own
    /// session row, else its place in its presence row (with the chat it pinged). Rows in id order.
    public static func remoteSession(_ rows: [PresenceRow], me: String, now: Int64) -> JSONValue? {
        func fresh(_ at: JSONValue?) -> Bool {
            guard let at = at?.double else { return false }
            return at <= Double(now + skew) && Double(now) - at < Double(resumeWindow)
        }
        var sessions: [JSONValue] = []
        for r in rows {
            let d = r.data
            let isNumber: Bool = { if case .int = d["at"] { return true }; if case .double = d["at"] { return true }; return false }()
            if r.deleted || d["device"]?.string == me || !isNumber || !fresh(d["at"]) { continue }
            let kind = d["deviceKind"]?.string
            if r.id.hasPrefix(sessionPrefix), kind == "session", let nb = d["notebookId"]?.string, !nb.isEmpty {
                sessions.append(d)
            } else if kind == "ipad" || kind == "desktop", !r.notebookId.isEmpty, d["sectionId"] != nil {
                let device = d["device"]?.string
                let ping = rows.first { $0.id == "chatping-\(device ?? "undefined")" && !$0.deleted && $0.notebookId == r.notebookId }
                var o: [String: JSONValue] = ["device": device.map(JSONValue.string) ?? .null, "deviceKind": "session", "sourceDeviceKind": .string(kind!),
                                              "notebookId": .string(r.notebookId), "sectionId": d["sectionId"] ?? .null, "offsetY": d["offsetY"].flatMap { $0 == .null ? nil : $0 } ?? 0,
                                              "chatThreadId": ping?.data["chatThreadId"].flatMap { $0 == .null ? nil : $0 } ?? .null, "at": d["at"]!]
                if device == nil { o.removeValue(forKey: "device") }
                sessions.append(.object(o))
            }
        }
        return sessions.enumerated().sorted { a, b in
            let x = a.element["at"]?.double ?? 0, y = b.element["at"]?.double ?? 0
            return x != y ? x > y : a.offset < b.offset
        }.first?.element
    }

    /// What this device can check about a session's parts.
    public struct SessionFacts: Sendable {
        public var notebookExists: Bool
        /// The notebook's live sections, in order.
        public var sections: [String]
        public var chatExists: Bool
        public var lectureReachable: Bool
        public init(notebookExists: Bool, sections: [String], chatExists: Bool, lectureReachable: Bool) {
            (self.notebookExists, self.sections, self.chatExists, self.lectureReachable) = (notebookExists, sections, chatExists, lectureReachable)
        }
    }

    /// `resolveSessionRestore`: every part of a session that's here, and what isn't.
    public static func restore(_ s: JSONValue, facts: SessionFacts) -> JSONValue {
        func missing(_ part: String, _ reason: String) -> JSONValue { .object(["part": .string(part), "reason": .string(reason)]) }
        guard facts.notebookExists else {
            return .object(["notebookId": .null, "sectionId": .null, "offsetY": 0, "chatThreadId": .null, "lecture": .null, "passage": .null,
                            "missing": .array([missing("notebook", "the notebook was deleted")])])
        }
        var gone: [JSONValue] = []
        var sectionId = s["sectionId"] ?? .null
        var offsetY = s["offsetY"] ?? 0
        if let id = sectionId.string, !id.isEmpty, !facts.sections.contains(id) {
            gone.append(missing("section", "that page was deleted; opened at the first page"))
            sectionId = facts.sections.first.map(JSONValue.string) ?? .null
            offsetY = 0
        }
        var chat = s["chatThreadId"].flatMap { $0 == .null ? nil : $0 } ?? .null
        if let t = chat.string, !t.isEmpty, !facts.chatExists {
            gone.append(missing("chat", "the chat isn't available here (deleted, or offline)"))
            chat = .null
        }
        var lecture = s["lecture"].flatMap { $0 == .null ? nil : $0 } ?? .null
        if lecture.object != nil, !facts.lectureReachable {
            let title = lecture["title"]?.string.flatMap { $0.isEmpty ? nil : $0 }
            gone.append(missing("lecture", "the lecture recording\(title.map { " \"\($0)\"" } ?? "") isn't reachable from this device"))
            lecture = .null
        }
        var passage = s["selectedPassage"].flatMap { $0 == .null ? nil : $0 } ?? .null
        if passage.object != nil, !facts.sections.contains(passage["sectionId"]?.string ?? "") {
            gone.append(missing("passage", "the selected passage's page was deleted"))
            passage = .null
        }
        return .object(["notebookId": s["notebookId"] ?? .null, "sectionId": sectionId, "offsetY": offsetY, "chatThreadId": chat,
                        "lecture": lecture, "passage": passage, "missing": .array(gone)])
    }

    /// `restoreNotice`: one line naming what didn't come back and what did; nil when all did.
    public static func restoreNotice(_ r: JSONValue) -> String? {
        let missing = r["missing"]?.array ?? []
        guard !missing.isEmpty else { return nil }
        func truthy(_ v: JSONValue?) -> Bool {
            switch v { case .string(let s)?: !s.isEmpty; case .object?: true; case .array?: true; case .int(let i)?: i != 0; case .bool(let b)?: b; default: false }
        }
        let back = [("notebook", r["notebookId"]), ("chat", r["chatThreadId"]), ("lecture", r["lecture"]), ("passage", r["passage"])]
            .filter { truthy($0.1) }.map(\.0).joined(separator: ", ")
        let reasons = missing.map { m -> String in
            let s = m["reason"]?.string ?? ""
            return s.prefix(1).uppercased() + s.dropFirst()
        }.joined(separator: ". ")
        return "\(reasons).\(back.isEmpty ? "" : " Restored: \(back).")"
    }

    // MARK: Follow-up checks

    public static let firstCheckDays: Int64 = 3
    public static let confirmDays: Int64 = 14

    /// `applyAttempt`: a check after an attempt — its outcome, its next check, whether the gap reopens.
    public static func applyAttempt(_ c: JSONValue, at: Int64, hintsUsed: Int, revealedBeforeSubmit: Bool, solved: Bool, note: String?) -> (check: JSONValue, next: JSONValue?, reopen: Bool) {
        let independent = hintsUsed == 0 && !revealedBeforeSubmit
        let outcome = !solved ? "failed" : independent ? "passed" : "assisted"
        var attempt: [String: JSONValue] = ["at": .int(at), "independent": .bool(independent), "hintsUsed": .int(Int64(hintsUsed)),
                                            "revealedBeforeSubmit": .bool(revealedBeforeSubmit), "outcome": .string(outcome)]
        if let note, !note.isEmpty { attempt["note"] = .string(note) }
        var check = c
        check["status"] = .string(outcome)
        check["attempts"] = .array((c["attempts"]?.array ?? []) + [.object(attempt)])
        func again(_ days: Int64) -> JSONValue {
            .object(["id": .string("\(c["id"]?.string ?? "")-\(at)"), "gapId": c["gapId"] ?? .null, "gapText": c["gapText"] ?? .null, "correctedAt": c["correctedAt"] ?? .null,
                     "dueAt": .int(at + days * day), "intervalDays": .int(days), "status": "scheduled", "attempts": .array([])])
        }
        switch outcome {
        case "passed": return (check, (c["intervalDays"]?.double ?? 0) < Double(confirmDays) ? again(confirmDays) : nil, false)
        case "assisted": return (check, again(firstCheckDays), false)
        default: return (check, nil, true)
        }
    }
}

extension JSONValue: ExpressibleByStringLiteral, ExpressibleByIntegerLiteral {
    public init(stringLiteral value: String) { self = .string(value) }
    public init(integerLiteral value: Int64) { self = .int(value) }
}
