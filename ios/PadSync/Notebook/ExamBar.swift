import GRDB
import SwiftUI

/// A timed or practice paper in its notebook (plan 7.4, `ExamBar.tsx`): Start, the shared clock
/// (kept on the notebook, so the Mac and a relaunch show the same time), permitted materials,
/// Submit — persisted with the working before it says so — and afterwards the score and what to
/// revisit. Time running out submits it, once, whichever device notices first.
enum ExamWrites {
    static func clock() -> Int64 { Int64(Date.now.timeIntervalSince1970 * 1000) }

    /// Changes the notebook's `exam`, re-read inside the write so another device's change isn't lost.
    static func patch(_ database: AppDatabase, notebookId: String, _ change: (JSONValue, Database) throws -> JSONValue?) throws {
        let rows: [Entity] = try database.writer.read { db in
            guard var nb = try Entity.filter(key: notebookId).fetchOne(db), let exam = nb.data["exam"], exam.object != nil,
                  let next = try change(exam, db) else { return [] }
            nb.data["exam"] = next
            return [nb]
        }
        if !rows.isEmpty { _ = try database.save(rows) }
    }

    static func start(_ database: AppDatabase, notebookId: String) throws {
        try patch(database, notebookId: notebookId) { e, _ in
            guard (e["startedAt"]?.double ?? 0) == 0 else { return nil }
            var x = e
            x["startedAt"] = .int(clock())
            return x
        }
    }

    /// The notebooks inside a course's folder at any depth, books aside; none for a course that is
    /// archived or deleted.
    static func courseNotebooks(_ db: Database, courseId: String) throws -> [String] {
        var folders: [String: LibraryFolder] = [:]
        for row in try Row.fetchAll(db, sql: "SELECT id, data FROM entity WHERE kind = 'folder' AND deleted = 0") {
            folders[row["id"]] = LibraryFolder(id: row["id"], data: (try? JSONValue.parse(row["data"] as Data)) ?? .null)
        }
        guard folders[courseId]?.courseCode != nil, !Library.archivedFolders(folders).contains(courseId) else { return [] }
        return try Row.fetchAll(db, sql: "SELECT id, data FROM entity WHERE kind = 'notebook' AND deleted = 0 ORDER BY id")
            .map { LibraryNotebook(id: $0["id"], data: (try? JSONValue.parse($0["data"] as Data)) ?? .null) }
            .filter { !$0.onShelf && Library.isWithin($0.folderId ?? "", courseId, folders: folders) }
            .map(\.id)
    }

    /// `submitExam`: the time, the grades so far, and the summary of what to revisit.
    static func submit(_ database: AppDatabase, notebookId: String) throws {
        var logged: (courseId: String, mode: String, summary: JSONValue)?
        try patch(database, notebookId: notebookId) { e, db in
            guard (e["submittedAt"]?.double ?? 0) == 0 else { return nil }
            let courseId = e["courseId"]?.string ?? ""
            let course = try Entity.filter(key: courseId).fetchOne(db)
            let labels = Dictionary((course?.data["course"]?["concepts"]?.array ?? []).compactMap { c in c["id"]?.string.map { ($0, c["label"]?.string ?? $0) } },
                                    uniquingKeysWith: { a, _ in a })
            let study = try Entity.fetchAll(db, sql: "SELECT * FROM entity WHERE kind = 'study' AND deleted = 0 AND notebookId = ?", arguments: [courseId])
            let misconceived = Set(study.filter { r in (r.data["gaps"]?.array ?? []).contains { $0["misconception"]?.bool == true && ($0["closedAt"]?.double ?? 0) == 0 } }
                .compactMap { $0.data["concept"]?.string })
            var refs: [String: (notebookId: String, sectionId: String)] = [:]
            let inCourse = try courseNotebooks(db, courseId: courseId)
            for nb in inCourse {
                guard let doc = try Entity.filter(key: nb).fetchOne(db)?.data["doc"]?.string, doc.hasSuffix("/reference") else { continue }
                for row in try Row.fetchAll(db, sql: "SELECT id, json_extract(data, '$.html.concept') AS c FROM entity WHERE kind = 'section' AND deleted = 0 AND notebookId = ? ORDER BY id", arguments: [nb]) {
                    if let c = row["c"] as String?, refs[c] == nil { refs[c] = (nb, row["id"]) }
                }
            }
            let grades = (e["grades"]?.array ?? []).compactMap { g in g["sectionId"]?.string.map { (sectionId: $0, awarded: g["awarded"]?.double ?? 0) } }
            let summary = Exam.summary(e, grades: grades, labels: labels, misconceived: misconceived, refs: refs)
            var x = e
            x["submittedAt"] = .int(clock())
            x["grades"] = e["grades"] ?? .array([])
            x["summary"] = summary
            logged = (courseId, e["mode"]?.string ?? "", summary)
            return x
        }
        if let l = logged {
            try? database.log(PadEvent(id: newId(), notebookId: notebookId, sectionId: nil, type: "exam_submitted", t: clock(), device: database.device,
                                       data: .object(["course": .string(l.courseId), "mode": .string(l.mode), "awarded": l.summary["totalAwarded"] ?? 0,
                                                      "of": l.summary["totalMarks"] ?? 0, "revisit": .int(Int64(l.summary["revisit"]?.array?.count ?? 0))]), synced: false))
        }
    }

    /// `expireIfDue`: submits a timed paper whose time is up. True if it did.
    @discardableResult
    static func expireIfDue(_ database: AppDatabase, notebookId: String, exam: JSONValue?) -> Bool {
        guard let exam, Exam.isActiveTimed(exam), Exam.remainingMs(exam, now: clock()) == 0 else { return false }
        return (try? submit(database, notebookId: notebookId)) != nil
    }
}

struct ExamBarView: View {
    let notebookId: String
    let exam: JSONValue
    let database: AppDatabase
    let sync: SyncEngine
    var openNotebook: (String, RouteTarget?) -> Void
    @State private var now = ExamWrites.clock()
    @State private var materials = false
    @State private var confirm = false
    @State private var review = false
    @State private var error: String?
    /// Folded to a small timer chip so the question has the top of the page (M-166).
    @State private var collapsed = false

    /// Amber under 10 minutes, red under 5: an early, calm warning (L-432).
    static func timeColor(_ left: Int64) -> Color {
        left < 5 * 60_000 ? .red : left < 10 * 60_000 ? Color.warning : .primary
    }

    var body: some View {
        let active = Exam.isActiveTimed(exam)
        if collapsed, active, let left = Exam.remainingMs(exam, now: now) {
            Button { collapsed = false } label: {
                Label(Self.clock(left), systemImage: "timer").monospacedDigit().foregroundStyle(Self.timeColor(left))
                    .padding(.horizontal, 12).padding(.vertical, 6)
            }
            .buttonStyle(.plain)
            .glassEffect(.regular, in: .capsule)
            .accessibilityLabel("\(Self.clock(left)) left. Show the exam bar")
            .accessibilityIdentifier("exam.remaining")
            .task(id: active) { await tick(active) }
        } else {
            bar(active: active)
        }
    }

    private func tick(_ active: Bool) async {
        guard active else { return }
        while !Task.isCancelled {
            now = ExamWrites.clock()
            if ExamWrites.expireIfDue(database, notebookId: notebookId, exam: exam) { sync.requestSync(after: 0, reason: "exam expired") }
            try? await Task.sleep(for: .seconds(1))
        }
    }

    @ViewBuilder private func bar(active: Bool) -> some View {
        let mode = exam["mode"]?.string ?? "practice"
        let submitted = (exam["submittedAt"]?.double ?? 0) != 0
        let started = (exam["startedAt"]?.double ?? 0) != 0
        HStack(spacing: 12) {
            Text(mode == "timed-mock" ? "Timed paper" : "Practice exam").font(.subheadline.weight(.semibold))
            if mode == "timed-mock" && !started {
                Button("Start (\(exam["durationMinutes"]?.int ?? 0) min)") { act { try ExamWrites.start(database, notebookId: notebookId) } }
                    .buttonStyle(.borderedProminent).accessibilityIdentifier("exam.start")
            }
            if active, let left = Exam.remainingMs(exam, now: now) {
                Text("\(Self.clock(left)) left").monospacedDigit().foregroundStyle(Self.timeColor(left))
                    .accessibilityLabel("\(Self.clock(left)) left").accessibilityIdentifier("exam.remaining")
                if !(exam["permittedMaterials"]?.array ?? []).isEmpty {
                    Button("Permitted materials") { materials = true }
                }
            }
            if !submitted && (mode == "practice" || started) {
                Button("Submit paper") { confirm = true }.buttonStyle(.bordered).accessibilityIdentifier("exam.submit")
            }
            if submitted {
                let s = exam["summary"]
                Button("\(Self.number(s?["totalAwarded"])) / \(Self.number(s?["totalMarks"])) · Review") { review = true }
                    .accessibilityIdentifier("exam.review")
            }
            if let error { Text(error).font(.caption).foregroundStyle(.red) }
            if active {
                Button { collapsed = true } label: { Image(systemName: "chevron.up") }
                    .buttonStyle(.borderless).accessibilityLabel("Fold to a timer")
            }
        }
        .padding(.horizontal, 14).padding(.vertical, 8)
        .glassEffect(.regular, in: .capsule)
        .task(id: active) { await tick(active) }
        .confirmationDialog("Submit this paper?", isPresented: $confirm, titleVisibility: .visible) {
            Button("Submit") { act { try ExamWrites.submit(database, notebookId: notebookId) } }
        } message: { Text("Your working is saved with it. Marking runs on your Mac.") }
        .sheet(isPresented: $materials) { MaterialsSheet(materials: exam["permittedMaterials"]?.array ?? [], open: { id in materials = false; openNotebook(id, nil) }) }
        .sheet(isPresented: $review) { ExamReviewSheet(exam: exam, open: { id, t in review = false; openNotebook(id, t) }) }
    }

    private func act(_ f: () throws -> Void) {
        do {
            try f()
            sync.requestSync(after: 0, reason: "exam")
            error = nil
        } catch { self.error = error.localizedDescription }
    }

    static func clock(_ ms: Int64) -> String {
        let s = Int((Double(ms) / 1000).rounded(.up))
        return "\(s / 60):\(String(format: "%02d", s % 60))"
    }

    static func number(_ v: JSONValue?) -> String {
        guard let d = v?.double else { return "0" }
        return d.rounded() == d ? String(Int(d)) : String(format: "%.1f", d)
    }
}

private struct MaterialsSheet: View {
    let materials: [JSONValue]
    let open: (String) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List(Array(materials.enumerated()), id: \.offset) { _, m in
                VStack(alignment: .leading, spacing: 8) {
                    Text(m["label"]?.string ?? "Material").font(.headline)
                    if let md = m["contentMd"]?.string { RichText(markdown: md, fontSize: 16) }
                    else if let nb = m["notebookId"]?.string { Button("Open (read only)") { open(nb) } }
                }
            }
            .navigationTitle("Permitted materials")
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
    }
}

/// After submitting: the score, what to revisit (each opening its Reference page), and each
/// question's method marks once the Mac has marked them.
private struct ExamReviewSheet: View {
    let exam: JSONValue
    let open: (String, RouteTarget?) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                let revisit = exam["summary"]?["revisit"]?.array ?? []
                Section("Topics to revisit") {
                    if revisit.isEmpty { Text("Nothing below 75%: well done.") }
                    ForEach(Array(revisit.enumerated()), id: \.offset) { _, r in
                        let title = "\(r["conceptId"]?.string ?? "") \(r["label"]?.string ?? "")"
                        let detail = "\(r["reason"]?.string ?? "")\(r["week"]?.int.map { ", week \($0)" } ?? "")"
                        if let nb = r["notebookId"]?.string {
                            Button { open(nb, r["sectionId"]?.string.map { RouteTarget(sectionId: $0) }) } label: {
                                VStack(alignment: .leading) { Text(title); Text(detail).font(.caption).foregroundStyle(.secondary) }
                            }
                        } else {
                            VStack(alignment: .leading) { Text(title); Text(detail).font(.caption).foregroundStyle(.secondary) }
                        }
                    }
                }
                let grades = exam["grades"]?.array ?? []
                Section {
                    if grades.isEmpty { Text("Marking hasn't come back yet. Your Mac marks the working: open the paper there if it hasn't started.").foregroundStyle(.secondary) }
                    ForEach(Array(grades.enumerated()), id: \.offset) { _, g in
                        DisclosureGroup("\(ExamBarView.number(g["awarded"])) / \(ExamBarView.number(g["maxMarks"]))") {
                            ForEach(Array((g["criteria"]?.array ?? []).enumerated()), id: \.offset) { _, c in
                                Text("\(c["code"]?.string ?? ""): \(ExamBarView.number(c["awarded"]))/\(ExamBarView.number(c["maxMarks"])) — \(c["reason"]?.string ?? "")").font(.footnote)
                            }
                            if let warn = g["legibilityWarning"]?.string { Text("Couldn't read: \(warn)").font(.footnote).foregroundStyle(.orange) }
                            if let s = g["summary"]?.string { Text(s).font(.footnote).foregroundStyle(.secondary) }
                        }
                    }
                } header: { Text("Method marks") }
            }
            .navigationTitle("Your paper")
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
    }
}
