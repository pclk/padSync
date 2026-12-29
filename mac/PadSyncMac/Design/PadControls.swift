import SwiftUI

extension View {
    /// Install at each hosting boundary, including the library's recycled AppKit sections.
    func padControls() -> some View {
        buttonStyle(.pad(.secondary, small: true))
            .toggleStyle(PadToggleStyle())
            .disclosureGroupStyle(PadDisclosureStyle())
            .textFieldStyle(.plain)
            .progressViewStyle(PadProgressStyle())
            .tint(Pad.accent)
    }

    func padSheet<Body: View>(isPresented: Binding<Bool>, @ViewBuilder content: @escaping () -> Body) -> some View {
        sheet(isPresented: isPresented) { content().padControls().presentationBackground(Pad.surface) }
    }

    func padSheet<Item: Identifiable, Body: View>(item: Binding<Item?>, onDismiss: (() -> Void)? = nil,
                                                 @ViewBuilder content: @escaping (Item) -> Body) -> some View {
        sheet(item: item, onDismiss: onDismiss) { content($0).padControls().presentationBackground(Pad.surface) }
    }

    /// For formatted numbers, vertically growing fields and editors that expose a text selection.
    func padInput() -> some View { modifier(PadInput()) }
}

extension Text {
    /// An empty field's hint. macOS draws its own as strong as something typed, and `padInput` can't change that.
    static func padHint(_ hint: String) -> Text { Text(hint).foregroundStyle(Pad.textFaint) }
}

private struct PadInput: ViewModifier {
    @FocusState private var focused: Bool
    @Environment(\.isEnabled) private var enabled

    func body(content: Content) -> some View {
        content.textFieldStyle(.plain).scrollContentBackground(.hidden)
            .font(Pad.sm).foregroundStyle(Pad.text).focused($focused)
            .padding(.horizontal, 11).padding(.vertical, 8).frame(minHeight: 36)
            .background(enabled ? Pad.surface : Pad.slate100, in: RoundedRectangle(cornerRadius: 10))
            .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(focused ? Pad.brand500 : Pad.borderStrong))
            .contentShape(Rectangle()).onTapGesture { focused = true }
    }
}

struct PadToggleStyle: ToggleStyle {
    var isSwitch = false
    var iconOnly = false
    /// Some of what a Select all box covers is ticked, but not all of it.
    var mixed = false
    /// The Library's round tick, for picking items in a list.
    var round = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        let on = configuration.isOn
        let filled = on || mixed
        let box = round ? AnyShape(Circle()) : AnyShape(RoundedRectangle(cornerRadius: 6))
        Button { configuration.isOn.toggle() } label: {
            HStack(spacing: 9) {
                if isSwitch {
                    Capsule().fill(on ? Pad.accent : Pad.slate400)
                        .overlay(alignment: on ? .trailing : .leading) {
                            Circle().fill(Pad.onAccent).padding(3).shadow(color: Pad.shadowStrong, radius: 1, y: 1)
                        }
                        .frame(width: 40, height: 24)
                        .animation(reduceMotion ? nil : .easeOut(duration: 0.14), value: on)
                } else {
                    box.fill(filled ? Pad.accent : Pad.surface)
                        .overlay(box.stroke(filled ? Pad.accent : Pad.slate400).padding(0.5))
                        .overlay {
                            if filled { Image(systemName: on ? "checkmark" : "minus").font(Pad.font(12, .bold)).foregroundStyle(Pad.onAccent) }
                        }
                        .frame(width: round ? 22 : 20, height: round ? 22 : 20)
                }
                if !iconOnly { configuration.label.font(Pad.sm).foregroundStyle(Pad.textBody) }
            }
            .multilineTextAlignment(.leading)
            .frame(minWidth: 30, minHeight: 32).contentShape(Rectangle())
        }
        .buttonStyle(PadRowStyle())
        .accessibilityLabel { _ in configuration.label }
        .accessibilityValue(on ? "On" : mixed ? "Mixed" : "Off")
        .accessibilityAddTraits(.isToggle)
    }
}

/// Preserve the label and its natural wrapping in dense rows and links.
struct PadRowStyle: ButtonStyle {
    var link = false

    func makeBody(configuration: Configuration) -> some View {
        Row(configuration: configuration, link: link)
    }

    private struct Row: View {
        let configuration: ButtonStyleConfiguration
        let link: Bool
        @Environment(\.isEnabled) private var enabled
        @State private var hovering = false

        var body: some View {
            configuration.label
                .font(Pad.smMedium)
                .foregroundStyle(link ? Pad.brand700 : Pad.textBody)
                .multilineTextAlignment(.leading).frame(minHeight: 30)
                .background {
                    RoundedRectangle(cornerRadius: 8)
                        .fill(configuration.isPressed ? Pad.current : hovering && enabled ? Pad.brand50 : .clear)
                        .padding(.horizontal, -3)
                }
                .contentShape(Rectangle()).opacity(enabled ? 1 : 0.48)
                .onHover { hovering = $0 }
        }
    }
}

private struct PadDisclosureStyle: DisclosureGroupStyle {
    func makeBody(configuration: Configuration) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Button { configuration.isExpanded.toggle() } label: {
                HStack(spacing: 8) {
                    Image(systemName: configuration.isExpanded ? "chevron.down" : "chevron.right")
                        .font(Pad.font(11, .semibold)).foregroundStyle(Pad.brand700)
                        .frame(width: 22, height: 22).background(Pad.brand50, in: RoundedRectangle(cornerRadius: 7))
                    configuration.label.font(Pad.smMedium)
                    Spacer(minLength: 0)
                }.frame(minHeight: 32).contentShape(Rectangle())
            }
            .buttonStyle(PadRowStyle())
            .accessibilityValue(configuration.isExpanded ? "Expanded" : "Collapsed")
            if configuration.isExpanded { configuration.content }
        }
    }
}

struct PadStepper<Value: Strideable>: View {
    let title: String
    @Binding var value: Value
    let bounds: ClosedRange<Value>
    let step: Value.Stride

    init(_ title: String, value: Binding<Value>, in bounds: ClosedRange<Value>, step: Value.Stride = 1) {
        self.title = title
        _value = value
        self.bounds = bounds
        self.step = step
    }

    private func adjust(_ up: Bool) {
        value = min(bounds.upperBound, max(bounds.lowerBound, value.advanced(by: up ? step : -step)))
    }

    private func control(_ up: Bool) -> some View {
        Button { adjust(up) } label: { Image(systemName: up ? "plus" : "minus") }
            .buttonStyle(.padIcon(size: 32))
            .buttonRepeatBehavior(.enabled)
            .disabled(up ? value >= bounds.upperBound : value <= bounds.lowerBound)
            .accessibilityLabel((up ? "Increase " : "Decrease ") + title)
    }

    var body: some View {
        HStack(spacing: 10) {
            Text(title).font(Pad.smMedium).monospacedDigit().foregroundStyle(Pad.textBody)
            HStack(spacing: 1) {
                control(false)
                Rectangle().fill(Pad.border).frame(width: 1, height: 16)
                control(true)
            }
            .padding(1).background(Pad.surface, in: RoundedRectangle(cornerRadius: 10))
            .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Pad.borderStrong))
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(title)
        .accessibilityAdjustableAction { adjust($0 == .increment) }
    }
}

struct PadSlider: View {
    @Binding var value: Double
    let range: ClosedRange<Double>
    let step: Double
    @Environment(\.isEnabled) private var enabled
    @State private var hovering = false

    private func set(_ next: Double) {
        let snapped = range.lowerBound + ((next - range.lowerBound) / step).rounded() * step
        value = min(range.upperBound, max(range.lowerBound, snapped))
    }

    var body: some View {
        let span = range.upperBound - range.lowerBound
        GeometryReader { proxy in
            let width = max(1, proxy.size.width - 18)
            let offset = width * min(1, max(0, (value - range.lowerBound) / span))
            ZStack(alignment: .leading) {
                Capsule().fill(Pad.slate200).frame(height: 6)
                Capsule().fill(Pad.accent).frame(width: offset + 9, height: 6)
                Circle().fill(Pad.surface).overlay(Circle().strokeBorder(Pad.accent, lineWidth: hovering ? 4 : 3))
                    .frame(width: 18, height: 18).shadow(color: Pad.shadowStrong, radius: 2, y: 1).offset(x: offset)
            }
            .frame(height: 32).contentShape(Rectangle())
            .gesture(DragGesture(minimumDistance: 0).onChanged { set(range.lowerBound + span * ($0.location.x - 9) / width) })
        }
        .frame(minWidth: 60, idealWidth: 160).frame(height: 32)
        .opacity(enabled ? 1 : 0.45).onHover { hovering = $0 }
        .focusable()
        .onKeyPress(keys: [.leftArrow, .rightArrow]) { key in
            set(value + (key.key == .leftArrow ? -step : step))
            return .handled
        }
        .accessibilityElement().accessibilityValue(value.formatted(.percent))
        .accessibilityAdjustableAction { set(value + ($0 == .increment ? step : -step)) }
    }
}

private struct PadProgressStyle: ProgressViewStyle {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    func makeBody(configuration: Configuration) -> some View {
        if let fraction = configuration.fractionCompleted {
            VStack(alignment: .leading, spacing: 5) {
                configuration.label
                Capsule().fill(Pad.slate200).frame(height: 5).overlay(alignment: .leading) {
                    GeometryReader { proxy in
                        Capsule().fill(Pad.accent).frame(width: proxy.size.width * fraction)
                    }
                }
                configuration.currentValueLabel?.font(Pad.xs).foregroundStyle(Pad.textMuted)
            }
        } else {
            HStack(spacing: 8) {
                TimelineView(.animation(minimumInterval: 1 / 24, paused: reduceMotion)) { tick in
                    Circle().stroke(Pad.slate200, lineWidth: 2)
                        .overlay(Circle().trim(from: 0, to: 0.65).stroke(Pad.brand500, style: .init(lineWidth: 2, lineCap: .round)))
                        .rotationEffect(.degrees(tick.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 1) * 360))
                }.frame(width: 15, height: 15)
                configuration.label
            }
        }
    }
}

/// Keep action names readable in narrow inspectors and split views.
struct PadActions<Content: View>: View {
    @ViewBuilder let content: () -> Content

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 8, content: content).fixedSize()
            VStack(alignment: .leading, spacing: 8, content: content)
        }
    }
}

struct PadForm<Content: View>: View {
    @ViewBuilder var content: Content

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) { content }
                .frame(maxWidth: 900).padding(.vertical, 6)
                .frame(maxWidth: .infinity)
        }
    }
}

struct PadFormSection<Content: View>: View {
    let title: String
    let content: Content

    init(_ title: String, @ViewBuilder content: () -> Content) {
        self.title = title
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(title).font(Pad.baseMedium).accessibilityAddTraits(.isHeader)
            content
                .font(Pad.sm).foregroundStyle(Pad.textBody)
        }.frame(maxWidth: .infinity, alignment: .leading).padding(20).padCard(radius: 14)
    }
}
