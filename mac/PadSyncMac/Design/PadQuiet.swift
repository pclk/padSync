import SwiftUI

// The shared pieces behind the owner's "quiet" rules (docs/developer/00-philosophy.md, principle 5;
// docs/ui-redesign-plan.md, step 3). Each has a web twin in src/components/Quiet.tsx.

// MARK: - Undo toast (P-08, P-19)

/// A brief message with Undo, shown only for moves, deletes and cross-device actions. Ordinary
/// actions confirm themselves through their result.
struct PadUndoToast: View {
    let message: String
    var undo: (() -> Void)?
    let dismiss: () -> Void

    var body: some View {
        PadToast(message: message) {
            if let undo {
                Button("Undo") { undo(); dismiss() }
                    .buttonStyle(.pad(.ghost, small: true))
                    .foregroundStyle(Pad.brand700)
                    .keyboardShortcut("z", modifiers: .command)
            }
            Button(action: dismiss) { Image(systemName: "xmark") }
                .buttonStyle(.padIcon(size: 28))
                .help("Dismiss")
        }
        .frame(maxWidth: 448)
        .transition(.opacity)
    }
}

/// How long an Undo toast stays.
let padUndoSeconds: Double = 6

// MARK: - Inline error (P-29)

/// An error at the thing that failed: one line, one fix, the full text on demand.
struct PadInlineError: View {
    let message: String
    var detail: String?
    var fixTitle: String?
    var fix: (() -> Void)?
    @State private var showDetail = false

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: "exclamationmark.circle.fill").font(Pad.font(12)).foregroundStyle(Pad.rose600)
            Text(message).font(Pad.sm).foregroundStyle(Pad.textBody).lineLimit(showDetail ? nil : 1).textSelection(.enabled)
            Spacer(minLength: 4)
            if let detail, !detail.isEmpty, detail != message {
                Button(showDetail ? "Less" : "Details") { showDetail.toggle() }.buttonStyle(.pad(.ghost, small: true))
                    .popover(isPresented: $showDetail, arrowEdge: .bottom) {
                        ScrollView { Text(detail).font(Pad.font(12)).textSelection(.enabled).padding(12) }.frame(width: 420, height: 220)
                    }
            }
            if let fixTitle, let fix { Button(fixTitle, action: fix).buttonStyle(.pad(.secondary, small: true)) }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(Pad.rose50, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    }
}

// MARK: - Counts (P-04)

/// A count that shows only when it's non-zero and something waits for the user. Tabular figures.
struct PadCount: View {
    let value: Int
    /// Status tint for counts that need action (amber for approvals, the accent for due cards).
    var tint: Color? = nil

    var body: some View {
        if value > 0 {
            Text(value > 999 ? "999+" : "\(value)")
                .font(Pad.numbers(11, .semibold))
                .foregroundStyle(tint == nil ? Pad.textMuted : Pad.onAccent)
                .padding(.horizontal, 6)
                .frame(minWidth: 18, minHeight: 18)
                .background(tint ?? Pad.slate100, in: Capsule())
                .accessibilityLabel("\(value) waiting")
        }
    }
}

// MARK: - Dates (P-41)

@MainActor
enum PadDate {
    private static let relative: RelativeDateTimeFormatter = {
        let f = RelativeDateTimeFormatter()
        f.unitsStyle = .abbreviated
        return f
    }()
    private static let short: DateFormatter = {
        let f = DateFormatter()
        f.setLocalizedDateFormatFromTemplate("MMMd")
        return f
    }()
    private static let shortYear: DateFormatter = {
        let f = DateFormatter()
        f.setLocalizedDateFormatFromTemplate("MMMdyyyy")
        return f
    }()
    private static let exact: DateFormatter = {
        let f = DateFormatter()
        f.dateStyle = .full
        f.timeStyle = .short
        return f
    }()

    /// "Just now", "5 min ago", "3 hr ago", "Yesterday", "Dec 3", "Dec 3, 2025".
    static func short(_ date: Date, now: Date = Date()) -> String {
        let s = now.timeIntervalSince(date)
        if s < 60 { return "Just now" }
        if s < 86_400 { return relative.localizedString(for: date, relativeTo: now) }
        let cal = Calendar.current
        if cal.isDateInYesterday(date) { return "Yesterday" }
        return cal.isDate(date, equalTo: now, toGranularity: .year) ? short.string(from: date) : shortYear.string(from: date)
    }
    static func exact(_ date: Date) -> String { exact.string(from: date) }
}

/// A short relative date with the exact time on hover.
struct PadRelativeDate: View {
    let date: Date
    var body: some View {
        TimelineView(.periodic(from: .now, by: 60)) { ctx in
            Text(PadDate.short(date, now: ctx.date)).monospacedDigit()
        }
        .help(PadDate.exact(date))
    }
}

// MARK: - Calm at rest (P-03)

/// Shows its content only while the row is hovered, focused or selected; the space stays reserved
/// so nothing shifts when it appears.
struct RevealOnIntent: ViewModifier {
    let visible: Bool
    func body(content: Content) -> some View {
        content.opacity(visible ? 1 : 0).allowsHitTesting(visible).accessibilityHidden(!visible)
    }
}

extension View {
    func revealOnIntent(_ visible: Bool) -> some View { modifier(RevealOnIntent(visible: visible)) }
}

/// The item menu affordance shown on hover or selection (L-016): the same actions as right-click.
struct PadRowMenu<Items: View>: View {
    let visible: Bool
    @ViewBuilder let items: Items
    var body: some View {
        Menu { items } label: {
            Image(systemName: "ellipsis").font(Pad.font(12, .semibold)).foregroundStyle(Pad.textMuted).frame(width: 24, height: 24)
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .fixedSize()
        .help("More")
        .revealOnIntent(visible)
    }
}

// MARK: - Loading (M-076)

/// A stable header's worth of muted placeholder rows while a collection first loads.
struct PadSkeletonRows: View {
    var count = 6
    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(0..<count, id: \.self) { i in
                HStack(spacing: 12) {
                    RoundedRectangle(cornerRadius: 4).fill(Pad.slate100).frame(width: 28, height: 34)
                    VStack(alignment: .leading, spacing: 6) {
                        RoundedRectangle(cornerRadius: 3).fill(Pad.slate100).frame(width: CGFloat(160 + (i * 37) % 120), height: 10)
                        RoundedRectangle(cornerRadius: 3).fill(Pad.slate50).frame(width: 90, height: 8)
                    }
                }
            }
        }
        .padding(.vertical, 8)
        .accessibilityLabel("Loading")
    }
}
