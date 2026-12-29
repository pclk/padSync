import AppKit
import CoreGraphics
import PadModel
import SwiftUI
import UniformTypeIdentifiers

// MARK: - Dynamic NSColor palette matching PadTheme (light | dark)

enum PadNS {
    // Layered charcoal, as `Pad` (PadTheme.swift): keep the two in step.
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
    static let slate900 = dyn(0x191E32, 0xEDF0F4)

    static let brand50 = dyn(0xEDF0FF, 0x232741)
    static let brand500 = dyn(0x6875ED, 0x7B93FF)
    static let brand600 = dyn(0x4755D4, 0x5360DD)
    static let brand700 = dyn(0x3745B7, 0xB2BCFF)

    static let emerald50 = dyn(0xECFDF5, 0x10261F)
    static let emerald700 = dyn(0x047857, 0x4AD6A0)

    static let paper = NSColor(srgbRed: 0xFD / 255, green: 0xFD / 255, blue: 0xFB / 255, alpha: 1)
    static let shadow = dyn(0x0F172A, 0x000000, lightAlpha: 0.06, darkAlpha: 0.30)
    static let shadowStrong = dyn(0x0F172A, 0x000000, lightAlpha: 0.10, darkAlpha: 0.45)

    /// Cards sit apart by tone; their outline is a hairline (`Pad.cardBorder`).
    static let border = dyn(0x0F172A, 0xFFFFFF, lightAlpha: 0.07, darkAlpha: 0.05)
    static var borderStrong: NSColor { slate300 }
    static var text: NSColor { slate900 }
    static var textMuted: NSColor { slate600 }
    static var textFaint: NSColor { slate400 }
    static var accent: NSColor { brand600 }

    static func dyn(_ light: UInt32, _ dark: UInt32, lightAlpha: CGFloat = 1, darkAlpha: CGFloat = 1) -> NSColor {
        NSColor(name: nil) { appearance in
            let isDark = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            return NSColor(hex: isDark ? dark : light, alpha: isDark ? darkAlpha : lightAlpha)
        }
    }

    @MainActor static func cgColor(_ color: NSColor, for view: NSView) -> CGColor {
        var resolved: CGColor = color.cgColor
        view.effectiveAppearance.performAsCurrentDrawingAppearance {
            resolved = color.cgColor
        }
        return resolved
    }
}

/// Pre-resolved CGColors for the current appearance — computed ONCE per appearance change,
/// eliminating all `performAsCurrentDrawingAppearance` overhead during 120 Hz scrolling.
@MainActor
struct ResolvedLibraryPalette {
    let surface: CGColor
    let border: CGColor
    let borderStrong: CGColor
    let slate50: CGColor
    let slate100: CGColor
    let slate500: CGColor
    let text: CGColor
    let textMuted: CGColor
    let accent: CGColor
    let brand50: CGColor
    let brand500: CGColor
    let brand500Ring: CGColor
    let brand500Tint: CGColor
    let shadow: CGColor
    let shadowStrong: CGColor
    let clear: CGColor
    let checkmarkImg: CGImage?
    let ellipsisMutedImg: CGImage?
    let ellipsisTextImg: CGImage?
    let bookWhiteImg: CGImage?

    static func resolve(for view: NSView) -> ResolvedLibraryPalette {
        var palette: ResolvedLibraryPalette!
        view.effectiveAppearance.performAsCurrentDrawingAppearance {
            palette = ResolvedLibraryPalette(
                surface: PadNS.surface.cgColor,
                border: PadNS.border.cgColor,
                borderStrong: PadNS.borderStrong.cgColor,
                slate50: PadNS.slate50.cgColor,
                slate100: PadNS.slate100.cgColor,
                slate500: PadNS.slate500.cgColor,
                text: PadNS.text.cgColor,
                textMuted: PadNS.textMuted.cgColor,
                accent: PadNS.accent.cgColor,
                brand50: PadNS.brand50.cgColor,
                brand500: PadNS.brand500.cgColor,
                brand500Ring: PadNS.brand500.withAlphaComponent(0.4).cgColor,
                brand500Tint: PadNS.brand500.withAlphaComponent(0.1).cgColor,
                shadow: PadNS.shadow.cgColor,
                shadowStrong: PadNS.shadowStrong.cgColor,
                clear: NSColor.clear.cgColor,
                checkmarkImg: renderSymbol("checkmark", size: 10, weight: .bold, color: .white, canvas: 14),
                ellipsisMutedImg: renderSymbol("ellipsis", size: 14, weight: .semibold, color: PadNS.textMuted, canvas: 20),
                ellipsisTextImg: renderSymbol("ellipsis", size: 14, weight: .semibold, color: PadNS.text, canvas: 20),
                bookWhiteImg: renderSymbol("book", size: 11, weight: .regular, color: PadNS.textMuted, canvas: 13)
            )
        }
        return palette
    }

    private static func renderSymbol(_ name: String, size: CGFloat, weight: NSFont.Weight, color: NSColor, canvas: CGFloat) -> CGImage? {
        let cfg = NSImage.SymbolConfiguration(pointSize: size, weight: weight)
        guard let sym = NSImage(systemSymbolName: name, accessibilityDescription: nil)?.withSymbolConfiguration(cfg) else { return nil }
        let px = Int(canvas * 2)
        guard let space = CGColorSpace(name: CGColorSpace.sRGB),
              let ctx = CGContext(
                  data: nil, width: px, height: px, bitsPerComponent: 8, bytesPerRow: 0,
                  space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
              ) else { return nil }
        ctx.scaleBy(x: 2, y: 2)
        let nsCtx = NSGraphicsContext(cgContext: ctx, flipped: false)
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = nsCtx
        let rep = sym.size
        let scale = min(canvas / max(1, rep.width), canvas / max(1, rep.height))
        let dw = rep.width * scale
        let dh = rep.height * scale
        let rect = CGRect(x: (canvas - dw) / 2, y: (canvas - dh) / 2, width: dw, height: dh)
        sym.draw(in: rect)
        ctx.setBlendMode(.sourceIn)
        ctx.setFillColor(color.cgColor)
        ctx.fill(CGRect(x: 0, y: 0, width: canvas, height: canvas))
        NSGraphicsContext.restoreGraphicsState()
        return ctx.makeImage()
    }
}

// MARK: - Snapshot passed from MacLibraryView into the AppKit scroll view

struct LibraryGridSnapshot: Equatable {
    struct NotebookItem: Equatable {
        let id: String
        let title: String
        /// What the card says: its title, or the part its heading leaves to say.
        let name: String
        let meta: String
        let stamp: Int64
        let isBook: Bool
        var cover: Int? = nil
        var onPad = false
    }

    struct FolderItem: Equatable {
        let id: String
        let name: String
        let courseCode: String?
        let meta: String
        let activity: String?
    }

    /// Notebooks under one heading, in the order `notebooks` has them.
    struct Group: Equatable {
        /// "notebooks", or a teaching week's.
        let key: String
        let label: String
        let topic: String
        let count: Int
        var practice: WeeklyPractice?
        var isWeek: Bool { key != "notebooks" }
    }

    let courses: [FolderItem]
    let plainFolders: [FolderItem]
    let notebooks: [NotebookItem]
    let groups: [Group]
    let order: [String]
    let isListView: Bool
    let showEmptyState: Bool
    let showEmptyFolderNote: Bool
    let showShelf: Bool
    let countsText: String
    let selectedCount: Int
    let selected: Set<String>
    let selecting: Bool
    let cut: Set<String>
    let dropTarget: String?
    let bottomPadding: CGFloat
    let folderID: String
    let isPlainFolder: Bool

    var byWeek: Bool { groups.contains(where: \.isWeek) }
    /// A course's Overview starts at the same edge as its tabs and title.
    var isCourse: Bool { !folderID.isEmpty && !isPlainFolder }
}

struct LibraryGridCallbacks {
    let onClick: (String, NSEvent.ModifierFlags) -> Void
    let onDoubleClick: (String) -> Void
    let onToggle: (String, NSEvent.ModifierFlags) -> Void
    let onToggleSelectAll: () -> Void
    let onClearSelection: () -> Void
    let onSetSelection: (Set<String>, String?) -> Void
    let onOpenSources: (String) -> Void
    let onTogglePractice: (Int) -> Void
    let onOpenPractice: (CodePractice) -> Void
    let onMoveItems: ([String], String) -> Void
    let onCanMove: ([String], String) -> Bool
    let onImportFiles: ([URL], String) -> Void
    let onSetDropTarget: (String?) -> Void
    let onFileDropTargeted: (Bool) -> Void
    let onDragIds: (String) -> [String]
    let onBuildItemMenu: (String) -> AnyView
    let onBuildPageMenu: () -> AnyView
    let onCreate: (String) -> Void
}

// MARK: - SwiftUI NSViewRepresentable bridge

struct MacLibraryScrollView<Header: View, Shelf: View, EmptyContent: View>: NSViewRepresentable {
    let snapshot: LibraryGridSnapshot
    let thumbs: MacThumbnails
    let callbacks: LibraryGridCallbacks
    /// An item the keyboard moved to, scrolled into view once per `step`.
    let reveal: (id: String, step: Int)?
    let headerView: Header
    let shelfView: Shelf
    let emptyView: EmptyContent

    func makeCoordinator() -> Coordinator {
        Coordinator()
    }

    func makeNSView(context: Context) -> MacLibraryScrollContainer {
        let container = MacLibraryScrollContainer(thumbs: thumbs)
        context.coordinator.attach(container: container)
        updateNSView(container, context: context)
        return container
    }

    func updateNSView(_ container: MacLibraryScrollContainer, context: Context) {
        container.doc.callbacks = callbacks
        container.updateHostedViews(
            header: AnyView(headerView),
            shelf: AnyView(shelfView),
            empty: AnyView(emptyView),
            showShelf: snapshot.showShelf,
            showEmpty: snapshot.showEmptyState
        )
        let reset = context.coordinator.folderKey != snapshot.folderID
        context.coordinator.folderKey = snapshot.folderID
        container.doc.apply(snapshot: snapshot, visibleRect: container.scrollView.contentView.bounds)
        if reset { container.doc.scroll(.zero) }
        if let reveal, reveal.step != context.coordinator.revealed {
            context.coordinator.revealed = reveal.step
            container.doc.reveal(reveal.id)
        }
        container.syncHostedViews(scrollY: container.scrollView.contentView.bounds.minY)
    }

    @MainActor
    final class Coordinator: NSObject {
        var folderKey: String?
        var revealed = 0
        private weak var container: MacLibraryScrollContainer?
        nonisolated(unsafe) private var observers: [NSObjectProtocol] = []

        func attach(container: MacLibraryScrollContainer) {
            self.container = container
            let scrollView = container.scrollView
            let nc = NotificationCenter.default
            observers.append(nc.addObserver(
                forName: NSView.boundsDidChangeNotification,
                object: scrollView.contentView,
                queue: nil
            ) { [weak self] _ in
                MainActor.assumeIsolated {
                    self?.handleScroll()
                }
            })
            observers.append(nc.addObserver(
                forName: NSView.frameDidChangeNotification,
                object: scrollView.contentView,
                queue: nil
            ) { [weak self] _ in
                MainActor.assumeIsolated {
                    self?.handleResize()
                }
            })
            observers.append(nc.addObserver(
                forName: NSScrollView.willStartLiveScrollNotification,
                object: scrollView,
                queue: nil
            ) { [weak self] _ in
                MainActor.assumeIsolated {
                    self?.container?.doc.setLiveScrolling(true)
                }
            })
            observers.append(nc.addObserver(
                forName: NSScrollView.didEndLiveScrollNotification,
                object: scrollView,
                queue: nil
            ) { [weak self] _ in
                MainActor.assumeIsolated {
                    self?.container?.doc.setLiveScrolling(false)
                }
            })
        }

        deinit {
            for o in observers { NotificationCenter.default.removeObserver(o) }
        }

        private func handleScroll() {
            guard let container else { return }
            let visible = container.scrollView.contentView.bounds
            container.syncHostedViews(scrollY: visible.minY)
            container.doc.syncVisibleViews(visibleRect: visible)
        }

        private func handleResize() {
            guard let container else { return }
            let visible = container.scrollView.contentView.bounds
            container.doc.handleContainerWidth(visible.width, visibleRect: visible)
            container.syncHostedViews(scrollY: visible.minY)
        }
    }
}

/// SwiftUI content beside the grid. A hosting view inside another one refuses a click that also brings the window
/// forward, whatever `allowsWindowActivationEvents` says, so every button in the header and the pinned row was dead then.
@MainActor
private final class LibraryHostView: NSHostingView<AnyView> {
    private var content = AnyView(EmptyView())
    private var width: CGFloat?

    required init(rootView: AnyView) {
        super.init(rootView: rootView)
        sizingOptions = [.intrinsicContentSize]
    }
    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    /// The pinned row's scroll view has views of its own that refuse it too.
    override func hitTest(_ point: NSPoint) -> NSView? {
        let hit = super.hitTest(point)
        guard let hit, hit !== self, let event = NSApp.currentEvent, event.type == .leftMouseDown, !hit.acceptsFirstMouse(for: event) else { return hit }
        return self
    }

    func show(_ view: AnyView) {
        content = AnyView(view.padControls())
        rootView = AnyView(content.frame(width: width))
    }

    func height(width: CGFloat) -> CGFloat {
        if width != self.width {
            self.width = width
            rootView = AnyView(content.frame(width: width))
        }
        return ceil(intrinsicContentSize.height)
    }
}

/// Hosts `NSScrollView`, `headerHost`, `emptyHost`, and `shelfHost` as SIBLINGS so ZERO
/// `NSHostingView`s ever live inside `NSScrollView.documentView` — completely eliminating
/// AppKit/SwiftUI `boundsDidChange` layout invalidations during 120 Hz scrolling!
@MainActor
final class MacLibraryScrollContainer: NSView {
    override var isFlipped: Bool { true }

    let scrollView = NSScrollView()
    let doc: LibraryDocumentView
    private let headerHost = LibraryHostView(rootView: AnyView(EmptyView()))
    private let emptyHost = LibraryHostView(rootView: AnyView(EmptyView()))
    private let shelfHost = LibraryHostView(rootView: AnyView(EmptyView()))
    private var practiceHosts: [Int: (group: WeeklyPractice, compact: Bool, host: LibraryHostView)] = [:]

    private var showShelf = false
    private var showEmpty = false
    private var lastHeaderH: CGFloat = 0
    private var lastHeaderY: CGFloat = -.greatestFiniteMagnitude
    private var lastHeaderW: CGFloat = 0
    private var lastShelfH: CGFloat = 0
    private var lastShelfY: CGFloat = -.greatestFiniteMagnitude
    private var lastShelfW: CGFloat = 0
    private var lastEmptyFrame: CGRect = .zero

    init(thumbs: MacThumbnails) {
        self.doc = LibraryDocumentView(thumbs: thumbs)
        super.init(frame: NSRect(x: 0, y: 0, width: 1100, height: 800))
        wantsLayer = true
        layer?.masksToBounds = true

        scrollView.hasVerticalScroller = true
        scrollView.hasHorizontalScroller = false
        scrollView.autohidesScrollers = true
        scrollView.drawsBackground = false
        scrollView.borderType = .noBorder
        scrollView.contentView.postsBoundsChangedNotifications = true
        scrollView.documentView = doc
        scrollView.autoresizingMask = [.width, .height]
        scrollView.frame = bounds
        addSubview(scrollView)

        headerHost.translatesAutoresizingMaskIntoConstraints = true
        headerHost.wantsLayer = true
        addSubview(headerHost)

        emptyHost.translatesAutoresizingMaskIntoConstraints = true
        emptyHost.wantsLayer = true
        emptyHost.isHidden = true
        addSubview(emptyHost)

        shelfHost.translatesAutoresizingMaskIntoConstraints = true
        shelfHost.wantsLayer = true
        addSubview(shelfHost)

        doc.headerHeightProvider = { [weak self] width in
            guard let self else { return 0 }
            let h = self.headerHost.height(width: width)
            self.lastHeaderH = h
            return h
        }
        doc.shelfHeightProvider = { [weak self] width in
            guard let self, self.showShelf else { return 0 }
            let h = self.shelfHost.height(width: width)
            self.lastShelfH = h
            return h
        }
        doc.emptyHeightProvider = { [weak self] innerWidth in
            guard let self, self.showEmpty else { return 0 }
            return self.emptyHost.height(width: innerWidth)
        }
        doc.practiceHeightProvider = { [weak self] group, width in
            self?.practiceHeight(group, width: width) ?? 0
        }
    }

    /// Keep the hosting view stable across selection changes and scrolls. Its measured height
    /// reserves space in the document without adding a selectable notebook or changing columns.
    private func practiceHeight(_ group: WeeklyPractice, width: CGFloat) -> CGFloat {
        let compact = width < 540
        let week = group.week
        let existing = practiceHosts[week]
        let host = existing?.host ?? LibraryHostView(rootView: AnyView(EmptyView()))
        if existing == nil { addSubview(host) }
        if existing?.group != group || existing?.compact != compact {
            host.show(AnyView(WeeklyPracticeRow(group: group, compact: compact,
                toggle: { [weak doc] in doc?.callbacks?.onTogglePractice(week) },
                open: { [weak doc] item in doc?.callbacks?.onOpenPractice(item) })))
            practiceHosts[week] = (group, compact, host)
        }
        return host.height(width: width)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func scrollWheel(with event: NSEvent) {
        scrollView.scrollWheel(with: event)
    }

    override func layout() {
        super.layout()
        if scrollView.frame != bounds {
            scrollView.frame = bounds
        }
        syncHostedViews(scrollY: scrollView.contentView.bounds.minY)
    }

    func updateHostedViews(header: AnyView, shelf: AnyView, empty: AnyView, showShelf: Bool, showEmpty: Bool) {
        self.showShelf = showShelf
        self.showEmpty = showEmpty
        headerHost.show(header)
        shelfHost.show(shelf)
        shelfHost.isHidden = !showShelf
        emptyHost.show(empty)
        emptyHost.isHidden = !showEmpty
    }

    func syncHostedViews(scrollY: CGFloat) {
        let w = bounds.width > 0 ? bounds.width : scrollView.contentView.bounds.width
        guard w > 0 else { return }

        for (week, row) in practiceHosts {
            guard let rect = doc.practiceFrames[week] else {
                row.host.removeFromSuperview()
                practiceHosts.removeValue(forKey: week)
                continue
            }
            let frame = rect.offsetBy(dx: 0, dy: -scrollY.rounded())
            let hidden = !bounds.intersects(frame)
            if row.host.isHidden != hidden { row.host.isHidden = hidden }
            if !hidden && row.host.frame != frame { row.host.frame = frame }
        }

        // Position header sibling only while onscreen; hide completely once scrolled past!
        let headerOffscreen = lastHeaderH <= 0 || scrollY >= lastHeaderH + 4
        if headerHost.isHidden != headerOffscreen {
            headerHost.isHidden = headerOffscreen
        }
        if !headerOffscreen && lastHeaderH > 0 {
            let hy = (-scrollY).rounded()
            if abs(hy - lastHeaderY) > 0.5 || abs(w - lastHeaderW) > 0.5 || abs(headerHost.frame.height - lastHeaderH) > 0.5 {
                lastHeaderY = hy
                lastHeaderW = w
                headerHost.frame = CGRect(x: 0, y: hy, width: w, height: lastHeaderH)
            }
        }

        // The pinned shelf scrolls in the gap between courses and ordinary folders.
        if showShelf && lastShelfH > 0 {
            let ty = (doc.shelfNaturalY - scrollY).rounded()
            if abs(ty - lastShelfY) > 0.5 || abs(w - lastShelfW) > 0.5 || abs(shelfHost.frame.height - lastShelfH) > 0.5 {
                lastShelfY = ty
                lastShelfW = w
                shelfHost.frame = CGRect(x: 0, y: ty, width: w, height: lastShelfH)
            }
        }

        // Position empty state sibling when visible.
        if showEmpty {
            let ef = doc.emptyRect.offsetBy(dx: 0, dy: -scrollY)
            if ef != lastEmptyFrame {
                lastEmptyFrame = ef
                emptyHost.frame = ef
            }
        }
    }
}

// MARK: - Core Recycled Document View

@MainActor
final class LibraryDocumentView: NSView, NSDraggingSource {
    override var isFlipped: Bool { true }
    /// A click acts even when it also brings the window forward, or while a menu has the keyboard.
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    private let thumbs: MacThumbnails
    var callbacks: LibraryGridCallbacks?
    var headerHeightProvider: ((CGFloat) -> CGFloat)?
    var shelfHeightProvider: ((CGFloat) -> CGFloat)?
    var emptyHeightProvider: ((CGFloat) -> CGFloat)?
    var practiceHeightProvider: ((WeeklyPractice, CGFloat) -> CGFloat)?
    private(set) var practiceFrames: [Int: CGRect] = [:]
    private(set) var shelfNaturalY: CGFloat = 0
    private(set) var emptyRect: CGRect = .zero

    /// Dedicated container for recycled cards/rows so their frame/layer mutations stay isolated.
    private let contentCanvas = FlippedCanvasNSView()
    private let listCardContainer = FlippedCanvasNSView()
    private let countsRowView = CountsRowNSView()
    private let emptyFolderNoteLabel = NSTextField(labelWithString: "No notebooks in this folder yet.")

    // Marquee selection overlay layer
    private let marqueeLayer = CALayer()
    private let addNotebookButton = LibraryActionButton(title: "＋  New notebook", target: nil, action: nil)
    private let addNotebookBorder = CAShapeLayer()
    private var marqueeOrigin: CGPoint?
    private var marqueeBase: Set<String> = []

    // The pointer, for cards and rows alike: no card tracks it or answers a click itself.
    private var hovered: String?
    private var pressed: (id: String, at: CGPoint, flags: NSEvent.ModifierFlags, done: Bool)?
    /// The item whose menu is open. It stays lit until the menu closes.
    private(set) var menuItem: String?
    /// Where the pointer is, in this view. Tests put it somewhere without moving the owner's.
    lazy var pointer: () -> CGPoint? = { [weak self] in
        guard let self, let window, NSApp.isActive else { return nil }
        let at = window.mouseLocationOutsideOfEventStream
        guard window.contentView?.hitTest(at)?.isDescendant(of: self) == true else { return nil }
        return convert(at, from: nil)
    }

    // Mounted views/layers keyed by stable ID
    private var mountedHeadings: [String: GroupHeadingNSView] = [:]
    private var mountedCourses: [String: CourseCardNSView] = [:]
    private var mountedFolders: [String: FolderCardNSView] = [:]
    private var mountedNotebooks: [String: NotebookCardLayer] = [:]
    private var mountedListRows: [String: ListRowNSView] = [:]

    // Reuse pools (zero allocations while scrolling!)
    private var headingPool: [GroupHeadingNSView] = []
    private var coursePool: [CourseCardNSView] = []
    private var folderPool: [FolderCardNSView] = []
    private var notebookPool: [NotebookCardLayer] = []
    private var listRowPool: [ListRowNSView] = []

    private var snapshot: LibraryGridSnapshot?
    private var containerWidth: CGFloat = 1100
    private var isLiveScrolling = false
    private(set) var palette: ResolvedLibraryPalette!

    // Precomputed section geometry for O(1) visible-range math
    private struct GridSectionLayout {
        let key: String
        let label: String
        let count: Int
        let headingY: CGFloat
        let gridOriginY: CGFloat
        let cols: Int
        let itemWidth: CGFloat
        let itemHeight: CGFloat
        let spacing: CGFloat
        let contentX: CGFloat
        /// Notebooks only: what the week is about, and where the group starts among all of them.
        var topic = ""
        var first = 0
        var rowStride: CGFloat { itemHeight + spacing }
        var rowCount: Int { count == 0 ? 0 : (count + cols - 1) / cols }
        var endY: CGFloat {
            guard count > 0 else { return gridOriginY }
            return gridOriginY + CGFloat(rowCount) * itemHeight + CGFloat(max(0, rowCount - 1)) * spacing
        }
        func rect(for index: Int) -> CGRect {
            let row = index / cols
            let col = index % cols
            return CGRect(
                x: contentX + CGFloat(col) * (itemWidth + spacing),
                y: gridOriginY + CGFloat(row) * rowStride,
                width: itemWidth,
                height: itemHeight
            )
        }
        func index(at pt: CGPoint) -> Int? {
            guard pt.x >= contentX, pt.y >= gridOriginY else { return nil }
            let col = Int((pt.x - contentX) / (itemWidth + spacing)), row = Int((pt.y - gridOriginY) / rowStride)
            let index = row * cols + col
            return col < cols && index < count && rect(for: index).contains(pt) ? index : nil
        }
        func visibleIndexRange(minY: CGFloat, maxY: CGFloat) -> Range<Int> {
            guard count > 0, maxY >= gridOriginY, minY <= endY else { return 0..<0 }
            let firstRow = max(0, Int(floor((minY - gridOriginY) / rowStride)))
            let lastRow = min(rowCount - 1, Int(floor((maxY - gridOriginY) / rowStride)))
            guard firstRow <= lastRow else { return 0..<0 }
            let start = firstRow * cols
            let end = min(count, (lastRow + 1) * cols)
            return start..<end
        }
    }

    private var headerHeight: CGFloat = 0
    /// The gallery's previews: where their first row starts, their width, and the height the window left them.
    private var previews: (top: CGFloat, width: CGFloat, height: CGFloat)?
    private var shelfHeight: CGFloat = 0
    private var contentX: CGFloat = 32
    private var contentW: CGFloat = 1088

    private var coursesLayout: GridSectionLayout?
    private var foldersLayout: GridSectionLayout?
    /// The notebooks: one group, or one for each teaching week.
    private var notebookLayouts: [GridSectionLayout] = []

    private var listOriginY: CGFloat = 0
    private var listRowHeight: CGFloat = 48
    private var listTotalRows: Int = 0
    /// Where each row starts, below the list's top. A week's heading takes room above its first.
    private var listRowTops: [CGFloat] = []
    private var listHeadings: [GroupHeadingNSView] = []
    private var countsRowY: CGFloat = 0
    private var showCountsRow = false

    // Buffer above & below viewport (in points) for zero pop-in at 120 Hz.
    private let mountBuffer: CGFloat = 320
    private let prefetchRows: Int = 2

    init(thumbs: MacThumbnails) {
        self.thumbs = thumbs
        super.init(frame: NSRect(x: 0, y: 0, width: 1100, height: 800))
        wantsLayer = true
        layer?.masksToBounds = false
        autoresizesSubviews = false
        palette = ResolvedLibraryPalette.resolve(for: self)

        contentCanvas.wantsLayer = true
        contentCanvas.layer?.masksToBounds = false
        contentCanvas.autoresizesSubviews = false

        listCardContainer.wantsLayer = true
        listCardContainer.layer?.cornerRadius = 0
        listCardContainer.layer?.cornerCurve = .continuous
        listCardContainer.layer?.borderWidth = 0
        listCardContainer.layer?.masksToBounds = true
        listCardContainer.isHidden = true

        emptyFolderNoteLabel.font = .systemFont(ofSize: 14)
        emptyFolderNoteLabel.alignment = .center
        emptyFolderNoteLabel.isHidden = true

        countsRowView.isHidden = true
        countsRowView.onToggleAll = { [weak self] in self?.callbacks?.onToggleSelectAll() }

        addSubview(countsRowView)
        addSubview(listCardContainer)
        addSubview(contentCanvas)
        addSubview(emptyFolderNoteLabel)

        addNotebookButton.isBordered = false
        addNotebookButton.target = self
        addNotebookButton.action = #selector(createNotebook)
        addNotebookButton.wantsLayer = true
        addNotebookButton.font = .systemFont(ofSize: 15, weight: .medium)
        addNotebookButton.isHidden = true
        addNotebookBorder.fillColor = nil
        addNotebookBorder.lineDashPattern = [5, 4]
        addNotebookButton.layer?.addSublayer(addNotebookBorder)
        addSubview(addNotebookButton)

        marqueeLayer.borderWidth = 1
        marqueeLayer.isHidden = true
        marqueeLayer.zPosition = 100
        layer?.addSublayer(marqueeLayer)

        registerForDraggedTypes([.fileURL, .string])
        addTrackingArea(NSTrackingArea(
            rect: .zero,
            // Also while a menu is the key window, so the next card lights up under the pointer.
            options: [.mouseEnteredAndExited, .mouseMoved, .activeInActiveApp, .inVisibleRect],
            owner: self,
            userInfo: nil
        ))
        updateColors()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        // AppKit notifies the document before its descendants have inherited the
        // new appearance. Resolve all layer colours together after propagation.
        DispatchQueue.main.async { [weak self] in self?.refreshPalette() }
    }

    private func refreshPalette() {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        defer { CATransaction.commit() }
        palette = ResolvedLibraryPalette.resolve(for: self)
        updateColors()
        for v in mountedCourses.values { v.refreshAppearance() }
        for v in mountedFolders.values { v.refreshAppearance() }
        for v in mountedNotebooks.values { v.applyPalette(palette) }
        for v in notebookPool { v.applyPalette(palette) }
        for v in mountedListRows.values { v.refreshAppearance() }
        for v in Array(mountedHeadings.values) + listHeadings { v.refreshAppearance() }
        countsRowView.refreshAppearance()
    }

    @objc private func createNotebook() { callbacks?.onCreate("notebooks") }

    private func updateColors() {
        addNotebookBorder.strokeColor = palette.borderStrong
        addNotebookButton.contentTintColor = PadNS.textFaint
        listCardContainer.layer?.backgroundColor = palette.clear
        listCardContainer.layer?.borderColor = palette.border
        emptyFolderNoteLabel.textColor = PadNS.textFaint
        marqueeLayer.backgroundColor = palette.brand500Tint
        marqueeLayer.borderColor = palette.brand500
    }

    func setLiveScrolling(_ active: Bool) {
        isLiveScrolling = active
        // The pointer rests on another card afterwards, without having moved.
        hover(at: active ? nil : pointer(), animated: !active)
    }

    /// The height from the gallery's top to the foot of the window. The selection bar covers some of it, and the cards
    /// keep their size while that comes and goes.
    private var windowRoom: CGFloat {
        guard let scroll = enclosingScrollView else { return .infinity }
        return scroll.window == nil ? scroll.bounds.height : scroll.convert(scroll.bounds, to: nil).maxY
    }

    func handleContainerWidth(_ width: CGFloat, visibleRect: CGRect) {
        guard width > 0 else { return }
        // Taller at the same width: the layout holds, but more rows show. In a short window the previews change too.
        let trimmed = previews.map { LibraryGridMetrics.thumbnail($0.width, top: $0.top, window: windowRoom) != $0.height } ?? false
        guard abs(width - containerWidth) > 0.5 || trimmed else { syncVisibleViews(visibleRect: visibleRect); return }
        containerWidth = width
        recomputeLayout(visibleRect: visibleRect)
    }

    func apply(snapshot: LibraryGridSnapshot, visibleRect: CGRect) {
        let width = visibleRect.width > 0 ? visibleRect.width : containerWidth
        let widthChanged = width > 0 && abs(width - containerWidth) > 0.5
        if width > 0 { containerWidth = width }
        let newHeaderH = headerHeightProvider?(max(320, containerWidth)) ?? 0
        let nextShelfH = snapshot.showShelf ? (shelfHeightProvider?(max(320, containerWidth)) ?? 0) : 0
        let headerChanged = abs(newHeaderH - headerHeight) > 0.5 || abs(nextShelfH - shelfHeight) > 0.5
        if !widthChanged, !headerChanged, self.snapshot == snapshot {
            syncVisibleViews(visibleRect: visibleRect, forceReconfigure: false)
            return
        }
        self.snapshot = snapshot
        recomputeLayout(visibleRect: visibleRect)
    }

    // MARK: - Layout Calculation (O(1) arithmetic for all grids & lists)

    private func recomputeLayout(visibleRect: CGRect) {
        guard let snap = snapshot else { return }
        let w = max(320, containerWidth)
        let sidePad = snap.isCourse ? LibraryGridMetrics.courseInset(w) : 32
        let innerW = min(LibraryGridMetrics.maxWidth, max(200, w - sidePad * 2))
        contentW = innerW
        contentX = snap.isCourse ? sidePad : ((w - innerW) / 2).rounded()

        // Reserve exact vertical space for the sibling SwiftUI header & pinned shelf.
        headerHeight = headerHeightProvider?(w) ?? 0
        shelfNaturalY = headerHeight
        shelfHeight = snap.showShelf ? (shelfHeightProvider?(w) ?? 0) : 0

        var cursorY = headerHeight

        coursesLayout = nil
        foldersLayout = nil
        notebookLayouts = []
        practiceFrames.removeAll(keepingCapacity: true)
        previews = nil
        showCountsRow = false
        listTotalRows = 0
        listRowTops = []

        addNotebookButton.isHidden = true
        if snap.showEmptyState {
            unmountAllRecycled()
            listCardContainer.isHidden = true
            countsRowView.isHidden = true
            emptyFolderNoteLabel.isHidden = true
            let eh = emptyHeightProvider?(innerW) ?? 0
            emptyRect = CGRect(x: contentX, y: cursorY, width: innerW, height: eh)
            cursorY += eh + snap.bottomPadding
        } else {
            emptyRect = .zero
            if snap.isListView {
                showCountsRow = true
                countsRowY = cursorY + 16
                countsRowView.isHidden = false
                countsRowView.configure(
                    text: snap.countsText,
                    showCheckbox: true,
                    selected: snap.selectedCount, of: snap.order.count
                )
                countsRowView.frame = CGRect(x: contentX, y: countsRowY, width: innerW, height: 24)
                cursorY = countsRowY + 24 + 12
            } else {
                countsRowView.isHidden = true
            }

            if snap.isListView {
                unmountGridViews()
                listOriginY = cursorY
                listRowHeight = 68
                let total = snap.courses.count + snap.plainFolders.count + snap.notebooks.count
                listTotalRows = total
                let totalH = layoutListRows(snap, width: innerW)
                listCardContainer.isHidden = total == 0
                listCardContainer.frame = CGRect(x: contentX, y: listOriginY, width: innerW, height: totalH)
                cursorY = listOriginY + totalH
            } else {
                unmountListViews()
                listCardContainer.isHidden = true

                // Use the available content width, including when the sidebar is hidden.
                let spacing: CGFloat = 23
                // Courses, folders and notebooks share one set of columns, so their edges line up.
                let cols = LibraryGridMetrics.columns(innerW, weeks: snap.byWeek ? snap.groups.map(\.count) : [])
                let itemW = ((innerW - CGFloat(cols - 1) * spacing) / CGFloat(cols)).rounded(.down)
                let headingH: CGFloat = 32

                if !snap.courses.isEmpty {
                    let hY = cursorY + 20
                    let gY = hY + headingH + 12
                    let layout = GridSectionLayout(
                        key: "courses", label: "Courses", count: snap.courses.count,
                        headingY: hY, gridOriginY: gY, cols: cols,
                        itemWidth: itemW, itemHeight: 111, spacing: spacing, contentX: contentX
                    )
                    coursesLayout = layout
                    cursorY = layout.endY
                }

                shelfNaturalY = cursorY
                cursorY += shelfHeight
                if !snap.plainFolders.isEmpty {
                    let topPad: CGFloat = snap.courses.isEmpty ? 20 : 32
                    let hY = cursorY + topPad
                    let gY = hY + headingH + 12
                    let layout = GridSectionLayout(
                        key: "folders", label: "Folders", count: snap.plainFolders.count,
                        headingY: hY, gridOriginY: gY, cols: cols,
                        itemWidth: itemW, itemHeight: 68, spacing: spacing, contentX: contentX
                    )
                    foldersLayout = layout
                    cursorY = layout.endY
                }

                var first = 0
                for group in snap.groups where group.count > 0 {
                    let topPad: CGFloat = first == 0 && snap.courses.isEmpty && snap.plainFolders.isEmpty ? 20 : 32
                    let hY = cursorY + topPad
                    let gY = hY + headingH + 12
                    let thumbH = previews?.height ?? LibraryGridMetrics.thumbnail(itemW, top: gY, window: windowRoom)
                    if previews == nil { previews = (gY, itemW, thumbH) }
                    let itemH = thumbH + LibraryGridMetrics.caption
                    let layout = GridSectionLayout(
                        key: group.key, label: group.label, count: group.count,
                        headingY: hY, gridOriginY: gY, cols: cols,
                        itemWidth: itemW, itemHeight: itemH, spacing: spacing, contentX: contentX,
                        topic: group.topic, first: first
                    )
                    notebookLayouts.append(layout)
                    first += group.count
                    cursorY = afterPractice(group, below: layout.endY)
                    // Not after a week: a new notebook has none yet.
                    if !group.isWeek && !snap.folderID.isEmpty && layout.count % cols != 0 {
                        var frame = layout.rect(for: layout.count)
                        frame.size.height = thumbH
                        addNotebookButton.frame = frame
                        addNotebookBorder.frame = addNotebookButton.bounds
                        addNotebookBorder.path = CGPath(roundedRect: addNotebookButton.bounds.insetBy(dx: 1, dy: 1),
                                                       cornerWidth: 13, cornerHeight: 13, transform: nil)
                        addNotebookButton.isHidden = false
                    }
                }
            }

            if snap.showEmptyFolderNote {
                emptyFolderNoteLabel.isHidden = false
                emptyFolderNoteLabel.frame = CGRect(x: contentX, y: cursorY + 24, width: innerW, height: 20)
                cursorY += 44
            } else {
                emptyFolderNoteLabel.isHidden = true
            }

            cursorY += snap.bottomPadding
        }

        let minDocH = max(visibleRect.height, cursorY)
        if abs(frame.width - w) > 0.5 || abs(frame.height - minDocH) > 0.5 {
            frame = CGRect(x: 0, y: 0, width: w, height: minDocH)
        }
        // The gallery canvas must not intercept AppKit events destined for list rows.
        contentCanvas.isHidden = snap.isListView
        contentCanvas.frame = bounds

        // A shorter page has already scrolled back into range: what shows is no longer what was asked for.
        syncVisibleViews(visibleRect: enclosingScrollView?.contentView.bounds ?? visibleRect, forceReconfigure: true)
    }

    /// Document coordinates in both layouts, including the list's heading and counts row.
    private func afterPractice(_ group: LibraryGridSnapshot.Group, below y: CGFloat) -> CGFloat {
        guard let row = group.practice, let height = practiceHeightProvider?(row, contentW) else { return y }
        let frame = CGRect(x: contentX, y: y + 14, width: contentW, height: height)
        practiceFrames[row.week] = frame
        return frame.maxY
    }

    /// Places the List's rows and its week headings. Returns the height of them all.
    private func layoutListRows(_ snap: LibraryGridSnapshot, width: CGFloat) -> CGFloat {
        var y: CGFloat = 0
        for _ in 0..<(snap.courses.count + snap.plainFolders.count) { listRowTops.append(y); y += listRowHeight }
        for v in listHeadings { v.isHidden = true }
        for (i, group) in snap.groups.enumerated() {
            if snap.byWeek {
                if i == listHeadings.count { listHeadings.append(GroupHeadingNSView()); listCardContainer.addSubview(listHeadings[i]) }
                let heading = listHeadings[i]
                y += listRowTops.isEmpty ? 4 : 24
                heading.configure(label: group.label, topic: group.topic, create: nil)
                heading.frame = CGRect(x: 12, y: y, width: width - 24, height: 32)
                heading.isHidden = false
                y += 36
            }
            for _ in 0..<group.count { listRowTops.append(y); y += listRowHeight }
            y = afterPractice(group, below: listOriginY + y) - listOriginY
        }
        return y
    }

    /// The first row that ends below `y`, in the list's own coordinates.
    private func listRow(below y: CGFloat) -> Int {
        var low = 0, high = listRowTops.count
        while low < high {
            let mid = (low + high) / 2
            if listRowTops[mid] + listRowHeight > y { high = mid } else { low = mid + 1 }
        }
        return low
    }

    // MARK: - Viewport-Windowed Recycling (Runs on Every Scroll Tick — <0.2ms!)

    func syncVisibleViews(visibleRect: CGRect, forceReconfigure: Bool = false) {
        guard let snap = snapshot, !snap.showEmptyState else { return }

        let minY = visibleRect.minY - mountBuffer
        let maxY = visibleRect.maxY + mountBuffer

        CATransaction.begin()
        CATransaction.setDisableActions(true)
        if snap.isListView {
            syncListRows(snap: snap, minY: minY, maxY: maxY, forceReconfigure: forceReconfigure)
        } else {
            syncGridViews(snap: snap, minY: minY, maxY: maxY, forceReconfigure: forceReconfigure)
        }
        CATransaction.commit()
        // Cards moved, came or went under a resting pointer.
        if forceReconfigure && !isLiveScrolling { hover(at: pointer(), animated: false) }
    }

    private func syncGridViews(snap: LibraryGridSnapshot, minY: CGFloat, maxY: CGFloat, forceReconfigure: Bool) {
        // Headings
        var neededHeadings = Set<String>()
        let headingLayouts = [coursesLayout, foldersLayout].compactMap { $0 } + notebookLayouts
        for l in headingLayouts {
            if l.headingY + 32 >= minY && l.headingY <= maxY {
                neededHeadings.insert(l.key)
                let rect = CGRect(x: l.contentX, y: l.headingY, width: contentW, height: 32)
                let create: String? = switch l.key {
                case "courses": "+  New course"
                case "folders": "+  New folder"
                case "notebooks": "+  New notebook"
                default: nil
                }
                if let existing = mountedHeadings[l.key] {
                    if existing.frame != rect { existing.frame = rect }
                    if forceReconfigure { existing.configure(label: l.label, topic: l.topic, create: create) }
                } else {
                    let v = headingPool.popLast() ?? GroupHeadingNSView()
                    v.onCreate = { [weak self] in self?.callbacks?.onCreate(l.key) }
                    v.configure(label: l.label, topic: l.topic, create: create)
                    v.frame = rect
                    v.isHidden = false
                    if v.superview == nil { contentCanvas.addSubview(v) }
                    mountedHeadings[l.key] = v
                }
            }
        }
        for (key, v) in mountedHeadings where !neededHeadings.contains(key) {
            v.isHidden = true
            headingPool.append(v)
            mountedHeadings.removeValue(forKey: key)
        }

        // Courses
        var neededCourses = Set<String>()
        if let l = coursesLayout {
            let range = l.visibleIndexRange(minY: minY, maxY: maxY)
            for idx in range {
                let item = snap.courses[idx]
                neededCourses.insert(item.id)
                let rect = l.rect(for: idx)
                let isSel = snap.selected.contains(item.id)
                let isCut = snap.cut.contains(item.id)
                let isDrop = snap.dropTarget == item.id
                if let existing = mountedCourses[item.id] {
                    if existing.frame != rect { existing.frame = rect }
                    if forceReconfigure {
                        existing.configure(item: item, selected: isSel, selecting: snap.selecting, cut: isCut, dropTarget: isDrop)
                    }
                } else {
                    let v = coursePool.popLast() ?? CourseCardNSView()
                    v.docView = self
                    v.frame = rect
                    v.configure(item: item, selected: isSel, selecting: snap.selecting, cut: isCut, dropTarget: isDrop)
                    v.isHidden = false
                    if v.superview == nil { contentCanvas.addSubview(v) }
                    mountedCourses[item.id] = v
                }
            }
        }
        for (id, v) in mountedCourses where !neededCourses.contains(id) {
            v.isHidden = true
            v.resetForReuse()
            coursePool.append(v)
            mountedCourses.removeValue(forKey: id)
        }

        // Plain Folders
        var neededFolders = Set<String>()
        if let l = foldersLayout {
            let range = l.visibleIndexRange(minY: minY, maxY: maxY)
            for idx in range {
                let item = snap.plainFolders[idx]
                neededFolders.insert(item.id)
                let rect = l.rect(for: idx)
                let isSel = snap.selected.contains(item.id)
                let isCut = snap.cut.contains(item.id)
                let isDrop = snap.dropTarget == item.id
                if let existing = mountedFolders[item.id] {
                    if existing.frame != rect { existing.frame = rect }
                    if forceReconfigure {
                        existing.configure(item: item, selected: isSel, selecting: snap.selecting, cut: isCut, dropTarget: isDrop)
                    }
                } else {
                    let v = folderPool.popLast() ?? FolderCardNSView()
                    v.docView = self
                    v.frame = rect
                    v.configure(item: item, selected: isSel, selecting: snap.selecting, cut: isCut, dropTarget: isDrop)
                    v.isHidden = false
                    if v.superview == nil { contentCanvas.addSubview(v) }
                    mountedFolders[item.id] = v
                }
            }
        }
        for (id, v) in mountedFolders where !neededFolders.contains(id) {
            v.isHidden = true
            v.resetForReuse()
            folderPool.append(v)
            mountedFolders.removeValue(forKey: id)
        }

        // Notebooks (the hot path — 100% pure CALayer cards directly in contentCanvas.layer, ZERO NSViews!)
        let visible = notebookLayouts.flatMap { l in l.visibleIndexRange(minY: minY, maxY: maxY).map { (index: l.first + $0, rect: l.rect(for: $0)) } }
        // First recycle out-of-range layers into the pool so newly visible cards reuse them immediately!
        if !mountedNotebooks.isEmpty {
            let visibleIds = Set(visible.map { snap.notebooks[$0.index].id })
            for (id, card) in mountedNotebooks where !visibleIds.contains(id) {
                card.isHidden = true
                card.resetForReuse()
                notebookPool.append(card)
                mountedNotebooks.removeValue(forKey: id)
            }
        }

        let canvasLayer = contentCanvas.layer
        for (idx, rect) in visible {
            let item = snap.notebooks[idx]
            let isSel = snap.selected.contains(item.id)
            let isCut = snap.cut.contains(item.id)
            if let existing = mountedNotebooks[item.id] {
                if existing.frame != rect { existing.setCardFrame(rect) }
                if forceReconfigure {
                    existing.configure(item: item, thumbs: thumbs, selected: isSel, selecting: snap.selecting, cut: isCut)
                }
            } else {
                let card = notebookPool.popLast() ?? NotebookCardLayer(palette: palette)
                if card.frame != rect { card.setCardFrame(rect) }
                card.configure(item: item, thumbs: thumbs, selected: isSel, selecting: snap.selecting, cut: isCut)
                card.isHidden = false
                if card.superlayer == nil { canvasLayer?.addSublayer(card) }
                mountedNotebooks[item.id] = card
            }
        }

        // Prefetch 2 rows ahead & behind into RAM cache on background thread (ZERO main-thread hops).
        if let first = visible.first?.index, let last = visible.last?.index, let cols = notebookLayouts.first?.cols {
            let preCount = cols * prefetchRows
            let ahead = (last + 1)..<max(last + 1, min(snap.notebooks.count, last + 1 + preCount))
            for idx in [ahead, max(0, first - preCount)..<first].joined() {
                let nb = snap.notebooks[idx]
                if nb.cover == nil { thumbs.prefetch(nb.id, stamp: nb.stamp, kind: .card) }
            }
        }
    }

    private func syncListRows(snap: LibraryGridSnapshot, minY: CGFloat, maxY: CGFloat, forceReconfigure: Bool) {
        guard listTotalRows > 0 else { unmountListViews(); return }
        let firstIdx = listRow(below: minY - listOriginY)
        let lastIdx = min(listTotalRows - 1, listRow(below: maxY - listOriginY))
        guard firstIdx <= lastIdx else { unmountListViews(); return }

        let courseCount = snap.courses.count
        let folderCount = snap.plainFolders.count
        let foldersTotal = courseCount + folderCount

        var needed = Set<String>()
        for idx in firstIdx...lastIdx {
            let rect = CGRect(x: 0, y: listRowTops[idx], width: contentW, height: listRowHeight)
            let isLast = idx == listTotalRows - 1

            let rowData: ListRowNSView.RowData
            if idx < courseCount {
                let c = snap.courses[idx]
                rowData = .init(id: c.id, name: c.name, meta: c.meta, activity: c.activity, kind: .course, isFolder: true, courseCode: c.courseCode)
            } else if idx < foldersTotal {
                let f = snap.plainFolders[idx - courseCount]
                rowData = .init(id: f.id, name: f.name, meta: f.meta, activity: f.activity, kind: .folder, isFolder: true)
            } else {
                let nb = snap.notebooks[idx - foldersTotal]
                rowData = .init(id: nb.id, name: nb.name, title: nb.title, meta: nb.meta, activity: nil, kind: nb.isBook ? .book : .notebook, isFolder: false, stamp: nb.stamp, cover: nb.cover, onPad: nb.onPad)
            }

            needed.insert(rowData.id)
            let isSel = snap.selected.contains(rowData.id)
            let isCut = snap.cut.contains(rowData.id)
            let isDrop = snap.dropTarget == rowData.id
            if let existing = mountedListRows[rowData.id] {
                if existing.frame != rect { existing.frame = rect }
                if forceReconfigure {
                    existing.configure(data: rowData, selected: isSel, selecting: snap.selecting, cut: isCut, dropTarget: isDrop, last: isLast)
                }
            } else {
                let v = listRowPool.popLast() ?? ListRowNSView()
                v.thumbs = thumbs
                v.docView = self
                v.frame = rect
                v.configure(data: rowData, selected: isSel, selecting: snap.selecting, cut: isCut, dropTarget: isDrop, last: isLast)
                v.isHidden = false
                if v.superview == nil { listCardContainer.addSubview(v) }
                mountedListRows[rowData.id] = v
            }
        }
        for (id, v) in mountedListRows where !needed.contains(id) {
            v.isHidden = true
            v.resetForReuse()
            listRowPool.append(v)
            mountedListRows.removeValue(forKey: id)
        }

        // Prefetch 12 rows ahead & behind into RAM cache on background thread in List mode too.
        let aheadStart = max(foldersTotal, lastIdx + 1)
        let aheadEnd = min(listTotalRows, aheadStart + 12)
        if aheadStart < aheadEnd {
            for idx in aheadStart..<aheadEnd {
                let nb = snap.notebooks[idx - foldersTotal]
                if nb.cover == nil { thumbs.prefetch(nb.id, stamp: nb.stamp, kind: .card) }
            }
        }
        let behindEnd = min(listTotalRows, firstIdx)
        let behindStart = max(foldersTotal, behindEnd - 12)
        if behindStart < behindEnd {
            for idx in behindStart..<behindEnd {
                let nb = snap.notebooks[idx - foldersTotal]
                if nb.cover == nil { thumbs.prefetch(nb.id, stamp: nb.stamp, kind: .card) }
            }
        }
    }

    private func unmountGridViews() {
        for v in mountedHeadings.values { v.isHidden = true; headingPool.append(v) }
        mountedHeadings.removeAll()
        for v in mountedCourses.values { v.isHidden = true; v.resetForReuse(); coursePool.append(v) }
        mountedCourses.removeAll()
        for v in mountedFolders.values { v.isHidden = true; v.resetForReuse(); folderPool.append(v) }
        mountedFolders.removeAll()
        for v in mountedNotebooks.values { v.isHidden = true; v.resetForReuse(); notebookPool.append(v) }
        mountedNotebooks.removeAll()
    }

    private func unmountListViews() {
        for v in mountedListRows.values { v.isHidden = true; v.resetForReuse(); listRowPool.append(v) }
        mountedListRows.removeAll()
    }

    private func unmountAllRecycled() {
        unmountGridViews()
        unmountListViews()
    }

    // MARK: - Pointer, menus and drags: one path for every card and row

    enum Part { case card, check, more }

    private func itemView(_ id: String) -> (any LibraryItemView)? {
        if let v = mountedNotebooks[id] { return v }
        if let v = mountedCourses[id] { return v }
        if let v = mountedFolders[id] { return v }
        return mountedListRows[id]
    }

    /// The item under a point, by the layout's arithmetic.
    private func item(at pt: CGPoint) -> String? {
        guard let snap = snapshot, !snap.showEmptyState else { return nil }
        if snap.isListView {
            guard pt.x >= contentX, pt.x <= contentX + contentW, pt.y >= listOriginY else { return nil }
            let row = listRow(below: pt.y - listOriginY)
            return row < min(listTotalRows, snap.order.count) && pt.y - listOriginY >= listRowTops[row] ? snap.order[row] : nil
        }
        if let i = coursesLayout?.index(at: pt) { return snap.courses[i].id }
        if let i = foldersLayout?.index(at: pt) { return snap.plainFolders[i].id }
        for l in notebookLayouts { if let i = l.index(at: pt) { return snap.notebooks[l.first + i].id } }
        return nil
    }

    /// Where an item is laid out, on screen or not.
    private func frame(of id: String) -> CGRect? {
        guard let snap = snapshot, !snap.showEmptyState else { return nil }
        if snap.isListView {
            return snap.order.firstIndex(of: id).map { CGRect(x: contentX, y: listOriginY + listRowTops[$0], width: contentW, height: listRowHeight) }
        }
        if let i = snap.courses.firstIndex(where: { $0.id == id }) { return coursesLayout?.rect(for: i) }
        if let i = snap.plainFolders.firstIndex(where: { $0.id == id }) { return foldersLayout?.rect(for: i) }
        if let i = snap.notebooks.firstIndex(where: { $0.id == id }), let l = notebookLayouts.last(where: { $0.first <= i }) { return l.rect(for: i - l.first) }
        return nil
    }

    /// Where an item, its checkbox or its ⋯ is, in this view.
    func rect(of id: String, _ part: Part) -> CGRect? {
        guard let card = frame(of: id), let view = itemView(id) else { return nil }
        switch part {
        case .card: return card
        case .check: return view.checkRect.offsetBy(dx: card.minX, dy: card.minY)
        case .more: return view.moreRect.offsetBy(dx: card.minX, dy: card.minY)
        }
    }

    private func hover(at pt: CGPoint?, animated: Bool) {
        let id = pt.flatMap(item)
        if let old = hovered, old != id { itemView(old)?.setPointer(over: nil, animated: animated) }
        hovered = id
        guard let id, let pt, let view = itemView(id) else { toolTip = nil; return }
        let part: Part = rect(of: id, .more)?.contains(pt) == true ? .more : rect(of: id, .check)?.contains(pt) == true ? .check : .card
        view.setPointer(over: part, animated: animated)
        let tip = part == .more ? "More actions" : part == .check ? (snapshot?.selected.contains(id) == true ? "Deselect" : "Select") : view.label
        if toolTip != tip { toolTip = tip }
    }

    override func mouseMoved(with event: NSEvent) {
        guard !isLiveScrolling else { return }
        hover(at: convert(event.locationInWindow, from: nil), animated: true)
    }

    override func mouseExited(with event: NSEvent) { hover(at: nil, animated: true) }

    override func mouseDown(with event: NSEvent) {
        if event.modifierFlags.contains(.control) { rightMouseDown(with: event); return }
        let pt = convert(event.locationInWindow, from: nil)
        pressed = nil
        marqueeOrigin = nil
        if let id = item(at: pt) {
            let flags = event.modifierFlags.intersection([.command, .shift])
            if rect(of: id, .more)?.contains(pt) == true { return showItemMenu(for: id) }
            if rect(of: id, .check)?.contains(pt) == true { callbacks?.onToggle(id, flags); return }
            // Even counts: two quick double-clicks go down two folders, and arrive as clicks 1 to 4.
            if event.clickCount > 1, event.clickCount.isMultiple(of: 2), flags.isEmpty { callbacks?.onDoubleClick(id); return }
            // An unselected item answers the press, so it can be dragged at once. A selected one waits for the
            // release: the press may start dragging the whole selection.
            let now = snapshot?.selected.contains(id) != true
            pressed = (id, pt, flags, now)
            if now { callbacks?.onClick(id, flags) }
            return
        }
        if pt.y < headerHeight || (pt.y >= shelfNaturalY && pt.y < shelfNaturalY + shelfHeight) {
            super.mouseDown(with: event)
            return
        }
        marqueeOrigin = pt
        let additive = event.modifierFlags.contains(.command) || event.modifierFlags.contains(.shift)
        marqueeBase = additive ? (snapshot?.selected ?? []) : []
    }

    override func mouseDragged(with event: NSEvent) {
        let pt = convert(event.locationInWindow, from: nil)
        if let press = pressed {
            guard hypot(pt.x - press.at.x, pt.y - press.at.y) >= 6 else { return }
            pressed = nil
            let ids = callbacks?.onDragIds(press.id) ?? [press.id]
            let pbItem = NSPasteboardItem()
            pbItem.setString(LibraryDrag.prefix + ids.joined(separator: ","), forType: .string)
            let dragItem = NSDraggingItem(pasteboardWriter: pbItem)
            let picture = dragPicture(ids.count == 1 ? itemView(press.id)?.label ?? "1 item" : plural(ids.count, "item"))
            dragItem.setDraggingFrame(CGRect(origin: CGPoint(x: pt.x + 10, y: pt.y + 6), size: picture.size), contents: picture)
            beginDraggingSession(with: [dragItem], event: event, source: self)
            return
        }
        guard let start = marqueeOrigin, let snap = snapshot else {
            super.mouseDragged(with: event)
            return
        }
        let dx = abs(pt.x - start.x), dy = abs(pt.y - start.y)
        guard dx >= 4 || dy >= 4 || !marqueeLayer.isHidden else { return }
        autoscroll(with: event)

        let r = CGRect(x: min(start.x, pt.x), y: min(start.y, pt.y), width: dx, height: dy)
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        marqueeLayer.isHidden = false
        marqueeLayer.frame = r
        CATransaction.commit()

        callbacks?.onSetSelection(marqueeBase.union(hitItemIds(in: r, snap: snap)), nil)
    }

    /// What follows the pointer in a drag: a label, small enough to see the folder under it.
    private func dragPicture(_ text: String) -> NSImage {
        let style = NSMutableParagraphStyle()
        style.lineBreakMode = .byTruncatingTail
        let label = NSAttributedString(string: text, attributes: [.font: NSFont.systemFont(ofSize: 13, weight: .medium), .foregroundColor: PadNS.text, .paragraphStyle: style])
        let size = CGSize(width: min(240, ceil(label.size().width) + 24), height: 30)
        let look = effectiveAppearance
        return NSImage(size: size, flipped: false) { r in
            look.performAsCurrentDrawingAppearance {
                let pill = NSBezierPath(roundedRect: r.insetBy(dx: 0.5, dy: 0.5), xRadius: 9, yRadius: 9)
                PadNS.surface.setFill(); pill.fill()
                PadNS.borderStrong.setStroke(); pill.stroke()
                label.draw(in: CGRect(x: 12, y: (r.height - label.size().height) / 2, width: r.width - 24, height: label.size().height))
            }
            return true
        }
    }

    override func mouseUp(with event: NSEvent) {
        if let press = pressed {
            pressed = nil
            if !press.done { callbacks?.onClick(press.id, press.flags) }
            return
        }
        if marqueeOrigin != nil {
            marqueeOrigin = nil
            if marqueeLayer.isHidden {
                if marqueeBase.isEmpty { callbacks?.onClearSelection() }
            } else {
                CATransaction.begin()
                CATransaction.setDisableActions(true)
                marqueeLayer.isHidden = true
                CATransaction.commit()
                if let snap = snapshot, let first = snap.order.first(where: snap.selected.contains) {
                    callbacks?.onSetSelection(snap.selected, first)
                }
            }
            return
        }
        super.mouseUp(with: event)
    }

    override func rightMouseDown(with event: NSEvent) {
        let pt = convert(event.locationInWindow, from: nil)
        if let id = item(at: pt) {
            showItemMenu(for: id, at: pt)
        } else if let callbacks {
            PadContext.show(in: self, from: CGRect(origin: pt, size: .zero)) { callbacks.onBuildPageMenu() }
        }
    }

    /// An item's actions: from its ⋯, which a second press closes, or at the pointer.
    private func showItemMenu(for id: String, at point: CGPoint? = nil) {
        guard let callbacks, let from = point.map({ CGRect(origin: $0, size: .zero) }) ?? rect(of: id, .more) else { return }
        let opened = PadContext.show(in: self, from: from, source: point == nil ? id : nil, onClose: { [weak self] in
            guard let self, menuItem == id else { return }
            menuItem = nil
            itemView(id)?.menuOpen = false
        }) { callbacks.onBuildItemMenu(id) }
        guard opened else { return }
        menuItem = id
        itemView(id)?.menuOpen = true
    }

    /// Scrolls an item the keyboard reached into view, clear of the edges.
    func reveal(_ id: String) {
        if let frame = frame(of: id) { scrollToVisible(frame.insetBy(dx: 0, dy: -16)) }
    }

    func draggingSession(_ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext) -> NSDragOperation {
        context == .withinApplication ? .move : []
    }

    /// O(intersected) hit test using exact layout arithmetic — no GeometryReaders!
    private func hitItemIds(in rect: CGRect, snap: LibraryGridSnapshot) -> [String] {
        var hits: [String] = []
        if snap.isListView {
            let localMinY = rect.minY - listOriginY
            let localMaxY = rect.maxY - listOriginY
            guard rect.maxX >= contentX, rect.minX <= contentX + contentW, listTotalRows > 0 else { return [] }
            for (id, top) in zip(snap.order, listRowTops).dropFirst(listRow(below: localMinY)) {
                guard top <= localMaxY else { break }
                hits.append(id)
            }
            return hits
        }
        if let l = coursesLayout {
            for i in l.visibleIndexRange(minY: rect.minY, maxY: rect.maxY) where l.rect(for: i).intersects(rect) {
                hits.append(snap.courses[i].id)
            }
        }
        if let l = foldersLayout {
            for i in l.visibleIndexRange(minY: rect.minY, maxY: rect.maxY) where l.rect(for: i).intersects(rect) {
                hits.append(snap.plainFolders[i].id)
            }
        }
        for l in notebookLayouts {
            for i in l.visibleIndexRange(minY: rect.minY, maxY: rect.maxY) where l.rect(for: i).intersects(rect) {
                hits.append(snap.notebooks[l.first + i].id)
            }
        }
        return hits
    }

    // MARK: - Drops: items and files onto a folder, files onto the page

    private var dropFolder: String?

    private func drop(_ folder: String?, files: Bool) {
        if folder != dropFolder { callbacks?.onSetDropTarget(folder); dropFolder = folder }
        callbacks?.onFileDropTargeted(files && folder == nil)
    }

    private func folder(under sender: any NSDraggingInfo) -> String? {
        guard let id = item(at: convert(sender.draggingLocation, from: nil)) else { return nil }
        return itemView(id)?.isFolder == true ? id : nil
    }

    override func draggingEntered(_ sender: any NSDraggingInfo) -> NSDragOperation { draggingUpdated(sender) }

    override func draggingUpdated(_ sender: any NSDraggingInfo) -> NSDragOperation {
        let pb = sender.draggingPasteboard
        let to = folder(under: sender)
        if let ids = extractLibraryDragIds(pb) {
            // Only a folder that can take them lights up: not itself, and not the one they are in.
            let ok = to.map { $0 == dropFolder || callbacks?.onCanMove(ids, $0) == true } ?? false
            drop(ok ? to : nil, files: false)
            return ok ? .move : []
        }
        guard hasFileURLs(pb) else { return [] }
        drop(to, files: true)
        return .copy
    }

    override func draggingExited(_ sender: (any NSDraggingInfo)?) { drop(nil, files: false) }

    override func performDragOperation(_ sender: any NSDraggingInfo) -> Bool {
        let to = folder(under: sender)
        drop(nil, files: false)
        if let ids = extractLibraryDragIds(sender.draggingPasteboard) {
            guard let to, !ids.isEmpty else { return false }
            callbacks?.onMoveItems(ids, to)
            return true
        }
        let urls = extractFileURLs(sender.draggingPasteboard)
        guard !urls.isEmpty else { return false }
        callbacks?.onImportFiles(urls, to ?? "")
        return true
    }
}

/// A card or row, as the grid's pointer handling sees it. Rects are inside the card.
@MainActor
private protocol LibraryItemView: AnyObject {
    var label: String { get }
    var isFolder: Bool { get }
    var checkRect: CGRect { get }
    var moreRect: CGRect { get }
    var menuOpen: Bool { get set }
    /// The part under the pointer, or nil when it isn't over this item.
    func setPointer(over part: LibraryDocumentView.Part?, animated: Bool)
}

// MARK: - Pasteboard helpers

private func hasFileURLs(_ pb: NSPasteboard) -> Bool {
    pb.canReadObject(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true])
}

private func extractFileURLs(_ pb: NSPasteboard) -> [URL] {
    (pb.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL]) ?? []
}

private func extractLibraryDragIds(_ pb: NSPasteboard) -> [String]? {
    guard let s = pb.string(forType: .string) else { return nil }
    return LibraryDrag.ids(s)
}

@MainActor
private final class FlippedCanvasNSView: NSView {
    /// Clicks go to the grid itself, which takes them also in a window that isn't in front.
    override func hitTest(_ point: NSPoint) -> NSView? {
        let hit = super.hitTest(point)
        return hit === self ? nil : hit
    }
    override var isFlipped: Bool { true }
}

// MARK: - Ultra-Fast Pure-CALayer Notebook Grid Card (ZERO NSViews!)

@MainActor
private final class NotebookCardLayer: CALayer, LibraryItemView {
    /// The full title, also when the card shows only part of it.
    private(set) var label = ""
    let isFolder = false
    var menuOpen = false { didSet { if menuOpen != oldValue { redrawPointer(animated: false) } } }
    private var itemId: String = ""
    private var currentStamp: Int64 = -1
    private var currentCover: Int?
    private var requestGeneration: UInt64 = 0
    private var isSelectedCard = false
    private var isSelectingMode = false
    private var isHovering = false
    private var isHoveringCheck = false
    private var isHoveringMore = false
    private var palette: ResolvedLibraryPalette?
    private var lastLayoutSize: CGSize = .zero

    private let ringLayer = CALayer()
    private let cardLayer = CALayer()
    private let borderLayer = CALayer()
    private let thumbClipLayer = CALayer()
    private let thumbLayer = CALayer()
    private let coverTitle = CATextLayer()
    private let selectedTintLayer = CALayer()
    private let hairlineLayer = CALayer()

    private var isBookCard = false
    private let bookBadgeLayer = CALayer()
    private let bookIconLayer = CALayer()
    private let bookTextLayer = CATextLayer()

    private let checkLayer = CALayer()
    private let checkIconLayer = CALayer()

    private let titleLayer = CATextLayer()
    private let metaLayer = CATextLayer()

    private let moreLayer = CALayer()
    private let moreIconLayer = CALayer()

    private(set) var checkRect = CGRect.zero
    private(set) var moreRect = CGRect.zero

    private static let titleFont = NSFont.systemFont(ofSize: 15, weight: .semibold)
    private static let metaFont = NSFont.systemFont(ofSize: 12, weight: .regular)
    private static let bookFont = NSFont.systemFont(ofSize: 11, weight: .medium)

    init(palette: ResolvedLibraryPalette) {
        self.palette = palette
        super.init()
        isGeometryFlipped = true
        masksToBounds = false
        shadowOpacity = 1
        shadowRadius = 1.5
        shadowOffset = CGSize(width: 0, height: 1)

        ringLayer.cornerRadius = 18
        ringLayer.cornerCurve = .continuous
        ringLayer.borderWidth = 2
        ringLayer.isHidden = true
        addSublayer(ringLayer)

        cardLayer.isGeometryFlipped = true
        cardLayer.cornerRadius = 16
        cardLayer.cornerCurve = .continuous
        cardLayer.masksToBounds = true
        addSublayer(cardLayer)

        borderLayer.cornerRadius = 16
        borderLayer.cornerCurve = .continuous
        borderLayer.borderWidth = 1
        addSublayer(borderLayer)

        thumbClipLayer.isGeometryFlipped = true
        thumbClipLayer.masksToBounds = true
        // The card already clips the page to its rounded frame.
        // Recycled JPEGs are close to display size. Avoid building a mipmap chain
        // for each image as it moves through the viewport.
        thumbLayer.backgroundColor = PadNS.paper.cgColor
        thumbLayer.isOpaque = true
        cardLayer.addSublayer(thumbClipLayer)

        thumbLayer.contentsGravity = .resizeAspectFill
        thumbLayer.magnificationFilter = .linear
        thumbLayer.minificationFilter = .linear
        thumbClipLayer.addSublayer(thumbLayer)
        coverTitle.contentsScale = 2
        coverTitle.isWrapped = true
        coverTitle.truncationMode = .end
        coverTitle.font = NSFont(name: "Georgia", size: 26) ?? NSFont.systemFont(ofSize: 26, weight: .medium)
        cardLayer.addSublayer(coverTitle)

        selectedTintLayer.isHidden = true
        thumbClipLayer.addSublayer(selectedTintLayer)

        cardLayer.addSublayer(hairlineLayer)

        bookBadgeLayer.isGeometryFlipped = true
        // A small book glyph beside the title (L-158), not a badge over the page preview.
        bookBadgeLayer.backgroundColor = NSColor.clear.cgColor
        bookBadgeLayer.isHidden = true
        bookIconLayer.frame = CGRect(x: 0, y: 2, width: 13, height: 13)
        bookIconLayer.contentsGravity = .resizeAspect
        bookBadgeLayer.addSublayer(bookIconLayer)
        bookTextLayer.string = "Book"
        bookTextLayer.font = Self.bookFont
        bookTextLayer.fontSize = 11
        bookTextLayer.foregroundColor = NSColor.white.cgColor
        bookTextLayer.contentsScale = 2
        bookTextLayer.frame = .zero
        bookTextLayer.isHidden = true
        bookBadgeLayer.addSublayer(bookTextLayer)
        cardLayer.addSublayer(bookBadgeLayer)

        checkLayer.isGeometryFlipped = true
        checkLayer.cornerRadius = 12
        checkLayer.borderWidth = 1
        checkLayer.isHidden = true
        checkIconLayer.frame = CGRect(x: 5, y: 5, width: 14, height: 14)
        checkIconLayer.contentsGravity = .resizeAspect
        checkLayer.addSublayer(checkIconLayer)
        cardLayer.addSublayer(checkLayer)

        titleLayer.font = Self.titleFont
        titleLayer.fontSize = 16
        titleLayer.truncationMode = .end
        titleLayer.isWrapped = false
        titleLayer.contentsScale = 2
        cardLayer.addSublayer(titleLayer)

        metaLayer.font = Self.metaFont
        metaLayer.fontSize = 12
        metaLayer.truncationMode = .end
        metaLayer.isWrapped = false
        metaLayer.contentsScale = 2
        cardLayer.addSublayer(metaLayer)

        moreLayer.isGeometryFlipped = true
        moreLayer.cornerRadius = 10
        moreLayer.cornerCurve = .continuous
        moreIconLayer.frame = CGRect(x: 6, y: 6, width: 20, height: 20)
        moreIconLayer.contentsGravity = .resizeAspect
        moreLayer.addSublayer(moreIconLayer)
        cardLayer.addSublayer(moreLayer)

        applyPalette(palette)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override init(layer: Any) {
        // Core Animation copies the rendered visuals. Presentation layers never handle input.
        super.init(layer: layer)
    }

    func setCardFrame(_ rect: CGRect) {
        frame = rect
        if rect.size != lastLayoutSize {
            layoutSublayersForSize(rect.size)
        }
    }

    func resetForReuse() {
        requestGeneration &+= 1
        currentStamp = -1
        isHovering = false
        isHoveringCheck = false
        isHoveringMore = false
        menuOpen = false
        thumbLayer.contents = nil
        thumbLayer.setAffineTransform(.identity)
        cardLayer.setAffineTransform(.identity)
        borderLayer.setAffineTransform(.identity)
        ringLayer.setAffineTransform(.identity)
    }

    func applyPalette(_ p: ResolvedLibraryPalette) {
        palette = p
        cardLayer.backgroundColor = p.clear
        ringLayer.borderColor = p.brand500Ring
        thumbClipLayer.backgroundColor = p.slate100
        hairlineLayer.backgroundColor = p.slate100
        selectedTintLayer.backgroundColor = p.brand500Tint
        titleLayer.foregroundColor = p.text
        metaLayer.foregroundColor = p.slate500
        bookIconLayer.contents = p.bookWhiteImg
        checkIconLayer.contents = p.checkmarkImg
        updateInteractiveColors()
    }

    func configure(
        item: LibraryGridSnapshot.NotebookItem,
        thumbs: MacThumbnails,
        selected: Bool,
        selecting: Bool,
        cut: Bool
    ) {
        // Only a switch between artwork and a page preview changes the crop and title geometry.
        let coverLayoutChanged = (currentCover == nil) != (item.cover == nil)
        let coverChanged = currentCover != item.cover || (item.cover != nil && label != item.title)
        let idChanged = itemId != item.id || currentStamp != item.stamp || coverChanged
        currentCover = item.cover
        coverTitle.isHidden = item.cover == nil
        itemId = item.id
        currentStamp = item.stamp
        isSelectedCard = selected
        isSelectingMode = selecting

        label = item.title
        titleLayer.string = item.name
        metaLayer.string = item.onPad ? "On iPad · " + item.meta : item.meta
        let bookChanged = isBookCard != item.isBook
        isBookCard = item.isBook
        bookBadgeLayer.isHidden = !item.isBook

        ringLayer.isHidden = !selected
        selectedTintLayer.isHidden = !selected
        opacity = cut ? 0.5 : 1.0
        // refreshPalette updates both pooled and mounted cards when the appearance changes.
        updateInteractiveColors()

        if idChanged || thumbLayer.contents == nil {
            requestGeneration &+= 1
            let gen = requestGeneration
            if let cover = item.cover {
                thumbLayer.contents = LibraryCover.galleryBackground(style: cover)
                // File names break after an underscore, not in the middle of a word.
                coverTitle.string = item.title.isEmpty ? "Untitled notebook" : item.title.replacingOccurrences(of: "_", with: "_\u{200B}")
                coverTitle.foregroundColor = LibraryCover.inkColor(cover).cgColor
            } else if let hit = thumbs.cachedLayerContents(item.id, stamp: item.stamp, kind: .card) {
                thumbLayer.contents = hit
            } else {
                thumbLayer.contents = nil
                thumbs.requestLayerContents(item.id, stamp: item.stamp, kind: .card) { [weak self] img in
                    guard let self, self.requestGeneration == gen else { return }
                    CATransaction.begin()
                    CATransaction.setDisableActions(true)
                    self.thumbLayer.contents = img
                    CATransaction.commit()
                }
            }
        }

        if bounds.size != lastLayoutSize || bookChanged || coverLayoutChanged {
            layoutSublayersForSize(bounds.size)
        }
    }

    private func layoutSublayersForSize(_ size: CGSize) {
        let w = size.width
        let h = size.height
        guard w > 0, h > 0 else { return }
        lastLayoutSize = size
        let localBounds = CGRect(origin: .zero, size: size)

        let thumbH = max(0, h - LibraryGridMetrics.caption)
        cardLayer.frame = localBounds
        borderLayer.frame = localBounds
        ringLayer.frame = localBounds.insetBy(dx: -2, dy: -2)

        thumbClipLayer.frame = CGRect(x: 0, y: 0, width: w, height: thumbH)
        let page = CGRect(x: 0, y: 0, width: w, height: thumbH)
        // A card too wide to show the whole preview keeps the top of the page: a contents rectangle counts up from
        // the picture's bottom edge.
        let part = currentCover == nil ? min(1, thumbH / (w * LibraryGridMetrics.thumbnailShape)) : 1
        thumbLayer.contentsRect = CGRect(x: 0, y: 1 - part, width: 1, height: part)
        if currentCover != nil {
            // Two lines at most, below the tick a selected card shows and above the ornament.
            let size = min(30, thumbH * 0.11)
            coverTitle.fontSize = size
            coverTitle.frame = CGRect(x: w * 0.08, y: max(35, thumbH * 0.09), width: w * 0.84, height: size * 2.5)
        }
        shadowPath = CGPath(roundedRect: page, cornerWidth: 16, cornerHeight: 16, transform: nil)
        thumbLayer.frame = page
        selectedTintLayer.frame = thumbClipLayer.bounds
        hairlineLayer.frame = CGRect(x: 0, y: thumbH, width: w, height: 1)

        checkRect = CGRect(x: 10, y: 10, width: 24, height: 24)
        checkLayer.frame = checkRect
        let footerY = thumbH + 1 + 10
        let textW = max(20, w - 14 - 38)
        let bookInset: CGFloat = isBookCard ? 18 : 0
        bookBadgeLayer.frame = CGRect(x: 14, y: footerY + 2, width: 14, height: 16)
        titleLayer.frame = CGRect(x: 14 + bookInset, y: footerY, width: textW - bookInset, height: 20)
        metaLayer.frame = CGRect(x: 14, y: footerY + 22, width: textW, height: 15)

        moreRect = CGRect(x: w - 32 - 4, y: h - 32 - 8, width: 32, height: 32)
        moreLayer.frame = moreRect
    }

    private func updateInteractiveColors() {
        guard let p = palette else { return }
        borderLayer.borderColor = isSelectedCard || menuOpen ? p.brand500 : p.border
        let showCheck = isSelectedCard || isHovering || isSelectingMode
        checkLayer.isHidden = !showCheck
        checkLayer.backgroundColor = isSelectedCard ? p.accent : p.surface
        checkLayer.borderColor = isSelectedCard ? p.accent : (isHoveringCheck ? p.brand500 : p.borderStrong)
        checkIconLayer.isHidden = !isSelectedCard

        moreLayer.backgroundColor = isHoveringMore || menuOpen ? p.slate100 : p.clear
        moreIconLayer.contents = isHoveringMore || menuOpen ? p.ellipsisTextImg : p.ellipsisMutedImg

        let raised = isHovering || menuOpen
        shadowColor = raised ? p.shadowStrong : p.shadow
        shadowRadius = raised ? 6 : 1.5
        shadowOffset = CGSize(width: 0, height: raised ? 4 : 1)
    }

    func setPointer(over part: LibraryDocumentView.Part?, animated: Bool) {
        let entered = (part != nil) != isHovering
        guard entered || (part == .check) != isHoveringCheck || (part == .more) != isHoveringMore else { return }
        isHovering = part != nil
        isHoveringCheck = part == .check
        isHoveringMore = part == .more
        redrawPointer(animated: animated && entered)
    }

    private func redrawPointer(animated: Bool) {
        CATransaction.begin()
        if animated {
            CATransaction.setAnimationDuration(0.12)
        } else {
            CATransaction.setDisableActions(true)
        }
        updateInteractiveColors()
        CATransaction.commit()
    }
}

// MARK: - Reusable AppKit Controls (SelectCheck, MoreButton, GroupHeading, CountsRow)

/// The round checkbox. The grid answers clicks on a card's; the List header's answers its own.
@MainActor
private final class SelectCheckNSButton: NSView {
    enum Mark { case off, on, some }
    override var isFlipped: Bool { true }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    /// The icon must not take the click.
    override func hitTest(_ point: NSPoint) -> NSView? { super.hitTest(point) == nil ? nil : self }
    var onToggle: (() -> Void)?
    private var mark = Mark.off
    private var isVisible = false
    private var isHovering = false
    private let circleLayer = CALayer()
    private let iconView = NSImageView()
    private static let config = NSImage.SymbolConfiguration(pointSize: 10, weight: .bold)
    private static let tick = NSImage(systemSymbolName: "checkmark", accessibilityDescription: "Selected")?.withSymbolConfiguration(config)
    private static let dash = NSImage(systemSymbolName: "minus", accessibilityDescription: "Some selected")?.withSymbolConfiguration(config)

    override init(frame: NSRect) {
        super.init(frame: CGRect(x: 0, y: 0, width: 24, height: 24))
        wantsLayer = true
        circleLayer.frame = CGRect(x: 0, y: 0, width: 24, height: 24)
        circleLayer.cornerRadius = 12
        circleLayer.borderWidth = 1
        layer?.addSublayer(circleLayer)

        iconView.frame = CGRect(x: 5, y: 5, width: 14, height: 14)
        iconView.imageScaling = .scaleProportionallyDown
        iconView.contentTintColor = .white
        addSubview(iconView)
        updateStyle()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    func configure(_ mark: Mark, visible: Bool, hovering: Bool = false) {
        self.mark = mark
        isVisible = visible
        isHovering = hovering
        updateStyle()
    }

    func refreshAppearance() { updateStyle() }

    private func updateStyle() {
        let filled = mark != .off
        isHidden = !filled && !isVisible
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        circleLayer.backgroundColor = PadNS.cgColor(filled ? PadNS.accent : PadNS.surface, for: self)
        circleLayer.borderColor = PadNS.cgColor(filled ? PadNS.accent : isHovering ? PadNS.brand500 : PadNS.borderStrong, for: self)
        CATransaction.commit()
        iconView.image = mark == .some ? Self.dash : Self.tick
        iconView.isHidden = !filled
    }

    override func mouseDown(with event: NSEvent) { onToggle?() }
    override func accessibilityPerformPress() -> Bool { onToggle?(); return onToggle != nil }
}

/// The ⋯ on a card or row, drawn only: the grid answers the click.
@MainActor
private final class MoreNSButton: NSView {
    override var isFlipped: Bool { true }
    /// Under the pointer, or its menu is open.
    var lit = false { didSet { if lit != oldValue { updateStyle() } } }
    private let iconView = NSImageView()

    override init(frame: NSRect) {
        super.init(frame: CGRect(x: 0, y: 0, width: 32, height: 32))
        wantsLayer = true
        layer?.cornerRadius = 10
        layer?.cornerCurve = .continuous

        let cfg = NSImage.SymbolConfiguration(pointSize: 14, weight: .semibold)
        iconView.image = NSImage(systemSymbolName: "ellipsis", accessibilityDescription: "More actions")?.withSymbolConfiguration(cfg)
        iconView.imageScaling = .scaleProportionallyDown
        addSubview(iconView)
        updateStyle()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func layout() {
        super.layout()
        iconView.frame = bounds.insetBy(dx: (bounds.width - 20) / 2, dy: (bounds.height - 20) / 2)
    }

    func refreshAppearance() { updateStyle() }

    private func updateStyle() {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        layer?.backgroundColor = lit ? PadNS.cgColor(PadNS.slate100, for: self) : NSColor.clear.cgColor
        CATransaction.commit()
        iconView.contentTintColor = lit ? PadNS.text : PadNS.textMuted
    }
}

/// Draw directly in the recycled views. NSButton supplies focus, keyboard and accessibility.
@MainActor
private final class LibraryActionButton: NSButton {
    var filled = false
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    private var hovering = false
    private var tracking: NSTrackingArea?

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let tracking { removeTrackingArea(tracking) }
        let area = NSTrackingArea(rect: .zero, options: [.activeInKeyWindow, .mouseEnteredAndExited, .inVisibleRect],
                                  owner: self, userInfo: nil)
        addTrackingArea(area)
        tracking = area
    }

    override func mouseEntered(with event: NSEvent) { hovering = true; needsDisplay = true }
    override func mouseExited(with event: NSEvent) { hovering = false; needsDisplay = true }

    override func draw(_ dirtyRect: NSRect) {
        if filled || hovering || isHighlighted {
            (isHighlighted ? PadNS.slate200 : hovering ? PadNS.brand50 : PadNS.surface).setFill()
            let shape = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: 9, yRadius: 9)
            shape.fill()
            if filled {
                (hovering ? PadNS.brand500 : PadNS.borderStrong).setStroke()
                shape.stroke()
            }
        }
        let text = NSAttributedString(string: title, attributes: [
            .font: font ?? NSFont.systemFont(ofSize: 13, weight: .medium),
            .foregroundColor: hovering || filled ? PadNS.brand700 : contentTintColor ?? PadNS.slate700
        ])
        let size = text.size()
        text.draw(at: CGPoint(x: (bounds.midX - size.width / 2).rounded(), y: (bounds.midY - size.height / 2).rounded()))
    }
}

@MainActor
private final class GroupHeadingNSView: NSView {
    override var isFlipped: Bool { true }
    private let titleLabel = NSTextField(labelWithString: "")
    private let topicLabel = NSTextField(labelWithString: "")
    var onCreate: (() -> Void)?
    private let create = LibraryActionButton(title: "", target: nil, action: nil)

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        titleLabel.font = .systemFont(ofSize: 16, weight: .semibold)
        addSubview(titleLabel)
        topicLabel.font = .systemFont(ofSize: 14)
        topicLabel.lineBreakMode = .byTruncatingTail
        addSubview(topicLabel)

        create.target = self
        create.action = #selector(addItem)
        create.isBordered = false
        create.font = .systemFont(ofSize: 13, weight: .medium)
        create.contentTintColor = PadNS.brand700
        addSubview(create)
        refreshAppearance()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    /// A group heading, with a week's topic after it. No count beside it: totals are informational, not waiting
    /// for you (P-04).
    func configure(label: String, topic: String, create title: String?) {
        titleLabel.stringValue = label
        topicLabel.stringValue = topic
        topicLabel.toolTip = topic
        create.title = title ?? ""
        create.isHidden = title == nil
        needsLayout = true
    }

    @objc private func addItem() { onCreate?() }
    func refreshAppearance() {
        titleLabel.textColor = PadNS.text
        topicLabel.textColor = PadNS.slate500
    }
    override func layout() {
        super.layout()
        titleLabel.font = .systemFont(ofSize: 19, weight: .semibold)
        // The words sit on the grid's edges: a label draws 2 pt inside its frame, the button 10 pt.
        let words = (create.title as NSString).size(withAttributes: [.font: create.font ?? NSFont.systemFont(ofSize: 13, weight: .medium)]).width.rounded(.up)
        create.frame = CGRect(x: bounds.width - words - 10, y: 0, width: words + 20, height: 32)
        let room = max(1, create.isHidden ? bounds.width : create.frame.minX - 10)
        titleLabel.frame = CGRect(x: -2, y: 4, width: min(room, ceil(titleLabel.intrinsicContentSize.width)), height: 24)
        let x = titleLabel.frame.maxX + 10
        topicLabel.frame = CGRect(x: x, y: 8, width: max(0, room - x), height: 18)
    }
}

@MainActor
private final class CountsRowNSView: NSView {
    override var isFlipped: Bool { true }
    var onToggleAll: (() -> Void)?
    private let check = SelectCheckNSButton()
    private let label = NSTextField(labelWithString: "")
    private let columns = ["Type", "Contents", "Last edited"].map { NSTextField(labelWithString: $0) }

    override init(frame: NSRect) {
        super.init(frame: frame)
        for label in columns {
            label.font = .systemFont(ofSize: 12, weight: .medium)
            label.textColor = PadNS.slate500
            addSubview(label)
        }
        check.onToggle = { [weak self] in self?.onToggleAll?() }
        addSubview(check)
        label.font = .systemFont(ofSize: 12, weight: .medium)
        label.textColor = PadNS.textFaint
        label.lineBreakMode = .byTruncatingTail
        addSubview(label)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    func configure(text: String, showCheckbox: Bool, selected: Int, of total: Int) {
        check.isHidden = !showCheckbox
        if showCheckbox {
            check.configure(selected == 0 ? .off : selected == total ? .on : .some, visible: true)
            check.toolTip = selected == total && total > 0 ? "Clear selection" : "Select all"
            check.setAccessibilityElement(true)
            check.setAccessibilityRole(.checkBox)
            check.setAccessibilityLabel(check.toolTip)
            check.frame = CGRect(x: 12, y: 0, width: 24, height: 24)
            label.frame = CGRect(x: 48, y: 4, width: max(0, bounds.width - 48), height: 16)
        } else {
            label.frame = CGRect(x: 0, y: 4, width: bounds.width, height: 16)
        }
        label.stringValue = text
    }

    override func layout() {
        super.layout()
        for (i, field) in columns.enumerated() {
            field.isHidden = bounds.width < 610
            field.frame = CGRect(x: bounds.width * [0.45, 0.61, 0.80][i], y: 4, width: 100, height: 16)
        }
        let x: CGFloat = check.isHidden ? 0 : 48
        label.frame = CGRect(x: x, y: 4, width: max(0, bounds.width - x), height: 16)
    }

    func refreshAppearance() {
        check.refreshAppearance()
        label.textColor = PadNS.textFaint
    }
}

// MARK: - Base Interactive Card View (for Folder & Course cards)

@MainActor
private class BaseCardNSView: NSView, LibraryItemView {
    override var isFlipped: Bool { true }
    weak var docView: LibraryDocumentView?
    var itemId: String = ""
    var label = ""
    let isFolder = true
    var isSelectedCard = false
    var isSelectingMode = false
    var isCutCard = false
    var isDropTargetCard = false
    private var pointer: LibraryDocumentView.Part?
    var menuOpen = false { didSet { if menuOpen != oldValue { refreshAppearance(); updatePointer() } } }
    /// Under the pointer, or its menu is open.
    private var raised: Bool { pointer != nil || menuOpen }

    // Subview frames are specified from the top, just like the document view.
    let cardContainer = FlippedCanvasNSView()
    let borderLayer = CALayer()
    let ringLayer = CALayer()
    let checkButton = SelectCheckNSButton()
    let moreButton = MoreNSButton()
    var checkRect: CGRect { checkButton.frame }
    var moreRect: CGRect { moreButton.frame }

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layer?.masksToBounds = false

        ringLayer.cornerRadius = 18
        ringLayer.cornerCurve = .continuous
        ringLayer.borderWidth = 2
        ringLayer.isHidden = true
        layer?.addSublayer(ringLayer)

        cardContainer.wantsLayer = true
        cardContainer.layer?.cornerRadius = 16
        cardContainer.layer?.cornerCurve = .continuous
        cardContainer.layer?.masksToBounds = true
        addSubview(cardContainer)

        borderLayer.cornerRadius = 16
        borderLayer.cornerCurve = .continuous
        borderLayer.borderWidth = 1
        borderLayer.zPosition = 20
        layer?.addSublayer(borderLayer)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    /// The grid answers clicks on the card. Only a link inside it, such as a course's sources, answers its own.
    override func hitTest(_ point: NSPoint) -> NSView? {
        let hit = super.hitTest(point)
        return hit is CourseFooterNSView ? hit : nil
    }

    override func layout() {
        super.layout()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        cardContainer.frame = bounds
        borderLayer.frame = bounds
        ringLayer.frame = bounds.insetBy(dx: -2, dy: -2)
        layer?.shadowPath = CGPath(roundedRect: bounds, cornerWidth: 16, cornerHeight: 16, transform: nil)
        CATransaction.commit()
    }

    func resetForReuse() {
        pointer = nil
        menuOpen = false
        updatePointer()
    }

    func refreshAppearance() {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        cardContainer.layer?.backgroundColor = PadNS.cgColor(isDropTargetCard ? PadNS.brand50 : PadNS.surface, for: self)
        borderLayer.borderColor = PadNS.cgColor((isSelectedCard || isDropTargetCard || menuOpen) ? PadNS.brand500 : PadNS.border, for: self)
        ringLayer.borderColor = PadNS.cgColor(PadNS.brand500.withAlphaComponent(0.4), for: self)
        ringLayer.isHidden = !isSelectedCard
        layer?.shadowOpacity = 1
        alphaValue = isCutCard ? 0.5 : 1.0
        updatePointer()
        moreButton.refreshAppearance()
        CATransaction.commit()
    }

    func setPointer(over part: LibraryDocumentView.Part?, animated: Bool) {
        guard part != pointer else { return }
        let entered = (part != nil) != (pointer != nil)
        pointer = part
        if animated && entered {
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.12
                ctx.allowsImplicitAnimation = true
                updatePointer()
            }
        } else {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            updatePointer()
            CATransaction.commit()
        }
    }

    private func updatePointer() {
        layer?.shadowColor = PadNS.cgColor(raised ? PadNS.shadowStrong : PadNS.shadow, for: self)
        layer?.shadowRadius = raised ? 6 : 1.5
        layer?.shadowOffset = CGSize(width: 0, height: raised ? 4 : 1)
        checkButton.configure(isSelectedCard ? .on : .off, visible: pointer != nil || isSelectingMode, hovering: pointer == .check)
        moreButton.lit = pointer == .more || menuOpen
    }
}

// MARK: - Recycled Folder Grid Card (with Drop Target)

@MainActor
private final class FolderCardNSView: BaseCardNSView {
    private let iconTile = NSView()
    private let iconView = NSImageView()
    private let titleLabel = NSTextField(labelWithString: "")
    private let metaLabel = NSTextField(labelWithString: "")
    private var isActivity = false

    override init(frame: NSRect) {
        super.init(frame: frame)
        iconTile.wantsLayer = true
        iconTile.layer?.cornerRadius = 12
        iconTile.layer?.cornerCurve = .continuous
        cardContainer.addSubview(iconTile)

        iconView.image = LibraryFolderIcon.image(nil)
        iconView.imageScaling = .scaleProportionallyUpOrDown
        iconView.frame = CGRect(x: -1, y: 0, width: 51, height: 44)
        iconTile.addSubview(iconView)

        cardContainer.addSubview(checkButton)

        titleLabel.font = .systemFont(ofSize: 16, weight: .medium)
        titleLabel.lineBreakMode = .byTruncatingTail
        titleLabel.maximumNumberOfLines = 1
        cardContainer.addSubview(titleLabel)

        metaLabel.font = .systemFont(ofSize: 12)
        metaLabel.lineBreakMode = .byTruncatingTail
        metaLabel.maximumNumberOfLines = 1
        cardContainer.addSubview(metaLabel)

        cardContainer.addSubview(moreButton)
    }

    func configure(item: LibraryGridSnapshot.FolderItem, selected: Bool, selecting: Bool, cut: Bool, dropTarget: Bool) {
        itemId = item.id
        isSelectedCard = selected
        isSelectingMode = selecting
        isCutCard = cut
        isDropTargetCard = dropTarget
        isActivity = item.activity != nil

        titleLabel.stringValue = item.name
        label = item.name
        metaLabel.stringValue = item.activity ?? item.meta
        refreshAppearance()
        layoutSubviews()
    }

    override func layout() {
        super.layout()
        layoutSubviews()
    }

    private func layoutSubviews() {
        let w = bounds.width
        let h = bounds.height
        iconTile.frame = CGRect(x: 12, y: (h - 44) / 2, width: 51, height: 44)
        // In the corner, as on a notebook: in the middle of the icon it took the double-click that opens the folder.
        checkButton.frame = CGRect(x: 6, y: 6, width: 24, height: 24)
        let textX: CGFloat = 76
        let textW = max(20, w - textX - 44)
        titleLabel.frame = CGRect(x: textX, y: (h - 36) / 2, width: textW, height: 20)
        metaLabel.frame = CGRect(x: textX, y: (h - 36) / 2 + 21, width: textW, height: 15)
        moreButton.frame = CGRect(x: w - 32 - 8, y: (h - 32) / 2, width: 32, height: 32)
    }

    override func refreshAppearance() {
        super.refreshAppearance()
        iconTile.layer?.backgroundColor = NSColor.clear.cgColor
        iconView.contentTintColor = nil
        titleLabel.textColor = PadNS.text
        metaLabel.textColor = isActivity ? PadNS.brand700 : PadNS.slate500
    }
}

// MARK: - Recycled Course Grid Card (with Sources Footer & Drop Target)

@MainActor
private final class CourseCardNSView: BaseCardNSView {
    private let iconTile = NSView()
    private let iconView = NSImageView()
    private let titleLabel = NSTextField(labelWithString: "")
    private let codeBg = CALayer()
    private let codeLabel = NSTextField(labelWithString: "")
    private let metaLabel = NSTextField(labelWithString: "")
    private let dividerLayer = CALayer()
    private let footerButton = CourseFooterNSView()

    override init(frame: NSRect) {
        super.init(frame: frame)
        iconTile.wantsLayer = true
        iconTile.layer?.cornerRadius = 12
        iconTile.layer?.cornerCurve = .continuous
        cardContainer.addSubview(iconTile)

        iconView.imageScaling = .scaleProportionallyUpOrDown
        iconView.frame = CGRect(x: 0, y: 0, width: 86, height: 78)
        iconTile.addSubview(iconView)

        cardContainer.addSubview(checkButton)

        titleLabel.font = .systemFont(ofSize: 16, weight: .medium)
        titleLabel.lineBreakMode = .byTruncatingTail
        titleLabel.maximumNumberOfLines = 1
        cardContainer.addSubview(titleLabel)

        codeBg.cornerRadius = 6
        cardContainer.layer?.addSublayer(codeBg)
        codeLabel.font = .monospacedDigitSystemFont(ofSize: 12, weight: .medium)
        codeLabel.alignment = .center
        cardContainer.addSubview(codeLabel)

        metaLabel.font = .systemFont(ofSize: 12)
        metaLabel.lineBreakMode = .byTruncatingTail
        metaLabel.maximumNumberOfLines = 1
        cardContainer.addSubview(metaLabel)

        cardContainer.addSubview(moreButton)

        cardContainer.layer?.addSublayer(dividerLayer)

        footerButton.onPress = { [weak self] in
            guard let self else { return }
            self.docView?.callbacks?.onOpenSources(self.itemId)
        }
        cardContainer.addSubview(footerButton)

    }

    func configure(item: LibraryGridSnapshot.FolderItem, selected: Bool, selecting: Bool, cut: Bool, dropTarget: Bool) {
        itemId = item.id
        isSelectedCard = selected
        isSelectingMode = selecting
        isCutCard = cut
        isDropTargetCard = dropTarget

        iconView.image = LibraryFolderIcon.image(item.courseCode)
        titleLabel.stringValue = item.name
        label = item.name
        if let code = item.courseCode, !code.isEmpty {
            codeLabel.isHidden = false
            codeBg.isHidden = false
            codeLabel.stringValue = code == item.name ? "Course" : code
        } else {
            codeLabel.isHidden = true
            codeBg.isHidden = true
        }
        metaLabel.stringValue = item.meta
        footerButton.configure(activity: item.activity, detail: item.meta)
        footerButton.toolTip = "Open course sources and study pages"
        refreshAppearance()
        layoutSubviews()
    }

    override func layout() {
        super.layout()
        layoutSubviews()
    }

    private func layoutSubviews() {
        let w = bounds.width
        iconTile.frame = CGRect(x: 13, y: 16, width: 86, height: 78)
        checkButton.frame = CGRect(x: 10, y: 10, width: 24, height: 24)
        let textX: CGFloat = 108
        let textW = max(20, w - textX - 36)
        titleLabel.frame = CGRect(x: textX, y: 44, width: textW, height: 22)
        codeLabel.alignment = .left
        codeLabel.lineBreakMode = .byTruncatingTail
        codeLabel.frame = CGRect(x: textX, y: 22, width: textW, height: 18)
        codeBg.isHidden = true
        dividerLayer.isHidden = true
        metaLabel.isHidden = true
        moreButton.frame = CGRect(x: w - 35, y: 9, width: 30, height: 30)
        footerButton.frame = CGRect(x: textX, y: 67, width: max(1, w - textX - 9), height: 28)
    }

    override func refreshAppearance() {
        super.refreshAppearance()
        let tint = NSColor(LibraryStyle.tint(codeLabel.stringValue))
        if !isDropTargetCard {
            // Blending fixes the colour, so it has to happen in this window's appearance.
            effectiveAppearance.performAsCurrentDrawingAppearance {
                cardContainer.layer?.backgroundColor = (PadNS.surface.blended(withFraction: 0.095, of: tint) ?? PadNS.surface).cgColor
            }
            if !isSelectedCard { borderLayer.borderColor = PadNS.cgColor(tint.withAlphaComponent(0.21), for: self) }
        }
        iconTile.layer?.backgroundColor = NSColor.clear.cgColor
        iconView.contentTintColor = nil
        titleLabel.textColor = PadNS.text
        codeLabel.textColor = tint
        footerButton.refreshAppearance()
    }
}

@MainActor
private final class CourseFooterNSView: NSView {
    override var isFlipped: Bool { true }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    /// The label and icons must not take the click.
    override func hitTest(_ point: NSPoint) -> NSView? { super.hitTest(point) == nil ? nil : self }
    var onPress: (() -> Void)?
    private let iconView = NSImageView()
    private let label = NSTextField(labelWithString: "Course files and jobs")
    private let chevron = NSImageView()
    private var isHovering = false
    private var hasActivity = false

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        let docCfg = NSImage.SymbolConfiguration(pointSize: 13, weight: .regular)
        iconView.image = NSImage(systemSymbolName: "doc", accessibilityDescription: nil)?.withSymbolConfiguration(docCfg)
        iconView.imageScaling = .scaleProportionallyDown
        addSubview(iconView)

        label.font = .systemFont(ofSize: 12.5)
        label.lineBreakMode = .byTruncatingTail
        addSubview(label)

        let chevCfg = NSImage.SymbolConfiguration(pointSize: 11, weight: .semibold)
        chevron.image = NSImage(systemSymbolName: "chevron.right", accessibilityDescription: nil)?.withSymbolConfiguration(chevCfg)
        chevron.imageScaling = .scaleProportionallyDown
        addSubview(chevron)

        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self, userInfo: nil))
        refreshAppearance()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    func configure(activity: String?, detail: String) {
        hasActivity = activity != nil
        label.stringValue = activity ?? (detail.isEmpty ? "Open Sources" : detail)
        let sym = hasActivity ? "arrow.triangle.2.circlepath" : "doc"
        let cfg = NSImage.SymbolConfiguration(pointSize: 13, weight: .regular)
        iconView.image = NSImage(systemSymbolName: sym, accessibilityDescription: nil)?.withSymbolConfiguration(cfg)
        refreshAppearance()
    }

    override func layout() {
        super.layout()
        let w = bounds.width
        iconView.frame = .zero
        label.frame = CGRect(x: 0, y: 5, width: max(20, w - 22), height: 18)
        chevron.frame = CGRect(x: w - 17, y: 6, width: 12, height: 14)
    }

    func refreshAppearance() {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        layer?.backgroundColor = isHovering ? PadNS.cgColor(PadNS.slate50, for: self) : NSColor.clear.cgColor
        CATransaction.commit()
        iconView.contentTintColor = hasActivity ? PadNS.brand700 : PadNS.textFaint
        label.textColor = hasActivity ? PadNS.brand700 : (isHovering ? PadNS.brand700 : PadNS.textMuted)
        chevron.contentTintColor = PadNS.textFaint
    }

    override func mouseEntered(with event: NSEvent) { isHovering = true; refreshAppearance() }
    override func mouseExited(with event: NSEvent) { isHovering = false; refreshAppearance() }
    override func mouseDown(with event: NSEvent) { onPress?() }
}

// MARK: - Recycled List Row View

@MainActor
private final class ListRowNSView: NSView, LibraryItemView {
    override var isFlipped: Bool { true }
    enum Kind { case course, folder, notebook, book }
    struct RowData {
        let id: String
        let name: String
        /// A notebook's full title, when the row shows only part of it.
        var title: String?
        let meta: String
        let activity: String?
        let kind: Kind
        let isFolder: Bool
        /// A notebook's preview stamp: the row shows a tiny page preview (L-208).
        var stamp: Int64? = nil
        var courseCode: String?
        var cover: Int?
        var onPad = false
    }

    weak var docView: LibraryDocumentView?
    weak var thumbs: MacThumbnails?
    private var previewGen = 0
    var label: String { data?.title ?? data?.name ?? "" }
    var isFolder: Bool { data?.isFolder == true }
    var checkRect: CGRect { checkButton.frame }
    var moreRect: CGRect { moreButton.frame }
    var menuOpen = false { didSet { if menuOpen != oldValue { refreshAppearance() } } }
    private var pointer: LibraryDocumentView.Part?

    private var data: RowData?
    private var isSelectedRow = false
    private var isSelectingMode = false
    private var isCutRow = false
    private var isDropTargetRow = false

    private let checkButton = SelectCheckNSButton()
    private let iconTile = NSView()
    private let iconView = NSImageView()
    private let titleLabel = NSTextField(labelWithString: "")
    private let metaLabel = NSTextField(labelWithString: "")
    private let typeLabel = NSTextField(labelWithString: "")
    private let contentsLabel = NSTextField(labelWithString: "")
    private let sourcesButton = LibraryActionButton(title: "Sources", target: nil, action: nil)
    private let moreButton = MoreNSButton()
    private let dividerLayer = CALayer()

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true

        addSubview(checkButton)

        iconTile.wantsLayer = true
        iconTile.layer?.cornerRadius = 8
        iconTile.layer?.cornerCurve = .continuous
        addSubview(iconTile)
        iconView.imageScaling = .scaleProportionallyDown
        iconView.frame = CGRect(x: 6, y: 6, width: 20, height: 20)
        iconTile.addSubview(iconView)

        titleLabel.font = .systemFont(ofSize: 14, weight: .medium)
        titleLabel.lineBreakMode = .byTruncatingTail
        addSubview(titleLabel)


        metaLabel.font = .systemFont(ofSize: 12)
        for field in [typeLabel, contentsLabel] {
            field.font = .systemFont(ofSize: 13)
            field.lineBreakMode = .byTruncatingTail
            field.textColor = PadNS.slate500
            field.maximumNumberOfLines = 1
            addSubview(field)
        }
        metaLabel.alignment = .left
        metaLabel.lineBreakMode = .byTruncatingTail
        addSubview(metaLabel)

        sourcesButton.isBordered = false
        sourcesButton.filled = true
        sourcesButton.font = .systemFont(ofSize: 13, weight: .medium)
        sourcesButton.target = self
        sourcesButton.action = #selector(openSources)
        addSubview(sourcesButton)

        addSubview(moreButton)

        layer?.addSublayer(dividerLayer)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    @objc private func openSources() {
        guard let id = data?.id else { return }
        docView?.callbacks?.onOpenSources(id)
    }

    /// The grid answers clicks on the row, all but its Sources button.
    override func hitTest(_ point: NSPoint) -> NSView? {
        let hit = super.hitTest(point)
        return hit === sourcesButton ? hit : nil
    }

    func resetForReuse() {
        pointer = nil
        menuOpen = false
    }

    func setPointer(over part: LibraryDocumentView.Part?, animated: Bool) {
        guard part != pointer else { return }
        pointer = part
        refreshAppearance()
    }

    private static let rowIconCfg = NSImage.SymbolConfiguration(pointSize: 15, weight: .regular)
    private static let courseSym = NSImage(systemSymbolName: "graduationcap", accessibilityDescription: nil)?.withSymbolConfiguration(rowIconCfg)
    private static let folderSym = NSImage(systemSymbolName: "folder", accessibilityDescription: nil)?.withSymbolConfiguration(rowIconCfg)
    private static let bookSym = NSImage(systemSymbolName: "book", accessibilityDescription: nil)?.withSymbolConfiguration(rowIconCfg)
    private static let notebookSym = NSImage(systemSymbolName: "book.closed", accessibilityDescription: nil)?.withSymbolConfiguration(rowIconCfg)

    func configure(data: RowData, selected: Bool, selecting: Bool, cut: Bool, dropTarget: Bool, last: Bool) {
        let artChanged = self.data?.id != data.id || self.data?.cover != data.cover || self.data?.name != data.name
        self.data = data
        isSelectedRow = selected
        isSelectingMode = selecting
        isCutRow = cut
        isDropTargetRow = dropTarget

        iconView.image = switch data.kind {
        case .course: Self.courseSym
        case .folder: Self.folderSym
        case .book: Self.bookSym
        case .notebook: Self.notebookSym
        }

        // A notebook's row shows a crisp mini page preview instead of a glyph (L-208).
        previewGen &+= 1
        let gen = previewGen
        if let stamp = data.stamp, let thumbs {
            iconView.isHidden = true
            iconTile.layer?.contentsGravity = .resizeAspectFill
            iconTile.layer?.masksToBounds = true
            if let style = data.cover {
                if artChanged || iconTile.layer?.contents == nil {
                    let art = LibraryCover(title: data.name, subtitle: "padSync", style: style).frame(width: 68, height: 92)
                    iconTile.layer?.contents = ImageRenderer(content: art).cgImage
                }
            } else if let hit = thumbs.cachedLayerContents(data.id, stamp: stamp, kind: .card) {
                iconTile.layer?.contents = hit
            } else {
                iconTile.layer?.contents = nil
                thumbs.requestLayerContents(data.id, stamp: stamp, kind: .card) { [weak self] img in
                    guard let self, self.previewGen == gen else { return }
                    CATransaction.begin()
                    CATransaction.setDisableActions(true)
                    self.iconTile.layer?.contents = img
                    CATransaction.commit()
                }
            }
        } else {
            iconView.isHidden = false
            iconTile.layer?.contents = nil
        }

        titleLabel.stringValue = data.onPad ? data.name + "  ·  On iPad" : data.name
        let details = data.meta.components(separatedBy: " · ")
        typeLabel.stringValue = data.kind == .course ? "Course" : data.isFolder ? "Folder" : data.kind == .book ? "Book" : "Notebook"
        contentsLabel.stringValue = data.isFolder ? data.meta : (details.first ?? "")
        metaLabel.stringValue = data.isFolder ? "" : (details.last ?? "").replacingOccurrences(of: "Edited ", with: "")
        if let activity = data.activity { contentsLabel.stringValue = activity }
        if data.isFolder {
            iconView.image = LibraryFolderIcon.image(data.courseCode)
            iconView.imageScaling = .scaleProportionallyUpOrDown
            iconView.frame = CGRect(x: 0, y: 0, width: 38, height: 38)
        }
        sourcesButton.isHidden = data.kind != .course
        dividerLayer.isHidden = last
        alphaValue = cut ? 0.5 : 1.0
        refreshAppearance()
        layoutSubviews()
    }

    override func layout() {
        super.layout()
        layoutSubviews()
    }

    private func layoutSubviews() {
        let w = bounds.width
        let h = bounds.height
        checkButton.frame = CGRect(x: 12, y: (h - 24) / 2, width: 24, height: 24)
        iconTile.frame = data?.stamp != nil ? CGRect(x: 50, y: (h - 46) / 2, width: 34, height: 46) : CGRect(x: 46, y: (h - 38) / 2, width: 38, height: 38)
        moreButton.frame = CGRect(x: w - 32 - 8, y: (h - 32) / 2, width: 32, height: 32)

        var rightX = w - 48
        if !sourcesButton.isHidden {
            let sw: CGFloat = 86
            sourcesButton.frame = CGRect(x: rightX - sw, y: (h - 32) / 2, width: sw, height: 32)
            rightX -= sw + 10
        }
        let wide = w >= 610
        typeLabel.isHidden = !wide
        contentsLabel.isHidden = !wide
        typeLabel.frame = CGRect(x: w * 0.45, y: (h - 18) / 2, width: w * 0.15, height: 18)
        contentsLabel.frame = CGRect(x: w * 0.61, y: (h - 18) / 2, width: w * 0.18, height: 18)
        let start = wide ? w * 0.8 : max(165, rightX - 135)
        metaLabel.frame = CGRect(x: start, y: (h - 16) / 2, width: max(0, rightX - start), height: 16)
        let titleX: CGFloat = 99
        let titleW = max(40, (wide ? w * 0.45 : start) - titleX - 9)
        titleLabel.frame = CGRect(x: titleX, y: (h - 18) / 2, width: titleW, height: 18)

        CATransaction.begin()
        CATransaction.setDisableActions(true)
        dividerLayer.frame = CGRect(x: 0, y: h - 1, width: w, height: 1)
        CATransaction.commit()
    }

    func refreshAppearance() {
        let palette = docView?.palette
        let bgCG: CGColor
        if let palette {
            bgCG = (isSelectedRow || isDropTargetRow) ? palette.brand50 : (pointer != nil || menuOpen ? palette.slate50 : palette.clear)
        } else {
            let bg: NSColor = (isSelectedRow || isDropTargetRow) ? PadNS.brand50 : (pointer != nil || menuOpen ? PadNS.slate50 : .clear)
            bgCG = PadNS.cgColor(bg, for: self)
        }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        layer?.backgroundColor = bgCG
        dividerLayer.backgroundColor = palette?.slate100 ?? PadNS.cgColor(PadNS.slate100, for: self)
        if let kind = data?.kind {
            switch kind {
            // Monochrome icons (P-02): colour is kept for status.
            case .course, .folder, .notebook, .book:
                iconTile.layer?.backgroundColor = NSColor.clear.cgColor
                iconView.contentTintColor = PadNS.slate500
            }
        }
        CATransaction.commit()
        titleLabel.textColor = PadNS.text
        metaLabel.textColor = (data?.activity != nil) ? PadNS.brand700 : PadNS.slate500
        checkButton.configure(isSelectedRow ? .on : .off, visible: pointer != nil || isSelectingMode, hovering: pointer == .check)
        moreButton.lit = pointer == .more || menuOpen
        moreButton.refreshAppearance()
    }
}
