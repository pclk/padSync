import AppKit
import SwiftUI

/// Settings (`⌘,`), laid out as src/app/settings: a grouped list of sections on the left with their
/// coloured icons, and each section as a card on the right. Opens with no WebKit; what only the
/// web page has (gestures, Canvas, troubleshooting) is a click away in Advanced.
struct MacSettingsView: View {
    @Bindable var model: MacSettingsModel
    let store: MacStore
    let onSignIn: () -> Void
    let onOpenWebSettings: () -> Void

    @State private var newTokenName = ""
    @State private var here = "account"

    private struct Section: Identifiable {
        let id: String
        let group: String
        let title: String
        let icon: String
        let color: UInt32
    }

    private let sections: [Section] = [
        Section(id: "account", group: "General", title: "Account and sync", icon: "person.crop.circle", color: 0x4A6CF7),
        Section(id: "appearance", group: "General", title: "Appearance", icon: "sun.max", color: 0x8B5CF6),
        Section(id: "notebook", group: "Writing", title: "Notebook", icon: "book.closed", color: 0xF59E0B),
        Section(id: "ai", group: "AI and sync", title: "AI models", icon: "sparkles", color: 0xD946EF),
        Section(id: "tokens", group: "AI and sync", title: "Mac bridge tokens", icon: "key", color: 0x64748B),
        Section(id: "advanced", group: "Advanced", title: "Troubleshooting", icon: "wrench.and.screwdriver", color: 0x64748B),
    ]

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    Text("Settings").font(Pad.font(30, .semibold)).tracking(-0.75).foregroundStyle(Pad.text)
                    Text("Your account, how writing feels, and the tools around your notebooks.")
                        .font(Pad.sm).foregroundStyle(Pad.slate500).padding(.top, 4)
                    banners.padding(.top, 16)
                    HStack(alignment: .top, spacing: 56) {
                        nav(proxy).frame(width: 224)
                        VStack(alignment: .leading, spacing: 16) {
                            ForEach(groups, id: \.self) { group in
                                Text(group.uppercased()).font(Pad.font(12, .semibold)).tracking(0.6).foregroundStyle(Pad.textFaint)
                                    .padding(.leading, 4).padding(.top, group == groups.first ? 0 : 32)
                                ForEach(sections.filter { $0.group == group }) { s in
                                    card(s).id(s.id)
                                }
                            }
                        }
                        .frame(maxWidth: 680)
                    }
                    .padding(.top, 40)
                }
                .padding(.horizontal, 32)
                .padding(.top, 36)
                .padding(.bottom, 64)
                .frame(maxWidth: 1024, alignment: .leading)
                .frame(maxWidth: .infinity)
            }
        }
        .background(Pad.chrome)
        .task { await model.refresh() }
    }

    private var groups: [String] {
        var seen: [String] = []
        for s in sections where !seen.contains(s.group) { seen.append(s.group) }
        return seen
    }

    @ViewBuilder
    private var banners: some View {
        if let err = model.error {
            Label(err, systemImage: "exclamationmark.triangle.fill")
                .font(Pad.sm).foregroundStyle(Pad.rose800)
                .padding(12).frame(maxWidth: .infinity, alignment: .leading)
                .background(Pad.rose50, in: RoundedRectangle(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Pad.rose200))
        }
        if let notice = model.notice {
            Label(notice, systemImage: "checkmark.circle.fill")
                .font(Pad.sm).foregroundStyle(Pad.emerald700)
                .padding(12).frame(maxWidth: .infinity, alignment: .leading)
                .background(Pad.emerald50, in: RoundedRectangle(cornerRadius: 12))
        }
    }

    private func nav(_ proxy: ScrollViewProxy) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            ForEach(groups, id: \.self) { group in
                Text(group.uppercased()).font(Pad.font(12, .semibold)).tracking(0.6).foregroundStyle(Pad.textFaint)
                    .padding(.horizontal, 10).padding(.top, group == groups.first ? 0 : 20).padding(.bottom, 6)
                ForEach(sections.filter { $0.group == group }) { s in
                    NavRow(title: s.title, icon: s.icon, color: s.color, here: here == s.id) {
                        here = s.id
                        withAnimation(.easeOut(duration: 0.25)) { proxy.scrollTo(s.id, anchor: .top) }
                    }
                }
            }
        }
    }

    // MARK: Cards

    @ViewBuilder
    private func card(_ s: Section) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 14) {
                SettingsIcon(icon: s.icon, color: s.color, size: 36)
                VStack(alignment: .leading, spacing: 2) {
                    Text(s.title).font(Pad.baseMedium).foregroundStyle(Pad.text)
                    Text(subtitle(s.id)).font(Pad.font(13)).foregroundStyle(Pad.slate500)
                }
            }
            .padding(24)
            Rectangle().fill(Pad.border).frame(height: 1)
            VStack(alignment: .leading, spacing: 0) { content(s.id) }
        }
        .padCard()
    }

    private func subtitle(_ id: String) -> String {
        switch id {
        case "account": "Sign in to keep notebooks in step across your iPad and Mac."
        case "appearance": "How padSync looks on this Mac."
        case "notebook": "How the Mac follows the iPad while you write."
        case "ai": "The model new chats start with."
        case "tokens": "Tokens let the Mac bridge run AI jobs for your account."
        default: "Gestures, Canvas, cache resets and logs, in the full settings page."
        }
    }

    @ViewBuilder
    private func content(_ id: String) -> some View {
        switch id {
        case "account": account
        case "appearance":
            row("Theme", detail: "System follows this Mac's light or dark setting. Pages stay light so ink keeps its colours.") {
                PadSegmented(selection: $model.appearance, items: MacSettingsModel.AppearancePreference.allCases.map {
                    .init(value: $0, label: $0.rawValue, icon: nil, help: $0.rawValue)
                })
            }
        case "notebook":
            row("Resume following after", detail: "After you scroll the Mac's copy yourself, it waits this long before following the iPad again.") {
                PadSelect(selection: $model.followIdleSeconds, options: [(3, "3 seconds"), (5, "5 seconds"), (10, "10 seconds"), (30, "30 seconds")], width: 140)
            }
        case "ai": ai
        case "tokens": tokens
        default:
            row("Full settings", detail: "Everything else the web settings page has: touch gestures, the lasso, NUS Canvas, performance presets and troubleshooting.") {
                Button { onOpenWebSettings() } label: { Label("Open", systemImage: "arrow.up.forward.square") }.buttonStyle(.padSecondary)
            }
        }
    }

    private func row<Trailing: View>(_ title: String, detail: String? = nil, @ViewBuilder trailing: () -> Trailing) -> some View {
        HStack(alignment: .center, spacing: 16) {
            VStack(alignment: .leading, spacing: 3) {
                Text(title).font(Pad.smMedium).foregroundStyle(Pad.text)
                if let detail { Text(detail).font(Pad.font(13)).foregroundStyle(Pad.slate500).fixedSize(horizontal: false, vertical: true) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            trailing()
        }
        .padding(.horizontal, 24)
        .padding(.vertical, 18)
    }

    private var account: some View {
        let login = MacAccount.shared.session?.login ?? model.serverLogin
        return VStack(spacing: 0) {
            HStack(spacing: 14) {
                Text(String((login ?? "?").prefix(1)).uppercased())
                    .font(Pad.font(16, .medium)).foregroundStyle(Pad.brand700)
                    .frame(width: 44, height: 44).background(Pad.brand50, in: Circle())
                VStack(alignment: .leading, spacing: 2) {
                    Text(login.map { "@\($0)" } ?? "Not signed in").font(Pad.baseMedium).foregroundStyle(Pad.text)
                    Text(login == nil ? "Sign in with GitHub to sync notebooks, cards and chats." : "Signed in with GitHub · \(Server.host)")
                        .font(Pad.font(13)).foregroundStyle(Pad.slate500)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                if MacAccount.shared.session != nil {
                    Button("Sign out") {
                        Task { await MacAccount.shared.signOut(); await model.refresh() }
                    }
                    .buttonStyle(.padSecondary)
                } else if login == nil {
                    Button("Sign in…", action: onSignIn).buttonStyle(.padPrimary)
                }
            }
            .padding(.horizontal, 24).padding(.vertical, 18)
            Rectangle().fill(Pad.border).frame(height: 1)
            VStack(alignment: .leading, spacing: 14) {
                HStack(spacing: 10) {
                    syncPill
                    Spacer()
                    Button { model.syncNow() } label: { Label("Sync now", systemImage: "arrow.triangle.2.circlepath") }.buttonStyle(.pad(.secondary, small: true))
                }
                facts("Server", store.sync.status == .offline ? "Offline" : "Connected")
                facts("Live updates", store.socketStatus == .live ? "On" : "Waiting")
                facts("Store", "~/Library/Application Support/padSync")
            }
            .padding(.horizontal, 24).padding(.vertical, 18)
        }
    }

    private var syncPill: some View {
        let (label, fg, bg): (String, Color, Color) = switch store.sync.status {
        case .synced, .idle: ("Up to date", Pad.emerald700, Pad.emerald50)
        case .syncing: ("Syncing…", Pad.brand700, Pad.brand50)
        case .offline: ("Offline", Pad.amber700, Pad.amber50)
        case .needsLogin: ("Sign in to sync", Pad.amber700, Pad.amber50)
        case .localOnly: ("Local only", Pad.slate600, Pad.slate100)
        case .error: ("Sync error", Pad.rose700, Pad.rose50)
        }
        return HStack(spacing: 6) {
            Circle().fill(fg).frame(width: 6, height: 6)
            Text(label)
        }
        .font(Pad.font(12, .medium))
        .foregroundStyle(fg)
        .padding(.horizontal, 8).padding(.vertical, 3)
        .background(bg, in: RoundedRectangle(cornerRadius: 6))
    }

    private func facts(_ label: String, _ value: String) -> some View {
        HStack {
            Text(label).foregroundStyle(Pad.textMuted)
            Spacer()
            Text(value).foregroundStyle(Pad.text).lineLimit(1).truncationMode(.middle)
        }
        .font(Pad.sm)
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
                PadField(placeholder: "Token name, e.g. MacBook Pro bridge", text: $newTokenName) { createToken() }
                Button("Create token", action: createToken).buttonStyle(.padPrimary)
            }
            .padding(.horizontal, 24).padding(.vertical, 18)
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
                    SettingsIcon(icon: "key", color: 0x64748B, size: 28)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(t.name).font(Pad.smMedium).foregroundStyle(Pad.text)
                        Text(t.lastUsedAt.map { "Last used \($0)" } ?? "Created \(t.createdAt)").font(Pad.xs).foregroundStyle(Pad.slate500)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    Button("Revoke") { Task { await model.revokeToken(t.id) } }.buttonStyle(.pad(.dangerOutline, small: true))
                }
                .padding(.horizontal, 24).padding(.vertical, 12)
            }
        }
    }

    private func createToken() {
        let name = newTokenName.isEmpty ? "\(Host.current().localizedName ?? "Mac") bridge" : newTokenName
        newTokenName = ""
        Task { await model.createBridgeToken(name: name) }
    }
}

/// The web's settings icon: a white symbol on a bright rounded square.
private struct SettingsIcon: View {
    let icon: String
    let color: UInt32
    var size: CGFloat = 24
    var body: some View {
        Image(systemName: icon)
            .font(Pad.font(size * 0.45, .medium))
            .foregroundStyle(.white)
            .frame(width: size, height: size)
            .background(Color(nsColor: NSColor(hex: color)), in: RoundedRectangle(cornerRadius: size * 0.28, style: .continuous))
    }
}

private struct NavRow: View {
    let title: String
    let icon: String
    let color: UInt32
    let here: Bool
    let action: () -> Void
    @State private var hovering = false
    var body: some View {
        Button(action: action) {
            HStack(spacing: 10) {
                SettingsIcon(icon: icon, color: color)
                Text(title).font(Pad.sm).foregroundStyle(Pad.text)
                Spacer()
            }
            .padding(.horizontal, 10)
            .frame(height: 40)
            .background(here ? Pad.slate100 : hovering ? Pad.slate50 : .clear, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
    }
}
