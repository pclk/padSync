import SwiftUI
import UIKit

/// Under the notebook's bar while the screen is inside a book's pages opened in the page, and only then:
/// which book, its pages to jump between, and Close, which goes back to the line they're behind.
final class BookBar: UIView {
    static let height: CGFloat = 48

    struct Reading: Equatable {
        let section: String
        let line: PageOpening.Line
        /// The pages in view, by their place among the opening's.
        let now: Set<Int>
    }

    var go: (_ section: String, _ y: CGFloat) -> Void = { _, _ in }
    var close: (_ section: String, _ n: Int) -> Void = { _, _ in }
    private var reading: Reading?
    private var host: UIHostingController<Contents>?

    init() {
        super.init(frame: .zero)
        isHidden = true
        layer.cornerCurve = .continuous
        layer.cornerRadius = 16
        layer.shadowOpacity = 0.12
        layer.shadowRadius = 9
        layer.shadowOffset = CGSize(width: 0, height: 3)
        backgroundColor = .secondarySystemGroupedBackground
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    func show(_ next: Reading?) {
        guard next != reading else { return }
        reading = next
        isHidden = next == nil
        guard let next else { return }
        let contents = Contents(reading: next, go: { [weak self] in self?.go(next.section, $0) }, close: { [weak self] in self?.close(next.section, next.line.n) })
        if let host { host.rootView = contents; return }
        let host = UIHostingController(rootView: contents)
        host.view.backgroundColor = .clear
        host.view.frame = bounds
        host.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        addSubview(host.view)
        self.host = host
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        layer.shadowPath = UIBezierPath(roundedRect: bounds, cornerRadius: layer.cornerRadius).cgPath
    }

    struct Contents: View {
        let reading: Reading
        let go: (CGFloat) -> Void
        let close: () -> Void

        var body: some View {
            HStack(spacing: 10) {
                Text(reading.line.title).font(.subheadline.weight(.semibold)).lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                ScrollViewReader { scroll in
                    ScrollView(.horizontal) {
                        HStack(spacing: 2) {
                            ForEach(Array(reading.line.pages.enumerated()), id: \.offset) { i, page in
                                let now = reading.now.contains(i)
                                Button { go(reading.line.top + page.y) } label: {
                                    Text(page.p).font(.subheadline.weight(now ? .semibold : .regular)).monospacedDigit()
                                        .foregroundStyle(now ? Color.accentColor : .secondary)
                                        .frame(minWidth: 36, minHeight: 44)
                                        .background(now ? Color.accentColor.opacity(0.12) : .clear, in: .rect(cornerRadius: 9).inset(by: 5))
                                        .contentShape(.rect)
                                }
                                .buttonStyle(.plain).accessibilityLabel("Book page \(page.p)").accessibilityAddTraits(now ? .isSelected : [])
                            }
                        }
                    }
                    .scrollIndicators(.hidden)
                    .fixedSize(horizontal: reading.line.pages.count < 9, vertical: false)
                    .onChange(of: reading.now) { _, now in if let first = now.min() { scroll.scrollTo(first) } }
                }
                Button("Close", action: close).font(.subheadline.weight(.semibold)).frame(minWidth: 52, minHeight: 44).contentShape(.rect)
                    .accessibilityHint("Goes back to the line the book\u{2019}s pages are behind")
            }
            .padding(.leading, 16).padding(.trailing, 8)
            .frame(height: BookBar.height)
            .dynamicTypeSize(...DynamicTypeSize.xLarge)
        }
    }
}
