import AppKit
import SwiftUI
import PadModel

/// Settings (`⌘,`), owner's answers P-36 and P-37: its own pane that replaces the app's sidebar, with
/// a short category list and one section at a time, plus search. Ordinary rows only; the server,
/// the data folder, live updates and AI-on-this-Mac tokens are under Advanced.
struct MacSettingsView: SettingsRows {
    @Bindable var model: MacSettingsModel
    let store: MacStore
    let onSignIn: () -> Void
    let onOpenTool: (String) -> Void
    @AppStorage("padsync.library.view") private var libraryView = "grid"
    @AppStorage("padsync.library.sort") private var librarySort = LibrarySort.recent.rawValue
    @AppStorage("padsync.books.sort") private var bookSort = "recent"
    @AppStorage("padsync.mac.followIdleSeconds") private var followIdle = 5
    @AppStorage("padsync.mac.showChat") private var showChat = true
    @AppStorage("padsync.mac.copyButton") private var copyButton = false
    var onDone: () -> Void = {}

    @State private var newTokenName = ""
    @Binding var here: String
    /// A row to show, asked for from ⌘K.
    @Binding var requested: String?
    @AppStorage(GlobalPalette.key, store: MacAppModel.places) private var globalKeys = GlobalPalette.Keys.optionCommandK.rawValue
    @State private var query = ""
    @State fileprivate var destination: String?
    @State private var recovering = false
    /// The rows of each section, for this search and ⌘K's.
    static let settings: [String: [String]] = [
        "account": ["Sync", "Manage devices", "Sync recovery"],
        "appearance": ["Theme"],
        "library": ["Library layout", "Sort notebooks", "Sort books"],
        "notebook": ["Return to iPad view after", "Open new notebooks with chat", "Show Copy Page as Image in the notebook’s bar"],
        "writing": ["Touch gestures", "Lasso"],
        "ai": ["New chats", "Course pipeline", "Let the pipeline consult other models", "Study record", "Account usage"],
        "agents": ["Let the chat model consult other models", "Allowed models"],
        "keyboard": ["Open ⌘K from any app", "Keyboard shortcuts"],
        "performance": ["Notebook connection", "Usage and latency"], "canvas": ["Canvas token"], "advanced": ["Troubleshooting"]
    ]
    private func matching(_ section: Section, _ query: String) -> [String] {
        (Self.settings[section.id] ?? []).filter { title in
            let words = (title + " " + Self.words(for: title)).lowercased()
            return query.split(separator: " ").allSatisfy { words.contains($0) }
        }
    }

    /// Words that find a row beyond its name.
    static func words(for title: String) -> String {
        switch title {
        case "Notebook connection": "automatic direct ipad local network server only sync"
        case "Sync recovery": "re-download everything redownload restore repair refresh"
        case "Manage devices": "signed-in devices sessions revoke sign out"
        case "Return to iPad view after": "follow delay scroll seconds"
        case "Theme": "dark light appearance mode"
        case "New chats": "default model effort"
        case "Open ⌘K from any app": "global shortcut command palette search anywhere hotkey"
        default: ""
        }
    }

    struct Section: Identifiable {
        let id: String
        let title: String
        let icon: String
        /// Words a search matches, beyond the title.
        let keywords: String
    }

    static let sections: [Section] = [
        Section(id: "account", title: "Account and sync", icon: "person.crop.circle", keywords: "sign in github sign out sync now"),
        Section(id: "appearance", title: "Appearance", icon: "circle.lefthalf.filled", keywords: "theme dark light system paper"),
        Section(id: "library", title: "Library and books", icon: "books.vertical", keywords: "grid list sort title author recent progress"),
        Section(id: "notebook", title: "Notebook", icon: "book.closed", keywords: "follow ipad return delay scroll copy image chat panel"),
        Section(id: "writing", title: "Writing and gestures", icon: "pencil.tip", keywords: "touch lasso selection pencil actions web"),
        Section(id: "keyboard", title: "Keyboard", icon: "keyboard", keywords: "shortcut shortcuts command palette global hotkey search"),
        Section(id: "ai", title: "AI models", icon: "sparkles", keywords: "model chat default claude codex pipeline study record effort account"),
        Section(id: "agents", title: "Other models consulted", icon: "person.2", keywords: "ai consult limits parallel running turn subagents sub-agents"),
        Section(id: "performance", title: "Performance", icon: "speedometer", keywords: "direct ipad local network lan 120 fps sync timings stroke live ink save delay erase move scroll follow replies retry poll fast saver balanced"),
        Section(id: "canvas", title: "NUS Canvas", icon: "graduationcap", keywords: "courses connection token"),
        Section(id: "advanced", title: "Advanced", icon: "wrench.and.screwdriver", keywords: "server data folder live updates tokens ai on this mac bridge course access automation mcp troubleshooting full settings"),
    ]

    var body: some View {
        let q = query.trimmingCharacters(in: .whitespaces).localizedLowercase
        let shown = Self.sections.filter { q.isEmpty || $0.title.localizedLowercase.contains(q) || $0.keywords.contains(q) || !matching($0, q).isEmpty }
        let current = shown.first { $0.id == here } ?? shown.first
        HStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 2) {
                HStack {
                    Color.clear.frame(width: 64, height: 1)
                    Spacer()
                    Button("Done", action: onDone).buttonStyle(.pad(.ghost, small: true)).keyboardShortcut(.cancelAction).help("Back (Esc)")
                }
                .frame(height: 36)
                .background(WindowDragArea())
                Text("Settings").font(.system(size: 18, weight: .semibold)).foregroundStyle(Pad.text)
                    .padding(.horizontal, 8).padding(.bottom, 12)
                PadField(placeholder: "Search settings", text: $query, icon: "magnifyingglass").padding(.bottom, 10)
                ScrollView {
                    VStack(spacing: 2) {
                        ForEach(shown) { s in
                            NavRow(title: s.title, icon: s.icon, here: current?.id == s.id) { here = s.id; destination = nil }
                            if !q.isEmpty {
                                ForEach(matching(s, q), id: \.self) { label in
                                    Button(label) { here = s.id; destination = label }
                                        .buttonStyle(.plain).font(Pad.sm).foregroundStyle(Pad.brand700)
                                        .frame(maxWidth: .infinity, alignment: .leading).padding(.leading, 26).padding(.vertical, 4)
                                }
                            }
                        }
                    }
                }
            }
            .padding(.horizontal, 12)
            .frame(width: 240)
            .frame(maxHeight: .infinity)
            .background(Pad.rail)
            .overlay(alignment: .trailing) { Rectangle().fill(Pad.cardBorder).frame(width: 1) }

            ScrollViewReader { reader in
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if let current {
                        Text(current.title).font(Pad.font(Pad.largeTitle, .semibold)).tracking(-0.4).foregroundStyle(Pad.text)
                        if ["appearance", "library", "notebook"].contains(current.id) {
                            Text("These preferences apply to this Mac.").font(Pad.sm).foregroundStyle(Pad.textMuted)
                        }
                        if let err = model.error {
                            PadInlineError(message: err)
                        }
                        VStack(alignment: .leading, spacing: 0) { content(current.id) }.padCard(radius: 12)
                    } else {
                        PadEmpty(icon: "magnifyingglass", title: "No settings match “\(query)”", message: "") { EmptyView() }
                    }
                }
                .frame(maxWidth: 740, alignment: .leading)
                .padding(.horizontal, 40)
                .padding(.top, 48)
                .padding(.bottom, 48)
                .frame(maxWidth: .infinity)
            }
            .overlay(alignment: .topTrailing) {
                if let notice = model.notice {
                    Text(notice).font(Pad.sm).foregroundStyle(Pad.textBody)
                        .padding(.horizontal, 12).padding(.vertical, 6)
                        .background(Pad.surface, in: Capsule()).padding(12)
                        .allowsHitTesting(false)
                }
            }
            .id(current?.id)
            .background(Pad.chrome)
            .task(id: [destination, current?.id, q]) {
                guard let current else { return }
                let id = current.id
                let target = destination ?? (q.isEmpty ? nil : matching(current, q).first)
                if let target, Self.settings[id]?.contains(target) == true {
                    await Task.yield()
                    reader.scrollTo(target, anchor: .center)
                }
            }
            }
        }
        .onChange(of: query) { destination = nil }
        .onChange(of: requested, initial: true) { _, title in
            guard let title else { return }
            query = ""
            requested = nil
            // After the search is empty, which clears the highlight.
            Task {
                try? await Task.sleep(for: .milliseconds(30))
                destination = title
            }
        }
        .padDialog("Re-download everything on this Mac?", isPresented: $recovering,
                   message: "Local edits are sent first. This Mac then requests all synced data again.",
                   action: "Re-download", cancel: "Cancel") { model.recoverSync() }
        .task { await model.refresh() }
    }

    @ViewBuilder
    private func content(_ id: String) -> some View {
        switch id {
        case "account": account
        case "appearance":
            // Text-only segments (L-357); System names what it means now (L-356).
            row("Theme", detail: "Notebook paper stays light in every theme.") {
                PadSegmented(selection: $model.appearance, items: MacSettingsModel.AppearancePreference.allCases.map {
                    .init(value: $0, label: $0 == .system ? "System (currently \(systemIsDark ? "Dark" : "Light"))" : $0.rawValue, icon: nil, help: $0.rawValue)
                })
            }
        case "library":
            row("Library layout") {
                PadSelect(selection: $libraryView, options: [("grid", "Gallery"), ("list", "List"), ("preview", "Preview")], width: 170)
            }
            divider
            row("Sort notebooks") {
                PadSelect(selection: $librarySort, options: [(LibrarySort.recent.rawValue, "Recently edited"), (LibrarySort.newest.rawValue, "Newest first"), (LibrarySort.oldest.rawValue, "Oldest first"), (LibrarySort.title.rawValue, "Title A–Z")], width: 170)
            }
            divider
            row("Sort books") {
                PadSelect(selection: $bookSort, options: [("recent", "Recently read"), ("title", "Title A–Z"), ("author", "Author A–Z"), ("progress", "Furthest read")], width: 170)
            }
        case "notebook":
            row("Return to iPad view after", detail: "Scrolling here pauses following. Turning off Follow iPad keeps it off until you resume.") {
                PadSelect(selection: $followIdle, options: [(1, "1 second"), (2, "2 seconds"), (3, "3 seconds"), (5, "5 seconds"), (10, "10 seconds"), (15, "15 seconds"), (30, "30 seconds"), (0, "Manual")], width: 140)
            }
            divider
            toggle("Open new notebooks with chat", $showChat)
            divider
            toggle("Show Copy Page as Image in the notebook’s bar", $copyButton)
        case "keyboard":
            row("Open ⌘K from any app", detail: GlobalPalette.shared.problem ?? "Search, ask the AI or add a card without switching to padSync.") {
                PadSelect(selection: $globalKeys, options: GlobalPalette.Keys.allCases.map { ($0.rawValue, $0.title) }, width: 140)
            }
            divider
            row("Keyboard shortcuts", detail: "Every shortcut in one sheet.") {
                Button("Show") { NSApp.sendAction(#selector(AppDelegate.showShortcuts(_:)), to: nil, from: nil) }.buttonStyle(.padSecondary)
            }
        case "writing":
            toolRow("Touch gestures", "Configure taps, swipes and gesture feedback in the web editor.", "#gestures")
            divider
            toolRow("Lasso", "Choose how the web editor selects strokes and which actions appear.", "#lasso")
        case "ai", "agents":
            if model.prefsLoaded {
                Group {
                    if id == "ai" { ai } else { MacConsultationSettings(model: model, scope: .chat, destination: destination) }
                }.disabled(model.saving || model.loading)
            } else { unavailable }
        case "performance":
            NotebookConnectionSettings(connection: store.notebookConnection, sync: store.sync)
                .padding(.horizontal, 20).padding(.vertical, 16)
                .id("Notebook connection")
            divider
            if model.timings["followMs"] != nil {
                MacTimingSettings(model: model)
                divider
                toolRow("Usage and latency", "See the request forecast and timings measured by the web editor.", "#performance")
            } else { unavailable }
        case "canvas":
            row("Canvas token", detail: model.canvasConfigured ? "Configured on the server" : "No token configured on the server") {
                Button("Check connection") { Task { await model.checkCanvas() } }
                    .buttonStyle(.padSecondary).disabled(!model.canvasConfigured || model.canvasResult == "Checking…")
            }
            if let result = model.canvasResult { divider; row(result) { EmptyView() } }
        default: advanced
        }
    }

    private var systemIsDark: Bool {
        NSApp.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
    }

    private var account: some View {
        let login = MacAccount.shared.session?.login ?? model.serverLogin
        return VStack(spacing: 0) {
            HStack(spacing: 14) {
                Text(String((login ?? "?").prefix(1)).uppercased())
                    .font(Pad.font(16, .medium)).foregroundStyle(Pad.textBody)
                    .frame(width: 40, height: 40).background(Pad.slate100, in: Circle())
                VStack(alignment: .leading, spacing: 2) {
                    Text(login.map { "@\($0)" } ?? "Not signed in").font(Pad.baseMedium).foregroundStyle(Pad.text)
                    Text(login == nil ? "Sign in to sync notebooks, cards and chats." : "Signed in with GitHub")
                        .font(Pad.font(13)).foregroundStyle(Pad.textMuted)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                if MacAccount.shared.session != nil {
                    Button("Sign out") {
                        Task { await MacAccount.shared.signOut(); await model.refresh() }
                    }
                    .buttonStyle(.padSecondary)
                } else if login == nil {
                    Button("Sign in with GitHub…", action: onSignIn).buttonStyle(.padPrimary)
                }
            }
            .padding(.horizontal, 20).padding(.vertical, 16)
            divider
            // Silent when healthy (P-07): one line says it's up to date, or what needs you.
            row("Sync", detail: syncLine) {
                Button("Sync now") { model.syncNow() }.buttonStyle(.pad(.secondary, small: true))
            }
            divider
            row("Manage devices", detail: "Review signed-in devices and revoke access to this account.") {
                Button("Open devices…") { here = "account"; onOpenTool("#devices") }.disabled(login == nil)
            }
            divider
            row("Sync recovery", detail: "Fetch every synced notebook again on this Mac. Pending edits are kept.") {
                Button("Re-download everything…") { recovering = true }.disabled(login == nil)
            }
        }
    }

    private var syncLine: String {
        switch store.sync.status {
        case .synced, .idle: "Up to date"
        case .syncing: "Syncing…"
        case .offline: "Offline. Changes are kept on this Mac and sync when you're back online."
        case .needsLogin: "Sign in to sync."
        case .localOnly: "Kept on this Mac only."
        case .error: "Can't sync right now. Try again."
        }
    }

    private func facts(_ label: String, _ value: String) -> some View {
        HStack {
            Text(label).foregroundStyle(Pad.textMuted)
            Spacer()
            Text(value).foregroundStyle(Pad.text).lineLimit(1).truncationMode(.middle).textSelection(.enabled)
        }
        .font(Pad.sm)
    }

    /// Technical detail, behind Advanced (P-37).
    private var advanced: some View {
        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 10) {
                facts("Server", Server.host)
                facts("Connection", store.sync.status == .offline ? "Offline" : "Connected")
                facts("Live updates", store.socketStatus == .live ? "On" : "Waiting")
                facts("Data folder", "~/Library/Application Support/padSync")
            }
            .padding(.horizontal, 20).padding(.vertical, 16)
            divider
            Text("AI on this Mac").font(Pad.smMedium).foregroundStyle(Pad.text).padding(.horizontal, 20).padding(.top, 16)
            Text("Course access applies to /course chat requests and the course MCP server. Read shares course material. Run also spends model usage and can publish new pages. Full allows changes to settings, sources, topics and existing pages.")
                .font(Pad.font(13)).foregroundStyle(Pad.textMuted).padding(.horizontal, 20).padding(.top, 2)
            tokens
        }
    }

    private func toggle(_ title: String, _ binding: Binding<Bool>) -> some View {
        row(title) { Toggle(title, isOn: binding).toggleStyle(PadToggleStyle(isSwitch: true, iconOnly: true)) }
    }

    private func toolRow(_ title: String, _ detail: String, _ fragment: String) -> some View {
        row(title, detail: detail) {
            Button(fragment == "#models" || fragment == "#performance" ? "View details…" : "Configure…") { here = Self.settings.first { $0.value.contains(title) }?.key ?? here; onOpenTool(fragment) }.buttonStyle(.padSecondary)
        }
    }

    private var unavailable: some View {
        row(model.loading ? "Loading settings…" : "Settings unavailable", detail: model.loading ? nil : "Check your connection and sign in to sync these preferences.") {
            Button("Retry") { Task { await model.refresh() } }.buttonStyle(.padSecondary).disabled(model.loading)
        }
    }

    @ViewBuilder private var ai: some View {
        if model.catalog.isEmpty {
            row("No models available", detail: "Check that AI on this Mac is running and models are enabled.") {
                Button("Refresh") { Task { await model.refresh() } }.buttonStyle(.padSecondary)
            }
        } else {
            job("New chats", "chat.defaultModel")
            divider
            job("Course pipeline", "ai.pipeline")
            divider
            MacConsultationSettings(model: model, scope: .pipeline, destination: destination)
            divider
            job("Study record", "ai.studyRecord")
        }
        divider
        if !model.allModels.isEmpty {
            DisclosureGroup("Models shown in pickers") {
                ForEach(model.allModels) { choice in
                    toggle(choice.label, Binding(get: { model.isEnabled(choice) }, set: { enabled in
                        Task { await model.setEnabled(choice, enabled) }
                    }))
                }
            }.font(Pad.smMedium).padding(20)
            divider
        }
        toolRow("Account usage", "Check the remaining quota for each login.", "#models")
    }

    private func job(_ title: String, _ key: String) -> some View {
        let pref = model.prefs[key]
        let agent = pref?["agent"]?.string
        let options = pref?["options"]?.object ?? [:]
        let account = options["account"]?.string ?? agent
        let selected = model.catalog.first { $0.account == account && $0.model == options["model"]?.string }
        let fallback = key == "ai.pipeline" ? "Automatic" : key == "chat.defaultModel" ? "Claude default" : "Use chat default"
        let tasks = pref?["tasks"]
        let count = tasks?["roles"]?.object?.count ?? 0
        let current = options["model"]?.string ?? (key == "ai.pipeline" ? fallback : agent?.capitalized ?? fallback)
        func preference(_ agent: String, _ options: [String: JSONValue]) -> JSONValue {
            var fields: [String: JSONValue] = ["agent": .string(agent), "options": .object(options)]
            fields["tasks"] = tasks
            return .object(fields)
        }
        let choices = model.catalog.filter {
            key != "ai.pipeline" || $0.agent != "antigravity" || tasks?["roles"]?["maths"] != nil
        }.map { ($0.id, $0.label) }
        let missing = selected == nil && agent != nil && (key != "ai.pipeline" || options["model"]?.string != nil)
        let exceptions = count == 1 ? "1 task exception" : "\(count) task exceptions"
        return row(title, detail: key == "ai.pipeline" ? "Synced default · \(exceptions). Edit in Sources." : "Synced across devices") {
            VStack(alignment: .trailing, spacing: 8) {
                PadSelect(selection: Binding(get: { selected?.id ?? (missing ? "missing" : "") }, set: { id in
                    let choice = model.catalog.first { $0.id == id }
                    guard choice != nil || id.isEmpty else { return }
                    let value: JSONValue = choice.map { preference($0.agent, $0.options) } ?? (tasks == nil ? .null : preference("claude", [:]))
                    Task { await model.savePreference(key, value) }
                }), options: [("", fallback)] + (missing ? [("missing", current)] : []) + choices, width: 260)
                if let selected, !selected.efforts.isEmpty {
                    PadSelect(selection: Binding(get: { options["effort"]?.string ?? "" }, set: { effort in
                        var next = options
                        next["effort"] = effort.isEmpty ? nil : .string(effort)
                        Task { await model.savePreference(key, preference(selected.agent, next)) }
                    }), options: [("", "Default effort")] + selected.efforts.map { ($0, $0.capitalized + " effort") }, width: 160)
                }
            }
        }
    }

    private var tokens: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                PadField(placeholder: "Token name, e.g. MacBook Pro", text: $newTokenName) { createToken() }
                Button("Create token", action: createToken).buttonStyle(.padPrimary)
            }
            .padding(.horizontal, 20).padding(.vertical, 14)
            if let token = model.newlyCreatedToken {
                HStack(spacing: 8) {
                    Text(token).font(Pad.font(12).monospaced()).foregroundStyle(Pad.brand800).textSelection(.enabled).lineLimit(1).truncationMode(.middle)
                    Spacer()
                    Button("Copy") {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(token, forType: .string)
                    }
                    .buttonStyle(.pad(.secondary, small: true))
                }
                .padding(12)
                .background(Pad.brand50, in: RoundedRectangle(cornerRadius: 10))
                .padding(.horizontal, 24).padding(.bottom, 18)
            }
            ForEach(model.tokens) { t in
                Rectangle().fill(Pad.slate100).frame(height: 1)
                HStack(spacing: 12) {
                    Image(systemName: "key").font(Pad.font(12)).foregroundStyle(Pad.textMuted).frame(width: 24)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(t.name).font(Pad.smMedium).foregroundStyle(Pad.text)
                        Text(t.lastUsedAt.map { "Last used \(Self.short($0))" } ?? "Created \(Self.short(t.createdAt))").font(Pad.xs).foregroundStyle(Pad.textMuted)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    Picker("Course access", selection: Binding(
                        get: { t.courseAccess },
                        set: { level in Task { await model.setCourseAccess(t.id, level: level) } }
                    )) {
                        Text("Off").tag("off")
                        Text("Read").tag("read")
                        Text("Run").tag("run")
                        Text("Full").tag("full")
                    }.fixedSize().disabled(model.saving)
                    Button("Revoke") { Task { await model.revokeToken(t.id) } }.buttonStyle(.pad(.dangerOutline, small: true))
                }
                .padding(.horizontal, 24).padding(.vertical, 12)
            }
        }
    }

    private func createToken() {
        let name = newTokenName.isEmpty ? (Host.current().localizedName ?? "Mac") : newTokenName
        newTokenName = ""
        Task { await model.createBridgeToken(name: name) }
    }
}

private struct NavRow: View {
    let title: String
    let icon: String
    let here: Bool
    let action: () -> Void
    @State private var hovering = false
    var body: some View {
        Button(action: action) {
            HStack(spacing: 9) {
                Image(systemName: icon).font(Pad.font(13)).foregroundStyle(here ? Pad.brand700 : Pad.textMuted).frame(width: 16)
                Text(title).font(Pad.font(Pad.body, here ? .medium : .regular)).foregroundStyle(here ? Pad.brand700 : Pad.textBody)
                Spacer()
            }
            .padding(.horizontal, 10)
            .frame(height: 36)
            .background(here ? Pad.current : hovering ? Pad.surface : .clear, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
    }
}

extension MacSettingsView {
    @MainActor private static let isoFractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    @MainActor private static let isoBasic = ISO8601DateFormatter()

    /// ISO times from the server, written short (P-41).
    static func short(_ iso: String) -> String {
        MainActor.assumeIsolated {
            guard let d = isoFractional.date(from: iso) ?? isoBasic.date(from: iso) else { return iso }
            return PadDate.short(d)
        }
    }
}

private protocol SettingsRows: View {
    var destination: String? { get }
}

private extension SettingsRows {
    func row<Trailing: View>(_ title: String, detail: String? = nil, @ViewBuilder trailing: () -> Trailing) -> some View {
        HStack(alignment: .center, spacing: 16) {
            VStack(alignment: .leading, spacing: 3) {
                Text(title).font(Pad.smMedium).foregroundStyle(Pad.text)
                if let detail { Text(detail).font(Pad.font(13)).foregroundStyle(Pad.textMuted).fixedSize(horizontal: false, vertical: true) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            trailing()
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 16)
        .background(destination == title ? Pad.brand50 : .clear)
        .id(title)
    }

    var divider: some View { Rectangle().fill(Pad.cardBorder).frame(height: 1) }
}

struct MacConsultationSettings: SettingsRows {
    let model: MacSettingsModel
    let scope: MacSettingsModel.Consultation
    var destination: String? = nil
    @State private var expanded = false

    var body: some View {
        let pipeline = scope == .pipeline
        let enabled = model.prefs[scope.rawValue]?["enabled"]?.bool ?? !pipeline
        let title = pipeline ? "Let the pipeline consult other models" : "Let the chat model consult other models"
        VStack(alignment: .leading, spacing: 0) {
            row(title, detail: pipeline ? "Topic planning and claim checks can share inputs with the models you choose. This uses extra quota. Changes save immediately for new jobs in all courses, independently of chat." : nil) {
                Toggle(title, isOn: Binding(get: { enabled }, set: { value in
                    expanded = value
                    Task { await model.updateSubagents("enabled", .bool(value), for: scope) }
                })).toggleStyle(PadToggleStyle(isSwitch: true, iconOnly: true))
            }
            if enabled {
                divider
                if pipeline {
                    let count = model.allowedModels(for: scope).values.reduce(0) { $0 + ($1.object?.count ?? 0) }
                    DisclosureGroup(isExpanded: $expanded) {
                        options
                    } label: {
                        Text(count == 0 ? "Choose models to allow consultations" : "Allowed models (\(count)) and limits")
                            .font(Pad.smMedium).foregroundStyle(Pad.brand700)
                    }.padding(.horizontal, 20).padding(.vertical, 12)
                } else { options }
            }
        }.disabled(model.saving || model.loading || !model.prefsLoaded)
    }

    @ViewBuilder private var options: some View {
        let pipeline = scope == .pipeline
        let allowed = model.allowedModels(for: scope)
        limit("Running at once", "maxRunning", 3, 6)
        divider
        limit(pipeline ? "Total per step" : "Total per turn", "maxPerTurn", 6, 12)
        divider
        row("Allowed models", detail: "Choose the lowest and highest effort each model can use. Work logins are off by default.") {
            if pipeline ? !allowed.isEmpty : model.prefs[scope.rawValue]?["models"] != nil {
                Button(pipeline ? "Clear selection" : "Reset models") {
                    Task { await model.updateSubagents("models", nil, for: scope) }
                }.buttonStyle(.padSecondary)
            }
        }
        ForEach(model.allModels) { choice in
            divider
            agentRow(choice, range: allowed[choice.account]?[choice.model])
        }
        if model.allModels.isEmpty { row("Start the Mac bridge to see available models.") { EmptyView() } }
    }

    private func agentRow(_ choice: MacChatModel.CatalogChoice, range: JSONValue?) -> some View {
        let efforts = choice.efforts
        let low = efforts.firstIndex(of: range?["min"]?.string ?? "") ?? 0
        let high = efforts.firstIndex(of: range?["max"]?.string ?? "") ?? max(0, efforts.count - 1)
        func picker(_ minimum: Bool) -> some View {
            PadSelect(selection: Binding(get: { minimum ? low : high }, set: { index in
                let lower = minimum ? index : min(low, index)
                let upper = minimum ? max(index, high) : index
                let next = JSONValue.object(["min": .string(efforts[lower]), "max": .string(efforts[upper])])
                Task { await model.setRange(choice, next, for: scope) }
            }), options: efforts.indices.map { ($0, efforts[$0]) }, width: 98, small: true)
            .accessibilityLabel(minimum ? "Lowest effort" : "Highest effort")
        }
        return row(choice.label, detail: choice.isWork ? "Work login" : nil) {
            if range != nil && efforts.count > 1 {
                picker(true)
                Text("to").font(Pad.sm)
                picker(false)
            }
            Toggle(choice.label, isOn: Binding(get: { range != nil }, set: { enabled in
                Task { await model.setRange(choice, enabled ? choice.fullRange : nil, for: scope) }
            })).toggleStyle(PadToggleStyle(isSwitch: true, iconOnly: true))
        }
    }

    private func limit(_ title: String, _ key: String, _ fallback: Int, _ maximum: Int) -> some View {
        row(title) {
            PadSelect(selection: Binding(get: { Int(model.prefs[scope.rawValue]?[key]?.int ?? Int64(fallback)) }, set: { value in
                Task { await model.updateSubagents(key, .int(Int64(value)), for: scope) }
            }), options: (1...maximum).map { ($0, String($0)) }, width: 90)
        }
    }
}
