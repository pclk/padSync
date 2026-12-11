import AppKit
import SwiftUI

/// Native SwiftUI Settings screen (`⌘,`) for Account, Appearance, Default AI Model,
/// Sync & Performance, and Mac Bridge Device Tokens—opening in <10 ms with zero WebKit boot.
struct MacSettingsView: View {
    @Bindable var model: MacSettingsModel
    let store: MacStore
    let onSignIn: () -> Void
    let onOpenWebSettings: () -> Void

    @State private var newTokenName = ""

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                header

                if let err = model.error {
                    Label(err, systemImage: "exclamationmark.triangle.fill")
                        .font(.caption)
                        .foregroundStyle(.orange)
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Color.orange.opacity(0.1), in: RoundedRectangle(cornerRadius: 8))
                }

                if let notice = model.notice {
                    Label(notice, systemImage: "checkmark.circle.fill")
                        .font(.caption)
                        .foregroundStyle(.green)
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Color.green.opacity(0.1), in: RoundedRectangle(cornerRadius: 8))
                }

                accountCard
                appearanceAndNotebookCard
                modelsCard
                syncCard
                bridgeTokensCard
            }
            .padding(24)
            .frame(maxWidth: 760, alignment: .leading)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .task { await model.refresh() }
    }

    private var header: some View {
        HStack(alignment: .firstTextBaseline) {
            VStack(alignment: .leading, spacing: 4) {
                Text("Settings")
                    .font(.largeTitle.weight(.semibold))
                Text("Account, AI defaults, native SQLite sync, and Mac bridge tokens.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
            Spacer()
            Button("Advanced Web Settings…", action: onOpenWebSettings)
                .controlSize(.small)
        }
    }

    private var accountCard: some View {
        sectionCard("Account", icon: "person.crop.circle") {
            HStack {
                VStack(alignment: .leading, spacing: 3) {
                    if let login = MacAccount.shared.session?.login ?? model.serverLogin {
                        Text("Signed in as \(login)").font(.subheadline.weight(.medium))
                        Text("Host: \(Server.host) · Native Keychain PKCE")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    } else {
                        Text("Not signed in").font(.subheadline.weight(.medium))
                        Text("Sign in with GitHub to sync notebooks, cards, and AI chats.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                Spacer()
                if MacAccount.shared.session != nil {
                    Button("Sign Out", role: .destructive) {
                        Task {
                            await MacAccount.shared.signOut()
                            await model.refresh()
                        }
                    }
                } else {
                    Button("Sign In…", action: onSignIn)
                        .buttonStyle(.borderedProminent)
                }
            }
        }
    }

    private var appearanceAndNotebookCard: some View {
        sectionCard("Appearance & Follow", icon: "paintbrush") {
            VStack(spacing: 12) {
                HStack {
                    Text("Appearance")
                    Spacer()
                    Picker("Appearance", selection: $model.appearance) {
                        ForEach(MacSettingsModel.AppearancePreference.allCases) { p in
                            Text(p.rawValue).tag(p)
                        }
                    }
                    .pickerStyle(.segmented)
                    .labelsHidden()
                    .frame(width: 240)
                }
                Divider()
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("iPad follow resume delay")
                        Text("Seconds after manual scroll before following resumes.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    Picker("Delay", selection: $model.followIdleSeconds) {
                        Text("3 s").tag(3)
                        Text("5 s").tag(5)
                        Text("10 s").tag(10)
                        Text("30 s").tag(30)
                    }
                    .labelsHidden()
                    .frame(width: 96)
                }
            }
        }
    }

    private var modelsCard: some View {
        sectionCard("Default AI Model", icon: "sparkles") {
            if model.catalog.isEmpty {
                HStack {
                    Text("Current: \(model.defaultAgent.capitalized)\(model.defaultModel.isEmpty ? "" : " · \(model.defaultModel)")")
                        .font(.subheadline)
                    Spacer()
                    Button("Refresh Catalog") { Task { await model.refresh() } }
                        .controlSize(.small)
                }
            } else {
                HStack {
                    Text("New chats start with")
                    Spacer()
                    Menu {
                        ForEach(model.catalog) { c in
                            Button {
                                Task { await model.saveDefaultModel(agent: c.agent, model: c.model) }
                            } label: {
                                HStack {
                                    if model.defaultAgent == c.agent && model.defaultModel == c.model {
                                        Image(systemName: "checkmark")
                                    }
                                    Text(c.label)
                                }
                            }
                        }
                    } label: {
                        Text(model.catalog.first(where: { $0.agent == model.defaultAgent && $0.model == model.defaultModel })?.label ?? model.defaultAgent.capitalized)
                    }
                    .frame(maxWidth: 260)
                }
            }
        }
    }

    private var syncCard: some View {
        sectionCard("Native SQLite Sync", icon: "arrow.triangle.2.circlepath") {
            HStack {
                VStack(alignment: .leading, spacing: 3) {
                    Text("Engine: \(store.sync.status.rawValue.capitalized) · Socket: \(store.socketStatus == .live ? "Live" : "Idle")")
                        .font(.subheadline.weight(.medium))
                    Text("Database: GRDB SQLite (~/Library/Application Support/padSync/store.sqlite)")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Spacer()
                Button("Sync Now") { model.syncNow() }
            }
        }
    }

    private var bridgeTokensCard: some View {
        sectionCard("Mac Bridge Tokens", icon: "key") {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    TextField("New token name (e.g. MacBook Pro bridge)", text: $newTokenName)
                        .textFieldStyle(.roundedBorder)
                    Button("Create") {
                        let name = newTokenName.isEmpty ? "\(Host.current().localizedName ?? "Mac") bridge" : newTokenName
                        newTokenName = ""
                        Task { await model.createBridgeToken(name: name) }
                    }
                    .buttonStyle(.borderedProminent)
                }

                if let token = model.newlyCreatedToken {
                    HStack {
                        Text(token)
                            .font(.caption.monospaced())
                            .textSelection(.enabled)
                            .lineLimit(1)
                        Spacer()
                        Button("Copy") {
                            NSPasteboard.general.clearContents()
                            NSPasteboard.general.setString(token, forType: .string)
                        }
                        .controlSize(.small)
                    }
                    .padding(8)
                    .background(Color.accentColor.opacity(0.1), in: RoundedRectangle(cornerRadius: 6))
                }

                if !model.tokens.isEmpty {
                    Divider()
                    ForEach(model.tokens) { t in
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(t.name).font(.subheadline.weight(.medium))
                                Text(t.lastUsedAt.map { "Last used: \($0)" } ?? "Created: \(t.createdAt)")
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                            }
                            Spacer()
                            Button("Revoke", role: .destructive) {
                                Task { await model.revokeToken(t.id) }
                            }
                            .controlSize(.small)
                        }
                    }
                }
            }
        }
    }

    private func sectionCard<Content: View>(_ title: String, icon: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Label(title, systemImage: icon)
                .font(.headline)
            content()
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Color(nsColor: .separatorColor)))
    }
}
