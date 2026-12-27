import SwiftUI
import UIKit

// padSync's native design system (plan 5.1): the web's brand blue and slate scale as SwiftUI
// colours that follow light and dark mode, and the few shared pieces every screen uses. Standard
// system controls do the rest (they carry iOS 26's Liquid Glass and Dynamic Type for free).

extension Color {
    /// Indigo for navigation and primary actions, lighter for dark surfaces.
    static let brand = Color(UIColor { $0.userInterfaceStyle == .dark ? UIColor(padHex: 0xB2BCFF) : UIColor(padHex: 0x4755D4) })
    /// Small secondary text that must stay readable on any background (plan 13.1): slate-600 in
    /// light mode (7.6:1 on white), slate-300 in dark. The system's `.secondary` only nearly passes
    /// the contrast audit at caption sizes, and fails on tinted cards.
    static let quiet = Color(UIColor { $0.userInterfaceStyle == .dark ? UIColor(red: 0.796, green: 0.835, blue: 0.882, alpha: 1) : UIColor(red: 0.278, green: 0.333, blue: 0.412, alpha: 1) })
    /// Warning text (a card waiting for approval, a problem to fix): amber-700 in light mode,
    /// amber-300 in dark; plain orange fails contrast on white.
    static let warning = Color(UIColor { $0.userInterfaceStyle == .dark ? UIColor(red: 0.988, green: 0.827, blue: 0.302, alpha: 1) : UIColor(red: 0.706, green: 0.325, blue: 0.035, alpha: 1) })
    /// The desk behind pages and cards (`--color-canvas`).
    static let canvas = Color(UIColor { $0.userInterfaceStyle == .dark ? UIColor(padHex: 0x0E0F12) : UIColor(red: 0.914, green: 0.922, blue: 0.937, alpha: 1) })
    /// Layered charcoal (owner's answer P-01), the same steps as `--chrome-bg`, `--surface` and
    /// `--surface-muted` in globals.css and `Pad.chrome` / `Pad.surface` on the Mac. Screens that
    /// draw their own background use these instead of the system's pure black.
    static let rail = Color(UIColor { $0.userInterfaceStyle == .dark ? UIColor(padHex: 0x101116) : UIColor(padHex: 0xEFF1F7) })
    static let selectionFill = Color(UIColor { $0.userInterfaceStyle == .dark ? UIColor(padHex: 0x292F53) : UIColor(padHex: 0xEDF0FF) })
    static let chrome = Color(UIColor { $0.userInterfaceStyle == .dark ? UIColor(padHex: 0x15161C) : UIColor(padHex: 0xF8F9FC) })
    static let surface = Color(UIColor { $0.userInterfaceStyle == .dark ? UIColor(padHex: 0x1E2029) : .white })
    static let elevated = Color(UIColor { $0.userInterfaceStyle == .dark ? UIColor(padHex: 0x242630) : UIColor(padHex: 0xF8FAFC) })
    /// A card's hairline: cards sit apart by tone, not outline.
    static let cardBorder = Color(UIColor { $0.userInterfaceStyle == .dark ? UIColor(white: 1, alpha: 0.05) : UIColor(red: 15 / 255, green: 23 / 255, blue: 42 / 255, alpha: 0.07) })
}

extension UIColor {
    convenience init(padHex hex: UInt32) {
        self.init(red: CGFloat((hex >> 16) & 0xFF) / 255, green: CGFloat((hex >> 8) & 0xFF) / 255, blue: CGFloat(hex & 0xFF) / 255, alpha: 1)
    }
}

/// Motion only for continuity, never longer than this, and never holding the user up (P-10).
enum PadMotion {
    static let duration: Double = 0.16
    static let standard = Animation.easeOut(duration: duration)
}

extension View {
    /// One surface for the iPad's notebook previews, folders and reading cards.
    func studyCard(radius: CGFloat = 16) -> some View {
        let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
        return self
            .background { shape.fill(Color.surface).shadow(color: .black.opacity(0.045), radius: 3, y: 2) }
            .overlay { shape.strokeBorder(Color.cardBorder).allowsHitTesting(false) }
    }

    /// A primary button under the brand tint. The system writes its label in white, which can't be
    /// read on dark mode's lighter indigo; there the label is black.
    func brandFilled() -> some View {
        buttonStyle(.borderedProminent).foregroundStyle(Color(uiColor: .systemBackground))
    }

    /// Segments at ordinary text sizes; a menu at the accessibility sizes, where segments clip
    /// their labels (plan 13.1).
    @ViewBuilder
    func segmentedUnlessLarge(_ typeSize: DynamicTypeSize) -> some View {
        if typeSize.isAccessibilitySize { pickerStyle(.menu) } else { pickerStyle(.segmented) }
    }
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
    @Environment(\.scenePhase) private var scenePhase

    /// The six seconds start again when you come back to the app.
    private struct Showing: Equatable { var id: UUID; var active: Bool }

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
            .task(id: Showing(id: toast.id, active: scenePhase == .active)) {
                guard scenePhase == .active, (try? await Task.sleep(for: .seconds(6))) != nil else { return }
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

