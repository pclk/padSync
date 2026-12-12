import AppKit
import SwiftUI

/// Settings (`⌘,`), owner's answers P-36 and P-37: its own pane that replaces the app's sidebar, with
/// a short category list and one section at a time, plus search. Ordinary rows only; the server,
/// the data folder, live updates and AI-on-this-Mac tokens are under Advanced.
struct MacSettingsView: View {
    @Bindable var model: MacSettingsModel
    let store: MacStore
    let onSignIn: () -> Void
    let onOpenWebSettings: () -> Void
    var onDone: () -> Void = {}

    @State private var newTokenName = ""
    @State private var here = "account"
    @State private var query = ""

    private struct Section: Identifiable {
        let id: String
        let title: String
        let icon: String
        /// Words a search matches, beyond the title.
        let keywords: String
    }

    private let sections: [Section] = [
        Section(id: "account", title: "Account and sync", icon: "person.crop.circle", keywords: "sign in github sign out sync now"),
        Section(id: "appearance", title: "Appearance", icon: "circle.lefthalf.filled", keywords: "theme dark light system paper"),
        Section(id: "notebook", title: "Notebook", icon: "book.closed", keywords: "follow ipad return delay scroll"),
        Section(id: "ai", title: "AI models", icon: "sparkles", keywords: "model chat default claude codex"),
        Section(id: "advanced", title: "Advanced", icon: "wrench.and.screwdriver", keywords: "server data folder live updates tokens ai on this mac troubleshooting gestures canvas full settings"),
    ]

    var body: some View {
        let q = query.trimmingCharacters(in: .whitespaces).localizedLowercase
        let shown = sections.filter { q.isEmpty || $0.title.localizedLowercase.contains(q) || $0.keywords.contains(q) }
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
                ForEach(shown) { s in
                    NavRow(title: s.title, icon: s.icon, here: current?.id == s.id) { here = s.id }
                }
                Spacer()
            }
            .padding(.horizontal, 12)
            .frame(width: 240)
            .frame(maxHeight: .infinity)
            .background(Pad.rail)
            .overlay(alignment: .trailing) { Rectangle().fill(Pad.cardBorder).frame(width: 1) }

            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if let current {
                        Text(current.title).font(Pad.font(Pad.largeTitle, .semibold)).tracking(-0.4).foregroundStyle(Pad.text)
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
            .background(Pad.chrome)
        }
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
        case "notebook":
            row("Return to iPad view after", detail: "After you scroll the Mac yourself, following waits this long, then picks up again.") {
                PadSelect(selection: $model.followIdleSeconds, options: [(3, "3 seconds"), (5, "5 seconds"), (10, "10 seconds"), (30, "30 seconds")], width: 140)
            }
        case "ai": ai
        default: advanced
        }
    }

    private var systemIsDark: Bool {
        NSApp.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
    }

    private func row<Trailing: View>(_ title: String, detail: String? = nil, @ViewBuilder trailing: () -> Trailing) -> some View {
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
    }

    private var divider: some View { Rectangle().fill(Pad.cardBorder).frame(height: 1) }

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
            Text("Device tokens let this Mac answer AI requests for your account. Set it up from the menu-bar item.")
                .font(Pad.font(13)).foregroundStyle(Pad.textMuted).padding(.horizontal, 20).padding(.top, 2)
            tokens
            divider
            row("Troubleshooting", detail: "Touch gestures, the lasso, NUS Canvas, performance presets, caches and logs.") {
                Button("Open full settings", action: onOpenWebSettings).buttonStyle(.padSecondary)
            }
        }
    }

    @ViewBuilder
    private var ai: some View {
        if model.catalog.isEmpty {
            row("New chats start with", detail: "\(model.defaultAgent.capitalized)\(model.defaultModel.isEmpty ? "" : " · \(model.defaultModel)")") {
                Button { Task { await model.refresh() } } label: { Label("Refresh models", systemImage: "arrow.clockwise") }.buttonStyle(.padSecondary)
            }
        } else {
            row("New chats start with", detail: "Each chat can still pick its own model.") {
                PadSelect(selection: Binding(
                    get: { model.catalog.firstIndex { $0.agent == model.defaultAgent && $0.model == model.defaultModel } ?? -1 },
                    set: { i in
                        guard model.catalog.indices.contains(i) else { return }
                        let c = model.catalog[i]
                        Task { await model.saveDefaultModel(agent: c.agent, model: c.model) }
                    }
                ), options: [(-1, model.defaultAgent.capitalized)].filter { _ in !model.catalog.contains { $0.agent == model.defaultAgent && $0.model == model.defaultModel } }
                    + model.catalog.indices.map { ($0, model.catalog[$0].label) }, width: 220)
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
    /// ISO times from the server, written short (P-41).
    static func short(_ iso: String) -> String {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        guard let d = f.date(from: iso) ?? ISO8601DateFormatter().date(from: iso) else { return iso }
        return MainActor.assumeIsolated { PadDate.short(d) }
    }
}
