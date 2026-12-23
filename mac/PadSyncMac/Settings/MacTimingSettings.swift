import SwiftUI
import PadModel

/// Keep choices and bounds aligned with src/lib/sync-policy.ts. Presets leave polling and retries alone.
struct MacTimingSettings: View {
    let model: MacSettingsModel
    @State private var drafts: [String: String] = [:]

    struct Field: Identifiable {
        let id: String
        let title: String
        let range: ClosedRange<Int>
        let choices: [(Int, String)]

        init(_ key: String, _ title: String, _ range: ClosedRange<Int>, _ choices: [(Int, String)] = []) {
            self.id = key
            self.title = title
            self.range = range
            self.choices = choices
        }
    }

    static let fields = [
        Field("liveInkMs", "Stroke sync", 0...1000, [(33, "30 fps"), (66, "15 fps"), (0, "Per lift")]),
        Field("debounceMs", "Save delay", 0...10000, [(50, "Instant"), (250, "¼ s"), (1000, "1 s"), (2000, "2 s")]),
        Field("editSyncMs", "Erase and move", 0...10000, [(0, "Instant"), (250, "¼ s"), (2000, "2 s")]),
        Field("followMs", "Scroll follow", 0...2000, [(33, "Live 30 fps"), (100, "Live 10 fps"), (0, "When it stops")]),
        Field("bridgeFlushMs", "AI replies", 50...2000, [(100, "0.1 s"), (250, "¼ s"), (500, "½ s"), (1000, "1 s")]),
        Field("visiblePollMs", "Visible poll interval", 0...30000),
        Field("hiddenPollMs", "Background poll interval", 0...120000),
        Field("retryBaseMs", "Initial retry delay", 0...30000)
    ]

    static let presets: [(String, [String: Int])] = [
        ("Saver", ["debounceMs": 2000, "liveInkMs": 0, "editSyncMs": 2000, "followMs": 0, "bridgeFlushMs": 500]),
        ("Balanced", ["debounceMs": 250, "liveInkMs": 66, "editSyncMs": 0, "followMs": 100, "bridgeFlushMs": 250]),
        ("Fast", ["debounceMs": 50, "liveInkMs": 33, "editSyncMs": 0, "followMs": 33, "bridgeFlushMs": 100])
    ]

    private func saved(_ key: String) -> Int { Int(model.timings[key]?.int ?? 0) }

    private var preset: String {
        Self.presets.first { item in item.1.allSatisfy { saved($0.key) == $0.value } }?.0 ?? "Custom"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text(model.canEditTiming ? "Changes apply to all devices. Faster updates use more requests." : "Only the account admin can change these timings.")
                .font(Pad.sm).foregroundStyle(Pad.textMuted)
            HStack {
                Text("Preset").font(Pad.smMedium)
                Spacer()
                ForEach(Self.presets, id: \.0) { item in
                    Button(item.0) { Task { await model.saveTiming(item.1) } }
                        .buttonStyle(.pad(.ghost, small: true, pressed: preset == item.0))
                }
                if preset == "Custom" { Text("Custom").font(Pad.sm) }
            }
            .disabled(!drafts.isEmpty)
            ForEach(Self.fields.filter { !$0.choices.isEmpty }) { field in
                Divider()
                HStack {
                    Text(field.title).font(Pad.smMedium)
                    Spacer()
                    let value = saved(field.id)
                    let extra = field.choices.contains { $0.0 == value } ? [] : [(value, "\(value) ms")]
                    PadSelect(selection: Binding(get: { value }, set: { next in
                        Task { await model.saveTiming([field.id: next]) }
                    }), options: field.choices + extra, width: 160)
                }.disabled(!drafts.isEmpty)
            }
            Divider()
            DisclosureGroup("Custom timings in milliseconds") {
                VStack(spacing: 10) {
                    Text("Zero turns off live ink or waits for scrolling to stop. For polling and retries, zero requests an immediate check.")
                        .foregroundStyle(Pad.textMuted).fixedSize(horizontal: false, vertical: true)
                    ForEach(Self.fields) { field in
                        HStack {
                            Text(field.title)
                            Spacer()
                            Text("\(field.range.lowerBound)–\(field.range.upperBound)").foregroundStyle(Pad.textMuted)
                            TextField(field.title, text: Binding(get: { drafts[field.id] ?? String(saved(field.id)) }, set: { drafts[field.id] = $0 })).padInput()
                                .frame(width: 86)
                        }
                    }
                    if !valid { Text("Enter whole milliseconds within the ranges shown.").foregroundStyle(.red) }
                    HStack {
                        Spacer()
                        Button("Cancel") { drafts.removeAll() }.buttonStyle(.padSecondary)
                        Button("Save for all devices") {
                            Task {
                                await model.saveTiming(drafts.compactMapValues { Int($0) })
                                if model.error == nil { drafts.removeAll() }
                            }
                        }.buttonStyle(.padPrimary).disabled(!valid)
                    }.disabled(drafts.isEmpty)
                }.padding(.top, 10)
            }.font(Pad.sm)
        }
        .padding(20)
        .disabled(!model.canEditTiming || model.saving || model.loading)
    }

    private var valid: Bool {
        Self.fields.allSatisfy { field in
            guard let draft = drafts[field.id] else { return true }
            return Int(draft).map(field.range.contains) ?? false
        }
    }
}
