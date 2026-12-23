import PadModel
import SwiftUI

/// Changes are scoped to the run that opened this sheet, even when a new run starts.
struct MacRunRecovery: View {
    let data: JSONValue
    let reload: @MainActor () async throws -> [JSONValue]
    let save: @MainActor ([String: Any]) async throws -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var primary = ""
    @State private var effort = ""
    @State private var mechanical = ""
    @State private var fallbacks: [String] = []
    @State private var inheritFallbacks = true
    @State private var separateReview = false
    @State private var retryFailed = false
    typealias Model = MacWorkflowData.Model
    @State private var models: [Model] = []
    @State private var error = ""
    @State private var working = false
    private var control: JSONValue { data["control"] ?? .null }
    private var status: JSONValue { data["recovery"] ?? .null }
    private var chosen: Model? { models.first { $0.id == primary } }
    private var paused: Bool { control.yes("paused") }
    private var choices: [Model] { models.filter { $0.id != primary && !fallbacks.contains($0.id) } }
    private var missing: Bool {
        (!primary.isEmpty && chosen == nil) || (!effort.isEmpty && chosen?.effortOptions.contains(effort) != true) ||
        (!["", "auto", "primary"].contains(mechanical) && !models.contains { $0.id == mechanical }) ||
        (!inheritFallbacks && fallbacks.contains { id in !models.contains { $0.id == id } })
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text("Models & recovery").font(.title2.bold())
                Spacer()
                if working { ProgressView() }
                Button("Reload models") {
                    perform { models = try decode(await reload()) }
                }
            }.padding(16)
            if !error.isEmpty { Text(error).foregroundStyle(.red).padding(.horizontal).textSelection(.enabled) }
            PadForm {
                PadFormSection("This run") {
                    if !status.str("limit").isEmpty {
                        Text("Run \(status.str("limit")) limit reached. Change it in Direct to allow more calls.").foregroundStyle(.orange)
                    }
                    if !status.str("reason").isEmpty {
                        Text(status.str("reason")).foregroundStyle(.orange)
                        Text(status.str("task")).textSelection(.enabled)
                    }
                    if paused { Text("Manually paused. Apply keeps it paused. Apply & resume and Retry now lift the pause.") }
                    if !status.str("primary").isEmpty {
                        LabeledContent("Pipeline", value: status.str("primary"))
                        if !status.str("selected").isEmpty { LabeledContent("Last selection", value: status.str("selected")) }
                        if !status.rows("mechanical").isEmpty {
                            LabeledContent("OCR & extraction", value: status.rows("mechanical").compactMap(\.string).joined(separator: ", "))
                        }
                        if !status.rows("fallbacks").isEmpty {
                            LabeledContent("Fallback order", value: status.rows("fallbacks").compactMap(\.string).joined(separator: " → "))
                        }
                    } else { Text("Waiting for the bridge to report its active models.") }
                    Text("Current calls finish on their existing model. Waiting and future calls use your changes. Completed work stays in place.").foregroundStyle(.secondary)
                }
                PadFormSection("Model choices for this run only") {
                    RunModelButton(title: "Pipeline model", models: models, value: primary, original: "Original pipeline model") { id in
                        guard id != primary else { return }
                        primary = id
                        effort = ""
                        mechanical = id.isEmpty ? "" : "primary"
                        inheritFallbacks = id.isEmpty
                        fallbacks = []
                        separateReview = false
                    }
                    if let chosen {
                        SourceEffort(model: chosen, value: effort) { effort = $0 }
                    }
                    RunModelButton(title: "OCR & extraction", models: models, value: mechanical,
                                   original: "Original setting", mechanical: true) { mechanical = $0 }
                    if primary.hasPrefix("antigravity:") {
                        Text("Image calls need a Claude or Codex model. Choose one for OCR or as a fallback.").foregroundStyle(.orange)
                    }
                    if missing { Text("A selected model is unavailable. Choose a replacement or restore the original settings.").foregroundStyle(.orange) }
                }
                PadFormSection("Fallbacks") {
                    Toggle("Keep the run’s original fallback list", isOn: $inheritFallbacks)
                    if !inheritFallbacks {
                        ForEach(fallbacks, id: \.self) { id in
                            HStack {
                                Text(models.first { $0.id == id }?.label ?? id)
                                Spacer()
                                Button("Move up") {
                                    if let i = fallbacks.firstIndex(of: id), i > 0 { fallbacks.swapAt(i, i - 1) }
                                }.disabled(id == fallbacks.first)
                                Button("Remove") { fallbacks.removeAll { $0 == id } }
                            }
                        }
                        RunModelButton(title: "Add fallback", models: choices, value: "") { fallbacks.append($0) }
                            .disabled(choices.isEmpty || fallbacks.count >= 12)
                    }
                    Toggle("Prefer the first fallback for citation review", isOn: $separateReview)
                    Text("Changing the pipeline model starts with no fallbacks. Add logins in the order you want to use them.").foregroundStyle(.secondary)
                }
                if status.num("failedCount") > 0 {
                    PadFormSection("Failed files (\(status.num("failedCount")))") {
                        if status.yes("reading") {
                            Toggle("Retry failed files once after reading the remaining files", isOn: $retryFailed)
                        } else { Text("When this run finishes, select failed files in the sidebar to try them again.") }
                        ForEach(status.rows("failures"), id: \.rowID) { file in
                            Text(file.str("name")).bold()
                            Text(file.str("error")).foregroundStyle(.secondary).textSelection(.enabled)
                        }
                    }
                }
            }.padding(.horizontal, 18)
            HStack {
                Button("Restore original models") { submit(["routing": NSNull()]) }
                Spacer()
                Button("Close") { dismiss() }.keyboardShortcut(.cancelAction)
                if !status.str("reason").isEmpty && status.str("limit").isEmpty {
                    Button("Retry now") { apply(retry: true, resume: true) }
                        .help("Try the selected models before the automatic retry time. Call and token limits still apply.")
                        .disabled(missing)
                }
                if paused && status.str("limit").isEmpty { Button("Apply & resume") { apply(resume: true) }.disabled(missing) }
                Button("Apply") { apply() }.buttonStyle(.padPrimary).disabled(missing)
            }.padding(16)
        }
        .frame(minWidth: 710, idealWidth: 760, minHeight: 510, idealHeight: 630)
        .disabled(working)
        .onAppear {
            do { models = try decode(data.rows("models")) }
            catch { self.error = error.localizedDescription }
            let route = control["routing"] ?? status["applied"] ?? .null
            primary = route.str("primary")
            effort = route.str("effort")
            mechanical = route.str("mechanical")
            fallbacks = route.rows("fallbacks").compactMap(\.string)
            inheritFallbacks = route["fallbacks"] == nil
            separateReview = route["separateReview"]?.bool ?? status.yes("separateReview")
            retryFailed = control.yes("retryFailed")
        }
    }

    private func decode(_ rows: [JSONValue]) throws -> [Model] {
        try JSONDecoder().decode([Model].self, from: JSONValue.array(rows).serialized())
    }

    private func apply(retry: Bool = false, resume: Bool = false) {
        var routing: [String: Any] = ["separateReview": separateReview]
        if !primary.isEmpty { routing["primary"] = primary }
        if !effort.isEmpty { routing["effort"] = effort }
        if !mechanical.isEmpty { routing["mechanical"] = mechanical }
        if !inheritFallbacks { routing["fallbacks"] = fallbacks }
        var patch: [String: Any] = ["routing": routing]
        if resume { patch["paused"] = false }
        if retry { patch["retryToken"] = UUID().uuidString }
        if status.yes("reading") && status.num("failedCount") > 0 { patch["retryFailed"] = retryFailed }
        submit(patch)
    }

    private func submit(_ patch: [String: Any]) {
        perform {
            try await save(patch)
            dismiss()
        }
    }

    private func perform(_ operation: @escaping @MainActor () async throws -> Void) {
        working = true
        error = ""
        Task { @MainActor in
            defer { working = false }
            do { try await operation() }
            catch { self.error = error.localizedDescription }
        }
    }
}

private struct RunModelButton: View {
    let title: String
    let models: [MacWorkflowData.Model]
    let value: String
    var original: String?
    var mechanical = false
    let choose: (String) -> Void
    @State private var open = false

    private var label: String {
        switch value {
        case "": original ?? "Choose a model"
        case "primary": "Same as pipeline model"
        case "auto": "Auto (Sonnet for Opus)"
        default: models.first { $0.id == value }?.label ?? value
        }
    }

    var body: some View {
        Button { open = true } label: {
            HStack(spacing: 12) {
                Text(title).font(Pad.smMedium)
                Spacer()
                Text(label).font(Pad.baseMedium).foregroundStyle(Pad.brand700)
                Image(systemName: "chevron.right").foregroundStyle(Pad.textMuted)
            }.frame(minHeight: 40).contentShape(Rectangle())
        }.buttonStyle(.plain)
            .popover(isPresented: $open) {
                VStack(spacing: 12) {
                    if mechanical {
                        HStack {
                            Button("Same as pipeline model") { select("primary") }
                            Button("Auto (Sonnet for Opus)") { select("auto") }
                        }.buttonStyle(.padSecondary)
                    }
                    SourceModelList(models: models, selected: value.isEmpty ? nil : value, automatic: original) {
                        select($0 ?? "")
                    }
                }.padding(14).frame(width: 455, height: 380)
            }
    }

    private func select(_ value: String) {
        open = false
        choose(value)
    }
}
