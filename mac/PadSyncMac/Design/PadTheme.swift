import AppKit
import SwiftUI

/// padSync's design system (src/globals.css) for the native Mac shell: the same palette in both
/// themes (dark is layered charcoal, owner's answer P-01), one indigo accent with red, amber and
/// green for status only (P-02), one sans-serif scale of five sizes (P-40), and motion of 160 ms or
/// less, used only for continuity (P-10). Change it together with globals.css and ios/PadSync/UI/PadUI.swift.
enum Pad {
    // MARK: Palette (light | dark), the Tailwind steps the web uses after its dark remap.

    static let rail = dyn(0xEFF1F7, 0x101116)
    static let current = dyn(0xDFE4FF, 0x292F53)
    static let chrome = dyn(0xF8F9FC, 0x15161C)
    static let surface = dyn(0xFFFFFF, 0x1E2029)
    static let slate50 = dyn(0xF8FAFC, 0x242630)
    static let slate100 = dyn(0xF1F5F9, 0x2C2F3A)
    static let slate200 = dyn(0xE2E8F0, 0x363946)
    static let slate300 = dyn(0xCBD5E1, 0x494D5E)
    static let slate400 = dyn(0x727C91, 0x9299AE)
    static let slate500 = dyn(0x606A80, 0xA1A8BB)
    static let slate600 = dyn(0x475569, 0xA5AFBE)
    static let slate700 = dyn(0x334155, 0xC0C8D4)
    static let slate800 = dyn(0x1E293B, 0xD9DEE6)
    static let slate900 = dyn(0x191E32, 0xEDF0F4)

    static let brand50 = dyn(0xEDF0FF, 0x232741)
    static let brand100 = dyn(0xE0E5FF, 0x30365C)
    static let brand200 = dyn(0xBCCFFF, 0x2A3A78)
    static let brand300 = dyn(0x8EADFF, 0x3F56A6)
    static let brand500 = dyn(0x6875ED, 0x7B93FF)
    static let brand600 = dyn(0x4755D4, 0x5360DD)
    static let brand700 = dyn(0x3745B7, 0xB2BCFF)
    static let brand800 = dyn(0x2B367E, 0xC4D0FF)

    static let emerald50 = dyn(0xECFDF5, 0x10261F)
    static let emerald500 = dyn(0x10B981, 0x10B981)
    static let emerald600 = dyn(0x059669, 0x059669)
    static let emerald700 = dyn(0x047857, 0x4AD6A0)
    static let amber50 = dyn(0xFFFBEB, 0x2A2010)
    static let amber600 = dyn(0xD97706, 0xD97706)
    static let amber700 = dyn(0xB45309, 0xF5B544)
    static let rose50 = dyn(0xFFF1F2, 0x2C161D)
    static let rose200 = dyn(0xFECDD3, 0x5C2333)
    static let rose600 = dyn(0xE11D48, 0xFB7185)
    static let rose700 = dyn(0xBE123C, 0xFB7F96)
    static let rose800 = dyn(0x9F1239, 0xFDA4B4)

    static let onAccent = Color.white
    /// The page preview's paper behind a thumbnail (`bg-[#fdfdfb]`), light in both themes.
    static let paper = Color(red: 0xFD / 255, green: 0xFD / 255, blue: 0xFB / 255)
    static let backdrop = dyn(0x0F172A, 0x000000, lightAlpha: 0.3, darkAlpha: 0.55)
    /// A card's hairline: cards sit apart by tone, not outline (`--card-border`).
    static let cardBorder = dyn(0x0F172A, 0xFFFFFF, lightAlpha: 0.07, darkAlpha: 0.05)
    /// The longest transition anywhere (`--motion`, P-10).
    static let motion: Double = 0.16
    static let shadowSoft = dyn(0x0F172A, 0x000000, lightAlpha: 0.04, darkAlpha: 0.25)
    static let shadow = dyn(0x0F172A, 0x000000, lightAlpha: 0.06, darkAlpha: 0.3)
    static let shadowStrong = dyn(0x0F172A, 0x000000, lightAlpha: 0.08, darkAlpha: 0.4)

    // Semantic names (globals.css `--border`, `--text`…).
    static var border: Color { slate200 }
    static var borderStrong: Color { slate300 }
    static var text: Color { slate900 }
    static var textBody: Color { slate700 }
    static var textMuted: Color { slate600 }
    static var textFaint: Color { slate400 }
    static var accent: Color { brand600 }
    /// The active segment: a clear elevated fill in dark mode (L-325).
    static let segmentOn = dyn(0xFFFFFF, 0x2A2D36)

    static func dyn(_ light: UInt32, _ dark: UInt32, lightAlpha: CGFloat = 1, darkAlpha: CGFloat = 1) -> Color {
        Color(nsColor: NSColor(name: nil) { appearance in
            let isDark = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            return NSColor(hex: isDark ? dark : light, alpha: isDark ? darkAlpha : lightAlpha)
        })
    }

    // MARK: Type: five sizes (P-40). Weight carries hierarchy; any other size snaps to the nearest step.

    static let caption: CGFloat = 11
    static let small: CGFloat = 12
    static let body: CGFloat = 13
    static let title: CGFloat = 15
    static let largeTitle: CGFloat = 26

    static func step(_ size: CGFloat) -> CGFloat {
        switch size {
        case ..<11.5: caption
        case ..<12.5: small
        case ..<14.5: body
        case ..<19: title
        default: largeTitle
        }
    }
    static func font(_ size: CGFloat, _ weight: Font.Weight = .regular) -> Font { .system(size: step(size), weight: weight) }
    /// Counts, progress and times: tabular numerals so they don't jitter.
    static func numbers(_ size: CGFloat = 12, _ weight: Font.Weight = .medium) -> Font { font(size, weight).monospacedDigit() }
    static let xs = font(small)
    static let sm = font(body)
    static let smMedium = font(body, .medium)
    static let base = font(title)
    static let baseMedium = font(title, .medium)
}

extension NSColor {
    convenience init(hex: UInt32, alpha: CGFloat = 1) {
        self.init(srgbRed: CGFloat((hex >> 16) & 0xFF) / 255, green: CGFloat((hex >> 8) & 0xFF) / 255, blue: CGFloat(hex & 0xFF) / 255, alpha: alpha)
    }
}

// MARK: - Card

/// `.card`: 1px border, 16pt corners, the surface, a soft shadow; with `hover`, the lift the web
/// cards get under the pointer (`hover:shadow-lift`); cards no longer move (P-10).
struct PadCardModifier: ViewModifier {
    var radius: CGFloat = 16
    var hover = false
    var lift: CGFloat = 1
    var selected = false
    var dropTarget = false
    @State private var hovering = false

    func body(content: Content) -> some View {
        let up = hover && hovering
        content
            .clipShape(RoundedRectangle(cornerRadius: radius, style: .continuous))
            .background {
                RoundedRectangle(cornerRadius: radius, style: .continuous)
                    .fill(dropTarget ? Pad.brand50 : Pad.surface)
                    .shadow(color: up ? Pad.shadowStrong : Pad.shadow, radius: up ? 6 : 1.5, y: up ? 4 : 1)
            }
            .overlay {
                RoundedRectangle(cornerRadius: radius, style: .continuous)
                    .strokeBorder(selected ? Pad.brand500 : dropTarget ? Pad.brand500 : Pad.cardBorder, lineWidth: 1)
            }
            .overlay {
                if selected {
                    RoundedRectangle(cornerRadius: radius + 2, style: .continuous)
                        .strokeBorder(Pad.brand500.opacity(0.4), lineWidth: 2)
                        .padding(-2)
                        .allowsHitTesting(false)
                }
            }
            .animation(.easeOut(duration: 0.12), value: up)
            .onHover { hovering = $0 }
    }
}

extension View {
    func padCard(radius: CGFloat = 16, hover: Bool = false, lift: CGFloat = 1, selected: Bool = false, dropTarget: Bool = false) -> some View {
        modifier(PadCardModifier(radius: radius, hover: hover, lift: lift, selected: selected, dropTarget: dropTarget))
    }
}

// MARK: - Buttons

/// `.btn` with `.btn-primary`, `.btn-secondary`, `.btn-ghost` or `.btn-danger`, regular or `.btn-sm`.
struct PadButtonStyle: ButtonStyle {
    enum Kind { case primary, secondary, ghost, danger, dangerOutline }
    var kind: Kind = .secondary
    var small = false
    var pressed = false

    func makeBody(configuration: Configuration) -> some View {
        PadButtonBody(configuration: configuration, kind: kind, small: small, pressed: pressed)
    }
}

private struct PadButtonBody: View {
    let configuration: ButtonStyleConfiguration
    let kind: PadButtonStyle.Kind
    let small: Bool
    let pressed: Bool
    @Environment(\.isEnabled) private var enabled
    @State private var hovering = false

    var body: some View {
        configuration.label
            .font(small ? Pad.font(13, .medium) : Pad.smMedium)
            .labelStyle(PadLabelStyle(spacing: small ? 5 : 6))
            .lineLimit(1)
            .foregroundStyle(foreground)
            .padding(.horizontal, small ? 9.5 : 13.5)
            .frame(minHeight: small ? 30 : 36)
            .background(background, in: RoundedRectangle(cornerRadius: small ? 8 : 10, style: .continuous))
            .overlay {
                if let stroke {
                    RoundedRectangle(cornerRadius: small ? 8 : 10, style: .continuous).strokeBorder(stroke, lineWidth: 1)
                }
            }
            .shadow(color: kind == .primary && enabled ? Pad.shadowStrong : .clear, radius: 1, y: 1)
            .opacity(configuration.isPressed ? 0.85 : 1)
            .contentShape(Rectangle())
            .onHover { hovering = $0 && enabled }
            .animation(.easeOut(duration: 0.12), value: hovering)
    }

    // Unavailable: a neutral fill and a muted, readable label, not a faded accent (L-009, L-212).
    private var foreground: Color {
        if !enabled { return Pad.textFaint }
        return switch kind {
        case .primary: Pad.onAccent
        case .secondary: Pad.textBody
        case .ghost: pressed ? Pad.brand700 : hovering ? Pad.text : Pad.textMuted
        case .danger, .dangerOutline: Pad.rose700
        }
    }

    private var background: Color {
        if !enabled { return kind == .primary || kind == .secondary ? Pad.slate100 : .clear }
        return switch kind {
        case .primary: hovering ? Pad.dyn(0x3745B7, 0x3F56D6) : Pad.accent
        case .secondary: hovering ? Pad.slate50 : Pad.surface
        // On (pressed) is a quiet fill, not an inverted pill.
        case .ghost: pressed ? Pad.current : hovering ? Pad.slate100 : .clear
        case .danger: hovering ? Pad.rose50 : .clear
        case .dangerOutline: hovering ? Pad.rose50 : Pad.surface
        }
    }

    private var stroke: Color? {
        if !enabled { return nil }
        return switch kind {
        case .secondary: hovering ? Pad.slate400 : Pad.border
        case .dangerOutline: Pad.rose200
        default: nil
        }
    }
}

/// `.icon-btn`: a square, borderless button that fills on hover.
struct PadIconButtonStyle: ButtonStyle {
    var size: CGFloat = 32
    var active = false
    func makeBody(configuration: Configuration) -> some View {
        PadIconButtonBody(configuration: configuration, size: size, active: active)
    }
}

private struct PadIconButtonBody: View {
    let configuration: ButtonStyleConfiguration
    let size: CGFloat
    let active: Bool
    @Environment(\.isEnabled) private var enabled
    @State private var hovering = false
    var body: some View {
        configuration.label
            .font(Pad.font(size >= 32 ? 15 : 13))
            .foregroundStyle(active ? Pad.brand700 : hovering ? Pad.text : Pad.textMuted)
            .frame(width: size, height: size)
            .background(active ? Pad.current : hovering ? Pad.slate100 : .clear, in: RoundedRectangle(cornerRadius: size >= 32 ? 10 : 7, style: .continuous))
            .contentShape(Rectangle())
            .opacity(enabled ? (configuration.isPressed ? 0.8 : 1) : 0.3)
            .onHover { hovering = $0 && enabled }
    }
}

struct PadLabelStyle: LabelStyle {
    var spacing: CGFloat = 6
    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: spacing) {
            configuration.icon
            configuration.title
        }
    }
}

extension ButtonStyle where Self == PadButtonStyle {
    static var padPrimary: PadButtonStyle { PadButtonStyle(kind: .primary) }
    static var padSecondary: PadButtonStyle { PadButtonStyle(kind: .secondary) }
    static var padGhost: PadButtonStyle { PadButtonStyle(kind: .ghost) }
    static func pad(_ kind: PadButtonStyle.Kind, small: Bool = false, pressed: Bool = false) -> PadButtonStyle {
        PadButtonStyle(kind: kind, small: small, pressed: pressed)
    }
}

extension ButtonStyle where Self == PadIconButtonStyle {
    static var padIcon: PadIconButtonStyle { PadIconButtonStyle() }
    static func padIcon(size: CGFloat, active: Bool = false) -> PadIconButtonStyle { PadIconButtonStyle(size: size, active: active) }
}

// MARK: - Field

/// `.field`: a bordered input that rings in the brand colour while focused.
struct PadField: View {
    let placeholder: String
    @Binding var text: String
    var icon: String?
    var onSubmit: () -> Void = {}
    @FocusState private var focused: Bool

    var body: some View {
        HStack(spacing: 8) {
            if let icon {
                Image(systemName: icon).font(Pad.font(13)).foregroundStyle(Pad.textFaint)
            }
            TextField("", text: $text, prompt: Text(placeholder).foregroundStyle(Pad.textFaint))
                .textFieldStyle(.plain)
                .font(Pad.sm)
                .foregroundStyle(Pad.text)
                .focused($focused)
                .onSubmit(onSubmit)
            if icon != nil && !text.isEmpty {
                Button { text = "" } label: { Image(systemName: "xmark.circle.fill") }
                    .buttonStyle(.plain)
                    .foregroundStyle(Pad.textFaint)
                    .help("Clear")
            }
        }
        .padding(.horizontal, icon == nil ? 12 : 11)
        .frame(height: 38)
        .background(Pad.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(focused ? Pad.brand500 : Pad.borderStrong, lineWidth: 1))
        .background {
            if focused {
                RoundedRectangle(cornerRadius: 13, style: .continuous).fill(Pad.brand500.opacity(0.3)).padding(-3)
            }
        }
        .contentShape(Rectangle())
        .onTapGesture { focused = true }
    }
}

// MARK: - Segmented

/// `.segmented`: buttons in a sunken track; the chosen one is raised on the surface.
struct PadSegmented<Value: Hashable>: View {
    struct Item { let value: Value; let label: String?; let icon: String?; let help: String }
    @Binding var selection: Value
    let items: [Item]
    var iconOnly = false

    var body: some View {
        HStack(spacing: 2) {
            ForEach(items.indices, id: \.self) { i in
                let item = items[i]
                let on = item.value == selection
                Button { selection = item.value } label: {
                    HStack(spacing: 5) {
                        if let icon = item.icon { Image(systemName: icon).font(Pad.font(12, .medium)) }
                        if let label = item.label { Text(label) }
                    }
                    .font(Pad.font(13, .medium))
                    .foregroundStyle(on ? Pad.brand700 : Pad.textMuted)
                    .padding(.horizontal, iconOnly ? 8 : 10.5)
                    .frame(height: 28)
                    .background(on ? Pad.segmentOn : .clear, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .overlay { if on { RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Pad.cardBorder) } }
                    .shadow(color: on ? Pad.shadowStrong : .clear, radius: 1, y: 1)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help(item.help)
            }
        }
        .padding(3)
        .background(Pad.slate100, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }
}

// MARK: - Bits

/// A rounded count or code chip (`rounded-full bg-slate-100 px-2 text-xs`).
struct PadChip: View {
    let text: String
    var capsule = true
    var color: Color = Pad.slate500
    var fill: Color = Pad.slate100
    var body: some View {
        Text(text)
            .font(Pad.font(12, .medium).monospacedDigit())
            .foregroundStyle(color)
            .lineLimit(1)
            .padding(.horizontal, capsule ? 8 : 6)
            .padding(.vertical, 1)
            .background(fill, in: RoundedRectangle(cornerRadius: capsule ? 99 : 6, style: .continuous))
    }
}

/// The square tile an item's icon sits in (`h-11 w-11 rounded-xl bg-… text-xl`).
struct PadIconTile: View {
    let icon: String
    var tint: Color = Pad.brand700
    var fill: Color = Pad.brand50
    var size: CGFloat = 44
    var body: some View {
        Image(systemName: icon)
            .font(Pad.font(size * 0.42))
            .foregroundStyle(tint)
            .frame(width: size, height: size)
            .background(fill, in: RoundedRectangle(cornerRadius: size >= 40 ? 12 : 8, style: .continuous))
    }
}

/// The padSync mark: the ink squiggle on a brand square (Icons.tsx `Logo`).
struct PadLogo: View {
    var size: CGFloat = 32
    var body: some View {
        Canvas { ctx, sz in
            let s = sz.width / 24
            var p = Path()
            p.move(to: CGPoint(x: 4 * s, y: 17 * s))
            p.addCurve(to: CGPoint(x: 11 * s, y: 9 * s), control1: CGPoint(x: 6.5 * s, y: 14 * s), control2: CGPoint(x: 8.5 * s, y: 9 * s))
            p.addCurve(to: CGPoint(x: 15 * s, y: 15 * s), control1: CGPoint(x: 13.5 * s, y: 9 * s), control2: CGPoint(x: 12.5 * s, y: 15 * s))
            p.addCurve(to: CGPoint(x: 20 * s, y: 10 * s), control1: CGPoint(x: 18 * s, y: 15 * s), control2: CGPoint(x: 18 * s, y: 12 * s))
            ctx.stroke(p, with: .color(.white), style: StrokeStyle(lineWidth: 2 * s, lineCap: .round, lineJoin: .round))
        }
        .frame(width: size * 0.5625, height: size * 0.5625)
        .frame(width: size, height: size)
        .background(Pad.accent, in: RoundedRectangle(cornerRadius: size * 0.3125, style: .continuous))
        .shadow(color: Pad.shadow, radius: 1, y: 1)
    }
}

/// A modal in the window, as the web's `Dialog`: a dimmed backdrop and a card with a title.
struct PadDialog<Content: View>: View {
    let title: String
    var width: CGFloat = 448
    let onClose: () -> Void
    @ViewBuilder let content: Content

    var body: some View {
        ZStack {
            Pad.backdrop
                .ignoresSafeArea()
                .contentShape(Rectangle())
                .onTapGesture(perform: onClose)
            VStack(alignment: .leading, spacing: 0) {
                Text(title)
                    .font(Pad.font(16, .semibold))
                    .foregroundStyle(Pad.text)
                content
            }
            .padding(20)
            .frame(width: width, alignment: .leading)
            .padCard()
            .shadow(color: Pad.shadowStrong, radius: 12, y: 6)
            .onExitCommand(perform: onClose)
        }
        .transition(.opacity.animation(.easeOut(duration: 0.12)))
    }
}

/// `UndoToast` / status bars: a floating card at the foot of the window.
struct PadToast<Trailing: View>: View {
    let message: String
    @ViewBuilder let trailing: Trailing
    var body: some View {
        HStack(spacing: 12) {
            Text(message)
                .font(Pad.sm)
                .foregroundStyle(Pad.textBody)
                .lineLimit(1)
                .truncationMode(.middle)
                .frame(maxWidth: .infinity, alignment: .leading)
            trailing
        }
        .padding(.leading, 16)
        .padding(.trailing, 8)
        .padding(.vertical, 8)
        .padCard()
        .shadow(color: Pad.shadowStrong, radius: 8, y: 4)
    }
}

/// Lets the window be dragged (and zoomed with a double-click) from empty chrome, as a title bar
/// would: the shell hides the title bar so its content reaches the top, as the web page does.
struct WindowDragArea: NSViewRepresentable {
    final class DragView: NSView {
        override var mouseDownCanMoveWindow: Bool { true }
        override func mouseDown(with event: NSEvent) {
            if event.clickCount == 2 {
                window?.performZoom(nil)
            } else {
                window?.performDrag(with: event)
            }
        }
    }
    func makeNSView(context: Context) -> DragView { DragView() }
    func updateNSView(_ nsView: DragView, context: Context) {}
}

// MARK: - Screen chrome

/// A screen's top bar (the web's sticky `h-[52px] border-b bg-[var(--chrome-bg)]` headers): black,
/// a hairline underneath, its own content left to right.
struct PadTopBar<Content: View>: View {
    var height: CGFloat = 56
    @ViewBuilder let content: Content
    var body: some View {
        HStack(spacing: 10) { content }
            .padding(.horizontal, 16)
            .frame(height: height)
            .frame(maxWidth: .infinity, alignment: .leading)
            // Empty parts of the bar drag the window, as a title bar would.
            .background { WindowDragArea() }
            .background(Pad.surface)
            .overlay(alignment: .bottom) { Rectangle().fill(Pad.border).frame(height: 1) }
    }
}

/// `<kbd>`: a key hint inside a button or a line of help.
struct PadKbd: View {
    let key: String
    var body: some View {
        Text(key)
            .font(Pad.font(11, .medium).monospaced())
            .padding(.horizontal, 4)
            .overlay(RoundedRectangle(cornerRadius: 4).strokeBorder(.foreground.opacity(0.6), lineWidth: 1))
            .opacity(0.7)
    }
}

/// A `<select class="field">`: a bordered field that opens a menu of choices.
struct PadSelect<Value: Hashable>: View {
    @Binding var selection: Value
    let options: [(value: Value, label: String)]
    var width: CGFloat?
    var small = false

    var body: some View {
        Menu {
            ForEach(options.indices, id: \.self) { i in
                Button {
                    selection = options[i].value
                } label: {
                    if options[i].value == selection { Label(options[i].label, systemImage: "checkmark") } else { Text(options[i].label) }
                }
            }
        } label: {
            HStack(spacing: 8) {
                Text(options.first { $0.value == selection }?.label ?? "")
                    .lineLimit(1)
                    .frame(maxWidth: width == nil ? nil : .infinity, alignment: .leading)
                Image(systemName: "chevron.down").font(Pad.font(10, .semibold)).foregroundStyle(Pad.textMuted)
            }
            .font(small ? Pad.font(13) : Pad.sm)
            .foregroundStyle(Pad.text)
            .padding(.horizontal, 12)
            .frame(width: width, height: small ? 30 : 36)
            .background(Pad.surface, in: RoundedRectangle(cornerRadius: small ? 8 : 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: small ? 8 : 10, style: .continuous).strokeBorder(Pad.borderStrong))
            .contentShape(Rectangle())
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .menuIndicator(.hidden)
        .fixedSize()
    }
}

/// A multi-line `.field` (a `<textarea>`).
struct PadTextArea: View {
    let placeholder: String
    @Binding var text: String
    var minHeight: CGFloat = 96
    var font: Font = Pad.sm
    @FocusState private var focused: Bool
    var body: some View {
        ZStack(alignment: .topLeading) {
            if text.isEmpty {
                Text(placeholder).font(font).foregroundStyle(Pad.textFaint).padding(.horizontal, 12).padding(.vertical, 9).allowsHitTesting(false)
            }
            TextEditor(text: $text)
                .font(font)
                .foregroundStyle(Pad.text)
                .scrollContentBackground(.hidden)
                .focused($focused)
                .padding(.horizontal, 7)
                .padding(.vertical, 8)
        }
        .frame(minHeight: minHeight)
        .background(Pad.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(focused ? Pad.brand500 : Pad.borderStrong))
    }
}

/// The web's empty states (`Empty`): a centred title and a line or two of help, with actions.
/// An empty screen: one short title, one sentence at most, one action (P-17). The icon is a quiet
/// monochrome glyph, not a coloured tile.
struct PadEmpty<Actions: View>: View {
    let icon: String
    let title: String
    let message: String
    var tint: Color = Pad.brand700
    var fill: Color = Pad.brand50
    @ViewBuilder var actions: Actions
    var body: some View {
        VStack(spacing: 6) {
            Image(systemName: icon).font(.system(size: 22, weight: .medium)).foregroundStyle(tint)
                .frame(width: 52, height: 52)
                .background(fill, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                .padding(.bottom, 8)
            Text(title).font(Pad.font(Pad.title, .semibold)).foregroundStyle(Pad.text)
            if !message.isEmpty {
                Text(message).font(Pad.sm).foregroundStyle(Pad.textMuted).multilineTextAlignment(.center)
                    .lineLimit(2).truncationMode(.middle).frame(maxWidth: 380)
            }
            HStack(spacing: 8) { actions }.padding(.top, 8)
        }
        .padding(24)
        .frame(maxWidth: .infinity)
    }
}

extension PadEmpty where Actions == EmptyView {
    init(icon: String, title: String, message: String, tint: Color = Pad.brand700, fill: Color = Pad.brand50) {
        self.init(icon: icon, title: title, message: message, tint: tint, fill: fill) { EmptyView() }
    }
}

/// A filter chip with a count (`To review 1`), raised when chosen.
struct PadFilterChip: View {
    let label: String
    let count: Int?
    let on: Bool
    let action: () -> Void
    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                Text(label)
                if let count { Text("\(count)").monospacedDigit().opacity(0.6) }
            }
            .font(Pad.font(13, .medium))
            .foregroundStyle(on ? Pad.surface : Pad.textBody)
            .padding(.horizontal, 10)
            .frame(height: 28)
            .background(on ? Pad.text : Pad.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(on ? .clear : Pad.border))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}
