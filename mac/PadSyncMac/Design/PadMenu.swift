import SwiftUI

/// Popovers for commands. Values with a current selection use PadSelect / PadDropdown.
struct PadMenu<Content: View, Trigger: View>: View {
    @ViewBuilder let content: () -> Content
    @ViewBuilder let label: () -> Trigger
    @State private var open = false

    var body: some View {
        Button { open.toggle() } label: { label() }
            .popover(isPresented: $open) {
                PadMenuList(close: { open = false }, content: content)
            }
    }
}

struct PadMenuTitle: View {
    let title: String
    var body: some View {
        HStack(spacing: 7) {
            Text(title)
            Image(systemName: "chevron.down").font(Pad.font(11, .semibold)).accessibilityHidden(true)
        }
    }
}

extension PadMenu where Trigger == PadMenuTitle {
    init(_ title: String, @ViewBuilder content: @escaping () -> Content) {
        self.init(content: content) { PadMenuTitle(title: title) }
    }
}

/// A group of preferences stays open while individual fields change.
struct PadOptions<Content: View>: View {
    let title: String
    var width: CGFloat = 360
    @ViewBuilder let content: () -> Content
    @State private var open = false

    var body: some View {
        Button { open.toggle() } label: { PadMenuTitle(title: title) }
        .popover(isPresented: $open) {
            ScrollView {
                VStack(alignment: .leading, spacing: 12, content: content)
                    .padControls().font(Pad.sm).foregroundStyle(Pad.textBody).padding(16)
            }
            .frame(width: width).frame(maxHeight: 450).fixedSize(horizontal: false, vertical: true)
            .background(Pad.surface).onExitCommand { open = false }
        }
    }
}

struct PadMenuList<Content: View>: View {
    let close: () -> Void
    @ViewBuilder let content: () -> Content
    @State private var rows: [UUID] = []
    @FocusState private var focused: UUID?

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 3, content: content)
                    .buttonStyle(PadMenuAction(close: close, focus: $focused))
                    .disclosureGroupStyle(PadMenuBranch(focus: $focused))
                    .font(Pad.sm).foregroundStyle(Pad.textMuted)
                    .padding(6)
            }
            .frame(width: 264).frame(maxHeight: 456).fixedSize(horizontal: false, vertical: true)
            .scrollBounceBehavior(.basedOnSize)
            .background(Pad.surface)
            .onPreferenceChange(CommandIDs.self) { ids in
                rows = ids
                if !ids.contains(where: { $0 == focused }) { focused = ids.first }
            }
            .onKeyPress(keys: [.upArrow, .downArrow]) { key in
                guard !rows.isEmpty else { return .ignored }
                let index = rows.firstIndex { $0 == focused } ?? 0
                let next = rows[(index + (key.key == .upArrow ? -1 : 1) + rows.count) % rows.count]
                focused = next
                proxy.scrollTo(next)
                return .handled
            }
            .onExitCommand(perform: close)
        }
    }
}

private struct CommandIDs: PreferenceKey {
    static let defaultValue: [UUID] = []
    static func reduce(value: inout [UUID], nextValue: () -> [UUID]) { value += nextValue() }
}

private struct PadMenuBranch: DisclosureGroupStyle {
    let focus: FocusState<UUID?>.Binding
    func makeBody(configuration: Configuration) -> some View {
        VStack(spacing: 3) {
            Button { configuration.isExpanded.toggle() } label: {
                HStack {
                    configuration.label
                    Spacer()
                    Image(systemName: configuration.isExpanded ? "chevron.up" : "chevron.down")
                }
            }.buttonStyle(PadMenuAction(close: {}, focus: focus))
            if configuration.isExpanded { configuration.content.padding(.leading, 10) }
        }
    }
}

private struct PadMenuAction: PrimitiveButtonStyle {
    let close: () -> Void
    let focus: FocusState<UUID?>.Binding

    func makeBody(configuration: Configuration) -> some View {
        Row(configuration: configuration, close: close, focus: focus)
    }

    private struct Row: View {
        let configuration: PrimitiveButtonStyleConfiguration
        let close: () -> Void
        let focus: FocusState<UUID?>.Binding
        @Environment(\.isEnabled) private var enabled
        @State private var id = UUID()

        private func choose() {
            guard enabled else { return }
            close()
            configuration.trigger()
        }

        var body: some View {
            Button(action: choose) {
                configuration.label
                    .font(Pad.smMedium)
                    .labelStyle(PadLabelStyle(spacing: 10))
                    .foregroundStyle(configuration.role == .destructive ? Pad.rose700 : Pad.text)
                    .frame(maxWidth: .infinity, minHeight: 20, alignment: .leading)
                    .padding(.horizontal, 10).padding(.vertical, 7)
                    .background(focus.wrappedValue == id ? Pad.current : .clear, in: RoundedRectangle(cornerRadius: 8))
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .focusable().focusEffectDisabled().focused(focus, equals: id)
            .onHover { if $0 && enabled { focus.wrappedValue = id } }
            .onKeyPress(keys: [.return, .space]) { _ in choose(); return .handled }
            .preference(key: CommandIDs.self, value: enabled ? [id] : [])
            .id(id)
        }
    }
}

/// Reuse the same command rows in the virtualized Library and notebook canvas.
/// Nothing is hosted in the scrolling content until the user asks for actions.
@MainActor
enum PadContext {
    private final class Menu: NSPopover, NSPopoverDelegate {
        var source: String?
        var onClose: () -> Void = {}
        func popoverWillClose(_ notification: Notification) {
            PadContext.closed = source.map { ($0, NSApp.currentEvent?.timestamp ?? 0) }
            onClose()
            onClose = {}
        }
    }

    private static weak var menu: Menu?
    /// The button whose menu the current click has just dismissed.
    private static var closed: (source: String, at: TimeInterval)?

    static func show<Content: View>(in view: NSView, at point: CGPoint, @ViewBuilder content: () -> Content) {
        show(in: view, from: CGRect(origin: point, size: .zero), content: content)
    }

    /// Opens a menu below `rect`. A button passes itself as `source`: pressing it while its menu is open
    /// closes the menu. That press has already dismissed it by now, so opening it here would bring it back.
    @discardableResult
    static func show<Content: View>(in view: NSView, from rect: CGRect, source: String? = nil, onClose: @escaping () -> Void = {},
                                    @ViewBuilder content: () -> Content) -> Bool {
        if let source, menu?.isShown == true, menu?.source == source { menu?.close(); return false }
        if let source, let closed, closed.source == source, closed.at == NSApp.currentEvent?.timestamp { return false }
        menu?.close()
        // AppKit shows nothing, and says nothing, for a rect outside the visible part of the view.
        let seen = view.visibleRect
        guard !seen.isEmpty else { return false }
        var from = rect.intersection(seen)
        if from.isNull || from.isEmpty {
            from = CGRect(x: min(max(rect.minX, seen.minX), seen.maxX - 1), y: min(max(rect.minY, seen.minY), seen.maxY - 1), width: 1, height: 1)
        }
        let popover = Menu()
        popover.behavior = .transient
        popover.source = source
        popover.onClose = onClose
        popover.delegate = popover
        let commands = content()
        let list = PadMenuList(close: { [weak popover] in popover?.close() }) { commands }
        popover.contentViewController = NSHostingController(rootView: list.padControls())
        popover.show(relativeTo: from, of: view, preferredEdge: view.isFlipped ? .maxY : .minY)
        menu = popover
        return true
    }
}

extension View {
    /// Keep the system action menu for accessibility requests. Pointer clicks use padSync rows.
    func padContextMenu<Items: View>(enabled: Bool = true, @ViewBuilder items: @escaping () -> Items) -> some View {
        contextMenu(menuItems: items)
            .overlay { if enabled { PadContextAnchor(items: items) } }
    }
}

private struct PadContextAnchor<Items: View>: NSViewRepresentable {
    let items: () -> Items
    func makeNSView(context: Context) -> Anchor { Anchor() }
    func updateNSView(_ view: Anchor, context: Context) {
        view.items = context.environment.isEnabled ? items : nil
    }

    final class Anchor: NSView {
        var items: (() -> Items)?
        override func hitTest(_ point: NSPoint) -> NSView? {
            guard items != nil, let event = NSApp.currentEvent,
                  event.type == .rightMouseDown || (event.type == .leftMouseDown && event.modifierFlags.contains(.control))
            else { return nil }
            return super.hitTest(point)
        }

        override func mouseDown(with event: NSEvent) { rightMouseDown(with: event) }
        override func rightMouseDown(with event: NSEvent) {
            guard let items else { return }
            PadContext.show(in: self, at: convert(event.locationInWindow, from: nil), content: items)
        }
    }
}
