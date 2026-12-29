import GRDB
import PadData
import PadModel
import SwiftUI

/// A published set and the attempt that the bundled player would restore.
struct PracticeSet: Identifiable, Equatable, Sendable {
    let practice: CodePractice
    let completed: Int
    let attemptedAt: Int64?

    var id: String { practice.id }
    var complete: Bool { completed == practice.stepCount }
    var action: String { complete ? "Review" : attemptedAt == nil ? "Start" : "Resume" }
    var language: String {
        switch practice.language {
        case "matlab": "MATLAB"
        case "python": "Python"
        default: "Shell"
        }
    }
    var progress: String {
        if complete { return "Complete" }
        let steps = practice.stepCount == 1 ? "1 step" : "\(practice.stepCount) steps"
        return attemptedAt == nil ? "Not started · \(steps)" : "\(completed) of \(steps)"
    }

    init(_ practice: CodePractice, saved: String?, updatedAt: Int64?) {
        self.practice = practice
        // Match player.html. A replacement can reuse a concept, but starts a new attempt.
        if let saved, let state = try? JSONValue.parse(Data(saved.utf8)),
           state["id"]?.string == practice.id, let answers = state["answers"]?.array,
           answers.count == practice.stepCount {
            completed = answers.count { $0["done"]?.bool == true }
            attemptedAt = updatedAt ?? 0 // A draft before the first correct answer still resumes.
        } else {
            completed = 0
            attemptedAt = nil
        }
    }
}

struct CoursePractice: Equatable, Sendable {
    let course: String
    let sets: [PracticeSet]

    @MainActor static func observe(course: String, database: AppDatabase, update: (Self) -> Void) async throws {
        let changes = ValueObservation.tracking { db in
            try read(db, course: course)
        }.removeDuplicates().values(in: database.writer, bufferingPolicy: .bufferingNewest(1))
        for try await value in changes {
            guard !Task.isCancelled else { return }
            update(value)
        }
    }

    static func read(_ db: Database, course: String) throws -> Self {
        let rows = try Row.fetchAll(db, sql: """
            WITH RECURSIVE tree(id) AS (
                SELECT ? UNION SELECT e.id FROM entity e JOIN tree ON json_extract(e.data,'$.folderId') = tree.id
                WHERE e.kind IN ('folder','notebook') AND e.deleted = 0
            )
            SELECT json_extract(data,'$.html.concept') AS concept, json_extract(data,'$.html.tool') AS tool
            FROM entity WHERE kind = 'section' AND deleted = 0 AND notebookId IN tree
            AND json_extract(data,'$.orphaned') IS NULL AND json_extract(data,'$.html.tool') LIKE '<!--padsync-practice-v1:%'
            ORDER BY notebookId, json_extract(data,'$.order'), id
            """, arguments: [course])
        guard !rows.isEmpty else { return Self(course: course, sets: []) }

        let attempts = try Row.fetchAll(db, sql: """
            SELECT id, json_extract(data,'$.codePractice') AS saved, json_extract(data,'$.updatedAt') AS updatedAt
            FROM entity WHERE kind = 'study' AND notebookId = ? AND deleted = 0
            AND json_type(data,'$.codePractice') = 'text'
            """, arguments: [course])
        let byID = Dictionary(uniqueKeysWithValues: attempts.map { ($0["id"] as String, $0) })
        var seen = Set<String>()
        let sets = rows.compactMap { row -> PracticeSet? in
            guard let item = CodePractice(row["tool"], concept: (row["concept"] as String?) ?? ""),
                  seen.insert(item.id).inserted else { return nil }
            let attempt = byID[item.studyID(course: course)]
            return PracticeSet(item, saved: attempt?["saved"], updatedAt: attempt?["updatedAt"])
        }
        return Self(course: course, sets: sets.sorted { $0.practice.week < $1.practice.week })
    }

    /// Keep sets from a nested folder or an unscheduled lesson reachable when no heading matches.
    /// Outside By week, the menu holds the whole course.
    func layout(weeks: [LibraryWeek], expanded: Set<Int>) -> (rows: [Int: WeeklyPractice], menu: [CodePractice]) {
        let headings = Set(weeks.compactMap(\.number))
        let grouped = Dictionary(grouping: sets, by: { $0.practice.week })
        var rows: [Int: WeeklyPractice] = [:]
        for (week, sets) in grouped where headings.contains(week) {
            rows[week] = WeeklyPractice(week: week, sets: sets, expanded: sets.count > 1 && expanded.contains(week))
        }
        return (rows, sets.compactMap { headings.contains($0.practice.week) ? nil : $0.practice })
    }
}

struct WeeklyPractice: Equatable {
    let week: Int
    let sets: [PracticeSet]
    let expanded: Bool

    var featured: PracticeSet? {
        let drafts = sets.filter { !$0.complete && $0.attemptedAt != nil }
        return drafts.max { ($0.attemptedAt ?? 0) < ($1.attemptedAt ?? 0) }
            ?? sets.first { !$0.complete } ?? sets.first
    }
}

/// The same row sits under a week's thumbnails, list rows or Preview sidebar.
struct WeeklyPracticeRow: View {
    let group: WeeklyPractice
    let compact: Bool
    let toggle: () -> Void
    let open: (CodePractice) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if group.expanded {
                HStack {
                    heading
                    if !compact {
                        Spacer(minLength: 0)
                        Text("\(group.sets.count { $0.complete }) of \(group.sets.count) sets complete")
                            .font(Pad.sm).foregroundStyle(Pad.textMuted)
                    }
                }
                .padding(.bottom, 10)
                ForEach(group.sets) { item in
                    Divider()
                    Button { open(item.practice) } label: {
                        HStack(spacing: compact ? 6 : 12) {
                            if !compact {
                                Image(systemName: item.complete ? "checkmark.circle.fill" : item.attemptedAt == nil ? "circle" : "circle.lefthalf.filled")
                                    .foregroundStyle(item.complete ? Pad.emerald700 : Pad.brand700)
                                    .accessibilityHidden(true)
                            }
                            detail(item)
                            action(item).foregroundStyle(Pad.brand700)
                        }
                        .padding(.vertical, 10).contentShape(Rectangle())
                    }
                    .buttonStyle(PadRowStyle())
                }
            } else if let item = group.featured {
                if compact {
                    heading.padding(.bottom, 10)
                }
                HStack(spacing: compact ? 6 : 18) {
                    if !compact {
                        heading
                        Rectangle().fill(Pad.borderStrong).frame(width: 1, height: 34)
                    }
                    detail(item)
                    Button { open(item.practice) } label: {
                        action(item)
                            .foregroundStyle(Pad.surface)
                            .padding(.horizontal, compact ? 9 : 15).frame(height: 34)
                            .background(Pad.brand700, in: RoundedRectangle(cornerRadius: 9))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("\(item.action) \(item.practice.title)")
                }
            }
        }
        .padding(.horizontal, compact ? 10 : 16)
        .padding(.top, 13).padding(.bottom, group.expanded ? 3 : 13)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Pad.surface, in: RoundedRectangle(cornerRadius: 14))
        .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(Pad.brand700.opacity(0.23)))
        .fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder private var heading: some View {
        if group.sets.count > 1 {
            Button(action: toggle) { headingLabel }
                .buttonStyle(.plain)
                .accessibilityLabel("Week \(group.week) code practice, all \(group.sets.count) sets")
                .accessibilityValue(group.expanded ? "Expanded" : "Collapsed")
        } else {
            headingLabel
        }
    }

    private var headingLabel: some View {
        HStack(spacing: compact ? 6 : 12) {
            Image(systemName: "chevron.left.forwardslash.chevron.right")
                .font(.system(size: compact ? 14 : 19, weight: .medium))
                .foregroundStyle(Pad.brand700)
                .frame(width: compact ? 18 : 40, height: compact ? 18 : 40)
                .background(Pad.brand700.opacity(compact ? 0 : 0.12), in: RoundedRectangle(cornerRadius: 10))
                .accessibilityHidden(true)
            let layout = compact ? AnyLayout(HStackLayout(spacing: 4)) : AnyLayout(VStackLayout(alignment: .leading, spacing: 3))
            layout {
                Text("Code practice").font(compact ? Pad.smMedium : Pad.baseMedium).foregroundStyle(Pad.text)
                if compact { Spacer(minLength: 0) }
                if group.sets.count > 1 {
                    HStack(spacing: 5) {
                        Text("All \(group.sets.count) sets")
                        Image(systemName: group.expanded ? "chevron.up" : "chevron.down").font(Pad.font(11, .semibold))
                    }
                    .font(Pad.xs).foregroundStyle(Pad.brand700)
                } else if let item = group.sets.first, !compact {
                    Text(item.language).font(Pad.xs).foregroundStyle(Pad.textMuted)
                }
            }
        }
        .lineLimit(1).fixedSize(horizontal: !compact, vertical: true).contentShape(Rectangle())
    }

    private func detail(_ item: PracticeSet) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(item.practice.title)
                .font(compact ? Pad.smMedium : Pad.baseMedium).foregroundStyle(Pad.text)
                .lineLimit(2).help(item.practice.title)
            HStack(spacing: 7) {
                if item.complete && (!group.expanded || compact) {
                    Image(systemName: "checkmark.circle.fill").accessibilityHidden(true)
                } else if !compact && !group.expanded && item.attemptedAt != nil {
                    HStack(spacing: 3) {
                        ForEach(0..<item.practice.stepCount, id: \.self) { step in
                            Capsule().fill(step < item.completed ? Pad.brand700 : Pad.borderStrong)
                        }
                    }
                    .frame(width: 78, height: 5).accessibilityHidden(true)
                }
                Text(item.progress).font(Pad.xs).monospacedDigit()
            }
            .foregroundStyle(item.complete ? Pad.emerald700 : Pad.textMuted)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func action(_ item: PracticeSet) -> some View {
        HStack(spacing: 7) {
            Text(item.action)
            if !compact { Image(systemName: group.expanded ? "chevron.right" : "arrow.right") }
        }
        .font(Pad.font(13, .semibold)).fixedSize()
    }
}
