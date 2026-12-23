import SwiftUI

struct CourseModelReview: Decodable {
    struct Selection: Codable {
        typealias Choice = MacWorkflowData.Config.Choice
        var base = Choice()
        var roles: [String: Choice] = [:]
        var fallbacks: [Choice] = []
        var escalate = true

        func edit(saveDefault: Bool = false) throws -> [String: Any] {
            let value = try JSONSerialization.jsonObject(with: JSONEncoder().encode(self))
            return ["selection": value, "saveDefault": saveDefault]
        }

        func choice(for role: MacWorkflowData.Role?) -> Choice {
            role.flatMap { roles[$0.id] } ?? base
        }

        mutating func set(_ choice: Choice, for role: MacWorkflowData.Role?) {
            if let role { roles[role.id] = choice }
            else {
                base = choice
                fallbacks.removeAll { $0.model == choice.model }
            }
        }
    }
    let config: Selection
    let inherited: Bool
    let summary, pipelineSummary: String
}

extension MacWorkflowData.Config.Choice {
    func resolved(in models: [MacWorkflowData.Model], role: MacWorkflowData.Role?) -> MacWorkflowData.Model? {
        if let model, !model.isEmpty { return models.first { $0.id == model } }
        guard let role else { return nil }
        return models.first { $0.id.hasPrefix(role.provider + ":") && $0.id.hasSuffix(":" + role.model) }
    }

    func level(for role: MacWorkflowData.Role?) -> String {
        effort ?? (model?.isEmpty != false ? role?.effort : nil) ?? ""
    }
}

struct CourseModelPanel: View {
    let route: CourseModelReview
    let flow: MacWorkflowData
    let code: String
    let busy: Bool
    let running: Bool
    let save: @MainActor ([String: Any]) async throws -> Void
    private struct EditorTarget: Identifiable {
        let task: MacWorkflowData.Role?
        var id: String { task?.id ?? "base" }
    }
    @State private var editor: EditorTarget?
    @State private var hovering = false
    @State private var error: String?

    var body: some View {
        let base = route.config.base
        let model = base.resolved(in: flow.models, role: nil)
        let allCustom = flow.defaults.allSatisfy { route.config.roles[$0.id] != nil }
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(running ? "Model for new runs" : "Course model").font(Pad.smMedium)
                Spacer()
                Text(route.inherited ? "Pipeline default" : "This course").font(Pad.xs).foregroundStyle(Pad.textMuted)
            }
            Button { open(nil) } label: {
                HStack(spacing: 11) {
                    PadIconTile(icon: "sparkles", fill: Pad.current, size: 36)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(model?.name ?? route.summary).font(Pad.baseMedium).foregroundStyle(Pad.text)
                        Text(allCustom ? "Every task has its own model" : model?.account ?? "Choose a model and effort")
                            .font(Pad.xs).foregroundStyle(Pad.textMuted)
                    }
                    Spacer(minLength: 0)
                    Image(systemName: "chevron.right").foregroundStyle(Pad.brand700)
                }.padding(11).contentShape(Rectangle()).padCard(radius: 11)
                    .overlay(RoundedRectangle(cornerRadius: 11).strokeBorder(hovering ? Pad.brand500 : .clear))
            }.buttonStyle(.plain).onHover { hovering = $0 }.accessibilityLabel("Course model, " + route.summary)
            if let model, !allCustom {
                SourceEffort(model: model, value: base.effort ?? "", compact: true) { level in
                    var next = route.config
                    next.base.effort = level.isEmpty ? nil : level
                    Task {
                        error = nil
                        do { try await save(next.edit()) }
                        catch { self.error = error.localizedDescription }
                    }
                }
            }
            Button { open(flow.defaults.first) } label: {
                HStack {
                    Label("Model & effort by task", systemImage: "slider.horizontal.3")
                    Spacer()
                    if !route.config.roles.isEmpty { Text("\(route.config.roles.count) custom").font(Pad.xs) }
                    Image(systemName: "chevron.right").font(Pad.xs)
                }.font(Pad.smMedium).foregroundStyle(Pad.brand700)
                    .frame(minHeight: 32).contentShape(Rectangle())
            }.buttonStyle(.plain)
            if let error { PadInlineError(message: error) }
        }.padding(12).background(Pad.slate50, in: RoundedRectangle(cornerRadius: 13))
            .disabled(busy)
            .padSheet(item: $editor) { target in
                CourseModelEditor(flow: flow, code: code, route: route, draft: route.config, role: target.task, save: save)
            }
    }

    private func open(_ role: MacWorkflowData.Role?) {
        error = nil
        editor = EditorTarget(task: role)
    }
}

struct CourseModelEditor: View {
    typealias Choice = MacWorkflowData.Config.Choice
    typealias Role = MacWorkflowData.Role
    let flow: MacWorkflowData
    let code: String
    let route: CourseModelReview
    @State var draft: CourseModelReview.Selection
    @State var role: Role?
    let save: @MainActor ([String: Any]) async throws -> Void
    @State private var backups = false
    @State private var taskBackup = false
    @State private var adding = false
    @State private var asDefault = false
    @State private var saving = false
    @State private var issue: String?
    @Environment(\.dismiss) private var dismiss

    private var inherited: [Role] { flow.defaults.filter { draft.roles[$0.id] == nil } }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 12) {
                Text("Course models").font(Pad.font(26, .semibold))
                PadChip(text: code)
                Spacer()
                if !route.inherited {
                    Button("Use pipeline default") { submit(pipeline: true) }
                        .help("Switch this course back to " + route.pipelineSummary)
                        .buttonStyle(.padSecondary)
                }
                Button("Restore automatic") {
                    draft = .init()
                    show(nil)
                }.buttonStyle(.pad(.ghost)).help("Reset all models, efforts and fallbacks in this draft")
            }.padding(18)
            Divider()
            HStack(spacing: 0) {
                sidebar
                Divider()
                Group {
                    if backups { fallbackEditor }
                    else { choiceEditor }
                }.padding(18).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            }
            Divider()
            VStack(alignment: .leading, spacing: 8) {
                if let issue { PadInlineError(message: issue) }
                HStack {
                    VStack(alignment: .leading, spacing: 4) {
                        Toggle("Save as pipeline default", isOn: $asDefault)
                        Text(asDefault ? "Also updates courses that use the pipeline default." : "New runs in " + code + " only.")
                            .font(Pad.xs).foregroundStyle(Pad.textMuted)
                    }
                    Spacer()
                    Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction).buttonStyle(.padSecondary)
                    Button("Save changes") { submit() }.keyboardShortcut(.defaultAction).buttonStyle(.padPrimary)
                }
            }.padding(18)
        }
        .frame(width: 800, height: 610).background(Pad.surface)
        .disabled(saving).interactiveDismissDisabled(saving)
    }

    private func submit(pipeline: Bool = false) {
        saving = true
        Task {
            defer { saving = false }
            do {
                try await save(pipeline ? ["selection": "pipeline"] : draft.edit(saveDefault: asDefault))
                dismiss()
            } catch { issue = error.localizedDescription }
        }
    }

    private func show(_ next: Role?, fallbacks: Bool = false) {
        role = next
        backups = fallbacks
        adding = false
        taskBackup = false
    }

    private func description(_ task: Role?) -> String {
        let choice = draft.choice(for: task)
        if choice.model?.isEmpty != false && task == nil { return "Automatic" }
        let model = choice.resolved(in: flow.models, role: task)
        let name = model?.name ?? (choice.model?.isEmpty != false ? task?.name : nil) ?? "Unavailable"
        return name + " · " + SourceEffort.name(choice.level(for: task))
    }

    private var sidebar: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 4) {
                category("Course default", description(nil), selected: !backups && role == nil) { show(nil) }
                Text("By task").font(Pad.smMedium).foregroundStyle(Pad.textMuted).padding(.horizontal, 11).padding(.top, 9)
                ForEach(flow.defaults) { task in
                    category(task.label, description(task), selected: role?.id == task.id,
                             custom: draft.roles[task.id] != nil) { show(task) }
                }
                Divider().padding(.vertical, 5)
                category("Course fallbacks", "\(draft.fallbacks.count) configured", selected: backups) { show(nil, fallbacks: true) }
            }.padding(10)
        }.frame(width: 255).background(Pad.chrome)
    }

    private func category(_ label: String, _ detail: String, selected: Bool, custom: Bool = false,
                          action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Text(label).font(Pad.smMedium).foregroundStyle(selected ? Pad.brand800 : Pad.text)
                    if custom { Image(systemName: "pin.fill").font(Pad.xs).foregroundStyle(Pad.brand700).accessibilityLabel("Custom") }
                }
                Text(detail).font(Pad.xs).foregroundStyle(Pad.textMuted).lineLimit(1)
            }.padding(.horizontal, 11).padding(.vertical, 9).frame(maxWidth: .infinity, alignment: .leading)
                .background(selected ? Pad.current : .clear, in: RoundedRectangle(cornerRadius: 9)).contentShape(Rectangle())
        }.buttonStyle(.plain).accessibilityAddTraits(selected ? .isSelected : [])
    }

    private var choiceEditor: some View {
        let choice = draft.choice(for: role)
        let current = choice.resolved(in: flow.models, role: role)
        let maths = role?.id == "maths" || (role == nil && draft.roles["maths"] == nil)
        let options = flow.models.filter { (!maths || !$0.id.hasPrefix("antigravity:")) && (!taskBackup || $0.id != current?.id) }
        let id = taskBackup ? choice.fallback : choice.model
        let model = taskBackup ? flow.models.first { $0.id == id } : current
        return VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text(role?.label ?? "Course default").font(Pad.baseMedium)
                Spacer()
                if role == nil && !draft.roles.isEmpty && draft.base.model?.hasPrefix("antigravity:") != true {
                    Button("Use for all tasks") { draft.roles = [:] }.buttonStyle(PadRowStyle(link: true))
                        .help("Remove task overrides and their fallbacks from this draft")
                }
                if let role, draft.roles[role.id] != nil {
                    Button("Use course default") { draft.roles[role.id] = nil; taskBackup = false }.buttonStyle(PadRowStyle(link: true))
                }
            }
            if let role {
                HStack {
                    PadSegmented(selection: $taskBackup, items: [
                        .init(value: false, label: "Primary", icon: nil, help: "Task model"),
                        .init(value: true, label: "Fallback", icon: nil, help: "Try this model first if the primary is unavailable")
                    ])
                    if draft.roles[role.id] == nil { Text("Follows course default").font(Pad.xs).foregroundStyle(Pad.textMuted) }
                }
            } else {
                Text(inherited.count == flow.defaults.count ? "Applies to every task." :
                     "Applies to \(inherited.count) of \(flow.defaults.count) tasks. Pinned tasks keep their settings.")
                    .font(Pad.sm).foregroundStyle(Pad.textMuted)
            }
            if let model {
                SourceEffort(model: model, value: taskBackup ? choice.fallbackEffort ?? "" : choice.level(for: role)) { level in
                    var next = choice
                    if taskBackup { next.fallbackEffort = level }
                    else { next.effort = level }
                    draft.set(next, for: role)
                }
            } else if let id, !id.isEmpty {
                Text("Unavailable · " + id).font(Pad.sm).foregroundStyle(Pad.amber700)
            } else if !taskBackup {
                Text(role.map { $0.name + " · " + SourceEffort.name(choice.level(for: $0)) + " effort. Choose an available model to adjust effort." }
                     ?? "Automatic sets effort by task. Choose a model below to set one effort level.")
                    .font(Pad.sm).foregroundStyle(Pad.textMuted)
            }
            SourceModelList(models: options, selected: id?.isEmpty == true ? nil : id,
                            automatic: taskBackup ? "No task fallback" : "Automatic",
                            detail: taskBackup ? "Use course fallbacks" : role?.name ?? "Choose a model for each task") { newID in
                var next = choice
                if taskBackup {
                    guard newID != choice.fallback else { return }
                    next.fallback = newID
                    next.fallbackEffort = nil
                } else {
                    if newID != choice.model { next.model = newID; next.effort = nil }
                    if let primary = next.resolved(in: flow.models, role: role), primary.id == next.fallback {
                        next.fallback = nil
                        next.fallbackEffort = nil
                    }
                }
                draft.set(next, for: role)
            }.id((role?.id ?? "base") + (taskBackup ? "-fallback" : ""))
            if maths && flow.models.contains(where: { $0.id.hasPrefix("antigravity:") }) {
                Text("Only image-capable models can transcribe maths.").font(Pad.xs).foregroundStyle(Pad.textMuted)
            }
        }
    }

    private var fallbackEditor: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("Course fallbacks").font(Pad.baseMedium)
                Spacer()
                Button(adding ? "Cancel" : "Add fallback") { adding.toggle() }.buttonStyle(.padSecondary)
            }
            if adding {
                SourceModelList(models: flow.models.filter { model in
                    model.id != draft.base.model && !draft.fallbacks.contains { $0.model == model.id }
                }, selected: nil) { id in
                    draft.fallbacks.append(.init(model: id))
                    adding = false
                }
            } else {
                Text("Tried in order after any task fallback.").font(Pad.sm).foregroundStyle(Pad.textMuted)
                ScrollView {
                    VStack(spacing: 16) {
                        ForEach(draft.fallbacks.indices, id: \.self) { i in
                            let choice = draft.fallbacks[i]
                            let model = flow.models.first { $0.id == choice.model }
                            VStack(alignment: .leading, spacing: 8) {
                                HStack {
                                    Text("\(i + 1). " + (model?.label ?? choice.model ?? "Unavailable")).font(Pad.smMedium)
                                    Spacer()
                                    Button { draft.fallbacks.swapAt(i, i - 1) } label: { Image(systemName: "arrow.up") }
                                        .disabled(i == 0).accessibilityLabel("Move up")
                                    Button { draft.fallbacks.swapAt(i, i + 1) } label: { Image(systemName: "arrow.down") }
                                        .disabled(i + 1 == draft.fallbacks.count).accessibilityLabel("Move down")
                                    Button { draft.fallbacks.remove(at: i) } label: { Image(systemName: "minus.circle") }
                                        .accessibilityLabel("Remove fallback")
                                }.buttonStyle(.padIcon)
                                if let model {
                                    SourceEffort(model: model, value: choice.effort ?? "") { draft.fallbacks[i].effort = $0 }
                                }
                                Divider()
                            }
                        }
                    }
                }
                Toggle("Ask the planner to resolve disputed maths or retry failed quotations", isOn: $draft.escalate)
            }
        }
    }
}
