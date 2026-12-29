import SwiftUI

/// Local to a draft run. The course preset and unattended updates stay unchanged.
struct MacRunOutputs: Decodable {
    var lesson = true
    var overview = true
    var practice = true
    var valid: Bool { lesson || overview || practice }
    var activitiesOnly: Bool { practice && !lesson && !overview }
    var allLesson: Bool {
        get { lesson && practice }
        set { lesson = newValue; practice = newValue }
    }
    var summary: String {
        [overview ? "Overview" : nil, lesson ? "Notebooks" : nil, practice ? "Activities" : nil]
            .compactMap { $0 }.joined(separator: " · ")
    }

    func request() -> [String: Bool] {
        ["lesson": lesson, "overview": overview, "practice": practice]
    }
}

/// The files the next run reads, and the ones it could. The file list ticks them; this is what the panel says
/// about them, and the batch it submits.
struct MacRunDraft {
    typealias File = MacSourcesModel.SourceItem

    let rows: [SourceInspectionData.Row]
    let ready: Bool
    let rereading: Bool
    let topicWeeksNeeded: [Int]
    /// New, changed and failed files that aren't ticked.
    let waiting: [File]
    /// Files a run would refuse, so there's nothing to tick.
    let held: Int
    /// Waiting files an automatic update takes by itself.
    private let automatic: Set<String>

    init(files: [File], inspection: SourceInspectionData, selection: MacSourceSelection) {
        let batch = selection.batch(inspection.rows)
        let current = Dictionary(files.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        let taken = Set(batch.map(\.id)), pending = files.filter { $0.needsProcessing && !taken.contains($0.id) }
        rows = batch
        let waitingForTopics = batch.filter { $0.needsTopics == true }
        topicWeeksNeeded = Set(waitingForTopics.map(\.week)).sorted()
        ready = batch.allSatisfy {
            current[$0.id]?.fingerprint == $0.fingerprint && inspection.refused?[$0.id] == nil
        }
        rereading = !batch.isEmpty && batch.allSatisfy { selection.reprocess[$0.id] == $0.fingerprint }
        waiting = pending.filter { inspection.refused?[$0.id] == nil }
        held = pending.count - waiting.count
        automatic = Set((inspection.runFiles ?? []).filter(\.reason.isEmpty).map(\.id))
    }

    func clear(_ selection: inout MacSourceSelection) {
        for row in rows {
            if selection.reprocess.removeValue(forKey: row.id) == nil {
                selection.requested[row.id] = nil
                selection.excluded.insert(row.id)
            }
        }
    }

    /// Unticked files go back to the automatic update. One it leaves out is asked for by name.
    func selectWaiting(_ selection: inout MacSourceSelection) {
        for file in waiting {
            selection.excluded.remove(file.id)
            if !automatic.contains(file.id) { selection.requested[file.id] = file.fingerprint }
        }
    }

    var summary: String {
        [plural(rows.count, "file"), Self.weeks(rows.map(\.week))].filter { !$0.isEmpty }.joined(separator: " · ")
    }

    /// "Week 1", "Weeks 1–3, 5".
    static func weeks(_ numbers: [Int]) -> String {
        var runs: [ClosedRange<Int>] = []
        for n in Set(numbers).filter({ $0 > 0 }).sorted() {
            if let last = runs.last, last.upperBound == n - 1 { runs[runs.count - 1] = last.lowerBound...n } else { runs.append(n...n) }
        }
        guard let first = runs.first else { return "" }
        let list = runs.map { $0.count == 1 ? "\($0.lowerBound)" : "\($0.lowerBound)–\($0.upperBound)" }
        return (runs.count == 1 && first.count == 1 ? "Week " : "Weeks ") + list.joined(separator: ", ")
    }

    func action(assisted: Bool) -> String {
        (assisted ? "Plan" : rereading ? "Reprocess" : "Process") + " " + plural(rows.count, "file")
    }
}

/// What the ticked files make. With none ticked there's nothing to choose, so only the course's defaults are left.
struct MacRunChecklist<Defaults: View>: View {
    let draft: MacRunDraft
    let commentary: Bool
    let assisted: Bool
    let busy: Bool
    @Binding var selection: MacSourceSelection
    @Binding var outputs: MacRunOutputs
    let inspect: () -> Void
    /// The ticked weeks with a published Lesson, which Activities alone work from.
    let lessonWeeks: [Int]
    let start: () -> Void
    let updateActivities: (Int) -> Void
    @ViewBuilder let defaults: Defaults
    @State private var chosenWeek: Int?

    private var activityWeek: Int? {
        if lessonWeeks.count == 1 { return lessonWeeks.first }
        return chosenWeek.flatMap { lessonWeeks.contains($0) ? $0 : nil }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                HStack {
                    Text("Next run").font(Pad.font(17, .semibold)).accessibilityAddTraits(.isHeader)
                    Spacer(minLength: 6)
                    if !draft.rows.isEmpty {
                        Button("Clear") { draft.clear(&selection) }.buttonStyle(PadRowStyle(link: true))
                    }
                }.frame(minHeight: 30)
                if draft.rows.isEmpty { nothing }
                else if outputs.activitiesOnly { savedLesson }
                else { Text(draft.summary).font(Pad.sm).foregroundStyle(Pad.textMuted).lineLimit(1).help(draft.summary) }
            }
            Divider()
            if !draft.rows.isEmpty {
                pages
                Divider()
            }
            defaults
            if !draft.rows.isEmpty { run }
        }
        .onChange(of: draft.rows.isEmpty) { _, empty in if empty { outputs = MacRunOutputs(practice: commentary) } }
    }

    @ViewBuilder private var savedLesson: some View {
        if lessonWeeks.isEmpty {
            Text("Select Notebooks to publish a Lesson first.").font(Pad.sm).foregroundStyle(Pad.textMuted)
        } else if lessonWeeks.count == 1, let week = lessonWeeks.first {
            Text("From the saved Week \(week) Lesson").font(Pad.sm).foregroundStyle(Pad.textMuted)
        } else {
            PadSelect(selection: Binding(get: { activityWeek ?? -1 }, set: { chosenWeek = $0 }),
                      options: [(-1, "Choose a saved Lesson")] + lessonWeeks.map { ($0, "Week \($0) Lesson") },
                      small: true, expands: true).accessibilityLabel("Saved Lesson")
        }
    }

    private var nothing: some View {
        VStack(alignment: .leading, spacing: 10) {
            if draft.waiting.isEmpty {
                Text("Tick a week or a file to read it again.").foregroundStyle(Pad.textMuted)
            } else {
                Button("Select \(plural(draft.waiting.count, "waiting file"))") { draft.selectWaiting(&selection) }
                    .buttonStyle(.padPrimary).padding(.top, 4).disabled(busy)
            }
            if draft.held > 0 {
                HStack(spacing: 6) {
                    Text(plural(draft.held, "file") + " held back").foregroundStyle(Pad.textMuted)
                    Button("Inspect sources", action: inspect).buttonStyle(PadRowStyle(link: true))
                }
            }
        }.font(Pad.sm).padding(.bottom, 4)
    }

    private var pages: some View {
        VStack(alignment: .leading, spacing: 2) {
            output("Overview", detail: "Key ideas and recall questions", value: $outputs.overview)
            Toggle(isOn: $outputs.allLesson) {
                Text("Lesson").font(Pad.smMedium).frame(maxWidth: .infinity, alignment: .leading)
            }.toggleStyle(PadToggleStyle(mixed: outputs.lesson != outputs.practice))
            Group {
                output("Notebooks", detail: commentary ? "Explanations and worked examples" : "Cited passages from your files",
                       value: $outputs.lesson)
                output("Activities", detail: "Coding exercises and interactive practice", value: $outputs.practice)
            }.padding(.leading, 29)
            if !outputs.valid {
                Text("Choose what to update.").font(Pad.smMedium).foregroundStyle(Pad.amber700)
            }
        }
    }

    private var run: some View {
        VStack(alignment: .leading, spacing: 6) {
            if outputs.activitiesOnly {
                Button { if let activityWeek { updateActivities(activityWeek) } } label: {
                    Text("Update Activities").frame(maxWidth: .infinity, minHeight: 40)
                }.buttonStyle(.padPrimary).disabled(busy || activityWeek == nil)
            } else {
                if !draft.ready {
                    Text("Files changed. Clear the selection and choose again.").foregroundStyle(Pad.amber700)
                } else if assisted {
                    Text("You’ll review the plan before processing.").foregroundStyle(Pad.textMuted)
                }
                if draft.ready && !assisted && !draft.topicWeeksNeeded.isEmpty {
                    Text("This run will also create topics for \(MacRunDraft.weeks(draft.topicWeeksNeeded)).")
                        .foregroundStyle(Pad.textMuted).fixedSize(horizontal: false, vertical: true)
                }
                Button(action: start) {
                    Text(draft.action(assisted: assisted)).frame(maxWidth: .infinity, minHeight: 40)
                }.buttonStyle(.padPrimary).disabled(busy || !draft.ready || !outputs.valid)
            }
        }.font(Pad.xs)
    }

    private func output(_ title: String, detail: String, value: Binding<Bool>) -> some View {
        Toggle(isOn: value) {
            Text(title).font(Pad.smMedium).frame(maxWidth: .infinity, alignment: .leading)
        }.toggleStyle(PadToggleStyle()).help(detail).accessibilityHint(detail)
    }
}
