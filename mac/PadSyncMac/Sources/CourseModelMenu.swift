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
    }
    let config: Selection
    let inherited: Bool
    let summary, pipelineSummary: String
}

struct CourseModelMenu: View {
    typealias Selection = CourseModelReview.Selection
    let route: CourseModelReview
    let flow: MacWorkflowData
    let code: String
    let busy: Bool
    let save: @MainActor ([String: Any]) async throws -> Void
    @State private var editing = false
    @State private var error: String?

    private var single: [MacWorkflowData.Model] {
        flow.models.filter { !$0.id.hasPrefix("antigravity:") }
    }

    private func choose(_ selection: Selection?, saveDefault: Bool = false) {
        Task {
            error = nil
            do { try await save(selection?.edit(saveDefault: saveDefault) ?? ["selection": "pipeline"]) }
            catch { self.error = error.localizedDescription }
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Course model").font(Pad.smMedium)
                    Text(route.inherited ? "Pipeline default" : "This course").font(Pad.xs).foregroundStyle(Pad.textMuted)
                }
                Spacer(minLength: 6)
                Menu {
                    Button { choose(nil) } label: {
                        let title = "Use pipeline default · " + route.pipelineSummary
                        if route.inherited { Label(title, systemImage: "checkmark") } else { Text(title) }
                    }
                    Button { choose(.init()) } label: {
                        if !route.inherited && route.config.base.model == nil && route.config.roles.isEmpty {
                            Label("Automatic", systemImage: "checkmark")
                        } else { Text("Automatic") }
                    }
                    Divider()
                    Section("One model for all tasks") {
                        ForEach(single.prefix(5)) { model in
                            Button {
                                choose(.init(base: .init(model: model.id)))
                            } label: {
                                if !route.inherited && route.config.base.model == model.id && route.config.roles.isEmpty {
                                    Label(model.label, systemImage: "checkmark")
                                } else { Text(model.label) }
                            }
                        }
                    }
                    if single.count > 5 {
                        Menu("All models") {
                            ForEach(single) { model in
                                Button(model.label) { choose(.init(base: .init(model: model.id))) }
                            }
                        }
                    }
                    Divider()
                    if !route.inherited {
                        Button("Save as pipeline default") { choose(route.config, saveDefault: true) }
                    }
                    Button("Customize by task…") { error = nil; editing = true }
                } label: {
                    Label(route.summary, systemImage: "sparkles").lineLimit(1)
                }.fixedSize(horizontal: false, vertical: true).frame(maxWidth: 220)
                .disabled(busy).accessibilityLabel("Course model, " + route.summary)
            }
            if let error { PadInlineError(message: error) }
        }
        .sheet(isPresented: $editing) {
            CourseModelEditor(flow: flow, code: code, draft: route.config, save: save)
        }
    }
}

private struct CourseModelEditor: View {
    typealias Choice = MacWorkflowData.Config.Choice
    typealias Role = MacWorkflowData.Role
    let flow: MacWorkflowData
    let code: String
    @State var draft: CourseModelReview.Selection
    let save: @MainActor ([String: Any]) async throws -> Void
    @State private var asDefault = false
    @State private var saving = false
    @State private var issue: String?
    @Environment(\.dismiss) private var dismiss

    private var inherited: [Role] { flow.defaults.filter { draft.roles[$0.id] == nil } }
    private var exceptions: [Role] { flow.defaults.filter { draft.roles[$0.id] != nil } }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text("Course models").font(Pad.font(26, .semibold))
                Spacer()
                Button("Restore automatic") { draft = .init() }.buttonStyle(.link)
            }.padding(22)
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    HStack(spacing: 12) {
                        Image(systemName: "square.3.layers.3d").foregroundStyle(Pad.brand700)
                            .padding(10).background(Pad.current, in: RoundedRectangle(cornerRadius: 10))
                        VStack(alignment: .leading, spacing: 4) {
                            Text("Course default").font(Pad.baseMedium)
                            Text(inherited.isEmpty ? "All tasks have exceptions" : inherited.map(\.label).joined(separator: ", "))
                                .font(Pad.xs).foregroundStyle(Pad.textMuted).fixedSize(horizontal: false, vertical: true)
                        }
                        Spacer()
                        picker($draft.base, title: "Course default")
                    }.padding(14).padCard()
                    HStack {
                        Text("Exceptions").font(Pad.baseMedium)
                        Spacer()
                        Menu {
                            ForEach(inherited) { role in
                                Button(role.label) { draft.roles[role.id] = Choice() }
                            }
                        } label: { Label("Add exception", systemImage: "plus") }
                        .fixedSize().disabled(inherited.isEmpty)
                    }
                    if exceptions.isEmpty {
                        Text("Add a task to use a different model for it.").font(Pad.sm).foregroundStyle(Pad.textMuted)
                    } else {
                        VStack(spacing: 12) {
                            ForEach(exceptions) { role in
                                HStack {
                                    Text(role.label)
                                    Spacer()
                                    picker(binding(role), title: role.label, role: role)
                                    Button { draft.roles[role.id] = nil } label: { Image(systemName: "minus.circle") }
                                        .buttonStyle(.padIcon).help("Use the course default").accessibilityLabel("Remove " + role.label)
                                }
                            }
                        }.padding(14).padCard()
                    }
                    DisclosureGroup {
                        advanced.padding(.top, 12)
                    } label: {
                        HStack {
                            Text("Advanced")
                            Spacer()
                            Text("Accounts, effort and fallback models").font(Pad.xs).foregroundStyle(Pad.textMuted)
                        }
                    }
                }.padding(.horizontal, 22).padding(.bottom, 18)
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
                    Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
                    Button("Save changes") {
                        saving = true
                        Task {
                            defer { saving = false }
                            do { try await save(draft.edit(saveDefault: asDefault)); dismiss() }
                            catch { issue = error.localizedDescription }
                        }
                    }.keyboardShortcut(.defaultAction).buttonStyle(.padPrimary)
                }
            }.padding(18).background(Pad.surface)
        }
        .frame(width: 630, height: 535).background(Pad.chrome)
        .disabled(saving).interactiveDismissDisabled(saving)
    }

    private func binding(_ role: Role) -> Binding<Choice> {
        Binding(get: { draft.roles[role.id] ?? Choice() }, set: { draft.roles[role.id] = $0 })
    }

    private func picker(_ value: Binding<Choice>, title: String, role: Role? = nil, backup: Bool = false) -> some View {
        let id = (backup ? value.wrappedValue.fallback : value.wrappedValue.model) ?? ""
        let maths = role?.id == "maths" || (role == nil && inherited.contains { $0.id == "maths" })
        let models = flow.models.filter { !maths || !$0.id.hasPrefix("antigravity:") }
        return Picker(title, selection: Binding(get: { id }, set: { next in
            if backup { value.wrappedValue.fallback = next; value.wrappedValue.fallbackEffort = nil }
            else { value.wrappedValue.model = next.isEmpty ? nil : next; value.wrappedValue.effort = nil }
        })) {
            Text(backup ? "No task fallback" : role.map { "Automatic · " + $0.name } ?? "Automatic").tag("")
            if !id.isEmpty && !models.contains(where: { $0.id == id }) { Text("Unavailable · " + id).tag(id) }
            ForEach(models) { m in Text(m.label).tag(m.id) }
        }.labelsHidden().frame(width: 224)
    }

    @ViewBuilder private func effort(_ value: Binding<Choice>, role: Role? = nil, backup: Bool = false) -> some View {
        let choice = value.wrappedValue
        let id = (backup ? choice.fallback : choice.model) ?? ""
        let current = flow.models.first { m in
            if id.isEmpty, !backup, let role { return m.id.hasPrefix(role.provider + ":") && m.id.hasSuffix(":" + role.model) }
            return m.id == id
        }
        let options = current?.effortOptions ?? []
        let effort = (backup ? choice.fallbackEffort : choice.effort) ?? (id.isEmpty && !backup ? role?.effort ?? "" : "")
        Picker("Effort", selection: Binding(get: { effort }, set: { next in
            if backup { value.wrappedValue.fallbackEffort = next }
            else { value.wrappedValue.effort = next }
        })) {
            Text("Auto").tag("")
            if !effort.isEmpty && !options.contains(effort) { Text(effort).tag(effort) }
            ForEach(options, id: \.self) { Text($0.capitalized).tag($0) }
        }.frame(width: 148).disabled(options.isEmpty)
    }

    private var advanced: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let model = flow.models.first(where: { $0.id == draft.base.model }) {
                HStack { Text(model.account + " · " + model.quota).font(Pad.xs); Spacer(); effort($draft.base) }
            } else if draft.base.model == nil {
                ForEach(inherited) { role in
                    HStack { Text(role.label); Spacer(); Text(role.name).foregroundStyle(Pad.textMuted) }
                }
            }
            ForEach(exceptions) { role in
                let entry = binding(role)
                Divider()
                HStack { Text(role.label).font(Pad.smMedium); Spacer(); effort(entry, role: role) }
                HStack {
                    picker(entry, title: role.label + " fallback", role: role, backup: true)
                    Spacer()
                    effort(entry, role: role, backup: true)
                }
            }
            Divider()
            HStack {
                Text("Course fallbacks").font(Pad.smMedium)
                Spacer()
                Menu("Add fallback") {
                    ForEach(flow.models) { model in
                        Button(model.label) { draft.fallbacks.append(.init(model: model.id)) }
                            .disabled(model.id == draft.base.model || draft.fallbacks.contains { $0.model == model.id })
                    }
                }.fixedSize()
            }
            ForEach(draft.fallbacks.indices, id: \.self) { i in
                let choice = draft.fallbacks[i]
                HStack {
                    Text(flow.models.first { $0.id == choice.model }?.label ?? "Unavailable").lineLimit(1)
                    Spacer()
                    effort($draft.fallbacks[i])
                    Button { draft.fallbacks.swapAt(i, i - 1) } label: { Image(systemName: "arrow.up") }.disabled(i == 0)
                    Button { draft.fallbacks.swapAt(i, i + 1) } label: { Image(systemName: "arrow.down") }.disabled(i + 1 == draft.fallbacks.count)
                    Button { draft.fallbacks.remove(at: i) } label: { Image(systemName: "minus.circle") }
                }
            }
            Toggle("Ask the planner to resolve disputed maths or retry failed quotations", isOn: $draft.escalate)
        }.padding(14).padCard()
    }
}
