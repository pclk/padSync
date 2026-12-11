import AppKit
import CoreGraphics
import QuartzCore
import SwiftUI

/// Native AppKit `NSScrollView` notebook canvas with `CATiledLayer` vector rendering for PDFKit
/// pages & canonical artifacts, plus CoreGraphics vector ink and live iPad stroke overlays.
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
            liveStrokesBySection: liveStrokesBySection
        )
        if abs(scroll.magnification - zoom) > 0.01 {
            scroll.magnification = zoom
        }
        if let target = scrollTarget, context.coordinator.lastScrollToken != target.token {
            context.coordinator.lastScrollToken = target.token
            if let y = column.yOffset(for: target.sectionId, innerOffsetY: CGFloat(target.offsetY)) {
                scroll.contentView.scroll(to: NSPoint(x: 0, y: max(0, y - 24)))
                scroll.reflectScrolledClipView(scroll.contentView)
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
                    let visibleY = scrollView.contentView.bounds.midY
                    if let secId = column.sectionId(at: visibleY), secId != self.lastReportedSection {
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

/// Vertical column of pages (`isFlipped = true`) inside the `NSScrollView`.
@MainActor
final class NotebookColumnView: NSView {
    override var isFlipped: Bool { true }

    private let horizontalPadding: CGFloat = 32
    private let verticalPadding: CGFloat = 28
    private let pageSpacing: CGFloat = 24
    private var pageViews: [String: SectionCanvasView] = [:]
    private var orderedIds: [String] = []

    func update(
        sections: [MacNotebookModel.SectionBundle],
        pdfDocuments: [String: CGPDFDocument],
        artifactDocuments: [String: CGPDFDocument],
        liveStrokesBySection: [String: [QuartzRenderer.StrokeSpec]]
    ) {
        let validIds = Set(sections.map(\.id))
        for (id, view) in pageViews where !validIds.contains(id) {
            view.removeFromSuperview()
            pageViews.removeValue(forKey: id)
        }

        orderedIds = sections.map(\.id)
        var y = verticalPadding
        var maxW: CGFloat = 1376

        for sec in sections {
            let w = CGFloat(sec.width)
            let h = CGFloat(sec.height)
            maxW = max(maxW, w)

            let view: SectionCanvasView
            if let existing = pageViews[sec.id] {
                view = existing
            } else {
                view = SectionCanvasView(frame: NSRect(x: horizontalPadding, y: y, width: w, height: h))
                addSubview(view)
                pageViews[sec.id] = view
            }

            let targetFrame = NSRect(x: horizontalPadding, y: y, width: w, height: h)
            if view.frame != targetFrame { view.frame = targetFrame }

            let pdfPage: CGPDFPage?
            let pdfTargetSize: CGSize
            if let ref = sec.pdfRef, let doc = pdfDocuments[ref.documentId], let p = doc.page(at: ref.page) {
                pdfPage = p
                pdfTargetSize = CGSize(width: ref.pdfWidth, height: ref.height)
            } else if let rev = sec.layoutRevision, let doc = artifactDocuments[rev], let p = doc.page(at: 1) {
                pdfPage = p
                pdfTargetSize = CGSize(width: w, height: h)
            } else {
                pdfPage = nil
                pdfTargetSize = CGSize(width: w, height: h)
            }

            view.configure(
                section: sec,
                pdfPage: pdfPage,
                pdfTargetSize: pdfTargetSize,
                liveStrokes: liveStrokesBySection[sec.id] ?? []
            )
            y += h + pageSpacing
        }

        let totalSize = NSSize(width: maxW + horizontalPadding * 2, height: max(800, y + verticalPadding))
        if frame.size != totalSize {
            frame.size = totalSize
        }
    }

    func yOffset(for sectionId: String, innerOffsetY: CGFloat) -> CGFloat? {
        guard let v = pageViews[sectionId] else { return nil }
        return v.frame.minY + innerOffsetY
    }

    func sectionId(at y: CGFloat) -> String? {
        for id in orderedIds {
            guard let v = pageViews[id] else { continue }
            if y >= v.frame.minY - pageSpacing && y <= v.frame.maxY + pageSpacing {
                return id
            }
        }
        return orderedIds.first
    }
}

/// One page in the native notebook column:
/// - Background `CATiledLayer` for crisp vector PDF / canonical artifact rendering at any zoom
/// - Foreground CoreGraphics layer for saved vector strokes, text boxes, images & live iPad strokes
@MainActor
final class SectionCanvasView: NSView {
    override var isFlipped: Bool { true }

    private let tiledView = TiledPDFPageView()
    private let inkView = SectionInkOverlayView()

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.backgroundColor = NSColor.white.cgColor
        layer?.cornerRadius = 6
        layer?.shadowColor = NSColor.black.cgColor
        layer?.shadowOpacity = 0.12
        layer?.shadowRadius = 8
        layer?.shadowOffset = CGSize(width: 0, height: -2)

        tiledView.frame = bounds
        tiledView.autoresizingMask = [.width, .height]
        addSubview(tiledView)

        inkView.frame = bounds
        inkView.autoresizingMask = [.width, .height]
        addSubview(inkView)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    func configure(
        section: MacNotebookModel.SectionBundle,
        pdfPage: CGPDFPage?,
        pdfTargetSize: CGSize,
        liveStrokes: [QuartzRenderer.StrokeSpec]
    ) {
        tiledView.setPDFPage(pdfPage, targetSize: pdfTargetSize, template: section.template)
        inkView.configure(
            strokes: section.strokes,
            liveStrokes: liveStrokes,
            texts: section.texts,
            images: section.images
        )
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

/// Foreground vector ink, text boxes, pasted images, and live iPad strokes.
@MainActor
private final class SectionInkOverlayView: NSView {
    override var isFlipped: Bool { true }
    override var isOpaque: Bool { false }

    private var strokes: [QuartzRenderer.StrokeSpec] = []
    private var liveStrokes: [QuartzRenderer.StrokeSpec] = []
    private var texts: [QuartzRenderer.TextBoxSpec] = []
    private var images: [QuartzRenderer.ImageSpec] = []

    func configure(
        strokes: [QuartzRenderer.StrokeSpec],
        liveStrokes: [QuartzRenderer.StrokeSpec],
        texts: [QuartzRenderer.TextBoxSpec],
        images: [QuartzRenderer.ImageSpec]
    ) {
        self.strokes = strokes
        self.liveStrokes = liveStrokes
        self.texts = texts
        self.images = images
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let ctx = NSGraphicsContext.current?.cgContext else { return }
        QuartzRenderer.drawImages(images, in: ctx)
        QuartzRenderer.drawTextBoxes(texts, in: ctx)
        QuartzRenderer.drawStrokes(strokes, in: ctx)
        if !liveStrokes.isEmpty {
            QuartzRenderer.drawStrokes(liveStrokes, in: ctx)
        }
    }
}
