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

/// Keep the summary, the expandable file list and the submitted batch in agreement.
/// A directly ticked file can be outside the automatic scope. Never offer to add it
/// implicitly, or carry a selection from a different week into this run.
struct MacRunDraft {
    typealias File = MacSourcesModel.SourceItem
    struct Item: Identifiable {
        let file: File
        let pages: String?
        let selected: Bool
        var id: String { file.id }
    }

    let items: [Item]
    let rows: [SourceInspectionData.Row]
    let ready: Bool
    let rereading: Bool
    let scope: String
    let week: Int?

    init(files: [File], inspection: SourceInspectionData, week: Int?, selection: MacSourceSelection) {
        self.week = week
        let batch = selection.batch(inspection.rows, browsing: week)
        let selected = Set(batch.map(\.id))
        let current = Dictionary(files.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        let rowsByID = Dictionary(inspection.rows.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        let available = Dictionary((inspection.runFiles ?? []).map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        rows = batch
        ready = batch.allSatisfy {
            current[$0.id]?.fingerprint == $0.fingerprint && inspection.refused?[$0.id] == nil
        }
        rereading = !batch.isEmpty && batch.allSatisfy { selection.reprocess[$0.id] == $0.fingerprint }
        scope = week.map { "Week \($0)" } ?? (batch.contains { !$0.included } ? "Selected files" : inspection.label)
        items = files.compactMap { file in
            guard file.selectable, inspection.refused?[file.id] == nil else { return nil }
            let info = available[file.id], row = rowsByID[file.id]
            if let week, (info?.week ?? row?.week) != week { return nil }
            let checked = selection.checked(file, row: row)
            guard week != nil || selected.contains(file.id) || checked || info?.reason.isEmpty == true ||
                    (info == nil && row?.reason == "Not selected") else { return nil }
            return Item(file: file, pages: info?.pages, selected: checked)
        }
    }

    func clear(_ selection: inout MacSourceSelection) {
        for row in rows {
            if selection.reprocess.removeValue(forKey: row.id) == nil {
                selection.requested[row.id] = nil
                selection.excluded.insert(row.id)
            }
        }
    }

    var suggested: [File] {
        let pending = items.filter { $0.file.needsProcessing }
        return (pending.isEmpty ? items : pending).map(\.file)
    }

    func selectSuggested(_ selection: inout MacSourceSelection) {
        let files = suggested
        if week == nil && files.first?.needsProcessing == true {
            // Restore automatic pending selection without turning it into a direct run.
            selection = MacSourceSelection()
        } else {
            selection.set(files, selected: true, refused: [:])
        }
    }

    var summary: String {
        if !rows.isEmpty { return plural(rows.count, "file") + " selected" }
        if items.isEmpty { return "No eligible files" }
        if items.allSatisfy({ $0.file.state == "processed" }) { return plural(items.count, "file") + " already read" }
        return "No files selected"
    }

    func action(assisted: Bool) -> String {
        if rows.isEmpty {
            let files = suggested
            guard let first = files.first else { return "Inspect sources" }
            return first.needsProcessing ? "Select pending files" : "Select \(plural(files.count, "file")) to reread"
        }
        return (assisted ? "Plan" : rereading ? "Reprocess" : "Process") + " " + plural(rows.count, "file")
    }
}

struct MacRunChecklist<Defaults: View>: View {
    let draft: MacRunDraft
    let commentary: Bool
    let assisted: Bool
    let busy: Bool
    @Binding var selection: MacSourceSelection
    @Binding var outputs: MacRunOutputs
    let inspect: () -> Void
    let lessonWeeks: [Int]
    let start: () -> Void
    let updateActivities: (Int) -> Void
    @ViewBuilder let defaults: Defaults
    @State private var expanded = false
    @State private var chosenWeek: Int?

    private var activityWeek: Int? {
        if lessonWeeks.count == 1 { return lessonWeeks.first }
        return chosenWeek.flatMap { lessonWeeks.contains($0) ? $0 : nil }
    }

    @ViewBuilder private var savedLesson: some View {
        if lessonWeeks.isEmpty {
            Text("Select Notebooks to publish a Lesson first.").font(Pad.sm).foregroundStyle(Pad.textMuted)
        } else if lessonWeeks.count == 1, let week = lessonWeeks.first {
            Label("From the saved Week \(week) Lesson", systemImage: "book.closed")
                .font(Pad.sm).foregroundStyle(Pad.textMuted)
        } else {
            PadSelect(selection: Binding(get: { activityWeek ?? -1 }, set: { chosenWeek = $0 }),
                      options: [(-1, "Choose a saved Lesson")] + lessonWeeks.map { ($0, "Week \($0) Lesson") },
                      small: true, expands: true).accessibilityLabel("Saved Lesson")
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    Text("Next run").font(Pad.font(17, .semibold)).accessibilityAddTraits(.isHeader)
                    Spacer(minLength: 6)
                    if !outputs.activitiesOnly {
                        Text(draft.scope).font(Pad.xs).foregroundStyle(Pad.textMuted)
                            .lineLimit(1).help(draft.scope)
                    }
                }
                if outputs.activitiesOnly { savedLesson } else { fileSummary }
            }
            Divider()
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
            Divider()
            defaults
            VStack(alignment: .leading, spacing: 6) {
                if outputs.activitiesOnly {
                    Button {
                        if let activityWeek { updateActivities(activityWeek) }
                    } label: {
                        Text("Update Activities").frame(maxWidth: .infinity, minHeight: 40)
                    }.buttonStyle(.padPrimary).disabled(busy || activityWeek == nil)
                } else {
                    if !draft.ready {
                        Text("Files changed. Clear the selection and choose again.").foregroundStyle(Pad.amber700)
                    } else if assisted && !draft.rows.isEmpty {
                        Text("You’ll review the plan before processing.").foregroundStyle(Pad.textMuted)
                    }
                    Button(action: act) {
                        Text(draft.action(assisted: assisted)).frame(maxWidth: .infinity, minHeight: 40)
                    }
                    .buttonStyle(.padPrimary)
                    .disabled(busy || !draft.ready || !outputs.valid)
                }
            }.font(Pad.xs)
        }
        .onChange(of: draft.week) { _, _ in expanded = false; chosenWeek = nil }
    }

    private func act() {
        if !draft.rows.isEmpty { start() }
        else if draft.items.isEmpty { inspect() }
        else { draft.selectSuggested(&selection) }
    }

    @ViewBuilder private var fileSummary: some View {
        HStack {
            Button { expanded.toggle() } label: {
                HStack(spacing: 8) {
                    Image(systemName: "doc.on.doc").frame(width: 20)
                    Text(draft.summary)
                    if !draft.items.isEmpty {
                        Image(systemName: expanded ? "chevron.up" : "chevron.down").font(Pad.font(10, .semibold))
                    }
                }
            }.buttonStyle(PadRowStyle()).disabled(draft.items.isEmpty)
                .accessibilityValue(expanded ? "Expanded" : "Collapsed")
                .help("Choose individual files or a whole group")
            Spacer(minLength: 4)
            if !draft.rows.isEmpty {
                Button("Clear") { draft.clear(&selection) }.buttonStyle(PadRowStyle(link: true))
            }
        }
        if expanded && !draft.items.isEmpty {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 2) {
                    group("New files", state: "new")
                    group("Changed files", state: "changed")
                    group("Retry failed files", state: "failed")
                    group("Read again", state: "processed")
                }.padding(8)
            }.frame(maxHeight: 210).fixedSize(horizontal: false, vertical: true)
                .background(Pad.slate50, in: RoundedRectangle(cornerRadius: 10))
        }
    }

    @ViewBuilder private func group(_ title: String, state: String) -> some View {
        let members = draft.items.filter { $0.file.state == state }
        if !members.isEmpty {
            let selected = members.filter(\.selected).count
            Toggle(isOn: Binding(get: { selected == members.count }, set: { on in
                selection.set(members.map(\.file), selected: on, refused: [:])
            })) {
                HStack {
                    Text(title).font(Pad.smMedium)
                    Spacer()
                    Text("\(selected) / \(members.count)").font(Pad.xs).monospacedDigit().foregroundStyle(Pad.textMuted)
                }
            }.toggleStyle(PadToggleStyle(mixed: selected > 0 && selected < members.count))
            ForEach(members) { item in
                Toggle(isOn: Binding(get: { item.selected }, set: { selection.set(item.file, selected: $0) })) {
                    Text(item.file.name + (item.pages.map { " · pp. " + $0 } ?? ""))
                        .font(Pad.xs).lineLimit(1).truncationMode(.middle)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }.toggleStyle(PadToggleStyle()).padding(.leading, 18).help(item.file.path)
            }
        }
    }

    private func output(_ title: String, detail: String, value: Binding<Bool>) -> some View {
        Toggle(isOn: value) {
            Text(title).font(Pad.smMedium).frame(maxWidth: .infinity, alignment: .leading)
        }.toggleStyle(PadToggleStyle()).help(detail).accessibilityHint(detail)
    }
}
