import AppKit
import CoreGraphics
import QuartzCore
import SwiftUI

/// Native AppKit `NSScrollView` notebook canvas with:
/// - Viewport page windowing (mounts `CATiledLayer` + ink views only for pages near the visible rect)
/// - `CATiledLayer` vector rendering for PDFKit pages & canonical artifacts off the main thread
/// - Split settled-ink vs. live-ink overlays so 60 Hz iPad strokes invalidate ONLY the single active
///   section's live overlay without touching settled strokes, decoded images, or other pages.
struct MacNotebookCanvas: NSViewRepresentable {
    let sections: [MacNotebookModel.SectionBundle]
    let pdfDocuments: [String: CGPDFDocument]
    let artifactDocuments: [String: CGPDFDocument]
    let liveStrokesBySection: [String: [QuartzRenderer.StrokeSpec]]
    let zoom: CGFloat
    let scrollTarget: ScrollTarget?
    let onVisibleSectionChanged: (String) -> Void

    struct ScrollTarget: Equatable {
        let sectionId: String
        let offsetY: Double
        let token: Int
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(onVisibleSectionChanged: onVisibleSectionChanged)
    }

    func makeNSView(context: Context) -> NSScrollView {
        let scroll = NSScrollView()
        scroll.hasVerticalScroller = true
        scroll.hasHorizontalScroller = true
        scroll.allowsMagnification = true
        scroll.minMagnification = 0.25
        scroll.maxMagnification = 4.0
        scroll.drawsBackground = true
        scroll.backgroundColor = NSColor.windowBackgroundColor

        let document = NotebookColumnView(frame: NSRect(x: 0, y: 0, width: 1440, height: 1200))
        scroll.documentView = document
        scroll.magnification = zoom

        scroll.contentView.postsBoundsChangedNotifications = true
        context.coordinator.observe(scrollView: scroll, column: document)
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        guard let column = scroll.documentView as? NotebookColumnView else { return }
        column.update(
            sections: sections,
            pdfDocuments: pdfDocuments,
            artifactDocuments: artifactDocuments,
            liveStrokesBySection: liveStrokesBySection,
            visibleRect: scroll.documentVisibleRect
        )
        if abs(scroll.magnification - zoom) > 0.01 {
            scroll.magnification = zoom
        }
        if let target = scrollTarget, context.coordinator.lastScrollToken != target.token {
            context.coordinator.lastScrollToken = target.token
            if let y = column.yOffset(for: target.sectionId, innerOffsetY: CGFloat(target.offsetY)) {
                scroll.contentView.scroll(to: NSPoint(x: 0, y: max(0, y - 24)))
                scroll.reflectScrolledClipView(scroll.contentView)
                column.updateVisibleWindow(scroll.documentVisibleRect)
            }
        }
    }

    @MainActor
    final class Coordinator: NSObject {
        private let onVisibleSectionChanged: (String) -> Void
        nonisolated(unsafe) private var observer: NSObjectProtocol?
        weak var column: NotebookColumnView?
        var lastScrollToken: Int = -1
        private var lastReportedSection: String?

        init(onVisibleSectionChanged: @escaping (String) -> Void) {
            self.onVisibleSectionChanged = onVisibleSectionChanged
        }

        func observe(scrollView: NSScrollView, column: NotebookColumnView) {
            self.column = column
            observer = NotificationCenter.default.addObserver(
                forName: NSView.boundsDidChangeNotification,
                object: scrollView.contentView,
                queue: .main
            ) { [weak self, weak scrollView] _ in
                MainActor.assumeIsolated {
                    guard let self, let scrollView, let column = self.column else { return }
                    let visible = scrollView.documentVisibleRect
                    column.updateVisibleWindow(visible)
                    if let secId = column.sectionId(at: visible.midY), secId != self.lastReportedSection {
                        self.lastReportedSection = secId
                        self.onVisibleSectionChanged(secId)
                    }
                }
            }
        }

        deinit {
            if let observer { NotificationCenter.default.removeObserver(observer) }
        }
    }
}

/// Vertical column of pages (`isFlipped = true`) inside the `NSScrollView` with viewport windowing.
@MainActor
final class NotebookColumnView: NSView {
    override var isFlipped: Bool { true }

    private let horizontalPadding: CGFloat = 32
    private let verticalPadding: CGFloat = 28
    private let pageSpacing: CGFloat = 24
    /// Extra vertical margin above/below the visible rect to keep pages pre-mounted for smooth scrolling.
    private let windowBuffer: CGFloat = 1600

    private var sectionsById: [String: MacNotebookModel.SectionBundle] = [:]
    private var orderedIds: [String] = []
    private var sectionFrames: [String: NSRect] = [:]
    private var pdfDocuments: [String: CGPDFDocument] = [:]
    private var artifactDocuments: [String: CGPDFDocument] = [:]
    private var liveStrokesBySection: [String: [QuartzRenderer.StrokeSpec]] = [:]

    private(set) var mountedPageViews: [String: SectionCanvasView] = [:]

    func update(
        sections: [MacNotebookModel.SectionBundle],
        pdfDocuments: [String: CGPDFDocument],
        artifactDocuments: [String: CGPDFDocument],
        liveStrokesBySection: [String: [QuartzRenderer.StrokeSpec]],
        visibleRect: NSRect
    ) {
        self.pdfDocuments = pdfDocuments
        self.artifactDocuments = artifactDocuments
        self.liveStrokesBySection = liveStrokesBySection

        var byId: [String: MacNotebookModel.SectionBundle] = [:]
        byId.reserveCapacity(sections.count)
        var frames: [String: NSRect] = [:]
        frames.reserveCapacity(sections.count)
        var ids: [String] = []
        ids.reserveCapacity(sections.count)

        var y = verticalPadding
        var maxW: CGFloat = 1376

        for sec in sections {
            let w = CGFloat(sec.width)
            let h = CGFloat(sec.height)
            maxW = max(maxW, w)
            byId[sec.id] = sec
            ids.append(sec.id)
            frames[sec.id] = NSRect(x: horizontalPadding, y: y, width: w, height: h)
            y += h + pageSpacing
        }

        sectionsById = byId
        orderedIds = ids
        sectionFrames = frames

        let totalSize = NSSize(width: maxW + horizontalPadding * 2, height: max(800, y + verticalPadding))
        if frame.size != totalSize {
            frame.size = totalSize
        }

        updateVisibleWindow(visibleRect)
    }

    /// Mounts only sections intersecting the buffered viewport (or the first few pages before layout settles).
    func updateVisibleWindow(_ visibleRect: NSRect) {
        let effectiveVisible: NSRect
        if visibleRect.height <= 1 {
            effectiveVisible = NSRect(x: 0, y: 0, width: max(1440, bounds.width), height: 2200)
        } else {
            effectiveVisible = visibleRect.insetBy(dx: 0, dy: -windowBuffer)
        }

        var wanted = Set<String>()
        for id in orderedIds {
            guard let f = sectionFrames[id] else { continue }
            if f.intersects(effectiveVisible) || !(liveStrokesBySection[id]?.isEmpty ?? true) {
                wanted.insert(id)
            }
        }

        // Unmount pages outside the viewport window.
        for (id, view) in mountedPageViews where !wanted.contains(id) {
            view.removeFromSuperview()
            mountedPageViews.removeValue(forKey: id)
        }

        // Mount & configure visible pages; unchanged settled layers skip redraws in O(1).
        for id in orderedIds where wanted.contains(id) {
            guard let sec = sectionsById[id], let targetFrame = sectionFrames[id] else { continue }
            let view: SectionCanvasView
            if let existing = mountedPageViews[id] {
                view = existing
            } else {
                view = SectionCanvasView(frame: targetFrame)
                addSubview(view)
                mountedPageViews[id] = view
            }
            if view.frame != targetFrame { view.frame = targetFrame }

            let pdfPage: CGPDFPage?
            let pdfTargetSize: CGSize
            if let ref = sec.pdfRef, let doc = pdfDocuments[ref.documentId], let p = doc.page(at: ref.page) {
                pdfPage = p
                pdfTargetSize = CGSize(width: ref.pdfWidth, height: ref.height)
            } else if let rev = sec.layoutRevision, let doc = artifactDocuments[rev], let p = doc.page(at: 1) {
                pdfPage = p
                pdfTargetSize = CGSize(width: targetFrame.width, height: targetFrame.height)
            } else {
                pdfPage = nil
                pdfTargetSize = CGSize(width: targetFrame.width, height: targetFrame.height)
            }

            view.configure(
                section: sec,
                pdfPage: pdfPage,
                pdfTargetSize: pdfTargetSize,
                liveStrokes: liveStrokesBySection[id] ?? []
            )
        }
    }

    func yOffset(for sectionId: String, innerOffsetY: CGFloat) -> CGFloat? {
        guard let f = sectionFrames[sectionId] else { return nil }
        return f.minY + innerOffsetY
    }

    func sectionId(at y: CGFloat) -> String? {
        for id in orderedIds {
            guard let f = sectionFrames[id] else { continue }
            if y >= f.minY - pageSpacing && y <= f.maxY + pageSpacing {
                return id
            }
        }
        return orderedIds.first
    }
}

/// One page in the native notebook column:
/// - Background `CATiledLayer` for crisp vector PDF / canonical artifact rendering at any zoom
/// - Middle settled-ink view (redraws ONLY when saved strokes/texts/images change)
/// - Top live-ink view (redraws ONLY when this specific page has active iPad strokes)
@MainActor
final class SectionCanvasView: NSView {
    override var isFlipped: Bool { true }

    private let tiledView = TiledPDFPageView()
    private let settledInkView = SectionSettledInkView()
    private let liveInkView = SectionLiveInkView()

    /// Exposed for unit tests to verify settled ink is not invalidated by live stroke updates.
    var settledRedrawRequests: Int { settledInkView.redrawRequests }
    var liveRedrawRequests: Int { liveInkView.redrawRequests }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.backgroundColor = NSColor.white.cgColor
        layer?.cornerRadius = 6
        layer?.shadowColor = NSColor.black.cgColor
        layer?.shadowOpacity = 0.12
        layer?.shadowRadius = 8
        layer?.shadowOffset = CGSize(width: 0, height: -2)

        for child in [tiledView, settledInkView, liveInkView] {
            child.frame = bounds
            child.autoresizingMask = [.width, .height]
            addSubview(child)
        }
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    func configure(
        section: MacNotebookModel.SectionBundle,
        pdfPage: CGPDFPage?,
        pdfTargetSize: CGSize,
        liveStrokes: [QuartzRenderer.StrokeSpec]
    ) {
        tiledView.setPDFPage(pdfPage, targetSize: pdfTargetSize, template: section.template)
        settledInkView.configure(
            settledKey: section.settledKey,
            compiledStrokes: section.compiledStrokes,
            texts: section.texts,
            images: section.images
        )
        liveInkView.configure(liveStrokes: liveStrokes)
    }
}

/// Hardware-tiled vector PDF / paper layer using `CATiledLayer` (draws off the main thread).
private final class TiledPDFPageView: NSView, CALayerDelegate {
    override var isFlipped: Bool { true }

    final class NoFadeTiledLayer: CATiledLayer {
        override class func fadeDuration() -> CFTimeInterval { 0 }
    }

    private final class RenderState: @unchecked Sendable {
        let lock = NSLock()
        var pdfPage: CGPDFPage?
        var targetSize: CGSize = .zero
        var template: String = "dots"
    }

    private let state = RenderState()
    private var lastPagePtr: UnsafeMutableRawPointer?
    private var lastTemplate: String = ""

    override func makeBackingLayer() -> CALayer {
        let layer = NoFadeTiledLayer()
        layer.tileSize = CGSize(width: 512, height: 512)
        layer.levelsOfDetail = 6
        layer.levelsOfDetailBias = 3
        layer.isGeometryFlipped = true
        layer.delegate = self
        return layer
    }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    @MainActor
    func setPDFPage(_ page: CGPDFPage?, targetSize: CGSize, template: String) {
        let ptr = page.map { Unmanaged.passUnretained($0).toOpaque() }
        if ptr == lastPagePtr && template == lastTemplate { return }
        lastPagePtr = ptr
        lastTemplate = template

        state.lock.lock()
        state.pdfPage = page
        state.targetSize = targetSize
        state.template = template
        state.lock.unlock()
        layer?.setNeedsDisplay()
    }

    nonisolated func draw(_ layer: CALayer, in ctx: CGContext) {
        state.lock.lock()
        let page = state.pdfPage
        let targetSize = state.targetSize
        let template = state.template
        state.lock.unlock()

        let bounds = layer.bounds
        if let page {
            ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
            ctx.fill(bounds)
            QuartzRenderer.drawPDFPage(page, in: ctx, targetWidth: targetSize.width, targetHeight: targetSize.height)
        } else {
            QuartzRenderer.drawPaper(in: ctx, width: bounds.width, height: bounds.height, template: template)
        }
    }
}

/// Settled vector ink, text boxes, and cached pasted images. Skips redraw when `settledKey` is unchanged.
@MainActor
private final class SectionSettledInkView: NSView {
    override var isFlipped: Bool { true }
    override var isOpaque: Bool { false }

    private var lastSettledKey: String = ""
    private var compiledStrokes: [QuartzRenderer.CompiledStroke] = []
    private var texts: [QuartzRenderer.TextBoxSpec] = []
    private var images: [QuartzRenderer.ImageSpec] = []
    private(set) var redrawRequests: Int = 0

    func configure(
        settledKey: String,
        compiledStrokes: [QuartzRenderer.CompiledStroke],
        texts: [QuartzRenderer.TextBoxSpec],
        images: [QuartzRenderer.ImageSpec]
    ) {
        guard settledKey != lastSettledKey else { return }
        lastSettledKey = settledKey
        self.compiledStrokes = compiledStrokes
        self.texts = texts
        self.images = images
        redrawRequests += 1
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let ctx = NSGraphicsContext.current?.cgContext else { return }
        if !images.isEmpty { QuartzRenderer.drawImages(images, in: ctx) }
        if !texts.isEmpty { QuartzRenderer.drawTextBoxes(texts, in: ctx) }
        if !compiledStrokes.isEmpty { QuartzRenderer.drawCompiledStrokes(compiledStrokes, in: ctx) }
    }
}

/// Lightweight overlay for active 60 Hz iPad live strokes on this single section.
@MainActor
private final class SectionLiveInkView: NSView {
    override var isFlipped: Bool { true }
    override var isOpaque: Bool { false }

    private var liveStrokes: [QuartzRenderer.StrokeSpec] = []
    private(set) var redrawRequests: Int = 0

    func configure(liveStrokes: [QuartzRenderer.StrokeSpec]) {
        guard liveStrokes != self.liveStrokes else { return }
        self.liveStrokes = liveStrokes
        redrawRequests += 1
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        guard !liveStrokes.isEmpty, let ctx = NSGraphicsContext.current?.cgContext else { return }
        QuartzRenderer.drawStrokes(liveStrokes, in: ctx)
    }
}
