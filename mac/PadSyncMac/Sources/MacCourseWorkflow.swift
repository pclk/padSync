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
                }.keyboardShortcut(.defaultAction)
            }.padding(.horizontal, 20).padding(.top, 18)
            Form {
                Section("Source planning") {
                    Picker("Mode", selection: $config.mode) {
                        Text("Manual").tag("manual")
                        Text("Assisted").tag("assisted")
                        Text("Autonomous").tag("auto")
                    }.pickerStyle(.segmented)
                    if config.mode == "manual" {
                        Text("Read the files you select without a planning pass.").foregroundStyle(.secondary)
                    } else {
                        Text(config.mode == "assisted"
                            ? "Review the proposed files before reading, including scheduled updates."
                            : "Let the planner choose from eligible files, including scheduled updates.")
                        Text("AI week assignment also checks PDF page ranges. The week and file limits for page updates still apply.")
                            .foregroundStyle(.secondary)
                        TextField("Course priorities", text: $config.instructions, axis: .vertical).lineLimit(2...5)
                        TextField("Reusable strategy", text: $config.strategy, axis: .vertical).lineLimit(2...6)
                        TextField("Coverage criteria, one per line", text: Binding(
                            get: { config.criteria.joined(separator: "\n") },
                            set: { config.criteria = $0.components(separatedBy: "\n") }
                        ), axis: .vertical).lineLimit(2...6)
                        Text("Leave these blank to learn a strategy and criteria from the first update.").foregroundStyle(.secondary)
                        Toggle("Keep my strategy and criteria unchanged", isOn: $config.locked)
                        Picker("Supplementary rounds · up to two files each", selection: $config.rounds) {
                            ForEach(0...2, id: \.self) { Text(String($0)).tag($0) }
                        }
                    }
                }
            }.formStyle(.grouped)
        }.frame(width: 640, height: config.mode == "manual" ? 220 : 520)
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
                    if let estimate = plan.estimate {
                        Text("Original primary selection · \(estimate), excluding coverage checks and supplements.").foregroundStyle(.secondary)
                    }
                    Text(plan.proposal.strategy)
                    Text(plan.proposal.criteria.joined(separator: " · ")).foregroundStyle(.secondary)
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
                                Text(file.reason).foregroundStyle(.secondary)
                            }
                            Spacer()
                            if plan.jobId != nil {
                                Picker("Use", selection: Binding(get: { choices[file.id] ?? file.use },
                                    set: { choices[file.id] = $0 })) {
                                    Text("Read first").tag("read")
                                    Text("Reserve").tag("reserve")
                                    Text("Skip").tag("skip")
                                }.labelsHidden().frame(width: 118)
                            } else {
                                Text(plan.coverage?.added.contains(file.id) == true ? "Supplement" : file.use.capitalized)
                            }
                        }
                    }
                }.frame(maxWidth: .infinity, alignment: .leading)
            }
            if let id = plan.jobId {
                HStack {
                    Text("Reserve files can fill gaps. Skipped files stay pending.").foregroundStyle(.secondary)
                    Spacer()
                    Button("Dismiss") { submit(id, nil) }
                    Button("Approve and read") { submit(id, choices) }.keyboardShortcut(.defaultAction)
                        .disabled(!plan.proposal.files.contains { (choices[$0.id] ?? $0.use) == "read" })
                }
            }
        }.padding(20).frame(width: 680, height: 540)
    }
}
