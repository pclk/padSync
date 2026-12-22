import SwiftUI

/// The iPad's own settings (plan 11.1), natively: finger gestures and their tuning, the lasso, the
/// chat prompts. They are the same keys the web kept (src/lib/device-settings.ts) and back up to the
/// server as `device.ipad`, so the Mac and a reinstall see them; each change is sent on its own with
/// its time, and the newer wins.
struct DeviceSettingsScreen: View {
    @State private var store = DeviceSettingsStore.shared

    var body: some View {
        Form {
            Section {
                NavigationLink("Finger gestures") { GestureSettingsView(store: store) }
                NavigationLink("Lasso") { LassoSettingsView(store: store) }
                NavigationLink("Prompts") { PromptSettingsView(store: store) }
            } footer: {
                Text("Saved for this iPad and backed up to your account. The toolbar circles are arranged from the tool circle in a notebook.")
            }
        }
        .navigationTitle("Writing")
        .task { await store.refresh() }
    }
}

struct GestureSettingsView: View {
    let store: DeviceSettingsStore

    private struct Range { let key: String; let label: String; let hint: String; let range: ClosedRange<Double>; let step: Double; let unit: String; let fallback: Double }
    private static let ranges = [
        Range(key: "holdMs", label: "Hold time", hint: "How long to hold a finger before press and hold (and the lasso) starts.", range: 200...1500, step: 50, unit: "ms", fallback: 250),
        Range(key: "slop", label: "Stillness", hint: "How far a finger may drift during a tap or hold. Past about 10 px the page may start scrolling first.", range: 4...30, step: 1, unit: "px", fallback: 10),
        Range(key: "tapMs", label: "Tap length", hint: "The longest press that still counts as a tap.", range: 120...500, step: 10, unit: "ms", fallback: 280),
        Range(key: "doubleMs", label: "Double-tap speed", hint: "How soon the second tap must follow. Also how long a two-finger tap waits while its double is set.", range: 150...600, step: 10, unit: "ms", fallback: 300),
        Range(key: "pencilQuietMs", label: "Palm guard", hint: "One-finger gestures are ignored this long after the Pencil touches.", range: 0...2000, step: 50, unit: "ms", fallback: 800),
    ]

    var body: some View {
        let s = store.settings
        Form {
            Section {
                ForEach(GestureKind.allCases, id: \.self) { g in
                    Picker(selection: Binding(get: { s.gestures[g].raw }, set: { store.patch(DeviceSettings.gesturesKey, [g.rawValue: .string($0)]) })) {
                        ForEach(GestureAction.choices(for: g), id: \.0.raw) { Text($0.1).tag($0.0.raw) }
                    } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(g.label)
                            Text(g.hint).font(.caption).foregroundStyle(.secondary)
                        }
                    }
                }
            } footer: {
                Text(s.gestures[.fingerHold] == .lassoHold
                     ? "Lasso while held: hold a finger on the page until the ring fills, then drag around what you want and lift. It works whatever tool is selected, and a second finger cancels it."
                     : "Gestures on the page with one finger are ignored just after you use the Pencil, so a resting palm doesn’t set them off.")
            }
            Section("Fine-tune") {
                ForEach(Self.ranges, id: \.key) { r in
                    let value = store.stored(DeviceSettings.tuningKey)?[r.key]?.double ?? r.fallback
                    VStack(alignment: .leading, spacing: 4) {
                        HStack {
                            Text(r.label)
                            Spacer()
                            Text("\(Int(value)) \(r.unit)").monospacedDigit().foregroundStyle(.secondary)
                        }
                        Slider(value: Binding(get: { value }, set: { store.patch(DeviceSettings.tuningKey, [r.key: .number(($0 / r.step).rounded() * r.step)]) }),
                               in: r.range, step: r.step)
                            .accessibilityLabel(r.label)
                        Text(r.hint).font(.caption).foregroundStyle(.secondary)
                    }
                }
                Toggle(isOn: Binding(get: { s.tuning.showNote }, set: { store.patch(DeviceSettings.tuningKey, ["showNote": .bool($0)]) })) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Show what a gesture did")
                        Text("A short note under the toolbar, such as Undo or Lasso, so a stray gesture is noticed.").font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
            Section {
                Button("Reset gestures", role: .destructive) {
                    store.set(DeviceSettings.gesturesKey, .object(Dictionary(uniqueKeysWithValues: GestureBindings.defaults.map { ($0.key.rawValue, .string($0.value.raw)) })))
                    store.set(DeviceSettings.tuningKey, .object(["tapMs": .int(280), "doubleMs": .int(300), "holdMs": .int(250), "slop": .int(10), "pencilQuietMs": .int(800), "showNote": .bool(true)]))
                }
            }
        }
        .navigationTitle("Finger gestures")
    }
}

struct LassoSettingsView: View {
    let store: DeviceSettingsStore

    private static let hints: [LassoAction: String] = [
        .delete: "Remove the selected ink.",
        .duplicate: "A copy just below and to the right, selected to drag into place.",
        .copy: "Copies the ink and images; then tap where to paste them.",
        .copyImage: "A picture of the rectangle you drew, page and all, to paste here or anywhere.",
        .crop: "Opens a crop frame on a selected image.",
        .recolor: "Fans out the pen colours; the one you pick colours all of it.",
    ]

    var body: some View {
        let raw = store.stored(DeviceSettings.lassoKey)?.object ?? [:]
        let s = store.settings.lasso
        let key = DeviceSettings.lassoKey
        Form {
            Section {
                Picker("The lasso draws", selection: Binding(get: { raw["shape"]?.string ?? "free" }, set: { store.patch(key, ["shape": .string($0)]) })) {
                    Text("A free loop").tag("free")
                    Text("A rectangle").tag("rect")
                }
            } footer: { Text("Picking the lasso tool again switches. A rectangle can select empty page, to copy it as an image.") }
            Section {
                Picker("The lasso selects", selection: Binding(get: { s.mode.rawValue }, set: { store.patch(key, ["mode": .string($0)]) })) {
                    Text("Anything it touches").tag("touch")
                    Text("What it encloses").tag("enclose")
                }
            } footer: {
                Text(s.mode == .touch ? "Every stroke the lasso line crosses or passes over, and every stroke with any part inside it."
                                      : "Only strokes at least half inside the loop; strokes the line crosses stay out.")
            }
            Section {
                Toggle("Press-and-hold magnifier", isOn: Binding(get: { s.lens }, set: { store.patch(key, ["lens": .bool($0)]) }))
                if s.lens {
                    stepper("Lens size", value: s.lensSize, range: 72...160, step: 4, unit: "px") { store.patch(key, ["lensSize": .number($0)]) }
                    stepper("Magnification", value: s.lensZoom, range: 2...4, step: 1, unit: "×") { store.patch(key, ["lensZoom": .number($0)]) }
                }
            }
            Section {
                Toggle(isOn: Binding(get: { raw["circle"]?.bool ?? true }, set: { store.patch(key, ["circle": .bool($0)]) })) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Lasso circle")
                        Text("A circle of actions above each selection, like the toolbar circle. Off: a bar of Delete and Duplicate.").font(.caption).foregroundStyle(.secondary)
                    }
                }
                if raw["circle"]?.bool ?? true {
                    stepper("Circle size", value: s.size, range: 36...96, step: 4, unit: "px") { store.patch(key, ["size": .number($0)]) }
                    stepper("Bigger and Smaller step", value: s.step, range: 5...100, step: 5, unit: "%") { store.patch(key, ["step": .number($0)]) }
                }
            }
            if raw["circle"]?.bool ?? true {
                Section {
                    ForEach(s.order, id: \.self) { a in
                        Toggle(isOn: Binding(get: { !s.hidden.contains(a) }, set: { on in
                            let hidden = on ? s.hidden.filter { $0 != a } : s.hidden + [a]
                            store.patch(key, ["hidden": .array(hidden.map { .string($0.rawValue) })])
                        })) {
                            Label {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(a.label)
                                    if let h = Self.hints[a] { Text(h).font(.caption).foregroundStyle(.secondary) }
                                }
                            } icon: { Image(systemName: a.symbol) }
                        }
                    }
                    .onMove { from, to in
                        var order = s.order
                        order.move(fromOffsets: from, toOffset: to)
                        store.patch(key, ["order": .array(order.map { .string($0.rawValue) })])
                    }
                } header: { Text("Actions, in fan order") } footer: { Text("Drag to reorder (Edit).") }
            }
        }
        .toolbar { EditButton() }
        .navigationTitle("Lasso")
    }

    private func stepper(_ title: String, value: Double, range: ClosedRange<Double>, step: Double, unit: String, set: @escaping (Double) -> Void) -> some View {
        Stepper(value: Binding(get: { value }, set: set), in: range, step: step) {
            HStack { Text(title); Spacer(); Text("\(Int(value)) \(unit)").monospacedDigit().foregroundStyle(.secondary) }
        }
    }
}

struct PromptSettingsView: View {
    let store: DeviceSettingsStore
    @State private var editing: ChatPrompt?

    var body: some View {
        let prompts = store.settings.prompts
        Form {
            Toggle("Show prompt button in notebooks", isOn: Binding(
                get: { store.settings.rail.showsPrompts },
                set: { shown in
                    var rail = store.settings.rail
                    rail.showsPrompts = shown
                    store.setRail(rail)
                }
            ))
            Section {
                ForEach(prompts) { p in
                    Button { editing = p } label: {
                        Label {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(p.label).foregroundStyle(.primary)
                                Text(p.voice ? "Voice message" + (p.text.isEmpty ? "" : " · \(p.text)") : p.text).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                            }
                        } icon: { Image(systemName: p.symbol) }
                    }
                }
                .onMove { from, to in
                    var list = prompts
                    list.move(fromOffsets: from, toOffset: to)
                    save(list)
                }
                .onDelete { idx in
                    var list = prompts
                    list.remove(atOffsets: idx)
                    save(list)
                }
                if prompts.count < ChatPrompt.maxPrompts {
                    Button("Add a prompt", systemImage: "plus") {
                        editing = ChatPrompt(id: "p-\(newId().prefix(8))", label: "", text: "", send: true, voice: false, context: .chat, icon: "message")
                    }
                }
            } footer: {
                Text("The prompt circle in a notebook, at most \(ChatPrompt.maxPrompts). Each sends its text (and what it’s set to include) to the chat on your Mac.")
            }
            Section {
                Button("Restore the starter prompts", role: .destructive) { save(ChatPrompt.defaults) }
            }
        }
        .toolbar { EditButton() }
        .navigationTitle("Prompts")
        .sheet(item: $editing) { p in
            PromptEditor(prompt: p) { edited in
                var list = prompts
                if let i = list.firstIndex(where: { $0.id == edited.id }) { list[i] = edited } else { list.append(edited) }
                save(list)
                editing = nil
            }
        }
    }

    private func save(_ list: [ChatPrompt]) { store.set(DeviceSettings.promptsKey, .array(list.map(\.json))) }
}

private struct PromptEditor: View {
    @State var prompt: ChatPrompt
    var save: (ChatPrompt) -> Void
    @Environment(\.dismiss) private var dismiss

    private static let contexts: [(ChatPrompt.Context, String)] = [
        (.chat, "As set in the chat"), (.section, "This page"), (.selection, "Lasso selection"), (.notebook, "Whole notebook"), (.none, "Nothing"),
    ]

    var body: some View {
        NavigationStack {
            Form {
                TextField("Name", text: $prompt.label)
                Section("Text") {
                    TextField("What it asks", text: $prompt.text, axis: .vertical).lineLimit(3...10)
                }
                Toggle("Record a voice message first", isOn: $prompt.voice)
                if !prompt.voice { Toggle("Send at once", isOn: $prompt.send) }
                Picker("Includes", selection: $prompt.context) {
                    ForEach(Self.contexts, id: \.0) { Text($0.1).tag($0.0) }
                }
                Section("Icon") {
                    LazyVGrid(columns: [GridItem(.adaptive(minimum: 44))]) {
                        ForEach(ChatPrompt.icons, id: \.self) { icon in
                            let p = ChatPrompt(id: "", label: "", text: "", send: true, voice: false, context: .chat, icon: icon)
                            Button { prompt.icon = icon } label: {
                                Image(systemName: p.symbol).frame(width: 44, height: 44)
                                    .background(prompt.icon == icon ? Color.brand.opacity(0.15) : .clear, in: .rect(cornerRadius: 8))
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(icon)
                        }
                    }
                }
            }
            .navigationTitle(prompt.label.isEmpty ? "New prompt" : prompt.label)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        if prompt.voice { prompt.send = true }
                        if prompt.label.trimmingCharacters(in: .whitespaces).isEmpty { prompt.label = "Prompt" }
                        save(prompt)
                    }
                    .disabled(!prompt.voice && prompt.text.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }
        }
    }
}
