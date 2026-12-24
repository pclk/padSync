import PadData
import SwiftUI

/// Under the top bar while the window is inside a book's pages opened in the notebook, and only then:
/// which book, its pages to jump between, and Close, which goes back to the line they're behind.
struct NotebookBookBar: View {
    static let height: CGFloat = 40
    let reading: NotebookColumnView.Reading
    let go: (Double) -> Void
    let close: () -> Void

    var body: some View {
        HStack(spacing: 12) {
            Text(reading.line.title).font(Pad.font(12, .semibold)).foregroundStyle(Pad.text).lineLimit(1).help(reading.line.title)
            Spacer(minLength: 0)
            ScrollView(.horizontal) {
                HStack(spacing: 2) {
                    ForEach(Array(reading.line.pages.enumerated()), id: \.offset) { i, page in
                        let now = reading.now.contains(i)
                        Button { go(reading.line.top + page.y) } label: {
                            Text(page.p).font(Pad.numbers(12, now ? .semibold : .regular))
                                .foregroundStyle(now ? Pad.accent : Pad.textMuted)
                                .frame(minWidth: 28).frame(height: 26)
                                .background(now ? Pad.accent.opacity(0.12) : .clear, in: RoundedRectangle(cornerRadius: 7))
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain).accessibilityLabel("Book page \(page.p)").accessibilityAddTraits(now ? .isSelected : [])
                    }
                }
            }
            .scrollIndicators(.never).fixedSize(horizontal: reading.line.pages.count < 14, vertical: true)
            Button("Close", action: close).buttonStyle(.pad(.ghost, small: true)).help("Close the book’s pages and go back to their line")
        }
        .padding(.leading, 16).padding(.trailing, 8)
        .frame(height: Self.height)
        .frame(maxWidth: .infinity)
        .background(Pad.surface)
        .overlay(alignment: .bottom) { Rectangle().fill(Pad.cardBorder).frame(height: 1) }
    }
}
