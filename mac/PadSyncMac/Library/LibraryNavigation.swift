import SwiftUI

/// A single control with a compact, icon-only presentation at split-window sizes.
struct LibraryModePicker: View {
    @Binding var mode: String
    let compact: Bool
    private let items = [("grid", "Gallery", "square.grid.2x2"), ("list", "List", "list.bullet"), ("preview", "Preview", "sidebar.right")]
    var body: some View {
        HStack(spacing: 2) {
            ForEach(items, id: \.0) { value, name, symbol in
                Button { mode = value } label: {
                    HStack(spacing: 7) {
                        Image(systemName: symbol).foregroundStyle(mode == value ? Pad.brand700 : Pad.slate500)
                        if !compact { Text(name) }
                    }
                    .font(.system(size: 13, weight: value == mode ? .semibold : .regular))
                    .foregroundStyle(mode == value ? Pad.text : Pad.textMuted)
                    .padding(.horizontal, compact ? 10 : 13).frame(height: 30)
                    .background {
                        if value == mode { Capsule().fill(Pad.segmentOn).shadow(color: Pad.shadow, radius: 2, y: 1) }
                    }
                    .contentShape(Capsule())
                }
                .buttonStyle(.plain).help(name).accessibilityLabel(name)
                .accessibilityAddTraits(value == mode ? .isSelected : [])
            }
        }
        .padding(3).background(Pad.slate100, in: Capsule()).fixedSize()
    }
}

struct LibrarySearch: View {
    let prompt: String
    @Binding var text: String
    /// Return opens the result shown, ↓ goes into the results.
    var submit: () -> Void = {}
    var down: () -> Void = {}
    @FocusState private var focused: Bool
    var body: some View {
        HStack(spacing: 7) {
            Button { focused = true } label: { Image(systemName: "magnifyingglass") }
                .buttonStyle(.plain).keyboardShortcut("f", modifiers: .command).help("Search")
            TextField(prompt, text: $text)
                .textFieldStyle(.plain).focused($focused).font(.system(size: 13))
                .foregroundStyle(Pad.text).onExitCommand { text = ""; focused = false }
                .onSubmit(submit)
                .onKeyPress(.downArrow) { down(); return .handled }
            if !text.isEmpty {
                Button { text = ""; focused = true } label: { Image(systemName: "xmark.circle.fill") }
                    .buttonStyle(.plain).help("Clear search")
            } else if !focused { Text("⌘F").font(.system(size: 11)) }
        }
        .foregroundStyle(Pad.slate500)
        .padding(.horizontal, 13).frame(height: 36)
        .background(Pad.slate100, in: Capsule())
        .overlay { Capsule().strokeBorder(focused ? Pad.brand500 : Pad.cardBorder, lineWidth: focused ? 2 : 1) }
    }
}
