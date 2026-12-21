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
                        Image(systemName: symbol).foregroundStyle(mode == value ? LibraryStyle.link : Pad.slate500)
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
        .padding(3).background(LibraryStyle.soft, in: Capsule()).fixedSize()
    }
}

struct LibrarySearch: View {
    let prompt: String
    @Binding var text: String
    @FocusState private var focused: Bool
    var body: some View {
        HStack(spacing: 7) {
            Button { focused = true } label: { Image(systemName: "magnifyingglass") }
                .buttonStyle(.plain).keyboardShortcut("f", modifiers: .command).help("Search")
            TextField(prompt, text: $text)
                .textFieldStyle(.plain).focused($focused).font(.system(size: 13))
                .foregroundStyle(Pad.text).onExitCommand { text = ""; focused = false }
            if !text.isEmpty {
                Button { text = ""; focused = true } label: { Image(systemName: "xmark.circle.fill") }
                    .buttonStyle(.plain).help("Clear search")
            } else if !focused { Text("⌘F").font(.system(size: 11)) }
        }
        .foregroundStyle(Pad.slate500)
        .padding(.horizontal, 13).frame(height: 36)
        .background(LibraryStyle.soft, in: Capsule())
        .overlay { Capsule().strokeBorder(focused ? Pad.brand500 : Pad.cardBorder, lineWidth: focused ? 2 : 1) }
    }
}

/// The original page pinned at the top of a small stack of paper.
struct LibraryPageStack: View {
    let thumbs: MacThumbnails
    let id: String
    let stamp: Int64
    let cover: Int?

    var body: some View {
        ZStack {
            ForEach([2, 1], id: \.self) { i in
                RoundedRectangle(cornerRadius: 11).fill(Pad.paper)
                    .overlay { RoundedRectangle(cornerRadius: 11).strokeBorder(.black.opacity(0.1)) }
                    .padding(.horizontal, CGFloat(i) * 3).offset(y: CGFloat(i) * 3)
            }
            NotebookThumbView(thumbs: thumbs, notebookId: id, stamp: stamp)
                .overlay(alignment: .leading) {
                    LinearGradient(colors: [.black.opacity(0.15), .white.opacity(0.20), .black.opacity(0.24)],
                                   startPoint: .leading, endPoint: .trailing)
                        .frame(width: 10).background(LibraryStyle.color(cover ?? LibraryPersonalization.index(id)))
                }
                .clipShape(RoundedRectangle(cornerRadius: 11))
                .overlay { RoundedRectangle(cornerRadius: 11).strokeBorder(.black.opacity(0.1)) }
        }
        .shadow(color: Pad.shadow, radius: 4, y: 3)
    }
}
