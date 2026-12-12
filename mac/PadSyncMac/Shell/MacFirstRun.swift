import SwiftUI

/// A brand-new Mac's short guided setup (owner's answer P-32): sign in, the iPad, AI on this Mac, a
/// first course. Then the normal app, with no checklists or banners left behind. Help → Set Up
/// padSync… opens it again.
struct MacFirstRun: View {
    @Bindable var app: MacAppModel
    let onSignIn: () -> Void
    let onSetUpAI: () -> Void
    @State private var step = 0
    static let doneKey = "padsync.firstRun.done"

    private var signedIn: Bool { MacAccount.shared.session != nil }

    var body: some View {
        let steps: [(title: String, detail: String, done: Bool)] = [
            ("Sign in", "Your notebooks, cards and chats sync through your GitHub account.", signedIn),
            ("Your iPad", "Install padSync on the iPad and sign in with the same account. This Mac follows it while you write.", app.library.ipadNotebookId != nil),
            ("AI on this Mac", "This Mac answers your questions and builds study pages in the background.", false),
            ("A first course", "A course keeps a class's notebooks together with its files on this Mac.", !app.library.snapshot.folders.isEmpty),
        ]
        let s = steps[step]
        VStack(alignment: .leading, spacing: 18) {
            HStack(spacing: 6) {
                ForEach(steps.indices, id: \.self) { i in
                    Capsule().fill(i <= step ? Pad.accent : Pad.slate200).frame(height: 3)
                }
            }
            Text("Step \(step + 1) of \(steps.count)").font(Pad.numbers(12, .regular)).foregroundStyle(Pad.textFaint)
            HStack(spacing: 8) {
                Text(s.title).font(Pad.font(Pad.largeTitle, .semibold)).foregroundStyle(Pad.text)
                if s.done { Image(systemName: "checkmark.circle.fill").foregroundStyle(Pad.emerald600) }
            }
            Text(s.detail).font(Pad.sm).foregroundStyle(Pad.textMuted).fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 8) {
                switch step {
                case 0 where !signedIn: Button("Sign in with GitHub…", action: onSignIn).buttonStyle(.padPrimary)
                case 2: Button("Set Up This Mac…", action: onSetUpAI).buttonStyle(.padPrimary)
                case 3: Button("New course…") { finish(); app.route = .library; app.libraryDialog = .newCourse(under: "") }.buttonStyle(.padPrimary)
                default: EmptyView()
                }
                Spacer()
                Button(step == steps.count - 1 ? "Done" : s.done ? "Continue" : "Skip") {
                    if step == steps.count - 1 { finish() } else { step += 1 }
                }
                .buttonStyle(s.done || step == steps.count - 1 ? .padSecondary : .padGhost)
                .keyboardShortcut(.defaultAction)
            }
            .padding(.top, 6)
        }
        .padding(28)
        .frame(width: 480)
        .background(Pad.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(Pad.cardBorder))
        .shadow(color: Pad.shadowStrong, radius: 30, y: 14)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Pad.backdrop)
    }

    private func finish() {
        UserDefaults.standard.set(true, forKey: Self.doneKey)
        app.showSetup = false
    }

    /// Shows the setup once, to a Mac that has never been signed in. A Mac that already is signed in
    /// (every existing install) is marked done without seeing it.
    @MainActor static func shouldShow() -> Bool {
        let d = UserDefaults.standard
        if d.bool(forKey: doneKey) { return false }
        if MacAccount.shared.session != nil || ProcessInfo.processInfo.environment["PADSYNC_TEST_SESSION"] != nil {
            d.set(true, forKey: doneKey)
            return false
        }
        return true
    }
}
