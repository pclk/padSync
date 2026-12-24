import SwiftUI

/// Local to a draft run. The course preset and unattended updates stay unchanged.
struct MacRunOutputs: Decodable {
    var lesson = true
    var overview = true
    var practice = true
    var valid: Bool { lesson || overview }
    var summary: String {
        [overview ? "Overview" : nil, lesson ? "Lesson" : nil, lesson && practice ? "Practice when useful" : nil]
            .compactMap { $0 }.joined(separator: " · ")
    }

    func request(commentary: Bool) -> [String: Bool] {
        ["lesson": lesson, "overview": overview, "practice": lesson && commentary && practice]
    }
}

struct MacRunChecklist: View {
    typealias File = MacSourcesModel.SourceItem
    let files: [File]
    let inspection: SourceInspectionData
    let week: Int?
    let commentary: Bool
    let count: Int
    @Binding var selection: MacSourceSelection
    @Binding var outputs: MacRunOutputs
    @State private var expanded = Set<String>()

    private struct Item: Identifiable {
        let file: File
        let pages: String?
        let selected: Bool
        var id: String { file.id }
    }

    private var choices: [Item] {
        let rows = Dictionary(inspection.rows.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        let available = Dictionary((inspection.runFiles ?? []).map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        return files.compactMap { file in
            guard file.selectable, inspection.refused?[file.id] == nil else { return nil }
            let info = available[file.id], row = rows[file.id]
            if let week, (info?.week ?? row?.week) != week { return nil }
            let checked = selection.checked(file, row: row)
            guard checked || info?.reason.isEmpty == true || (info == nil && row?.reason == "Not selected") else { return nil }
            return Item(file: file, pages: info?.pages, selected: checked)
        }
    }

    var body: some View {
        let items = choices
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("Files to read").font(Pad.baseMedium)
                PadChip(text: "\(count)")
                Spacer(minLength: 4)
                if !items.isEmpty {
                    Button(count > 0 ? "Clear" : "Select pending") {
                        if count == 0 && week == nil { selection = MacSourceSelection(); return }
                        var next = selection
                        for item in items {
                            next.set(item.file, selected: count == 0 && item.file.needsProcessing)
                        }
                        selection = next
                    }
                    .buttonStyle(PadRowStyle(link: true))
                    .disabled(count == 0 && !items.contains(where: { $0.file.needsProcessing }))
                }
            }
            if items.isEmpty {
                Text("No eligible files here. Check the scope or scan the folder for changes.")
                    .font(Pad.sm).foregroundStyle(Pad.textMuted).fixedSize(horizontal: false, vertical: true)
            } else {
                VStack(spacing: 2) {
                    group("New files", state: "new", in: items)
                    group("Changed files", state: "changed", in: items)
                    group("Retry failed files", state: "failed", in: items)
                    group("Read again", state: "processed", in: items)
                }
                .padding(.vertical, 5).padding(.horizontal, 10)
                .background(Pad.slate50, in: RoundedRectangle(cornerRadius: 10))
            }
            Text("What to update").font(Pad.baseMedium).padding(.top, 4)
            VStack(alignment: .leading, spacing: 8) {
                output("Overview", detail: "Key ideas and recall questions", value: $outputs.overview)
                output("Lesson", detail: commentary ? "Explanations and worked examples" : "Cited passages from your files", value: $outputs.lesson)
                let canPractice = outputs.lesson && commentary
                output("Code practice & activities",
                       detail: !outputs.lesson ? "Select Lesson to include practice" :
                        !commentary ? "Enable explanations in Processing & estimate" : "AI adds these where useful",
                       value: Binding(get: { canPractice && outputs.practice }, set: { outputs.practice = $0 }))
                    .disabled(!canPractice).padding(.leading, 18)
            }
            if !outputs.valid {
                Text("Choose at least one page to update.").font(Pad.smMedium).foregroundStyle(Pad.amber700)
            }
        }
    }

    @ViewBuilder private func group(_ title: String, state: String, in items: [Item]) -> some View {
        let members = items.filter { $0.file.state == state }
        if !members.isEmpty {
            let selected = members.filter(\.selected).count
            let open = expanded.contains(state)
            HStack(spacing: 4) {
                Toggle(isOn: Binding(get: { selected == members.count }, set: { on in
                    var next = selection
                    next.set(members.map(\.file), selected: on, refused: inspection.refused ?? [:])
                    selection = next
                })) {
                    Text(title).font(Pad.smMedium).frame(maxWidth: .infinity, alignment: .leading)
                }.toggleStyle(PadToggleStyle(mixed: selected > 0 && selected < members.count))
                Button {
                    if open { expanded.remove(state) } else { expanded.insert(state) }
                } label: {
                    HStack(spacing: 7) {
                        Text("\(selected) / \(members.count)").font(Pad.xs).monospacedDigit()
                        Image(systemName: open ? "chevron.up" : "chevron.down").font(Pad.font(10, .semibold))
                    }.foregroundStyle(Pad.textMuted).padding(.horizontal, 4)
                }.buttonStyle(PadRowStyle()).accessibilityLabel("\(open ? "Hide" : "Show") \(title), \(selected) selected")
            }
            if open {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 2) {
                        ForEach(members) { item in
                            Toggle(isOn: Binding(get: { item.selected }, set: { selection.set(item.file, selected: $0) })) {
                                Text(item.file.name + (item.pages.map { " · pp. " + $0 } ?? ""))
                                    .font(Pad.xs).lineLimit(1).truncationMode(.middle)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                            }.toggleStyle(PadToggleStyle()).help(item.file.path)
                        }
                    }.padding(.leading, 18)
                }.frame(height: CGFloat(min(5, members.count)) * 34)
            }
        }
    }

    private func output(_ title: String, detail: String, value: Binding<Bool>) -> some View {
        Toggle(isOn: value) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(Pad.smMedium)
                Text(detail).font(Pad.xs).foregroundStyle(Pad.textMuted).fixedSize(horizontal: false, vertical: true)
            }.frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 3)
        }.toggleStyle(PadToggleStyle())
    }
}
