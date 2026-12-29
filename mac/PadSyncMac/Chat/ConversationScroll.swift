import AppKit
import PadModel
import SwiftUI

/// Whether a row is on screen or a screenful away.
@MainActor @Observable
final class ConversationPlace {
    fileprivate(set) var near = false
}

extension EnvironmentValues {
    @Entry var conversationPlace: ConversationPlace? = nil
}

struct ConversationRow {
    let id: String
    /// Space above it, if it shows anything.
    let gap: CGFloat
    /// What `content` is made from. A row whose value hasn't changed is left alone.
    let value: [JSONValue]
    let content: () -> AnyView
}

/// What the views around the conversation may ask of it.
@MainActor @Observable
final class ConversationReader {
    /// Reading further up, so new text arrives out of sight.
    fileprivate(set) var away = false
    @ObservationIgnored fileprivate weak var scroll: ConversationScrollView?
    /// The newest one: a row can outlive the view it was made in.
    @ObservationIgnored fileprivate(set) var onReview: ((String) -> Void)?

    func showLatest() { scroll?.showLatest() }
    /// Something is about to open here: keep its start in view.
    func stay() { scroll?.stay() }
}

/// A conversation, laid out in full. SwiftUI's lazy stack guessed the height of every answer it hadn't drawn,
/// threw away the ones that left the screen and put its guesses right in the middle of a scroll.
struct ConversationScroll: NSViewRepresentable {
    /// Another chat opens at its end.
    let chat: String?
    let rows: [ConversationRow]
    let reader: ConversationReader
    let onReview: ((String) -> Void)?

    func makeNSView(context: Context) -> ConversationScrollView { ConversationScrollView() }

    func updateNSView(_ view: ConversationScrollView, context: Context) {
        reader.scroll = view
        reader.onReview = onReview
        view.reader = reader
        view.show(rows, chat: chat)
    }
}

/// Every change of size goes through `place`, which keeps one thing still: the end while you follow it,
/// else the row at the top of the view. Any other movement is the reader's own.
final class ConversationScrollView: NSScrollView {
    private final class Document: NSView {
        override var isFlipped: Bool { true }
        override func layout() {
            super.layout()
            (enclosingScrollView as? ConversationScrollView)?.place()
        }
    }

    @MainActor private final class Row {
        let id: String
        let host = PadHostView(rootView: AnyView(EmptyView()))
        let place = ConversationPlace()
        var gap: CGFloat = 0
        var value: [JSONValue]?
        var top: CGFloat = 0
        var height: CGFloat = 0
        /// Its content changed.
        var stale = false
        /// What it was last broken into lines for. Zero before the first time.
        var width: CGFloat = 0
        var due = false
        var end: CGFloat { top + height }
        init(_ id: String) { self.id = id }
    }

    /// Its own thread for scrolling would take a gesture from the answers that pass theirs on, and move the
    /// text while `place` is putting it right.
    override class var isCompatibleWithResponsiveScrolling: Bool { false }

    /// Asks what scrolls sideways in a row, like the pictures sent with a question, to pass the rest on.
    override func wantsForwardedScrollEvents(for axis: NSEvent.GestureAxis) -> Bool { axis == .vertical }

    private static let margin: CGFloat = 18
    private let document = Document()
    private var rows: [Row] = []
    private var chat: String?
    private var laidWidth: CGFloat = 0
    /// Measures what's out of sight a little later: the start of a long chat, and all but a few rows of
    /// one whose panel is being dragged.
    private var catchUp: Task<Void, Never>?
    private var placing = false
    private var following = true
    private var lastY: CGFloat = 0
    weak var reader: ConversationReader?

    init() {
        super.init(frame: .zero)
        drawsBackground = false
        automaticallyAdjustsContentInsets = false
        hasVerticalScroller = true
        autohidesScrollers = true
        horizontalScrollElasticity = .none
        documentView = document
        contentView.postsBoundsChangedNotifications = true
        NotificationCenter.default.addObserver(self, selector: #selector(moved), name: NSView.boundsDidChangeNotification, object: contentView)
        setAccessibilityLabel("Conversation")
    }
    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    func show(_ next: [ConversationRow], chat: String?) {
        if chat != self.chat { following = true }
        self.chat = chat
        var old = Dictionary(uniqueKeysWithValues: rows.map { ($0.id, $0) })
        rows = next.map { item in
            let row = old.removeValue(forKey: item.id) ?? add(item.id)
            row.gap = item.gap
            if row.value != item.value {
                row.value = item.value
                row.host.show(AnyView(item.content()
                    .environment(\.conversationPlace, row.place)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .fixedSize(horizontal: false, vertical: true)
                    // A hosting view doesn't say when its content needs another height, so the content does.
                    .onGeometryChange(for: CGSize.self) { $0.size } action: { [weak self, weak row] size in
                        guard let self, let row, abs(size.width - row.width) < 1, ceil(size.height) != row.height else { return }
                        row.height = ceil(size.height)
                        self.document.needsLayout = true
                    }
                    .frame(maxHeight: .infinity, alignment: .top)))
                row.stale = true
            }
            return row
        }
        for row in old.values { row.host.removeFromSuperview() }
        document.needsLayout = true
    }

    private func add(_ id: String) -> Row {
        let row = Row(id)
        document.addSubview(row.host)
        return row
    }

    func showLatest() {
        following = true
        document.needsLayout = true
    }

    func stay() { following = false }

    override func setFrameSize(_ size: NSSize) {
        placing = true
        super.setFrameSize(size)
        placing = false
        place()
    }

    private func place() {
        // Room for a scroller that takes some, whether or not it shows, so showing it can't change the lines.
        let legacy = scrollerStyle == .legacy ? NSScroller.scrollerWidth(for: .regular, scrollerStyle: .legacy) : 0
        let width = frame.width - legacy - Self.margin * 2
        guard !placing, width > 0, !rows.isEmpty else { return }
        placing = true
        defer { placing = false }

        let view = contentView.bounds, oldEnd = document.frame.height
        // Where it was last put: a row may already know its next height.
        let anchor = rows.first { $0.host.frame.maxY > view.minY }
        let was = anchor?.host.frame
        let reflowed = width != laidWidth && laidWidth > 0
        laidWidth = width
        let tail = rows.count - 12
        if reflowed { catchUpSoon(after: 120) } else if catchUp == nil, tail > 0, rows[..<tail].contains(where: { $0.width == 0 }) { catchUpSoon(after: 0) }

        var y: CGFloat = 0
        for (index, row) in rows.enumerated() {
            let now = catchUp == nil || row.due || row.place.near || (row.width == 0 && index >= tail)
            if (row.width != width && now) || (row.stale && row.width > 0) {
                row.stale = false
                row.due = false
                row.width = width
                row.height = row.host.height(width: width)
            }
            if row.height > 0 { y += row.gap }
            row.top = y
            y += row.height
            let next = NSRect(x: Self.margin, y: row.top, width: row.width, height: row.height)
            if row.host.frame != next { row.host.frame = next }
        }
        y += 8
        let size = NSSize(width: frame.width - legacy, height: y)
        if document.frame.size != size { document.setFrameSize(size) }

        let last = max(0, y - view.height)
        var to = last
        if !following, let anchor, let was {
            var inside = view.minY - was.minY
            // Other line breaks, which a reader page reports a moment later: the same share of the way through it.
            if reflowed || catchUp != nil, inside > 0, was.height > 0 { inside *= anchor.height / was.height }
            to = min(max(0, anchor.top + inside), last)
        }
        // Pulled past an end: it springs back by itself, unless there's now more to show there.
        let stretched = view.minY < 0 || (oldEnd > view.height && view.maxY > oldEnd + 0.5 && to <= view.minY)
        if !stretched, abs(contentView.bounds.minY - to) > 0.5 { contentView.setBoundsOrigin(NSPoint(x: 0, y: to)) }
        reflectScrolledClipView(contentView)
        lastY = contentView.bounds.minY
        if last - lastY <= 1 { following = true }
        settle()
    }

    private func catchUpSoon(after wait: Int) {
        catchUp?.cancel()
        catchUp = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(wait))
            // A few at a time, the nearest to the end first.
            while !Task.isCancelled, let self {
                let late = self.rows.filter { $0.width != self.laidWidth }.suffix(8)
                if late.isEmpty { self.catchUp = nil; return }
                late.forEach { $0.due = true }
                self.place()
                try? await Task.sleep(for: .milliseconds(1))
            }
        }
    }

    @objc private func moved() {
        guard !placing else { return }
        let view = contentView.bounds, left = document.frame.height - view.maxY
        // The smallest move up is enough to stop following: text still arriving would pull it back.
        if left <= 1 || (left < 24 && view.minY > lastY) { following = true } else if view.minY < lastY { following = false }
        lastY = view.minY
        settle()
    }

    private func settle() {
        let view = contentView.bounds, end = document.frame.height
        for row in rows {
            // The end stays ready: replies are written there, and it's one click away.
            let near = row.end > view.minY - view.height && row.top < view.maxY + view.height || row.end > end - view.height
            if row.place.near != near { row.place.near = near }
            if near && row.width != laidWidth { document.needsLayout = true }
        }
        let away = !following && end - view.maxY > 40
        if let reader, reader.away != away { reader.away = away }
    }
}
