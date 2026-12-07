import SwiftUI
import UIKit

// padSync's native design system (plan 5.1): the web's brand blue and slate scale as SwiftUI
// colours that follow light and dark mode, and the few shared pieces every screen uses. Standard
// system controls do the rest (they carry iOS 26's Liquid Glass and Dynamic Type for free).

extension Color {
    /// `--color-brand-600` (#3651e0); a lighter step in dark mode for contrast.
    static let brand = Color(UIColor { $0.userInterfaceStyle == .dark ? UIColor(red: 0.486, green: 0.584, blue: 1, alpha: 1) : UIColor(red: 0.212, green: 0.318, blue: 0.878, alpha: 1) })
    /// The desk behind pages and cards (`--color-canvas`).
    static let canvas = Color(UIColor { $0.userInterfaceStyle == .dark ? UIColor(white: 0.07, alpha: 1) : UIColor(red: 0.914, green: 0.922, blue: 0.937, alpha: 1) })
}

/// A transient message with an action (Undo), shown at the bottom and gone after a few seconds.
struct UndoToast: Identifiable, Equatable {
    let id = UUID()
    var message: String
    var actionTitle = "Undo"
    var action: @MainActor () -> Void
    static func == (a: UndoToast, b: UndoToast) -> Bool { a.id == b.id }
}

struct UndoToastView: View {
    @Binding var toast: UndoToast?

    var body: some View {
        if let toast {
            HStack(spacing: 16) {
                Text(toast.message).font(.callout)
                Button(toast.actionTitle) {
                    toast.action()
                    self.toast = nil
                }
                .bold()
            }
            .padding(.horizontal, 18).padding(.vertical, 12)
            .glassEffect(.regular, in: .capsule)
            .padding(.bottom, 16)
            .transition(.move(edge: .bottom).combined(with: .opacity))
            .task(id: toast.id) {
                try? await Task.sleep(for: .seconds(6))
                if self.toast?.id == toast.id { withAnimation { self.toast = nil } }
            }
        }
    }
}

/// The sync state in a few words, for the sidebar footer and settings.
struct SyncStatusLabel: View {
    let sync: SyncEngine

    var body: some View {
        Label(text, systemImage: symbol)
            .font(.footnote)
            .foregroundStyle(.secondary)
            .accessibilityLabel("Sync: \(text)")
    }

    private var text: String {
        switch sync.status {
        case .synced, .idle: sync.lastSyncedAt.map { "Synced \($0.formatted(.relative(presentation: .named)))" } ?? "Up to date"
        case .syncing: "Syncing…"
        case .offline: "Offline: changes are kept here"
        case .localOnly: "On this device only"
        case .needsLogin: "Sign in to sync"
        case .error: "Sync is retrying"
        }
    }

    private var symbol: String {
        switch sync.status {
        case .synced, .idle: "checkmark.icloud"
        case .syncing: "arrow.triangle.2.circlepath.icloud"
        case .offline: "icloud.slash"
        case .localOnly: "ipad"
        case .needsLogin: "person.crop.circle.badge.exclamationmark"
        case .error: "exclamationmark.icloud"
        }
    }
}

/// A page of the web app shown inside the native shell for a screen not ported yet (plan 5.2's
/// route-to-owner map). Only mounted when such a screen is opened, never at launch.
struct WebFallbackView: View {
    @Environment(AppModel.self) private var model
    let path: String

    var body: some View {
        WebScreen(database: model.database, covered: model.openNotebook != nil, route: WebRoute(path: path),
                  onCardsNewPerDay: { [model] n in model.cardsNewPerDay(n) },
                  onStoreWrite: { [sync = model.sync] in sync.requestSync(reason: "web store write") }) { id in
            model.open(notebook: id)
        }
        .ignoresSafeArea(edges: .bottom)
    }
}
