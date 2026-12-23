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
    let folderMutedImg: CGImage?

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
                bookWhiteImg: renderSymbol("book", size: 11, weight: .regular, color: PadNS.textMuted, canvas: 13),
                folderMutedImg: renderSymbol("folder", size: 11, weight: .regular, color: PadNS.slate500, canvas: 13)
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
        let meta: String
        let location: String?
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
        let location: String?
        let activity: String?
    }

    let courses: [FolderItem]
    let plainFolders: [FolderItem]
    let notebooks: [NotebookItem]
    let order: [String]
    let isListView: Bool
    let searching: Bool
    let showEmptyState: Bool
    let showEmptyFolderNote: Bool
    let showShelf: Bool
    let countsText: String
    let countsAnySelected: Bool
    let selected: Set<String>
    let selecting: Bool
    let cut: Set<String>
    let dropTarget: String?
    let bottomPadding: CGFloat
    let folderID: String
    let isPlainFolder: Bool
    let hasNewNotebook: Bool

    /// A course's Overview starts at the same edge as its tabs and title.
    var isCourse: Bool { !folderID.isEmpty && !isPlainFolder && !searching }
}

struct LibraryGridCallbacks {
    let onClick: (String) -> Void
    let onDoubleClick: (String) -> Void
    let onToggle: (String) -> Void
    let onToggleSelectAll: () -> Void
    let onClearSelection: () -> Void
    let onSetSelection: (Set<String>, String?) -> Void
    let onOpenSources: (String) -> Void
    let onMoveItems: ([String], String) -> Void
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
        container.syncHostedViews(scrollY: container.scrollView.contentView.bounds.minY)
    }

    @MainActor
    final class Coordinator: NSObject {
        var folderKey: String?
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

/// Hosts `NSScrollView`, `headerHost`, `emptyHost`, and `shelfHost` as SIBLINGS so ZERO
/// `NSHostingView`s ever live inside `NSScrollView.documentView` — completely eliminating
/// AppKit/SwiftUI `boundsDidChange` layout invalidations during 120 Hz scrolling!
@MainActor
final class MacLibraryScrollContainer: NSView {
    override var isFlipped: Bool { true }

    let scrollView = NSScrollView()
    let doc: LibraryDocumentView
    private let headerController = NSHostingController(rootView: AnyView(EmptyView()))
    private let emptyController = NSHostingController(rootView: AnyView(EmptyView()))
    private let shelfController = NSHostingController(rootView: AnyView(EmptyView()))
    private var headerHost: NSView { headerController.view }
    private var emptyHost: NSView { emptyController.view }
    private var shelfHost: NSView { shelfController.view }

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
            let h = ceil(self.headerController.sizeThatFits(in: CGSize(width: width, height: 0)).height)
            self.lastHeaderH = h
            return h
        }
        doc.shelfHeightProvider = { [weak self] width in
            guard let self, self.showShelf else { return 0 }
            let h = ceil(self.shelfController.sizeThatFits(in: CGSize(width: width, height: 0)).height)
            self.lastShelfH = h
            return h
        }
        doc.emptyHeightProvider = { [weak self] innerWidth in
            guard let self, self.showEmpty else { return 0 }
            return ceil(self.emptyController.sizeThatFits(in: CGSize(width: innerWidth, height: .greatestFiniteMagnitude)).height)
        }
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
        headerController.rootView = AnyView(header.padControls())
        shelfController.rootView = AnyView(shelf.padControls())
        shelfHost.isHidden = !showShelf
        emptyController.rootView = AnyView(empty.padControls())
        emptyHost.isHidden = !showEmpty
    }

    func syncHostedViews(scrollY: CGFloat) {
        let w = bounds.width > 0 ? bounds.width : scrollView.contentView.bounds.width
        guard w > 0 else { return }

        // Position header sibling only while onscreen; hide completely once scrolled past!
        let headerOffscreen = scrollY >= lastHeaderH + 4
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

    private let thumbs: MacThumbnails
    var callbacks: LibraryGridCallbacks?
    var headerHeightProvider: ((CGFloat) -> CGFloat)?
    var shelfHeightProvider: ((CGFloat) -> CGFloat)?
    var emptyHeightProvider: ((CGFloat) -> CGFloat)?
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

    // Pure-CALayer notebook card interaction state (zero per-card NSViews or NSTrackingAreas!)
    private var hoveredNotebookId: String?
    private var pressedNotebook: (id: String, rect: CGRect, downPoint: CGPoint)?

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
    private var shelfHeight: CGFloat = 0
    private var contentX: CGFloat = 32
    private var contentW: CGFloat = 1088

    private var coursesLayout: GridSectionLayout?
    private var foldersLayout: GridSectionLayout?
    private var notebooksLayout: GridSectionLayout?

    private var listOriginY: CGFloat = 0
    private var listRowHeight: CGFloat = 48
    private var listTotalRows: Int = 0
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

        registerForDraggedTypes([.fileURL])
        addTrackingArea(NSTrackingArea(
            rect: .zero,
            options: [.mouseEnteredAndExited, .mouseMoved, .activeInKeyWindow, .inVisibleRect],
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
        for v in mountedHeadings.values { v.refreshAppearance() }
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
        if active, let hovered = hoveredNotebookId {
            mountedNotebooks[hovered]?.setHover(hovering: false, check: false, more: false, animated: false)
            hoveredNotebookId = nil
        }
        for v in mountedFolders.values { v.isLiveScrolling = active }
        for v in mountedCourses.values { v.isLiveScrolling = active }
        for v in mountedListRows.values { v.isLiveScrolling = active }
    }

    func handleContainerWidth(_ width: CGFloat, visibleRect: CGRect) {
        guard width > 0 else { return }
        // Taller at the same width: the layout holds, but more rows show.
        guard abs(width - containerWidth) > 0.5 else { syncVisibleViews(visibleRect: visibleRect); return }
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
        notebooksLayout = nil
        showCountsRow = false
        listTotalRows = 0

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
            if snap.isListView || snap.searching {
                showCountsRow = true
                countsRowY = cursorY + 16
                countsRowView.isHidden = false
                countsRowView.configure(
                    text: snap.countsText,
                    showCheckbox: snap.isListView,
                    selected: snap.countsAnySelected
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
                let totalH = CGFloat(total) * listRowHeight
                listCardContainer.isHidden = total == 0
                listCardContainer.frame = CGRect(x: contentX, y: listOriginY, width: innerW, height: totalH)
                cursorY = listOriginY + totalH
            } else {
                unmountListViews()
                listCardContainer.isHidden = true

                // Use the available content width, including when the sidebar is hidden.
                let spacing: CGFloat = 23
                let nbCols = LibraryGridMetrics.columns(width: w, count: snap.notebooks.count, inFolder: snap.isPlainFolder)
                let folderCols = LibraryGridMetrics.columns(width: w, count: max(3, snap.plainFolders.count))
                let courseCols = min(3, max(1, Int((innerW + spacing) / (284 + spacing))))
                let headingH: CGFloat = 32

                if !snap.courses.isEmpty {
                    let hY = cursorY + 20
                    let gY = hY + headingH + 12
                    let itemW = ((innerW - CGFloat(courseCols - 1) * spacing) / CGFloat(courseCols)).rounded(.down)
                    let layout = GridSectionLayout(
                        key: "courses", label: "Courses", count: snap.courses.count,
                        headingY: hY, gridOriginY: gY, cols: courseCols,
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
                    let itemW = ((innerW - CGFloat(folderCols - 1) * spacing) / CGFloat(folderCols)).rounded(.down)
                    let layout = GridSectionLayout(
                        key: "folders", label: "Folders", count: snap.plainFolders.count,
                        headingY: hY, gridOriginY: gY, cols: folderCols,
                        itemWidth: itemW, itemHeight: 68, spacing: spacing, contentX: contentX
                    )
                    foldersLayout = layout
                    cursorY = layout.endY
                }

                if !snap.notebooks.isEmpty {
                    let topPad: CGFloat = (snap.courses.isEmpty && snap.plainFolders.isEmpty) ? 20 : 32
                    let hY = cursorY + topPad
                    let gY = hY + headingH + 12
                    let itemW = ((innerW - CGFloat(nbCols - 1) * spacing) / CGFloat(nbCols)).rounded(.down)
                    let thumbH = LibraryGridMetrics.thumbnail(itemW)
                    let footerH: CGFloat = snap.searching ? 74 : 58
                    let itemH = thumbH + 1 + footerH
                    let layout = GridSectionLayout(
                        key: "notebooks", label: snap.hasNewNotebook ? "Other notebooks" : "Notebooks", count: snap.notebooks.count,
                        headingY: hY, gridOriginY: gY, cols: nbCols,
                        itemWidth: itemW, itemHeight: itemH, spacing: spacing, contentX: contentX
                    )
                    notebooksLayout = layout
                    cursorY = layout.endY
                    if !snap.folderID.isEmpty && layout.count % nbCols != 0 {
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

        syncVisibleViews(visibleRect: visibleRect, forceReconfigure: true)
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
    }

    private func syncGridViews(snap: LibraryGridSnapshot, minY: CGFloat, maxY: CGFloat, forceReconfigure: Bool) {
        // Headings
        var neededHeadings = Set<String>()
        let headingLayouts = [coursesLayout, foldersLayout, notebooksLayout].compactMap { $0 }
        for l in headingLayouts {
            if l.headingY + 32 >= minY && l.headingY <= maxY {
                neededHeadings.insert(l.key)
                let rect = CGRect(x: l.contentX, y: l.headingY, width: contentW, height: 32)
                if let existing = mountedHeadings[l.key] {
                    if existing.frame != rect { existing.frame = rect }
                    if forceReconfigure { existing.configure(label: l.label, count: l.count) }
                } else {
                    let v = headingPool.popLast() ?? GroupHeadingNSView()
                    v.onCreate = { [weak self] in self?.callbacks?.onCreate(l.key) }
                    v.configure(label: l.label, count: l.count)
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
                    v.isLiveScrolling = isLiveScrolling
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
                    v.isLiveScrolling = isLiveScrolling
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
        if let l = notebooksLayout {
            let range = l.visibleIndexRange(minY: minY, maxY: maxY)
            // First recycle out-of-range layers into the pool so newly visible cards reuse them immediately!
            if !mountedNotebooks.isEmpty {
                var visibleIds = Set<String>()
                visibleIds.reserveCapacity(range.count)
                for idx in range { visibleIds.insert(snap.notebooks[idx].id) }
                for (id, card) in mountedNotebooks where !visibleIds.contains(id) {
                    card.isHidden = true
                    card.resetForReuse()
                    if hoveredNotebookId == id { hoveredNotebookId = nil }
                    notebookPool.append(card)
                    mountedNotebooks.removeValue(forKey: id)
                }
            }

            let canvasLayer = contentCanvas.layer
            for idx in range {
                let item = snap.notebooks[idx]
                let rect = l.rect(for: idx)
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
            if !range.isEmpty {
                let preCount = l.cols * prefetchRows
                let aheadStart = range.upperBound
                let aheadEnd = min(snap.notebooks.count, aheadStart + preCount)
                if aheadStart < aheadEnd {
                    for idx in aheadStart..<aheadEnd {
                        let nb = snap.notebooks[idx]
                        if nb.cover == nil { thumbs.prefetch(nb.id, stamp: nb.stamp, kind: .card) }
                    }
                }
                let behindEnd = range.lowerBound
                let behindStart = max(0, behindEnd - preCount)
                if behindStart < behindEnd {
                    for idx in behindStart..<behindEnd {
                        let nb = snap.notebooks[idx]
                        if nb.cover == nil { thumbs.prefetch(nb.id, stamp: nb.stamp, kind: .card) }
                    }
                }
            }
        } else if !mountedNotebooks.isEmpty {
            for card in mountedNotebooks.values { card.isHidden = true; card.resetForReuse(); notebookPool.append(card) }
            mountedNotebooks.removeAll()
            hoveredNotebookId = nil
        }
    }

    private func syncListRows(snap: LibraryGridSnapshot, minY: CGFloat, maxY: CGFloat, forceReconfigure: Bool) {
        guard listTotalRows > 0 else { unmountListViews(); return }
        let firstIdx = max(0, Int(floor((minY - listOriginY) / listRowHeight)))
        let lastIdx = min(listTotalRows - 1, Int(floor((maxY - listOriginY) / listRowHeight)))
        guard firstIdx <= lastIdx else { unmountListViews(); return }

        let courseCount = snap.courses.count
        let folderCount = snap.plainFolders.count
        let foldersTotal = courseCount + folderCount

        var needed = Set<String>()
        for idx in firstIdx...lastIdx {
            let localY = CGFloat(idx) * listRowHeight
            let rect = CGRect(x: 0, y: localY, width: contentW, height: listRowHeight)
            let isLast = idx == listTotalRows - 1

            let rowData: ListRowNSView.RowData
            if idx < courseCount {
                let c = snap.courses[idx]
                rowData = .init(id: c.id, name: c.name, meta: c.meta, location: c.location, activity: c.activity, kind: .course, isFolder: true, courseCode: c.courseCode)
            } else if idx < foldersTotal {
                let f = snap.plainFolders[idx - courseCount]
                rowData = .init(id: f.id, name: f.name, meta: f.meta, location: f.location, activity: f.activity, kind: .folder, isFolder: true)
            } else {
                let nb = snap.notebooks[idx - foldersTotal]
                rowData = .init(id: nb.id, name: nb.title, meta: nb.meta, location: nb.location, activity: nil, kind: nb.isBook ? .book : .notebook, isFolder: false, stamp: nb.stamp, cover: nb.cover, onPad: nb.onPad)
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
                v.isLiveScrolling = isLiveScrolling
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

    // MARK: - O(1) Notebook Card Hit Testing, Hover, Drag, Marquee, and Context Menu

    private func hitNotebook(at pt: CGPoint) -> (item: LibraryGridSnapshot.NotebookItem, rect: CGRect, card: NotebookCardLayer)? {
        guard let snap = snapshot, !snap.isListView, let l = notebooksLayout else { return nil }
        guard pt.y >= l.gridOriginY, pt.y <= l.endY, pt.x >= l.contentX else { return nil }
        let colStride = l.itemWidth + l.spacing
        let col = Int(floor((pt.x - l.contentX) / colStride))
        let row = Int(floor((pt.y - l.gridOriginY) / l.rowStride))
        guard col >= 0, col < l.cols, row >= 0, row < l.rowCount else { return nil }
        let idx = row * l.cols + col
        guard idx >= 0, idx < snap.notebooks.count else { return nil }
        let rect = l.rect(for: idx)
        guard rect.contains(pt) else { return nil }
        let item = snap.notebooks[idx]
        guard let card = mountedNotebooks[item.id] else { return nil }
        return (item, rect, card)
    }

    override func mouseMoved(with event: NSEvent) {
        guard !isLiveScrolling else { return }
        let pt = convert(event.locationInWindow, from: nil)
        if let hit = hitNotebook(at: pt) {
            let local = CGPoint(x: pt.x - hit.rect.minX, y: pt.y - hit.rect.minY)
            if let prev = hoveredNotebookId, prev != hit.item.id {
                mountedNotebooks[prev]?.setHover(hovering: false, check: false, more: false, animated: true)
            }
            if hoveredNotebookId != hit.item.id {
                toolTip = hit.item.title
            }
            hoveredNotebookId = hit.item.id
            hit.card.setHover(
                hovering: true,
                check: hit.card.checkRect.contains(local),
                more: hit.card.moreRect.contains(local),
                animated: true
            )
        } else if let prev = hoveredNotebookId {
            mountedNotebooks[prev]?.setHover(hovering: false, check: false, more: false, animated: true)
            hoveredNotebookId = nil
            toolTip = nil
        }
    }

    override func mouseExited(with event: NSEvent) {
        if let prev = hoveredNotebookId {
            mountedNotebooks[prev]?.setHover(hovering: false, check: false, more: false, animated: true)
            hoveredNotebookId = nil
            toolTip = nil
        }
    }

    override func mouseDown(with event: NSEvent) {
        if event.modifierFlags.contains(.control) { rightMouseDown(with: event); return }
        let pt = convert(event.locationInWindow, from: nil)
        if pt.y < headerHeight || (pt.y >= shelfNaturalY && pt.y < shelfNaturalY + shelfHeight) {
            super.mouseDown(with: event)
            return
        }
        if let hit = hitNotebook(at: pt) {
            let local = CGPoint(x: pt.x - hit.rect.minX, y: pt.y - hit.rect.minY)
            if hit.card.isCheckVisible && hit.card.checkRect.contains(local) {
                callbacks?.onToggle(hit.item.id)
                return
            }
            if hit.card.moreRect.contains(local) {
                showItemMenu(for: hit.item.id, relativeTo: self, at: NSPoint(x: hit.rect.minX + hit.card.moreRect.minX, y: hit.rect.minY + hit.card.moreRect.maxY + 4))
                return
            }
            pressedNotebook = (hit.item.id, hit.rect, pt)
            if event.clickCount == 2 {
                callbacks?.onDoubleClick(hit.item.id)
            }
            return
        }
        marqueeOrigin = pt
        let additive = event.modifierFlags.contains(.command) || event.modifierFlags.contains(.shift)
        marqueeBase = additive ? (snapshot?.selected ?? []) : []
    }

    override func mouseDragged(with event: NSEvent) {
        if let pressed = pressedNotebook {
            let pt = convert(event.locationInWindow, from: nil)
            guard hypot(pt.x - pressed.downPoint.x, pt.y - pressed.downPoint.y) >= 6 else { return }
            pressedNotebook = nil
            let ids = callbacks?.onDragIds(pressed.id) ?? [pressed.id]
            let pbItem = NSPasteboardItem()
            pbItem.setString(LibraryDrag.prefix + ids.joined(separator: ","), forType: .string)
            let dragItem = NSDraggingItem(pasteboardWriter: pbItem)
            dragItem.setDraggingFrame(pressed.rect, contents: nil)
            beginDraggingSession(with: [dragItem], event: event, source: self)
            return
        }
        guard let start = marqueeOrigin, let snap = snapshot else {
            super.mouseDragged(with: event)
            return
        }
        let pt = convert(event.locationInWindow, from: nil)
        let dx = abs(pt.x - start.x), dy = abs(pt.y - start.y)
        guard dx >= 4 || dy >= 4 || !marqueeLayer.isHidden else { return }

        let r = CGRect(x: min(start.x, pt.x), y: min(start.y, pt.y), width: dx, height: dy)
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        marqueeLayer.isHidden = false
        marqueeLayer.frame = r
        CATransaction.commit()

        let hit = hitItemIds(in: r, snap: snap)
        callbacks?.onSetSelection(marqueeBase.union(hit), nil)
    }

    override func mouseUp(with event: NSEvent) {
        if let pressed = pressedNotebook {
            pressedNotebook = nil
            if event.clickCount == 1 {
                callbacks?.onClick(pressed.id)
            }
            return
        }
        if let start = marqueeOrigin {
            marqueeOrigin = nil
            if marqueeLayer.isHidden {
                let pt = convert(event.locationInWindow, from: nil)
                if hypot(pt.x - start.x, pt.y - start.y) < 4 {
                    callbacks?.onClearSelection()
                }
            } else {
                CATransaction.begin()
                CATransaction.setDisableActions(true)
                marqueeLayer.isHidden = true
                CATransaction.commit()
                if let first = snapshot?.selected.first {
                    callbacks?.onSetSelection(snapshot?.selected ?? [], first)
                }
            }
            return
        }
        super.mouseUp(with: event)
    }

    override func rightMouseDown(with event: NSEvent) {
        let pt = convert(event.locationInWindow, from: nil)
        if let hit = hitNotebook(at: pt) {
            showItemMenu(for: hit.item.id, relativeTo: self, at: pt)
        } else if let callbacks {
            PadContext.show(in: self, at: pt) { callbacks.onBuildPageMenu() }
        }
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
            let first = max(0, Int(floor(localMinY / listRowHeight)))
            let last = min(listTotalRows - 1, Int(floor(localMaxY / listRowHeight)))
            guard first <= last else { return [] }
            for i in first...last {
                if i < snap.order.count { hits.append(snap.order[i]) }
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
        if let l = notebooksLayout {
            for i in l.visibleIndexRange(minY: rect.minY, maxY: rect.maxY) where l.rect(for: i).intersects(rect) {
                hits.append(snap.notebooks[i].id)
            }
        }
        return hits
    }

    // MARK: - Drag & drop of PDF/EPUB files onto empty space

    override func draggingEntered(_ sender: any NSDraggingInfo) -> NSDragOperation {
        if hasFileURLs(sender.draggingPasteboard) {
            callbacks?.onFileDropTargeted(true)
            return .copy
        }
        return []
    }

    override func draggingExited(_ sender: (any NSDraggingInfo)?) {
        callbacks?.onFileDropTargeted(false)
    }

    override func performDragOperation(_ sender: any NSDraggingInfo) -> Bool {
        callbacks?.onFileDropTargeted(false)
        let urls = extractFileURLs(sender.draggingPasteboard)
        guard !urls.isEmpty else { return false }
        callbacks?.onImportFiles(urls, "")
        return true
    }

    // MARK: - Card interaction helpers called by child views

    func showItemMenu(for id: String, relativeTo anchor: NSView, at point: NSPoint? = nil) {
        guard let menu = callbacks?.onBuildItemMenu(id) else { return }
        let pt = point ?? NSPoint(x: 0, y: anchor.bounds.height + 4)
        PadContext.show(in: anchor, at: pt) { menu }
    }
}

// MARK: - Pasteboard helpers

private func hasFileURLs(_ pb: NSPasteboard) -> Bool {
    pb.canReadObject(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true])
}

private func extractFileURLs(_ pb: NSPasteboard) -> [URL] {
    (pb.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL]) ?? []
}

private extension LibraryDocumentView {
    func beginDrop(_ sender: any NSDraggingInfo, into itemId: String) -> NSDragOperation {
        let pb = sender.draggingPasteboard
        if extractLibraryDragIds(pb) != nil {
            callbacks?.onSetDropTarget(itemId)
            return .move
        }
        if hasFileURLs(pb) {
            callbacks?.onSetDropTarget(itemId)
            return .copy
        }
        return []
    }

    func acceptDrop(_ sender: any NSDraggingInfo, into itemId: String) -> Bool {
        callbacks?.onSetDropTarget(nil)
        let pb = sender.draggingPasteboard
        if let ids = extractLibraryDragIds(pb), !ids.isEmpty {
            callbacks?.onMoveItems(ids, itemId)
            return true
        }
        let urls = extractFileURLs(pb)
        if !urls.isEmpty {
            callbacks?.onImportFiles(urls, itemId)
            return true
        }
        return false
    }
}

private func extractLibraryDragIds(_ pb: NSPasteboard) -> [String]? {
    guard let s = pb.string(forType: .string) else { return nil }
    return LibraryDrag.ids(s)
}

@MainActor
private final class FlippedCanvasNSView: NSView {
    override var isFlipped: Bool { true }
}

// MARK: - Ultra-Fast Pure-CALayer Notebook Grid Card (ZERO NSViews!)

@MainActor
private final class NotebookCardLayer: CALayer {
    private var itemId: String = ""
    private var currentStamp: Int64 = -1
    private var currentCover: Int?
    private var requestGeneration: UInt64 = 0
    private var isSelectedCard = false
    private var isSelectingMode = false
    private var isHovering = false
    private var isHoveringCheck = false
    private var isHoveringMore = false
    private var hasLocation = false
    private var palette: ResolvedLibraryPalette?
    private var lastLayoutSize: CGSize = .zero

    private let ringLayer = CALayer()
    private let cardLayer = CALayer()
    private let borderLayer = CALayer()
    private let thumbClipLayer = CALayer()
    private let bindingLayer = CALayer()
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
    private let locationIconLayer = CALayer()
    private let locationTextLayer = CATextLayer()
    private let metaLayer = CATextLayer()

    private let moreLayer = CALayer()
    private let moreIconLayer = CALayer()

    private(set) var checkRect = CGRect.zero
    private(set) var moreRect = CGRect.zero
    var isCheckVisible: Bool { !checkLayer.isHidden }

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
        // The parent already clips the page and binding to the same rounded frame.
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
        bindingLayer.backgroundColor = NSColor(hex: 0x727DD6).cgColor
        bindingLayer.cornerRadius = 2
        thumbClipLayer.addSublayer(bindingLayer)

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

        locationIconLayer.contentsGravity = .resizeAspect
        locationIconLayer.isHidden = true
        cardLayer.addSublayer(locationIconLayer)

        locationTextLayer.font = Self.metaFont
        locationTextLayer.fontSize = 12
        locationTextLayer.truncationMode = .end
        locationTextLayer.isWrapped = false
        locationTextLayer.contentsScale = 2
        locationTextLayer.isHidden = true
        cardLayer.addSublayer(locationTextLayer)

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
        locationTextLayer.foregroundColor = p.slate500
        bookIconLayer.contents = p.bookWhiteImg
        locationIconLayer.contents = p.folderMutedImg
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
        let coverChanged = currentCover != item.cover || (item.cover != nil && titleLayer.string as? String != item.title)
        let idChanged = itemId != item.id || currentStamp != item.stamp || coverChanged
        currentCover = item.cover
        bindingLayer.isHidden = item.cover != nil
        coverTitle.isHidden = item.cover == nil
        if item.cover == nil {
            bindingLayer.backgroundColor = NSColor(hex: LibraryStyle.palette[LibraryPersonalization.index(item.id)]).cgColor
        }
        itemId = item.id
        currentStamp = item.stamp
        isSelectedCard = selected
        isSelectingMode = selecting
        let locChanged = hasLocation != (item.location != nil)
        hasLocation = item.location != nil

        titleLayer.string = item.title
        metaLayer.string = item.onPad ? "On iPad · " + item.meta : item.meta
        let bookChanged = isBookCard != item.isBook
        isBookCard = item.isBook
        bookBadgeLayer.isHidden = !item.isBook

        if let loc = item.location {
            locationIconLayer.isHidden = false
            locationTextLayer.isHidden = false
            locationTextLayer.string = loc
        } else {
            locationIconLayer.isHidden = true
            locationTextLayer.isHidden = true
        }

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
                coverTitle.string = item.title.isEmpty ? "Untitled notebook" : item.title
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

        if bounds.size != lastLayoutSize || locChanged || bookChanged || coverLayoutChanged {
            layoutSublayersForSize(bounds.size)
        }
    }

    private func layoutSublayersForSize(_ size: CGSize) {
        let w = size.width
        let h = size.height
        guard w > 0, h > 0 else { return }
        lastLayoutSize = size
        let localBounds = CGRect(origin: .zero, size: size)

        let thumbH = LibraryGridMetrics.thumbnail(w)
        cardLayer.frame = localBounds
        borderLayer.frame = localBounds
        ringLayer.frame = localBounds.insetBy(dx: -2, dy: -2)

        thumbClipLayer.frame = CGRect(x: 0, y: 0, width: w, height: thumbH)
        let page = CGRect(x: 0, y: 0, width: w, height: thumbH)
        thumbClipLayer.cornerRadius = 12
        thumbLayer.contentsRect = CGRect(x: 0, y: 0, width: 1, height: currentCover == nil ? min(1, thumbH / (w * 0.625)) : 1)
        if currentCover != nil {
            let size = min(32, thumbH * 0.15)
            coverTitle.fontSize = size
            coverTitle.frame = CGRect(x: w * 0.057, y: max(36, thumbH * 0.23), width: w * 0.49, height: size * 3.6)
        }
        shadowPath = CGPath(roundedRect: page, cornerWidth: 12, cornerHeight: 12, transform: nil)
        thumbLayer.frame = page
        bindingLayer.frame = CGRect(x: page.minX, y: page.minY, width: 9, height: page.height)
        selectedTintLayer.frame = thumbClipLayer.bounds
        hairlineLayer.frame = CGRect(x: 0, y: thumbH, width: w, height: 1)

        checkRect = CGRect(x: 10, y: 10, width: 24, height: 24)
        checkLayer.frame = checkRect
        let footerY = thumbH + 1 + 10
        let textW = max(20, w - 14 - 38)
        let bookInset: CGFloat = isBookCard ? 18 : 0
        bookBadgeLayer.frame = CGRect(x: 14, y: footerY + 2, width: 14, height: 16)
        titleLayer.frame = CGRect(x: 14 + bookInset, y: footerY, width: textW - bookInset, height: 20)
        if hasLocation {
            locationIconLayer.frame = CGRect(x: 14, y: footerY + 23, width: 13, height: 13)
            locationTextLayer.frame = CGRect(x: 31, y: footerY + 22, width: max(0, textW - 17), height: 15)
            metaLayer.frame = CGRect(x: 14, y: footerY + 39, width: textW, height: 15)
        } else {
            metaLayer.frame = CGRect(x: 14, y: footerY + 22, width: textW, height: 15)
        }

        moreRect = CGRect(x: w - 32 - 4, y: h - 32 - 8, width: 32, height: 32)
        moreLayer.frame = moreRect
    }

    private func updateInteractiveColors() {
        guard let p = palette else { return }
        borderLayer.borderColor = isSelectedCard ? p.brand500 : p.border
        let showCheck = isSelectedCard || isHovering || isSelectingMode
        checkLayer.isHidden = !showCheck
        checkLayer.backgroundColor = isSelectedCard ? p.accent : p.surface
        checkLayer.borderColor = isSelectedCard ? p.accent : (isHoveringCheck ? p.brand500 : p.borderStrong)
        checkIconLayer.isHidden = !isSelectedCard

        moreLayer.isHidden = !showCheck
        moreLayer.backgroundColor = isHoveringMore ? p.slate100 : p.clear
        moreIconLayer.contents = isHoveringMore ? p.ellipsisTextImg : p.ellipsisMutedImg

        shadowColor = isHovering ? p.shadowStrong : p.shadow
        shadowRadius = isHovering ? 6 : 1.5
        shadowOffset = CGSize(width: 0, height: isHovering ? 4 : 1)
    }

    func setHover(hovering: Bool, check: Bool, more: Bool, animated: Bool) {
        let hoverChanged = hovering != isHovering
        let subChanged = check != isHoveringCheck || more != isHoveringMore
        guard hoverChanged || subChanged else { return }
        isHovering = hovering
        isHoveringCheck = check
        isHoveringMore = more

        CATransaction.begin()
        if animated && hoverChanged {
            CATransaction.setAnimationDuration(0.12)
        } else {
            CATransaction.setDisableActions(true)
        }
        updateInteractiveColors()
        CATransaction.commit()
    }
}

// MARK: - Reusable AppKit Controls (SelectCheck, MoreButton, GroupHeading, CountsRow)

@MainActor
private final class SelectCheckNSButton: NSView {
    override var isFlipped: Bool { true }
    var onToggle: (() -> Void)?
    private var isSelected = false
    private var isVisible = false
    private var isHovering = false
    private let circleLayer = CALayer()
    private let iconView = NSImageView()

    override init(frame: NSRect) {
        super.init(frame: CGRect(x: 0, y: 0, width: 24, height: 24))
        wantsLayer = true
        circleLayer.frame = CGRect(x: 0, y: 0, width: 24, height: 24)
        circleLayer.cornerRadius = 12
        circleLayer.borderWidth = 1
        layer?.addSublayer(circleLayer)

        iconView.frame = CGRect(x: 5, y: 5, width: 14, height: 14)
        iconView.imageScaling = .scaleProportionallyDown
        let cfg = NSImage.SymbolConfiguration(pointSize: 10, weight: .bold)
        iconView.image = NSImage(systemSymbolName: "checkmark", accessibilityDescription: "Select")?.withSymbolConfiguration(cfg)
        iconView.contentTintColor = .white
        addSubview(iconView)

        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self, userInfo: nil))
        updateStyle()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    func configure(selected: Bool, visible: Bool) {
        isSelected = selected
        isVisible = visible
        toolTip = selected ? "Deselect" : "Select"
        updateStyle()
    }

    func refreshAppearance() { updateStyle() }

    private func updateStyle() {
        let shown = isSelected || isVisible
        isHidden = !shown
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        circleLayer.backgroundColor = PadNS.cgColor(isSelected ? PadNS.accent : PadNS.surface, for: self)
        circleLayer.borderColor = PadNS.cgColor(isSelected ? PadNS.accent : isHovering ? PadNS.brand500 : PadNS.borderStrong, for: self)
        CATransaction.commit()
        iconView.isHidden = !isSelected
    }

    override func mouseEntered(with event: NSEvent) { isHovering = true; updateStyle() }
    override func mouseExited(with event: NSEvent) { isHovering = false; updateStyle() }
    override func mouseDown(with event: NSEvent) { onToggle?() }
}

@MainActor
private final class MoreNSButton: NSView {
    override var isFlipped: Bool { true }
    var onPress: ((NSView) -> Void)?
    private var isHovering = false
    private let iconView = NSImageView()

    override init(frame: NSRect) {
        super.init(frame: CGRect(x: 0, y: 0, width: 32, height: 32))
        wantsLayer = true
        layer?.cornerRadius = 10
        layer?.cornerCurve = .continuous
        toolTip = "More actions"

        let cfg = NSImage.SymbolConfiguration(pointSize: 14, weight: .semibold)
        iconView.image = NSImage(systemSymbolName: "ellipsis", accessibilityDescription: "More actions")?.withSymbolConfiguration(cfg)
        iconView.imageScaling = .scaleProportionallyDown
        iconView.frame = CGRect(x: 6, y: 6, width: 20, height: 20)
        addSubview(iconView)

        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self, userInfo: nil))
        updateStyle()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    func refreshAppearance() { updateStyle() }

    private func updateStyle() {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        layer?.backgroundColor = isHovering ? PadNS.cgColor(PadNS.slate100, for: self) : NSColor.clear.cgColor
        CATransaction.commit()
        iconView.contentTintColor = isHovering ? PadNS.text : PadNS.textMuted
    }

    override func mouseEntered(with event: NSEvent) { isHovering = true; updateStyle() }
    override func mouseExited(with event: NSEvent) { isHovering = false; updateStyle() }
    override func mouseDown(with event: NSEvent) { onPress?(self) }
}

/// Draw directly in the recycled views. NSButton supplies focus, keyboard and accessibility.
@MainActor
private final class LibraryActionButton: NSButton {
    var filled = false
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
    var onCreate: (() -> Void)?
    private let create = LibraryActionButton(title: "", target: nil, action: nil)

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        titleLabel.font = .systemFont(ofSize: 16, weight: .semibold)
        titleLabel.textColor = PadNS.text
        addSubview(titleLabel)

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

    /// A group heading. No count beside it: totals are informational, not waiting for you (P-04).
    func configure(label: String, count: Int) {
        titleLabel.stringValue = label
        create.title = label == "Courses" ? "+  New course" : label == "Folders" ? "+  New folder" : "+  New notebook"
        needsLayout = true
    }

    @objc private func addItem() { onCreate?() }
    func refreshAppearance() { titleLabel.textColor = PadNS.text }
    override func layout() {
        super.layout()
        titleLabel.font = .systemFont(ofSize: 19, weight: .semibold)
        titleLabel.frame = CGRect(x: 0, y: 4, width: max(1, bounds.width - 140), height: 24)
        create.frame = CGRect(x: bounds.width - 136, y: 0, width: 136, height: 32)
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

    func configure(text: String, showCheckbox: Bool, selected: Bool) {
        check.isHidden = !showCheckbox
        if showCheckbox {
            check.configure(selected: selected, visible: true)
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
private class BaseCardNSView: NSView, NSDraggingSource {
    override var isFlipped: Bool { true }
    weak var docView: LibraryDocumentView?
    var itemId: String = ""
    var isSelectedCard = false
    var isSelectingMode = false
    var isCutCard = false
    var isDropTargetCard = false
    var isHovering = false
    var isLiveScrolling = false {
        didSet {
            if isLiveScrolling && isHovering {
                isHovering = false
                applyHoverState(animated: false)
            }
        }
    }

    // Subview frames are specified from the top, just like the document view.
    let cardContainer = FlippedCanvasNSView()
    let borderLayer = CALayer()
    let ringLayer = CALayer()
    private var dragDownPoint: CGPoint?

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

        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self, userInfo: nil))
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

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
        isHovering = false
        dragDownPoint = nil
        applyHoverState(animated: false)
    }

    func refreshAppearance() {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        cardContainer.layer?.backgroundColor = PadNS.cgColor(isDropTargetCard ? PadNS.brand50 : PadNS.surface, for: self)
        borderLayer.borderColor = PadNS.cgColor((isSelectedCard || isDropTargetCard) ? PadNS.brand500 : PadNS.border, for: self)
        ringLayer.borderColor = PadNS.cgColor(PadNS.brand500.withAlphaComponent(0.4), for: self)
        ringLayer.isHidden = !isSelectedCard
        layer?.shadowColor = PadNS.cgColor(isHovering ? PadNS.shadowStrong : PadNS.shadow, for: self)
        layer?.shadowOpacity = 1
        layer?.shadowRadius = isHovering ? 6 : 1.5
        layer?.shadowOffset = CGSize(width: 0, height: isHovering ? 4 : 1)
        alphaValue = isCutCard ? 0.5 : 1.0
        CATransaction.commit()
    }

    func applyHoverState(animated: Bool) {
        if animated {
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.12
                ctx.allowsImplicitAnimation = true
                updateHoverLayers()
            }
        } else {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            updateHoverLayers()
            CATransaction.commit()
        }
    }

    func updateHoverLayers() {
        layer?.shadowColor = PadNS.cgColor(isHovering ? PadNS.shadowStrong : PadNS.shadow, for: self)
        layer?.shadowRadius = isHovering ? 6 : 1.5
        layer?.shadowOffset = CGSize(width: 0, height: isHovering ? 4 : 1)
    }

    override func mouseEntered(with event: NSEvent) {
        guard !isLiveScrolling else { return }
        isHovering = true
        applyHoverState(animated: true)
    }

    override func mouseExited(with event: NSEvent) {
        guard isHovering else { return }
        isHovering = false
        applyHoverState(animated: true)
    }

    override func mouseDown(with event: NSEvent) {
        if event.modifierFlags.contains(.control) { rightMouseDown(with: event); return }
        dragDownPoint = convert(event.locationInWindow, from: nil)
        if event.clickCount == 2 {
            docView?.callbacks?.onDoubleClick(itemId)
        }
    }

    override func mouseDragged(with event: NSEvent) {
        guard let start = dragDownPoint else { return }
        let pt = convert(event.locationInWindow, from: nil)
        guard hypot(pt.x - start.x, pt.y - start.y) >= 6 else { return }
        dragDownPoint = nil
        let ids = docView?.callbacks?.onDragIds(itemId) ?? [itemId]
        let pbItem = NSPasteboardItem()
        pbItem.setString(LibraryDrag.prefix + ids.joined(separator: ","), forType: .string)
        let dragItem = NSDraggingItem(pasteboardWriter: pbItem)
        dragItem.setDraggingFrame(bounds, contents: nil)
        beginDraggingSession(with: [dragItem], event: event, source: self)
    }

    override func mouseUp(with event: NSEvent) {
        guard dragDownPoint != nil else { return }
        dragDownPoint = nil
        if event.clickCount == 1 {
            docView?.callbacks?.onClick(itemId)
        }
    }

    override func rightMouseDown(with event: NSEvent) {
        docView?.showItemMenu(for: itemId, relativeTo: self, at: convert(event.locationInWindow, from: nil))
    }

    func draggingSession(_ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext) -> NSDragOperation {
        context == .withinApplication ? .move : []
    }
}

// MARK: - Recycled Folder Grid Card (with Drop Target)

@MainActor
private final class FolderCardNSView: BaseCardNSView {
    private let iconTile = NSView()
    private let iconView = NSImageView()
    private let checkButton = SelectCheckNSButton()
    private let titleLabel = NSTextField(labelWithString: "")
    private let metaLabel = NSTextField(labelWithString: "")
    private let moreButton = MoreNSButton()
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

        checkButton.onToggle = { [weak self] in
            guard let self else { return }
            self.docView?.callbacks?.onToggle(self.itemId)
        }
        cardContainer.addSubview(checkButton)

        titleLabel.font = .systemFont(ofSize: 16, weight: .medium)
        titleLabel.lineBreakMode = .byTruncatingTail
        titleLabel.maximumNumberOfLines = 1
        cardContainer.addSubview(titleLabel)

        metaLabel.font = .systemFont(ofSize: 12)
        metaLabel.lineBreakMode = .byTruncatingTail
        metaLabel.maximumNumberOfLines = 1
        cardContainer.addSubview(metaLabel)

        moreButton.onPress = { [weak self] anchor in
            guard let self else { return }
            self.docView?.showItemMenu(for: self.itemId, relativeTo: anchor)
        }
        cardContainer.addSubview(moreButton)
        registerForDraggedTypes([.string, .fileURL])
    }

    func configure(item: LibraryGridSnapshot.FolderItem, selected: Bool, selecting: Bool, cut: Bool, dropTarget: Bool) {
        itemId = item.id
        isSelectedCard = selected
        isSelectingMode = selecting
        isCutCard = cut
        isDropTargetCard = dropTarget
        isActivity = item.activity != nil

        titleLabel.stringValue = item.name
        titleLabel.toolTip = item.name
        metaLabel.stringValue = item.activity ?? item.meta
        checkButton.configure(selected: selected, visible: isHovering || selecting)
        moreButton.isHidden = !isHovering && !selecting && !selected
        iconTile.alphaValue = (isHovering || selecting || selected) ? 0.35 : 1.0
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
        checkButton.frame = CGRect(x: 22, y: (h - 24) / 2, width: 24, height: 24)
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
        checkButton.refreshAppearance()
        moreButton.refreshAppearance()
    }

    override func updateHoverLayers() {
        super.updateHoverLayers()
        checkButton.configure(selected: isSelectedCard, visible: isHovering || isSelectingMode)
        moreButton.isHidden = !isHovering && !isSelectingMode && !isSelectedCard
        iconTile.alphaValue = (isHovering || isSelectingMode || isSelectedCard) ? 0.35 : 1.0
    }

    override func draggingEntered(_ sender: any NSDraggingInfo) -> NSDragOperation {
        docView?.beginDrop(sender, into: itemId) ?? []
    }

    override func draggingExited(_ sender: (any NSDraggingInfo)?) {
        docView?.callbacks?.onSetDropTarget(nil)
    }

    override func performDragOperation(_ sender: any NSDraggingInfo) -> Bool {
        docView?.acceptDrop(sender, into: itemId) ?? false
    }
}

// MARK: - Recycled Course Grid Card (with Sources Footer & Drop Target)

@MainActor
private final class CourseCardNSView: BaseCardNSView {
    private let iconTile = NSView()
    private let iconView = NSImageView()
    private let checkButton = SelectCheckNSButton()
    private let titleLabel = NSTextField(labelWithString: "")
    private let codeBg = CALayer()
    private let codeLabel = NSTextField(labelWithString: "")
    private let metaLabel = NSTextField(labelWithString: "")
    private let moreButton = MoreNSButton()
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

        checkButton.onToggle = { [weak self] in
            guard let self else { return }
            self.docView?.callbacks?.onToggle(self.itemId)
        }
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

        moreButton.onPress = { [weak self] anchor in
            guard let self else { return }
            self.docView?.showItemMenu(for: self.itemId, relativeTo: anchor)
        }
        cardContainer.addSubview(moreButton)

        cardContainer.layer?.addSublayer(dividerLayer)

        footerButton.onPress = { [weak self] in
            guard let self else { return }
            self.docView?.callbacks?.onOpenSources(self.itemId)
        }
        cardContainer.addSubview(footerButton)

        registerForDraggedTypes([.string, .fileURL])
    }

    func configure(item: LibraryGridSnapshot.FolderItem, selected: Bool, selecting: Bool, cut: Bool, dropTarget: Bool) {
        itemId = item.id
        isSelectedCard = selected
        isSelectingMode = selecting
        isCutCard = cut
        isDropTargetCard = dropTarget

        iconView.image = LibraryFolderIcon.image(item.courseCode)
        titleLabel.stringValue = item.name
        titleLabel.toolTip = item.name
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
        checkButton.configure(selected: selected, visible: isHovering || selecting)
        moreButton.isHidden = !isHovering && !selecting && !selected
        iconTile.alphaValue = (isHovering || selecting || selected) ? 0.35 : 1.0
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
        checkButton.frame = CGRect(x: 44, y: 43, width: 24, height: 24)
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
            let blended = PadNS.surface.blended(withFraction: 0.095, of: tint) ?? PadNS.surface
            cardContainer.layer?.backgroundColor = PadNS.cgColor(blended, for: self)
            if !isSelectedCard { borderLayer.borderColor = PadNS.cgColor(tint.withAlphaComponent(0.21), for: self) }
        }
        iconTile.layer?.backgroundColor = NSColor.clear.cgColor
        iconView.contentTintColor = nil
        titleLabel.textColor = PadNS.text
        codeLabel.textColor = tint
        checkButton.refreshAppearance()
        moreButton.refreshAppearance()
        footerButton.refreshAppearance()
    }

    override func updateHoverLayers() {
        super.updateHoverLayers()
        checkButton.configure(selected: isSelectedCard, visible: isHovering || isSelectingMode)
        moreButton.isHidden = !isHovering && !isSelectingMode && !isSelectedCard
        iconTile.alphaValue = (isHovering || isSelectingMode || isSelectedCard) ? 0.35 : 1.0
    }

    override func draggingEntered(_ sender: any NSDraggingInfo) -> NSDragOperation {
        docView?.beginDrop(sender, into: itemId) ?? []
    }

    override func draggingExited(_ sender: (any NSDraggingInfo)?) {
        docView?.callbacks?.onSetDropTarget(nil)
    }

    override func performDragOperation(_ sender: any NSDraggingInfo) -> Bool {
        docView?.acceptDrop(sender, into: itemId) ?? false
    }
}

@MainActor
private final class CourseFooterNSView: NSView {
    override var isFlipped: Bool { true }
    var onPress: (() -> Void)?
    private let iconView = NSImageView()
    private let label = NSTextField(labelWithString: "Sources and study pages")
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
private final class ListRowNSView: NSView, NSDraggingSource {
    override var isFlipped: Bool { true }
    enum Kind { case course, folder, notebook, book }
    struct RowData {
        let id: String
        let name: String
        let meta: String
        let location: String?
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
    var isLiveScrolling = false {
        didSet {
            if isLiveScrolling && isHovering { isHovering = false; refreshAppearance() }
        }
    }

    private var data: RowData?
    private var isSelectedRow = false
    private var isSelectingMode = false
    private var isCutRow = false
    private var isDropTargetRow = false
    private var isHovering = false
    private var dragDownPoint: CGPoint?

    private let checkButton = SelectCheckNSButton()
    private let iconTile = NSView()
    private let iconView = NSImageView()
    private let titleLabel = NSTextField(labelWithString: "")
    private let locationLabel = NSTextField(labelWithString: "")
    private let metaLabel = NSTextField(labelWithString: "")
    private let typeLabel = NSTextField(labelWithString: "")
    private let contentsLabel = NSTextField(labelWithString: "")
    private let sourcesButton = LibraryActionButton(title: "Sources", target: nil, action: nil)
    private let moreButton = MoreNSButton()
    private let dividerLayer = CALayer()

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true

        checkButton.onToggle = { [weak self] in
            guard let self, let id = self.data?.id else { return }
            self.docView?.callbacks?.onToggle(id)
        }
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

        locationLabel.font = .systemFont(ofSize: 12)
        locationLabel.lineBreakMode = .byTruncatingTail
        addSubview(locationLabel)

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

        moreButton.onPress = { [weak self] anchor in
            guard let self, let id = self.data?.id else { return }
            self.docView?.showItemMenu(for: id, relativeTo: anchor)
        }
        addSubview(moreButton)

        layer?.addSublayer(dividerLayer)
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self, userInfo: nil))
        registerForDraggedTypes([.string, .fileURL])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    @objc private func openSources() {
        guard let id = data?.id else { return }
        docView?.callbacks?.onOpenSources(id)
    }

    func resetForReuse() {
        isHovering = false
        dragDownPoint = nil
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
        if let loc = data.location {
            locationLabel.isHidden = false
            locationLabel.stringValue = "In \(loc)"
        } else {
            locationLabel.isHidden = true
        }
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
        checkButton.configure(selected: selected, visible: isHovering || selecting)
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
        if !locationLabel.isHidden {
            titleLabel.frame = CGRect(x: titleX, y: 10, width: titleW, height: 18)
            locationLabel.frame = CGRect(x: titleX, y: 30, width: titleW, height: 15)
        } else {
            titleLabel.frame = CGRect(x: titleX, y: (h - 18) / 2, width: titleW, height: 18)
        }

        CATransaction.begin()
        CATransaction.setDisableActions(true)
        dividerLayer.frame = CGRect(x: 0, y: h - 1, width: w, height: 1)
        CATransaction.commit()
    }

    func refreshAppearance() {
        let palette = docView?.palette
        let bgCG: CGColor
        if let palette {
            bgCG = (isSelectedRow || isDropTargetRow) ? palette.brand50 : (isHovering ? palette.slate50 : palette.clear)
        } else {
            let bg: NSColor = (isSelectedRow || isDropTargetRow) ? PadNS.brand50 : (isHovering ? PadNS.slate50 : .clear)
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
        locationLabel.textColor = PadNS.slate500
        metaLabel.textColor = (data?.activity != nil) ? PadNS.brand700 : PadNS.slate500
        checkButton.configure(selected: isSelectedRow, visible: isHovering || isSelectingMode)
        checkButton.refreshAppearance()
        moreButton.refreshAppearance()
    }

    override func mouseEntered(with event: NSEvent) {
        guard !isLiveScrolling else { return }
        isHovering = true
        refreshAppearance()
    }

    override func mouseExited(with event: NSEvent) {
        guard isHovering else { return }
        isHovering = false
        refreshAppearance()
    }

    override func mouseDown(with event: NSEvent) {
        if event.modifierFlags.contains(.control) { rightMouseDown(with: event); return }
        dragDownPoint = convert(event.locationInWindow, from: nil)
        if event.clickCount == 2, let id = data?.id {
            docView?.callbacks?.onDoubleClick(id)
        }
    }

    override func mouseDragged(with event: NSEvent) {
        guard let start = dragDownPoint, let id = data?.id else { return }
        let pt = convert(event.locationInWindow, from: nil)
        guard hypot(pt.x - start.x, pt.y - start.y) >= 6 else { return }
        dragDownPoint = nil
        let ids = docView?.callbacks?.onDragIds(id) ?? [id]
        let pbItem = NSPasteboardItem()
        pbItem.setString(LibraryDrag.prefix + ids.joined(separator: ","), forType: .string)
        let dragItem = NSDraggingItem(pasteboardWriter: pbItem)
        dragItem.setDraggingFrame(bounds, contents: nil)
        beginDraggingSession(with: [dragItem], event: event, source: self)
    }

    override func mouseUp(with event: NSEvent) {
        guard dragDownPoint != nil, let id = data?.id else { return }
        dragDownPoint = nil
        if event.clickCount == 1 {
            docView?.callbacks?.onClick(id)
        }
    }

    override func rightMouseDown(with event: NSEvent) {
        guard let id = data?.id else { return }
        docView?.showItemMenu(for: id, relativeTo: self, at: convert(event.locationInWindow, from: nil))
    }

    func draggingSession(_ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext) -> NSDragOperation {
        context == .withinApplication ? .move : []
    }

    override func draggingEntered(_ sender: any NSDraggingInfo) -> NSDragOperation {
        guard let data, data.isFolder else { return [] }
        return docView?.beginDrop(sender, into: data.id) ?? []
    }

    override func draggingExited(_ sender: (any NSDraggingInfo)?) {
        docView?.callbacks?.onSetDropTarget(nil)
    }

    override func performDragOperation(_ sender: any NSDraggingInfo) -> Bool {
        guard let data, data.isFolder else { return false }
        return docView?.acceptDrop(sender, into: data.id) ?? false
    }
}
