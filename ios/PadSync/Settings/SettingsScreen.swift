import AuthenticationServices
import SwiftUI

/// Settings (plan 11 and 2.3): the account and sync first, then this device's settings. Settings
/// that only make sense on the Mac (AI models, tokens, sync timing, Canvas) are listed as such.
struct SettingsScreen: View {
    @Environment(AppModel.self) private var model
    @AppStorage(NativeShell.key) private var nativeShell = true
    @AppStorage(Appearance.key) private var theme = Appearance.system

    var body: some View {
        Form {
            AccountSection()
            Section("Sync") {
                NavigationLink { SyncStatusSheet() } label: { SyncStatusLabel(sync: model.sync) }
                Button("Sync now") { model.sync.wake(reason: "manual") }
                if let receipt = LegacyMigration.lastReceipt(model.database), (receipt["entities"]?.int ?? 0) + (receipt["asks"]?.int ?? 0) > 0 {
                    Text("Moved \(receipt["entities"]?.int ?? 0) changes and \(receipt["asks"]?.int ?? 0) waiting questions from the old screens.")
                        .font(.footnote).foregroundStyle(.secondary)
                }
            }
            Section("This device") {
                Picker("Appearance", selection: $theme) {
                    ForEach(Appearance.allCases, id: \.self) { Text($0.label).tag($0) }
                }
                if !model.isPhone {
                    NavigationLink("Writing") { WritingSettingsScreen() }
                    NavigationLink("Gestures, lasso and prompts") { DeviceSettingsScreen() }
                }
                Button("Restore settings from the server copy") { Task { await model.refreshSettings() } }
            }
            CardsSettingsSection(cards: model.cards)
            if model.isPhone { RemindersSection(database: model.database) }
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
    }
}

/// System, light or dark, for this device (the web's theme preference). Pages stay light.
enum Appearance: String, CaseIterable {
    case system, light, dark
    static let key = "padsync.theme"
    var label: String { rawValue.capitalized }
    var scheme: ColorScheme? { self == .light ? .light : self == .dark ? .dark : nil }
}

/// How cards are scheduled: target recall and new cards a day (one allowance across decks).
struct CardsSettingsSection: View {
    @Bindable var cards: CardsModel
    var body: some View {
        Section {
            Stepper("New cards a day: \(cards.newPerDay)", value: $cards.newPerDay, in: 0...500, step: 5)
            VStack(alignment: .leading) {
                Text("Target recall: \(Int((cards.retention * 100).rounded()))%")
                Slider(value: $cards.retention, in: 0.7...0.99, step: 0.01).accessibilityLabel("Target recall")
            }
        } header: {
            Text("Cards")
        } footer: {
            Text("New cards a day is one allowance shared by every deck. Higher recall means more reviews.")
        }
    }
}

/// The phone's daily card reminder (plan 9.5): off until turned on here, which is the one place
/// that asks for permission. Generic words on the Lock Screen; the badge carries the count.
struct RemindersSection: View {
    let database: AppDatabase
    @State private var on = CardReminders.enabled
    @State private var allowed: Bool?

    var body: some View {
        Section {
            Toggle("Daily reminder at 9:00", isOn: Binding(get: { on && allowed != false }, set: { value in
                on = value
                Task {
                    if value {
                        allowed = await CardReminders.turnOn(database: database)
                    } else {
                        CardReminders.enabled = false
                        await CardReminders.schedule(database: database)
                    }
                }
            }))
            if on && allowed == false {
                Button("Allow notifications in Settings") { if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) } }
            }
        } header: {
            Text("Reminders")
        } footer: {
            Text("One reminder a day when cards are waiting, with Review now and Remind me later. The app icon’s badge shows how many.")
        }
        .task { allowed = await SystemReminderCenter().isAuthorized() }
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
