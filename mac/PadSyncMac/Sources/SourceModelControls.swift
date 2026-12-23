import SwiftUI

extension MacWorkflowData.Model {
    func matches(_ query: String) -> Bool {
        let terms = query.split(whereSeparator: \.isWhitespace)
        return terms.allSatisfy { (label + " " + id).localizedCaseInsensitiveContains(String($0)) }
    }
}

struct SourceEffort: View {
    let model: MacWorkflowData.Model
    let value: String
    var compact = false
    let choose: (String) -> Void

    static func name(_ value: String) -> String {
        switch value {
        case "": "Auto"
        case "xhigh": "X-high"
        default: value.capitalized
        }
    }

    var body: some View {
        let options = [""] + model.effortOptions
        let columns = compact && options.count > 4 ? (options.count + 1) / 2 : options.count
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                Text("Reasoning effort").font(Pad.smMedium)
                Spacer(minLength: 4)
                if let level = model.defaultEffort, model.effortOptions.contains(level) {
                    Text("Model default · " + Self.name(level)).font(Pad.xs).foregroundStyle(Pad.textMuted)
                }
            }
            if !value.isEmpty && !options.contains(value) {
                Text(Self.name(value) + " is unavailable. Choose another level.").font(Pad.xs).foregroundStyle(Pad.amber700)
            }
            if model.effortOptions.isEmpty && value.isEmpty {
                Text("This model sets its own effort.").foregroundStyle(Pad.textMuted).font(Pad.sm)
            } else {
                LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 5), count: columns), spacing: 5) {
                    ForEach(options, id: \.self) { level in
                        let active = value == level
                        Button {
                            if !active { choose(level) }
                        } label: {
                            Text(Self.name(level)).font(Pad.smMedium).lineLimit(1)
                                .foregroundStyle(active ? Pad.onAccent : Pad.textBody)
                                .frame(maxWidth: .infinity, minHeight: 34)
                                .background(active ? Pad.accent : Pad.surface, in: RoundedRectangle(cornerRadius: 8))
                                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(active ? Pad.accent : Pad.borderStrong))
                                .contentShape(Rectangle())
                        }.buttonStyle(.plain)
                            .accessibilityAddTraits(active ? .isSelected : [])
                            .help(level.isEmpty ? "Use the model’s default effort" : Self.name(level) + " effort")
                    }
                }
            }
        }
    }
}

/// Used in the course editor and when replacing a model during a live run.
struct SourceModelList: View {
    let models: [MacWorkflowData.Model]
    let selected: String?
    var automatic: String?
    var detail: String?
    let choose: (String?) -> Void
    @State private var query = ""
    @State private var hovered: String?
    @FocusState private var searching: Bool

    var body: some View {
        let filtered = models.filter { $0.matches(query) }
        VStack(spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass").foregroundStyle(Pad.textMuted)
                TextField("Search models or accounts", text: $query)
                    .textFieldStyle(.plain).font(Pad.base).focused($searching)
                    .onSubmit { if let first = filtered.first { choose(first.id) } }
                if !query.isEmpty {
                    Button { query = ""; searching = true } label: {
                        Image(systemName: "xmark.circle.fill").foregroundStyle(Pad.textMuted)
                    }.buttonStyle(.plain).accessibilityLabel("Clear search")
                }
            }.padding(.horizontal, 12).frame(height: 40)
                .background(Pad.surface, in: RoundedRectangle(cornerRadius: 10))
                .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(searching ? Pad.brand500 : Pad.borderStrong))
            ScrollView {
                VStack(spacing: 4) {
                    if let automatic, query.isEmpty {
                        row(automatic, detail: detail, id: nil)
                    }
                    ForEach(filtered) { model in
                        row(model.name, detail: model.account, id: model.id, quota: model.quota)
                    }
                    if filtered.isEmpty {
                        Text(query.isEmpty ? "No other models available." : "No matching models or accounts.")
                            .font(Pad.sm).foregroundStyle(Pad.textMuted).padding()
                    }
                }.id(query)
            }
        }
    }

    private func row(_ name: String, detail: String?, id: String?, quota: String? = nil) -> some View {
        let active = id == selected
        return Button { choose(id) } label: {
            HStack(spacing: 12) {
                Image(systemName: active ? "checkmark.circle.fill" : "circle")
                    .font(.system(size: 18)).foregroundStyle(active ? Pad.accent : Pad.textFaint)
                VStack(alignment: .leading, spacing: 3) {
                    Text(name).font(Pad.baseMedium).foregroundStyle(active ? Pad.brand800 : Pad.text)
                    if let detail { Text(detail).font(Pad.sm).foregroundStyle(Pad.textMuted) }
                }.layoutPriority(1)
                Spacer(minLength: 0)
                if let quota, quota != "No quota reading" {
                    Text(quota).font(Pad.xs).multilineTextAlignment(.trailing).foregroundStyle(Pad.textMuted)
                }
            }.padding(.horizontal, 12).padding(.vertical, 9).frame(minHeight: 52)
                .background(active ? Pad.brand50 : hovered == (id ?? "") ? Pad.slate100 : .clear, in: RoundedRectangle(cornerRadius: 10))
                .contentShape(Rectangle())
        }.buttonStyle(.plain).accessibilityAddTraits(active ? .isSelected : [])
            .onHover { if $0 { hovered = id ?? "" } else if hovered == (id ?? "") { hovered = nil } }
    }
}
