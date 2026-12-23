import SwiftUI

/// The trigger belongs to its screen. The popover owns placement and dismissal,
/// while the same rows, selection and keyboard behavior serve chips and fields.
struct PadDropdownItem: Identifiable {
    let id: String
    let title: String
    var icon: String?
    var detail: String?
    var heading: String?
    var selected = false
    let choose: @MainActor () -> Void
}

struct PadDropdown<Trigger: View>: View {
    let items: [PadDropdownItem]
    var width: CGFloat = 240
    var edge: Edge = .bottom
    var radius: CGFloat = 7
    @ViewBuilder let label: () -> Trigger
    @State private var open = false
    @State private var hovering = false

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
        Button { open.toggle() } label: {
            label()
                .background(open ? Pad.current : hovering ? Pad.slate100 : .clear, in: shape)
                .overlay(shape.strokeBorder(open ? Pad.brand500 : hovering ? Pad.slate400 : .clear))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(items.isEmpty)
        .onHover { hovering = $0 }
        .accessibilityValue(open ? "Expanded" : "Collapsed")
        .popover(isPresented: $open, arrowEdge: edge) {
            PadDropdownList(items: items, open: $open).frame(width: width)
        }
    }
}

private struct PadDropdownList: View {
    let items: [PadDropdownItem]
    @Binding var open: Bool
    @State private var active: String?
    @FocusState private var focused: Bool

    var body: some View {
        ScrollViewReader { scroll in
            ScrollView {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(items) { item in
                        if let heading = item.heading {
                            Text(heading).font(Pad.font(11, .semibold)).foregroundStyle(Pad.textMuted)
                                .padding(.horizontal, 10).padding(.top, 7).padding(.bottom, 3)
                        }
                        row(item).id(item.id)
                    }
                }
                .padding(6)
            }
            .scrollBounceBehavior(.basedOnSize)
            .frame(maxHeight: 360)
            .fixedSize(horizontal: false, vertical: true)
            .background(Pad.surface)
            .focusable()
            .focusEffectDisabled()
            .focused($focused)
            .task {
                focused = true
                active = items.first(where: \.selected)?.id ?? items.first?.id
                await Task.yield()
                if let active { scroll.scrollTo(active, anchor: .center) }
            }
            .onKeyPress(keys: [.upArrow, .downArrow]) { key in
                guard !items.isEmpty else { return .ignored }
                let index = items.firstIndex { $0.id == active } ?? 0
                let next = (index + (key.key == .upArrow ? -1 : 1) + items.count) % items.count
                active = items[next].id
                scroll.scrollTo(items[next].id)
                return .handled
            }
            .onKeyPress(keys: [.return, .space]) { _ in
                guard let item = items.first(where: { $0.id == active }) else { return .ignored }
                choose(item)
                return .handled
            }
            .onExitCommand { open = false }
        }
    }

    private func choose(_ item: PadDropdownItem) {
        open = false
        item.choose()
    }

    private func row(_ item: PadDropdownItem) -> some View {
        Button { choose(item) } label: {
            HStack(spacing: 9) {
                if let icon = item.icon {
                    Image(systemName: icon).frame(width: 18).accessibilityHidden(true)
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text(item.title).font(item.selected ? Pad.smMedium : Pad.sm).lineLimit(2)
                    if let detail = item.detail {
                        Text(detail).font(Pad.xs).foregroundStyle(Pad.textMuted)
                    }
                }
                Spacer(minLength: 0)
                if item.selected {
                    Image(systemName: "checkmark").font(Pad.font(12, .semibold)).accessibilityHidden(true)
                }
            }
            .foregroundStyle(item.selected ? Pad.brand700 : Pad.text)
            .padding(.horizontal, 10).padding(.vertical, 8)
            .background(active == item.id ? Pad.current : item.selected ? Pad.brand50 : .clear,
                        in: RoundedRectangle(cornerRadius: 8))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(item.selected ? .isSelected : [])
        .help(item.title)
        .onHover { if $0 { active = item.id } }
    }
}
