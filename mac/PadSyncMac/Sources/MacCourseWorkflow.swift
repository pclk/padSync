import SwiftUI

struct MacWorkflowData: Decodable {
    struct Config: Codable {
        struct Choice: Codable {
            var model, effort, fallback, fallbackEffort: String?
        }
        var mode, instructions, strategy: String
        var roles: [String: Choice]
        var useRoles, escalate, locked: Bool
        var rounds: Int
        var criteria: [String]
        var modeLabel: String { mode == "auto" ? "Autonomous" : mode.capitalized }
    }
    struct Role: Decodable, Identifiable {
        let id, label, provider, model, name, effort: String
    }
    struct Model: Decodable, Identifiable {
        let id, label, name, account, quota: String
        let effortOptions: [String]
        var defaultEffort: String?
    }
    struct Plan: Decodable {
        struct Proposal: Decodable {
            struct File: Decodable, Identifiable {
                let id, path, use, reason: String
                let pages: String?
                let estimate: Int?
            }
            let strategy: String
            let criteria: [String]
            let files: [File]
        }
        struct Coverage: Decodable {
            struct Gap: Decodable { let topic, missing: String }
            let gaps: [Gap]
            let rounds: Int
            let reason: String
            let added: [String]
        }
        var outputs: MacRunOutputs?
        let proposal: Proposal
        let coverage: Coverage?
        let scope: String
        let jobId, estimate: String?
    }
    let config: Config
    let models: [Model]
    let defaults: [Role]
    let pending, report: Plan?
}

struct MacCourseWorkflow: View {
    let data: MacWorkflowData
    @State var config: MacWorkflowData.Config
    let save: ([String: Any]) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(alignment: .leading) {
            HStack {
                Text("Source planning").font(.title2.weight(.semibold))
                Spacer()
                Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
                Button("Save") {
                    if let bytes = try? JSONEncoder().encode(config),
                       let object = try? JSONSerialization.jsonObject(with: bytes) as? [String: Any] { save(object) }
                }.buttonStyle(.padPrimary).keyboardShortcut(.defaultAction)
            }.padding(.horizontal, 20).padding(.top, 18)
            PadForm {
                PadFormSection("Mode") {
                    PadSegmented(selection: $config.mode, items: [
                        .init(value: "manual", label: "Manual", icon: nil, help: "Manual"),
                        .init(value: "assisted", label: "Assisted", icon: nil, help: "Assisted"),
                        .init(value: "auto", label: "Autonomous", icon: nil, help: "Autonomous")
                    ]).accessibilityLabel("Mode")
                    if config.mode == "manual" {
                        Text("Read the files you select without a planning pass.").foregroundStyle(Pad.textMuted)
                    } else {
                        Text(config.mode == "assisted"
                            ? "Review the proposed files before reading, including scheduled updates."
                            : "Let the planner choose from eligible files, including scheduled updates.")
                        Text("AI week assignment also checks PDF page ranges. The week and file limits for page updates still apply.")
                            .foregroundStyle(Pad.textMuted)
                        TextField("Course priorities", text: $config.instructions, prompt: .padHint("Course priorities"), axis: .vertical).padInput().lineLimit(2...5)
                        TextField("Reusable strategy", text: $config.strategy, prompt: .padHint("Reusable strategy"), axis: .vertical).padInput().lineLimit(2...6)
                        TextField("Coverage criteria, one per line", text: Binding(
                            get: { config.criteria.joined(separator: "\n") },
                            set: { config.criteria = $0.components(separatedBy: "\n") }
                        ), prompt: .padHint("Coverage criteria, one per line"), axis: .vertical).padInput().lineLimit(2...6)
                        Text("Leave these blank to learn a strategy and criteria from the first update.").foregroundStyle(Pad.textMuted)
                        Toggle("Keep my strategy and criteria unchanged", isOn: $config.locked)
                        PadSelect(selection: $config.rounds, options: (0...2).map { ($0, String($0)) }, title: "Supplementary rounds · up to two files each")
                    }
                }
            }.padding(.horizontal, 18)
        }.frame(width: 640, height: config.mode == "manual" ? 258 : 580)
    }
}

struct MacReadingReview: View {
    let plan: MacWorkflowData.Plan
    let submit: (String, [String: String]?) -> Void
    @State private var choices: [String: String] = [:]
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text(plan.jobId == nil ? "Last source decisions" : "Review source plan").font(.title2.weight(.semibold))
                Spacer()
                Text(plan.scope)
                Button("Close") { dismiss() }.keyboardShortcut(.cancelAction)
            }
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    if let outputs = plan.outputs { Text(outputs.summary).font(Pad.baseMedium).foregroundStyle(Pad.brand700) }
                    if let estimate = plan.estimate {
                        Text("Original primary selection · \(estimate), excluding coverage checks and supplements.").foregroundStyle(Pad.textMuted)
                    }
                    Text(plan.proposal.strategy)
                    Text(plan.proposal.criteria.joined(separator: " · ")).foregroundStyle(Pad.textMuted)
                    if let coverage = plan.coverage {
                        Text("\(coverage.rounds) supplementary rounds · \(coverage.gaps.count) reported gaps").font(.headline)
                        Text(coverage.reason)
                        ForEach(coverage.gaps, id: \.topic) { gap in Text(gap.topic + " · " + gap.missing).foregroundStyle(.orange) }
                    }
                    ForEach(plan.proposal.files) { file in
                        Divider()
                        HStack {
                            VStack(alignment: .leading) {
                                Text(file.path).fontWeight(.medium).textSelection(.enabled)
                                if let pages = file.pages { Text("Pages " + pages).font(.caption) }
                                else if let count = file.estimate { Text("\(count) pages").font(.caption) }
                                Text(file.reason).foregroundStyle(Pad.textMuted)
                            }
                            Spacer()
                            if plan.jobId != nil {
                                PadSelect(selection: Binding(get: { choices[file.id] ?? file.use },
                                    set: { choices[file.id] = $0 }),
                                    options: [("read", "Read first"), ("reserve", "Reserve"), ("skip", "Skip")], expands: true).frame(width: 126).accessibilityLabel("Use")
                            } else {
                                Text(plan.coverage?.added.contains(file.id) == true ? "Supplement" : file.use.capitalized)
                            }
                        }
                    }
                }.frame(maxWidth: .infinity, alignment: .leading)
            }
            if let id = plan.jobId {
                HStack {
                    Text("Reserve files can fill gaps. Skipped files stay pending.").foregroundStyle(Pad.textMuted)
                    Spacer()
                    Button("Dismiss") { submit(id, nil) }
                    Button("Approve and read") { submit(id, choices) }.buttonStyle(.padPrimary).keyboardShortcut(.defaultAction)
                        .disabled(!plan.proposal.files.contains { (choices[$0.id] ?? $0.use) == "read" })
                }
            }
        }.padding(20).frame(width: 680, height: 540)
    }
}
