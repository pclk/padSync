import AuthenticationServices
import SwiftUI

/// Settings (plan 11 and 2.3): the account and sync first, then this device's settings. Settings
/// that only make sense on the Mac (AI models, tokens, sync timing, Canvas) are listed as such.
struct SettingsScreen: View {
    @Environment(AppModel.self) private var model
    @AppStorage(NativeShell.key) private var nativeShell = true
    @State private var showWebSettings = false

    var body: some View {
        Form {
            AccountSection()
            Section("Sync") {
                SyncStatusLabel(sync: model.sync)
                Button("Sync now") { model.sync.wake(reason: "manual") }
                if let receipt = LegacyMigration.lastReceipt(model.database), (receipt["entities"]?.int ?? 0) + (receipt["asks"]?.int ?? 0) > 0 {
                    Text("Moved \(receipt["entities"]?.int ?? 0) changes and \(receipt["asks"]?.int ?? 0) waiting questions from the old screens.")
                        .font(.footnote).foregroundStyle(.secondary)
                }
            }
            Section {
                Button("Pen, gestures and prompts…") { showWebSettings = true }
            } header: {
                Text("This device")
            } footer: {
                Text("Writing settings also open from the tool circle in a notebook.")
            }
            Section {
                LabeledContent("AI models, sub-agents", value: "On your Mac")
                LabeledContent("Mac bridge tokens", value: "On your Mac")
                LabeledContent("Sync timing, Canvas", value: "On your Mac")
            } header: {
                Text("On your Mac")
            } footer: {
                Text("These belong to the Mac, which runs the AI. Open padSync's Settings there.")
            }
            Section {
                Toggle("Native screens", isOn: $nativeShell)
            } header: {
                Text("Advanced")
            } footer: {
                Text("Off shows the previous web screens, if something you need isn't here yet.")
            }
        }
        .navigationTitle("Settings")
        .sheet(isPresented: $showWebSettings) {
            NavigationStack {
                WebFallbackView(path: "/settings")
                    .navigationTitle("Device settings").navigationBarTitleDisplayMode(.inline)
                    .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { showWebSettings = false } } }
            }
        }
    }
}

/// Signed in or not, and the way in: GitHub through the system's web sign-in sheet (plan 2.2).
struct AccountSection: View {
    @Environment(\.webAuthenticationSession) private var webAuthenticationSession
    @State private var account = Account.shared
    @State private var signingIn = false
    @State private var legacySignedIn = false

    var body: some View {
        Section {
            if let session = account.session {
                LabeledContent("Signed in as", value: "@\(session.login)")
                LabeledContent("Session ends", value: session.expiresAt.formatted(date: .abbreviated, time: .omitted))
                Button("Sign out", role: .destructive) { Task { await account.signOut() } }
            } else {
                if legacySignedIn {
                    Text("Signed in through the old screens. Sign in again to keep syncing after they go.")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                Button {
                    Task { await signIn() }
                } label: {
                    HStack {
                        Label("Sign in with GitHub", systemImage: "person.crop.circle.badge.checkmark")
                        if signingIn { Spacer(); ProgressView() }
                    }
                }
                .disabled(signingIn)
                if let error = account.lastError { Text(error).font(.footnote).foregroundStyle(.red) }
            }
        } header: {
            Text("Account")
        } footer: {
            Text(account.session == nil ? "Without signing in, everything stays on this device." : "Your Mac can sign this device out from its Settings.")
        }
        .task {
            let cookie = await Server.sessionCookie()
            legacySignedIn = account.session == nil && !account.nativeOnly && cookie != nil
        }
    }

    private func signIn() async {
        signingIn = true
        defer { signingIn = false }
        let attempt = account.begin()
        do {
            let callback = try await webAuthenticationSession.authenticate(using: attempt.url, callback: .customScheme(Account.callbackScheme),
                                                                           preferredBrowserSession: .shared, additionalHeaderFields: [:])
            try await account.complete(attempt, callback: callback)
        } catch let error as ASWebAuthenticationSessionError where error.code == .canceledLogin {
            // Closed the sheet: nothing to say.
        } catch {
            account.lastError = error.localizedDescription
        }
    }
}
