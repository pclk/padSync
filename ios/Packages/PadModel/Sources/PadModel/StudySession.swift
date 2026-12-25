import Foundation

// Resuming another device's session (src/lib/study-session.ts `pickRemoteSession`,
// `resolveSessionRestore`, `restoreNotice`) and follow-up attempts (src/lib/follow-ups.ts
// `applyAttempt`). Goldens: tests/golden/study-session.golden.ts. Sessions stay JSON (`JSONValue`).

public enum StudySession {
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
                     "dueAt": .int(at + days * 86_400_000), "intervalDays": .int(days), "status": "scheduled", "attempts": .array([])])
        }
        switch outcome {
        case "passed": return (check, (c["intervalDays"]?.double ?? 0) < Double(confirmDays) ? again(confirmDays) : nil, false)
        case "assisted": return (check, again(firstCheckDays), false)
        default: return (check, nil, true)
        }
    }

    // MARK: Dates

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
}

extension JSONValue: ExpressibleByStringLiteral, ExpressibleByIntegerLiteral {
    public init(stringLiteral value: String) { self = .string(value) }
    public init(integerLiteral value: Int64) { self = .int(value) }
}
