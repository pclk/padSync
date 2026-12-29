import AppKit
import CoreGraphics
import PadData
import PadModel
import QuartzCore
import SwiftUI

/// AppKit normally keeps the previous horizontal scroll origin after a change of
/// magnification. A page smaller than the viewport should always sit in its centre.
final class NotebookClipView: NSClipView {
    override func constrainBoundsRect(_ proposedBounds: NSRect) -> NSRect {
        var result = super.constrainBoundsRect(proposedBounds)
        if let documentView, result.width >= documentView.frame.width {
            result.origin.x = documentView.frame.midX - result.width / 2
        }
        return result
    }
}

/// Native AppKit `NSScrollView` notebook canvas engineered for 120 Hz scrolling on image-heavy PDFs:
/// - **Serialized two-tier `MacPDFPageCache`**: Fast 0.5x previews + quantized Retina bitmaps cached
///   in RAM across view recycling, with strict per-`CGPDFDocument` locking (no `CATiledLayer` races,
///   no checkerboard pop-in, no garbled/inverted image tiles).
/// - **Deep-zoom viewport-clipped upgrade on settle**: Smooth GPU texture scaling while zooming or
///   scrolling; after zoom settles above full-page pixel budget, renders a crisp visible-rect overlay.
/// - **O(log N) binary-search viewport windowing + view reuse pool + directional prefetch**.
/// - **Off-main-thread settled-ink caching + split live-ink overlay** so pages with thousands of
///   strokes or pasted PNGs never stall scroll frames, and 60 Hz iPad ink touches only the active page.
/// - **Non-fighting magnification & debounced section reporting** so pinch-zoom and fast scrolling
///   never trigger SwiftUI layout feedback loops or scroll-position snap-back.
struct MacNotebookCanvas: NSViewRepresentable {
    let sections: [MacNotebookModel.SectionBundle]
    var sectionsRevision: Int = 0
    let pdfDocuments: [String: CGPDFDocument]
    let artifactDocuments: [String: CGPDFDocument]
    var documentsRevision: Int = 0
    let liveStrokesBySection: [String: [QuartzRenderer.StrokeSpec]]
    var screen: [String: CGRect] = [:]
    let zoom: CGFloat
    var fitsWidth = false
    let scrollTarget: ScrollTarget?
    var following = false
    var marker: ContextMarker = .none
    var onColumn: (NotebookColumnView) -> Void = { _ in }
    let onVisibleSectionChanged: (String) -> Void
    var onZoomChanged: (CGFloat) -> Void = { _ in }
    /// The open book's pages at the top of the window, as they come and go.
    var onReading: (NotebookColumnView.Reading?) -> Void = { _ in }
    /// The person scrolled the Mac themselves (a trackpad or wheel scroll, not a jump): following
    /// pauses (P-22).
    var onUserScroll: (Bool) -> Void = { _ in }

    enum ContextMarker: Equatable {
        case none
        case pages(Set<String>)
        case passage(String, CGRect)
        case all
        case screen(remote: Bool)
    }

    static let jumpInset: CGFloat = 24

    struct ScrollTarget: Equatable {
        let sectionId: String
        let offsetY: Double
        let token: Int
        var stamp: Int64?
        var direct = false
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(
            initialZoom: zoom,
            onVisibleSectionChanged: onVisibleSectionChanged,
            onZoomChanged: onZoomChanged
        )
    }

    func makeNSView(context: Context) -> NSScrollView {
        let scroll = NSScrollView()
        scroll.contentView = NotebookClipView()
        scroll.hasVerticalScroller = true
        scroll.hasHorizontalScroller = true
        scroll.allowsMagnification = true
        scroll.minMagnification = 0.15
        scroll.maxMagnification = 4.0
        scroll.drawsBackground = true
        // The desk behind the pages (`--color-canvas`): light grey, black in dark mode, as on the web.
        scroll.backgroundColor = NSColor(name: nil) { a in
            a.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? NSColor(hex: 0x0E0F12) : NSColor(hex: 0xE9EBEF)
        }
        scroll.wantsLayer = true

        let document = NotebookColumnView(frame: NSRect(x: 0, y: 0, width: 1440, height: 1200))
        document.registerForDraggedTypes([.fileURL, .png, .tiff, .init("public.jpeg"), .string, .rtf])
        scroll.documentView = document
        onColumn(document)
        scroll.magnification = zoom

        scroll.contentView.postsBoundsChangedNotifications = true
        context.coordinator.observe(scrollView: scroll, column: document)
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        guard let column = scroll.documentView as? NotebookColumnView else { return }
        context.coordinator.onVisibleSectionChanged = onVisibleSectionChanged
        context.coordinator.onZoomChanged = onZoomChanged
        context.coordinator.onUserScroll = onUserScroll

        let backingScale = scroll.window?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2.0
        let usesRevisions = (sectionsRevision != 0 || documentsRevision != 0)
        let structureChanged: Bool
        if usesRevisions {
            structureChanged = context.coordinator.lastSectionsRevision != sectionsRevision
                || context.coordinator.lastDocumentsRevision != documentsRevision
        } else {
            structureChanged = column.needsFullUpdate(
                sections: sections,
                pdfDocCount: pdfDocuments.count,
                artifactDocCount: artifactDocuments.count
            )
        }

        if structureChanged || !context.coordinator.hasInitializedColumn {
            context.coordinator.hasInitializedColumn = true
            context.coordinator.lastSectionsRevision = sectionsRevision
            context.coordinator.lastDocumentsRevision = documentsRevision
            let moved = column.update(
                sections: sections,
                pdfDocuments: pdfDocuments,
                artifactDocuments: artifactDocuments,
                liveStrokesBySection: liveStrokesBySection,
                visibleRect: scroll.documentVisibleRect,
                magnification: scroll.magnification,
                backingScale: backingScale
            )
            // The line you're reading stays where it is when one above it opens or closes.
            if abs(moved) > 0.5, !following || scrollTarget?.stamp == nil {
                context.coordinator.move(scroll, y: scroll.contentView.bounds.minY + moved)
            }
        } else {
            column.updateLiveStrokes(liveStrokesBySection)
        }
        context.coordinator.onReading = onReading
        context.coordinator.report(column.reading())

        // Only push external zoom changes (toolbar +/- buttons) into NSScrollView; never overwrite
        // active trackpad pinch magnification or snap zoom back mid-scroll.
        if !context.coordinator.isLiveMagnifying, abs(zoom - context.coordinator.lastExternalZoom) > 0.0001 {
            context.coordinator.lastExternalZoom = zoom
            if abs(scroll.magnification - zoom) > 0.0001 {
                let clip = scroll.contentView
                let top = clip.bounds.minY
                scroll.magnification = zoom
                if fitsWidth {
                    // Anchor the top line instead of zooming around the viewport centre.
                    var bounds = clip.bounds
                    bounds.origin = CGPoint(x: 0, y: top)
                    clip.scroll(to: clip.constrainBoundsRect(bounds).origin)
                    scroll.reflectScrolledClipView(clip)
                }
                context.coordinator.scheduleSettleRefresh(for: scroll)
            }
        }

        column.setMarker(marker)
        let coordinator = context.coordinator
        if !following || scrollTarget?.stamp == nil {
            coordinator.stopPlayback()
            column.updateIndicators(screen: screen)
        }
        guard let target = scrollTarget,
              let y = column.yOffset(for: target.sectionId, innerOffsetY: target.offsetY) else { return }
        // An artifact can finish after the last iPad sample. Re-anchor only if the page actually moved.
        let viewport = scroll.documentVisibleRect.size
        let reflowed = (structureChanged && (following || target.stamp == nil) && coordinator.lastTargetY != y)
            || (target.stamp == nil && coordinator.lastViewport != viewport && !coordinator.isLiveMagnifying)
        coordinator.lastViewport = viewport
        guard coordinator.lastScrollToken != target.token || reflowed else { return }
        if reflowed { coordinator.stopPlayback() }
        coordinator.lastTargetY = y
        coordinator.lastScrollToken = target.token
        if let stamp = target.stamp {
            if following {
                coordinator.follow(scroll, y: y - Self.jumpInset, stamp: stamp, viewport: column.documentViewport(screen), direct: target.direct)
            }
        } else {
            coordinator.stopPlayback()
            coordinator.move(scroll, y: y - Self.jumpInset)
        }
    }

    static func dismantleNSView(_ scroll: NSScrollView, coordinator: Coordinator) {
        coordinator.stopPlayback()
    }

    @MainActor
    final class Coordinator: NSObject {
        private var playback = NotebookFollow()
        private var link: CADisplayLink?
        private var directUntil = 0.0
        private weak var scrollView: NSScrollView?

        func follow(_ scroll: NSScrollView, y: CGFloat, stamp: Int64, viewport: CGRect?, direct: Bool) {
            guard !isLiveScrolling, !isLiveMagnifying else { return }
            scrollView = scroll
            settleTask?.cancel()
            sectionReportTask?.cancel()
            lastReportedSection = nil
            let rect = scroll.documentVisibleRect
            let now = CACurrentMediaTime()
            directUntil = direct ? now + 0.04 : 0
            playback.receive(y: y, stamp: stamp, now: now, current: rect.minY, screen: rect.height, viewport: viewport, direct: direct)
            guard link == nil, !playback.finished else { return }
            let display = scroll.displayLink(target: self, selector: #selector(tick(_:)))
            display.preferredFrameRateRange = CAFrameRateRange(minimum: 30, maximum: 120, preferred: 120)
            link = display
            display.add(to: .main, forMode: .common)
        }

        @objc private func tick(_ display: CADisplayLink) {
            guard let scrollView else { return stopPlayback() }
            if let y = playback.position(at: display.targetTimestamp) {
                move(scrollView, y: y)
                column?.displayViewport(playback.viewport)
            }
            // Keep one display link alive across consecutive local samples.
            if playback.finished && display.targetTimestamp >= directUntil {
                link?.invalidate()
                link = nil
                scheduleSettleRefresh(for: scrollView)
            }
        }

        func move(_ scroll: NSScrollView, y: CGFloat) {
            let clip = scroll.contentView
            var bounds = clip.bounds
            bounds.origin.y = y
            let point = clip.constrainBoundsRect(bounds).origin
            guard point != clip.bounds.origin else { return }
            clip.scroll(to: point)
            scroll.reflectScrolledClipView(clip)
        }

        func stopPlayback() {
            link?.invalidate()
            link = nil
            playback = NotebookFollow()
        }

        var onVisibleSectionChanged: (String) -> Void
        var onZoomChanged: (CGFloat) -> Void
        var onUserScroll: (Bool) -> Void = { _ in }
        var onReading: (NotebookColumnView.Reading?) -> Void = { _ in }
        private var reading: NotebookColumnView.Reading?
        func report(_ next: NotebookColumnView.Reading?) {
            guard next != reading else { return }
            reading = next
            onReading(next)
        }
        nonisolated(unsafe) private var observers: [NSObjectProtocol] = []
        weak var column: NotebookColumnView?
        var lastTargetY: CGFloat?
        var lastViewport: CGSize?
        var lastScrollToken: Int = -1
        var lastSectionsRevision: Int = -1
        var lastDocumentsRevision: Int = -1
        var hasInitializedColumn: Bool = false
        var lastExternalZoom: CGFloat
        var isLiveScrolling: Bool = false
        var isLiveMagnifying: Bool = false
        private var lastReportedSection: String?
        private var sectionReportTask: Task<Void, Never>?
        private var settleTask: Task<Void, Never>?

        init(
            initialZoom: CGFloat,
            onVisibleSectionChanged: @escaping (String) -> Void,
            onZoomChanged: @escaping (CGFloat) -> Void
        ) {
            self.lastExternalZoom = initialZoom
            self.onVisibleSectionChanged = onVisibleSectionChanged
            self.onZoomChanged = onZoomChanged
        }

        func observe(scrollView: NSScrollView, column: NotebookColumnView) {
            self.column = column
            let nc = NotificationCenter.default

            observers.append(nc.addObserver(
                forName: NSView.boundsDidChangeNotification,
                object: scrollView.contentView,
                queue: .main
            ) { [weak self, weak scrollView] _ in
                MainActor.assumeIsolated {
                    guard let self, let scrollView, let column = self.column else { return }
                    let visible = scrollView.documentVisibleRect
                    let backingScale = scrollView.window?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2.0
                    column.handleViewportChange(
                        visibleRect: visible,
                        magnification: scrollView.magnification,
                        backingScale: backingScale,
                        isLiveScrolling: self.isLiveScrolling || self.link != nil,
                        isLiveMagnifying: self.isLiveMagnifying
                    )
                    self.report(column.reading())
                    guard self.link == nil else { return }
                    self.scheduleSectionReport(for: scrollView)
                    if !self.isLiveScrolling && !self.isLiveMagnifying {
                        self.scheduleSettleRefresh(for: scrollView)
                    }
                }
            })

            observers.append(nc.addObserver(
                forName: NSScrollView.willStartLiveScrollNotification,
                object: scrollView,
                queue: .main
            ) { [weak self] _ in
                MainActor.assumeIsolated {
                    self?.stopPlayback()
                    self?.lastReportedSection = nil
                    self?.isLiveScrolling = true
                    self?.settleTask?.cancel()
                    self?.onUserScroll(true)
                }
            })

            observers.append(nc.addObserver(
                forName: NSScrollView.didEndLiveScrollNotification,
                object: scrollView,
                queue: .main
            ) { [weak self, weak scrollView] _ in
                MainActor.assumeIsolated {
                    guard let self, let scrollView else { return }
                    self.isLiveScrolling = false
                    self.onUserScroll(false)
                    self.flushSectionReport(for: scrollView)
                    self.runSettleRefresh(for: scrollView)
                }
            })

            observers.append(nc.addObserver(
                forName: NSScrollView.willStartLiveMagnifyNotification,
                object: scrollView,
                queue: .main
            ) { [weak self] _ in
                MainActor.assumeIsolated {
                    self?.stopPlayback()
                    self?.isLiveMagnifying = true
                    self?.settleTask?.cancel()
                }
            })

            observers.append(nc.addObserver(
                forName: NSScrollView.didEndLiveMagnifyNotification,
                object: scrollView,
                queue: .main
            ) { [weak self, weak scrollView] _ in
                MainActor.assumeIsolated {
                    guard let self, let scrollView else { return }
                    self.isLiveMagnifying = false
                    let mag = max(scrollView.minMagnification, min(scrollView.maxMagnification, scrollView.magnification))
                    self.lastExternalZoom = mag
                    self.onZoomChanged(mag)
                    self.runSettleRefresh(for: scrollView)
                }
            })
        }

        private func scheduleSectionReport(for scrollView: NSScrollView) {
            sectionReportTask?.cancel()
            sectionReportTask = Task { [weak self, weak scrollView] in
                try? await Task.sleep(for: .milliseconds(120))
                guard !Task.isCancelled, let self, let scrollView else { return }
                self.flushSectionReport(for: scrollView)
            }
        }

        private func flushSectionReport(for scrollView: NSScrollView) {
            sectionReportTask?.cancel()
            sectionReportTask = nil
            guard let column else { return }
            let visible = scrollView.documentVisibleRect
            if let secId = column.sectionId(at: visible.midY), secId != lastReportedSection {
                lastReportedSection = secId
                onVisibleSectionChanged(secId)
            }
        }

        func scheduleSettleRefresh(for scrollView: NSScrollView) {
            settleTask?.cancel()
            settleTask = Task { [weak self, weak scrollView] in
                try? await Task.sleep(for: .milliseconds(40))
                guard !Task.isCancelled, let self, let scrollView else { return }
                self.runSettleRefresh(for: scrollView)
            }
        }

        private func runSettleRefresh(for scrollView: NSScrollView) {
            settleTask?.cancel()
            settleTask = nil
            guard let column else { return }
            let backingScale = scrollView.window?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2.0
            column.settleVisiblePages(
                visibleRect: scrollView.documentVisibleRect,
                magnification: scrollView.magnification,
                backingScale: backingScale
            )
        }

        deinit {
            sectionReportTask?.cancel()
            settleTask?.cancel()
            for obs in observers {
                NotificationCenter.default.removeObserver(obs)
            }
        }
    }
}

/// Vertical column of pages (`isFlipped = true`) inside the `NSScrollView` with binary-search
/// viewport windowing, view recycling, and directional PDF prefetching.
@MainActor
final class NotebookColumnView: NSView, NSMenuItemValidation {
    weak var editor: MacNotebookEditor?
    override var acceptsFirstResponder: Bool { editor != nil }
    override var undoManager: UndoManager? {
        guard let editor else { return super.undoManager }
        return editor.available ? editor.history : nil
    }

    // The mounted pages are drawing layers. Route only clicks in the notebook to its responder.
    override func hitTest(_ point: NSPoint) -> NSView? {
        let hit = super.hitTest(point)
        return editor != nil && hit != nil ? self : hit
    }

    func target(at p: CGPoint) -> MacNotebookEditor.Target? {
        guard let (id, page) = mountedPageViews.first(where: { $0.value.frame.contains(p) }) else { return nil }
        return .init(page: id, point: page.convert(p, from: self), width: page.bounds.width)
    }

    func pasteTarget() -> MacNotebookEditor.Target? {
        let regions = viewport().regions
        if let target = editor?.insertion, regions[target.page]?.contains(target.point) == true { return target }
        // A stale click on a scrolled-away page must not swallow a paste.
        guard let (id, area) = regions.max(by: { $0.value.height < $1.value.height }),
              let width = sectionFrames[id]?.width else { return nil }
        return .init(page: id, point: CGPoint(x: area.midX, y: area.midY), width: width)
    }

    func object(at target: MacNotebookEditor.Target) -> NotebookObject? {
        sectionsById[target.page]?.objects.last { $0.frame.contains(target.point) }
    }

    /// Opens or closes a page's drop-down (MacNotebookModel.toggle).
    var toggleLine: ((Int, String) -> Void)?
    var loadReply: ((MacNotebookModel.SectionBundle) async -> LayoutArtifact?)?
    private var reply: (section: String, revision: String?, key: String, host: NSHostingView<QuestionPreview>, ratio: CGFloat?)?

    private func closeReply() {
        reply?.host.removeFromSuperview()
        reply = nil
    }

    private func press(_ line: PageOpening.Line, on id: String) {
        let same = reply?.section == id && reply?.key == line.key
        closeReply()
        guard !same, let page = sectionsById[id] else { return }
        guard line.previewsReply, let scroll = enclosingScrollView, let loadReply else {
            toggleLine?(line.n, id)
            return
        }
        let card = QuestionPreview(line: line, written: page.hiding.contains(line.n), load: {
            await loadReply(page)
        }, expand: { [weak self] in
            self?.closeReply()
            guard let current = self?.sectionsById[id], current.layoutRevision == page.layoutRevision,
                  current.lines.contains(where: { $0.key == line.key && !$0.open }) else { return }
            self?.toggleLine?(line.n, id)
        }, close: { [weak self] in self?.closeReply() }, fitted: { [weak self] ratio in
            guard self?.reply?.section == id, self?.reply?.key == line.key else { return }
            self?.reply?.ratio = ratio
            self?.placeReply()
        })
        let host = NSHostingView(rootView: card)
        host.sizingOptions = []
        host.wantsLayer = true
        host.layer?.cornerRadius = 12
        host.layer?.masksToBounds = true
        host.layer?.borderWidth = 1
        host.layer?.borderColor = NSColor.separatorColor.cgColor
        reply = (id, page.layoutRevision, line.key, host, nil)
        scroll.addSubview(host)
        placeReply()
    }

    /// Above the clip view so that reading and scrolling the answer never resize the document.
    private func placeReply() {
        guard let reply else { return }
        guard let scroll = enclosingScrollView, let section = sectionsById[reply.section],
              section.layoutRevision == reply.revision, let origin = sectionFrames[section.id]?.origin,
              let line = section.lines.first(where: { $0.key == reply.key && !$0.open }) else { return closeReply() }
        let anchor = line.replyAnchor(in: section.lines).offsetBy(dx: origin.x, dy: origin.y)
        guard visibleRect.intersects(anchor) else { return closeReply() }
        let column = CGRect(origin: origin, size: CGSize(width: FoldSheet.column(of: section.entity.data), height: section.height))
        let scale = scroll.magnification
        let up = CGAffineTransform(scaleX: scale, y: scale)
        let box = QuestionPreview.frame(anchor: anchor.applying(up), column: column.applying(up),
                                        screen: visibleRect.applying(up).insetBy(dx: 8, dy: 8), ratio: reply.ratio)
        reply.host.frame = convert(box.applying(up.inverted()), to: scroll)
    }

    var resizeSpace: ((PageOpening.Divider, String, Double?) -> Void)?
    private var spacingDrag: (page: String, divider: PageOpening.Divider, start: CGFloat)?
    private let guide = NSView()

    private func spacingDelta(_ event: NSEvent) -> Double {
        guard let drag = spacingDrag, let page = sectionsById[drag.page] else { return 0 }
        let delta = convert(event.locationInWindow, from: nil).y - drag.start
        return max(-drag.divider.space, (delta / page.writingLineHeight).rounded() * page.writingLineHeight)
    }

    /// A page's drop-down whose line is at a point, unless something placed on the page is over it.
    private func line(at p: CGPoint) -> (page: String, line: PageOpening.Line)? {
        guard editor?.crop == nil, let target = target(at: p), object(at: target) == nil,
              let line = sectionsById[target.page]?.lines.last(where: {
                  CGRect(x: $0.x, y: $0.y, width: $0.w, height: $0.h).insetBy(dx: -4, dy: -4).contains(target.point)
              }) else { return nil }
        return (target.page, line)
    }

    /// The open book's pages at the top of the window, whose bar shows there (NotebookBookBar).
    struct Reading: Equatable {
        let section: String
        let line: PageOpening.Line
        /// The pages in view, by their place among the opening's.
        let now: Set<Int>
    }

    func reading() -> Reading? {
        let top = visibleRect.minY, reach = top + 52
        guard let id = sectionId(at: reach), let frame = sectionFrames[id],
              let line = sectionsById[id]?.lines.last(where: { $0.wide && $0.open && frame.minY + $0.top <= top && frame.minY + $0.top + $0.height > reach }) else { return nil }
        // Two across: the row whose half is past the top.
        let rows = Set(line.pages.map(\.y)).sorted(), y = visibleRect.midY - frame.minY - line.top
        let at = rows.last { $0 <= y } ?? rows.first
        return Reading(section: id, line: line, now: Set(line.pages.indices.filter { line.pages[$0].y == at }))
    }

    override func mouseDown(with event: NSEvent) {
        if event.modifierFlags.contains(.control) { rightMouseDown(with: event); return }
        let point = convert(event.locationInWindow, from: nil)
        if editor?.available == true, let t = target(at: point), let page = sectionsById[t.page],
           abs(t.point.x - FoldSheet.column(of: page.entity.data) - 18) <= 22,
           let d = page.dividers.first(where: { abs($0.y - t.point.y) <= 22 }) {
            if event.clickCount == 2 { resizeSpace?(d, t.page, nil) }
            else { spacingDrag = (t.page, d, point.y) }
            return
        }
        if let (page, line) = line(at: point) {
            if event.clickCount == 1 { press(line, on: page) }
            return
        }
        editor?.mouseDown(convert(event.locationInWindow, from: nil), double: event.clickCount == 2)
    }

    override func mouseDragged(with event: NSEvent) {
        if let drag = spacingDrag, let frame = sectionFrames[drag.page] {
            guide.frame = NSRect(x: frame.minX, y: frame.minY + drag.divider.y + spacingDelta(event), width: frame.width, height: 2)
            guide.wantsLayer = true
            guide.layer?.backgroundColor = NSColor.systemIndigo.cgColor
            if guide.superview == nil { addSubview(guide) }
            return
        }
        editor?.mouseDragged(convert(event.locationInWindow, from: nil))
    }

    override func mouseUp(with event: NSEvent) {
        if let drag = spacingDrag {
            let delta = spacingDelta(event)
            spacingDrag = nil
            guide.removeFromSuperview()
            if delta != 0 { resizeSpace?(drag.divider, drag.page, delta) }
            return
        }
        editor?.mouseUp()
    }

    override func draggingEntered(_ sender: any NSDraggingInfo) -> NSDragOperation {
        draggingUpdated(sender)
    }

    override func draggingUpdated(_ sender: any NSDraggingInfo) -> NSDragOperation {
        guard editor?.available == true, sender.draggingSourceOperationMask.contains(.copy),
              target(at: convert(sender.draggingLocation, from: nil)) != nil else { return [] }
        return .copy
    }

    override func performDragOperation(_ sender: any NSDraggingInfo) -> Bool {
        guard let editor, editor.available, let target = target(at: convert(sender.draggingLocation, from: nil))
        else { return false }
        editor.insertion = target
        return editor.paste(sender.draggingPasteboard)
    }

    @objc func paste(_ sender: Any?) { editor?.paste() }
    @objc func copy(_ sender: Any?) { editor?.copy() }
    @objc func cut(_ sender: Any?) { editor?.copy(cut: true) }
    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        guard let editor, editor.available else { return false }
        return item.action == #selector(paste(_:)) ? pasteTarget() != nil : editor.selection != nil
    }

    override func rightMouseDown(with event: NSEvent) {
        guard let editor, editor.available else { return }
        let point = convert(event.locationInWindow, from: nil)
        editor.mouseDown(point, double: false, menu: true)
        let canInsert = pasteTarget() != nil
        PadContext.show(in: self, at: point) {
            if let selected = editor.selection {
                if selected.image != nil {
                    Button("View Image") { editor.previewPicture() }
                    Button("Crop Image") { editor.beginCrop() }
                } else { Button("Edit Text…") { editor.editText() } }
                Button("Cut") { editor.copy(cut: true) }
                Button("Copy") { editor.copy() }
                Button("Duplicate") { editor.duplicate() }
                Button("Delete", role: .destructive) { editor.deleteSelection() }
                Divider()
            }
            Group {
                Button("Paste Here") { editor.paste() }
                Button("Add Text Box…") { editor.addText() }
                Button("Insert Image…") { editor.choosePicture() }
            }.disabled(!canInsert)
        }
    }

    override func keyDown(with event: NSEvent) {
        guard let editor, !editor.processing, editor.selection != nil else { super.keyDown(with: event); return }
        let step: CGFloat = event.modifierFlags.contains(.shift) ? 10 : 1
        switch event.keyCode {
        case 53: editor.escape()
        case 49 where editor.selection?.image != nil: editor.previewPicture()
        case 51, 117: editor.deleteSelection()
        case 36, 76:
            if editor.crop != nil { editor.applyCrop() }
            else if editor.selection?.image != nil { editor.beginCrop() }
            else { editor.editText() }
        case 123: editor.nudge(dx: -step, dy: 0)
        case 124: editor.nudge(dx: step, dy: 0)
        case 125: editor.nudge(dx: 0, dy: step)
        case 126: editor.nudge(dx: 0, dy: -step)
        default: super.keyDown(with: event)
        }
    }

    override var isFlipped: Bool { true }

    private let horizontalPadding: CGFloat = 32
    private let verticalPadding: CGFloat = 28
    private let pageSpacing: CGFloat = 24
    /// Minimum vertical buffer above/below the visible rect to keep pages pre-mounted.
    private let windowBuffer: CGFloat = 1400
    /// Velocity threshold (in document points/sec) above which sharp renders defer until scroll slows.
    private let fastScrollVelocityThreshold: CGFloat = 3200
    private let maxReusePoolSize = 12

    let pdfCache: MacPDFPageCache

    private var sectionsById: [String: MacNotebookModel.SectionBundle] = [:]
    private var orderedIds: [String] = []
    private var sectionFrames: [String: NSRect] = [:]
    private var sectionMinYs: [CGFloat] = []
    private var sectionMaxYs: [CGFloat] = []
    private var pdfDocs: [String: SendablePDFDoc] = [:]
    private var artifactDocs: [String: SendablePDFDoc] = [:]
    private var liveStrokesBySection: [String: [QuartzRenderer.StrokeSpec]] = [:]

    private(set) var mountedPageViews: [String: SectionCanvasView] = [:]
    private var screen: [String: CGRect] = [:]

    func documentViewport(_ regions: [String: CGRect]) -> CGRect? {
        var rect = CGRect.null
        for (id, region) in regions {
            guard let frame = sectionFrames[id] else { continue }
            rect = rect.union(region.offsetBy(dx: frame.minX, dy: frame.minY))
        }
        return rect.isNull ? nil : rect
    }

    func displayViewport(_ rect: CGRect?) {
        updateIndicators(screen: rect.map { viewport(in: $0).regions } ?? [:])
    }

    func updateIndicators(screen: [String: CGRect]) {
        guard self.screen != screen else { return }
        let previous = self.screen
        self.screen = screen
        let visible = visibleRect
        for (id, view) in mountedPageViews where previous[id] != screen[id] {
            updateMarker(id: id, page: view, visible: visible)
        }
    }

    private var reusePool: [SectionCanvasView] = []
    private var prefetchTokens: [String: MacPDFPageCache.RenderToken] = [:]

    private var lastVisibleMidY: CGFloat?
    private var lastScrollTime: CFAbsoluteTime = 0
    private var scrollingDown: Bool = true
    private var scrollVelocityPtPerSec: CGFloat = 0
    private var lastMagnification: CGFloat = 0.72
    private var lastBackingScale: CGFloat = 2.0

    init(frame frameRect: NSRect, pdfCache: MacPDFPageCache = .shared) {
        self.pdfCache = pdfCache
        super.init(frame: frameRect)
        wantsLayer = true
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    func needsFullUpdate(sections: [MacNotebookModel.SectionBundle], pdfDocCount: Int, artifactDocCount: Int) -> Bool {
        if sections.count != orderedIds.count { return true }
        if pdfDocCount != pdfDocs.count || artifactDocCount != artifactDocs.count { return true }
        for (idx, sec) in sections.enumerated() {
            if orderedIds[idx] != sec.id { return true }
            if let existing = sectionsById[sec.id] {
                if existing.settledKey != sec.settledKey || existing.height != sec.height || existing.pdfRef != sec.pdfRef || existing.lines != sec.lines {
                    return true
                }
            } else {
                return true
            }
        }
        return false
    }

    /// Returns how far what's at the top of the window moved, where a page's lines opened or closed.
    @discardableResult
    func update(
        sections: [MacNotebookModel.SectionBundle],
        pdfDocuments: [String: CGPDFDocument],
        artifactDocuments: [String: CGPDFDocument],
        liveStrokesBySection: [String: [QuartzRenderer.StrokeSpec]],
        visibleRect: NSRect,
        magnification: CGFloat = 1.0,
        backingScale: CGFloat = 2.0
    ) -> CGFloat {
        let reading = readingPlace(visibleRect.minY, turnedIn: sections)
        self.pdfDocs = wrapDocuments(pdfDocuments, reusing: self.pdfDocs)
        self.artifactDocs = wrapDocuments(artifactDocuments, reusing: self.artifactDocs)
        self.liveStrokesBySection = liveStrokesBySection
        self.lastMagnification = magnification
        self.lastBackingScale = backingScale

        var byId: [String: MacNotebookModel.SectionBundle] = [:]
        byId.reserveCapacity(sections.count)
        var frames: [String: NSRect] = [:]
        frames.reserveCapacity(sections.count)
        var ids: [String] = []
        ids.reserveCapacity(sections.count)
        var minYs: [CGFloat] = []
        minYs.reserveCapacity(sections.count)
        var maxYs: [CGFloat] = []
        maxYs.reserveCapacity(sections.count)

        var y = verticalPadding
        var maxW: CGFloat = 1376

        for sec in sections {
            let w = CGFloat(sec.width)
            let h = CGFloat(sec.height)
            maxW = max(maxW, w)
            byId[sec.id] = sec
            ids.append(sec.id)
            let f = NSRect(x: horizontalPadding, y: y, width: w, height: h)
            frames[sec.id] = f
            minYs.append(f.minY)
            maxYs.append(f.maxY)
            y += h + pageSpacing
        }

        sectionsById = byId
        orderedIds = ids
        sectionFrames = frames
        sectionMinYs = minYs
        sectionMaxYs = maxYs

        let totalSize = NSSize(width: maxW + horizontalPadding * 2, height: max(800, y + verticalPadding))
        if frame.size != totalSize {
            frame.size = totalSize
        }

        updateVisibleWindow(
            visibleRect,
            magnification: magnification,
            backingScale: backingScale,
            isFastScrolling: false,
            isLiveMagnifying: false
        )
        return reading.map { place(of: $0) - visibleRect.minY } ?? 0
    }

    private struct Place { let section: String, owner: String, y: Double }

    /// What's kept at the top of the window, when a page's lines up to there are about to change.
    private func readingPlace(_ top: CGFloat, turnedIn next: [MacNotebookModel.SectionBundle]) -> Place? {
        guard top > verticalPadding, let id = sectionId(at: top), let frame = sectionFrames[id], let here = orderedIds.firstIndex(of: id), here < next.count,
              next.prefix(here + 1).contains(where: { page in sectionsById[page.id].map { $0.artifactKey != page.artifactKey } ?? false }) else { return nil }
        let y = Double(top - frame.minY)
        let at = y > 0 ? sectionsById[id]?.opening?.locate(y) : nil
        return Place(section: id, owner: at?.owner ?? "", y: at?.y ?? y)
    }

    private func place(of place: Place) -> CGFloat {
        guard let frame = sectionFrames[place.section] else { return visibleRect.minY }
        guard place.y > 0, let opening = sectionsById[place.section]?.opening else { return frame.minY + place.y }
        if let y = opening.place(place.owner, place.y) { return frame.minY + y }
        // It was on what just closed: the line it's behind comes to the top.
        let line = sectionsById[place.section]?.lines.last { FoldRow.id(section: place.section, key: $0.key) == place.owner }
        return frame.minY + (line.map { $0.y - 70 } ?? 0)
    }

    /// O(K) update path when only 60 Hz iPad live strokes change — skips layout and PDF layers completely.
    func updateLiveStrokes(_ next: [String: [QuartzRenderer.StrokeSpec]]) {
        guard next != liveStrokesBySection else { return }
        let oldKeys = Set(liveStrokesBySection.keys)
        let newKeys = Set(next.keys)
        liveStrokesBySection = next
        for id in oldKeys.union(newKeys) {
            if let view = mountedPageViews[id] {
                view.updateLiveStrokes(next[id] ?? [])
            }
        }
    }

    func handleViewportChange(
        visibleRect: NSRect,
        magnification: CGFloat,
        backingScale: CGFloat,
        isLiveScrolling: Bool,
        isLiveMagnifying: Bool
    ) {
        let now = CFAbsoluteTimeGetCurrent()
        let midY = visibleRect.midY
        if let prevY = lastVisibleMidY {
            let dt = now - lastScrollTime
            let dy = midY - prevY
            if abs(dy) > 1 {
                scrollingDown = dy >= 0
            }
            if dt > 0.001 && dt < 0.25 {
                let instant = abs(dy) / CGFloat(dt)
                scrollVelocityPtPerSec = scrollVelocityPtPerSec * 0.65 + instant * 0.35
            } else if dt >= 0.25 {
                scrollVelocityPtPerSec = 0
            }
        }
        lastVisibleMidY = midY
        lastScrollTime = now
        lastMagnification = magnification
        lastBackingScale = backingScale

        let isFast = isLiveScrolling && scrollVelocityPtPerSec > fastScrollVelocityThreshold
        updateVisibleWindow(
            visibleRect,
            magnification: magnification,
            backingScale: backingScale,
            isFastScrolling: isFast,
            isLiveMagnifying: isLiveMagnifying
        )
    }

    /// Mounts only sections intersecting the buffered viewport (O(log N) lookup + view reuse).
    func updateVisibleWindow(
        _ visibleRect: NSRect,
        magnification: CGFloat? = nil,
        backingScale: CGFloat? = nil,
        isFastScrolling: Bool = false,
        isLiveMagnifying: Bool = false
    ) {
        placeReply()
        let mag = magnification ?? lastMagnification
        let backing = backingScale ?? lastBackingScale
        let effectiveScale = max(0.5, mag * backing)
        let targetScale = MacPDFPageCache.quantizedScale(for: effectiveScale)

        let rawVisible: NSRect
        let bufferedVisible: NSRect
        if visibleRect.height <= 1 {
            rawVisible = NSRect(x: 0, y: 0, width: max(1440, bounds.width), height: 1100)
            bufferedVisible = NSRect(x: 0, y: 0, width: max(1440, bounds.width), height: 2200)
        } else {
            rawVisible = visibleRect
            let buffer = max(windowBuffer, visibleRect.height * 1.15)
            bufferedVisible = visibleRect.insetBy(dx: 0, dy: -buffer)
        }

        let mountRange = intersectingRange(minY: bufferedVisible.minY, maxY: bufferedVisible.maxY)
        var wanted = Set<String>()
        wanted.reserveCapacity(mountRange.count + liveStrokesBySection.count)
        for i in mountRange {
            wanted.insert(orderedIds[i])
        }
        for (id, strokes) in liveStrokesBySection where !strokes.isEmpty && sectionsById[id] != nil {
            wanted.insert(id)
        }

        // Recycle pages that left the viewport window.
        for (id, view) in mountedPageViews where !wanted.contains(id) {
            if editor?.handles.superview === view { editor?.handles.removeFromSuperview() }
            view.prepareForReuse()
            view.removeFromSuperview()
            mountedPageViews.removeValue(forKey: id)
            if reusePool.count < maxReusePoolSize {
                reusePool.append(view)
            }
        }

        // Mount & configure pages inside the viewport window.
        for i in mountRange {
            let id = orderedIds[i]
            configureMountedPage(
                id: id,
                rawVisible: rawVisible,
                targetScale: targetScale,
                effectiveScale: effectiveScale,
                isFastScrolling: isFastScrolling,
                isLiveMagnifying: isLiveMagnifying
            )
        }
        for id in wanted where mountedPageViews[id] == nil {
            configureMountedPage(
                id: id,
                rawVisible: rawVisible,
                targetScale: targetScale,
                effectiveScale: effectiveScale,
                isFastScrolling: isFastScrolling,
                isLiveMagnifying: isLiveMagnifying
            )
        }

        editor?.refreshHandles()
        if !isFastScrolling && !isLiveMagnifying {
            scheduleDirectionalPrefetch(mountRange: mountRange, targetScale: targetScale)
        } else {
            cancelAllPrefetches()
        }
    }

    /// Called when scrolling or magnification settles: upgrades visible pages to full sharp scale
    /// plus crisp viewport-clipped deep-zoom detail when zoomed past the full-page pixel budget.
    func settleVisiblePages(visibleRect: NSRect, magnification: CGFloat, backingScale: CGFloat) {
        scrollVelocityPtPerSec = 0
        lastMagnification = magnification
        lastBackingScale = backingScale

        let effectiveScale = max(0.5, magnification * backingScale)
        let targetScale = MacPDFPageCache.quantizedScale(for: effectiveScale)
        updateVisibleWindow(
            visibleRect,
            magnification: magnification,
            backingScale: backingScale,
            isFastScrolling: false,
            isLiveMagnifying: false
        )

        let screenRange = intersectingRange(minY: visibleRect.minY, maxY: visibleRect.maxY)
        for i in screenRange {
            let id = orderedIds[i]
            guard let view = mountedPageViews[id],
                  let frame = sectionFrames[id] else { continue }
            let localVisible = visibleRect.intersection(frame).offsetBy(dx: -frame.minX, dy: -frame.minY)
            view.upgradeOnSettle(
                visibleRectInPage: localVisible,
                targetScale: targetScale,
                effectiveScale: effectiveScale
            )
        }
    }

    private var marker: MacNotebookCanvas.ContextMarker = .none

    func setMarker(_ next: MacNotebookCanvas.ContextMarker) {
        guard marker != next else { return }
        marker = next
        for (id, page) in mountedPageViews {
            updateMarker(id: id, page: page, visible: visibleRect)
        }
    }

    private func updateMarker(id: String, page: SectionCanvasView, visible: CGRect) {
        let local = visible.offsetBy(dx: -page.frame.minX, dy: -page.frame.minY)
        let region: CGRect?
        switch marker {
        case .none: region = nil
        case .all: region = page.bounds
        case .passage(let section, let box): region = section == id ? box : nil
        case .pages(let ids): region = ids.contains(id) ? page.bounds : nil
        case .screen(let remote): region = remote ? screen[id] : local
        }
        page.updateMarkers(ipad: screen[id], context: region, visible: local, zoom: lastMagnification)
    }

    func viewport() -> NotebookViewport {
        viewport(in: visibleRect)
    }

    private func viewport(in visible: CGRect) -> NotebookViewport {
        var view = NotebookViewport()
        for i in intersectingRange(minY: visible.minY, maxY: visible.maxY) {
            let id = orderedIds[i]
            guard let frame = sectionFrames[id], frame.intersects(visible) else { continue }
            view.regions[id] = frame.intersection(visible).offsetBy(dx: -frame.minX, dy: -frame.minY)
        }
        return view
    }

    func yOffset(for sectionId: String, innerOffsetY: CGFloat) -> CGFloat? {
        guard let f = sectionFrames[sectionId] else { return nil }
        return f.minY + innerOffsetY
    }

    /// O(log N) binary search for the section containing `y`.
    func sectionId(at y: CGFloat) -> String? {
        guard !orderedIds.isEmpty else { return nil }
        var lo = 0
        var hi = orderedIds.count - 1
        while lo <= hi {
            let mid = (lo + hi) >> 1
            if y < sectionMinYs[mid] - pageSpacing {
                hi = mid - 1
            } else if y > sectionMaxYs[mid] + pageSpacing {
                lo = mid + 1
            } else {
                return orderedIds[mid]
            }
        }
        let clamped = max(0, min(orderedIds.count - 1, lo))
        return orderedIds[clamped]
    }

    // MARK: - Private helpers

    private func wrapDocuments(
        _ incoming: [String: CGPDFDocument],
        reusing previous: [String: SendablePDFDoc]
    ) -> [String: SendablePDFDoc] {
        var out: [String: SendablePDFDoc] = [:]
        out.reserveCapacity(incoming.count)
        for (key, doc) in incoming {
            if let existing = previous[key], existing.document === doc {
                out[key] = existing
            } else {
                out[key] = SendablePDFDoc(doc)
            }
        }
        return out
    }

    /// O(log N) lookup of all section indices whose vertical span intersects `[minY, maxY]`.
    private func intersectingRange(minY: CGFloat, maxY: CGFloat) -> Range<Int> {
        let n = orderedIds.count
        guard n > 0 else { return 0..<0 }

        // First index with sectionMaxYs[i] >= minY
        var lo = 0
        var hi = n
        while lo < hi {
            let mid = (lo + hi) >> 1
            if sectionMaxYs[mid] < minY {
                lo = mid + 1
            } else {
                hi = mid
            }
        }
        let start = lo
        if start >= n { return n..<n }

        // First index after start with sectionMinYs[i] > maxY
        var end = start
        while end < n && sectionMinYs[end] <= maxY {
            end += 1
        }
        return start..<end
    }

    private func resolvePDFSource(for sec: MacNotebookModel.SectionBundle, frame: NSRect) -> PDFPageSource? {
        if let ref = sec.pdfRef, let doc = pdfDocs[ref.documentId] {
            return PDFPageSource(
                docKey: "pdf:\(ref.documentId)",
                document: doc,
                pageNumber: ref.page,
                targetSize: CGSize(width: ref.pdfWidth, height: ref.height)
            )
        }
        if let rev = sec.artifactKey, let doc = artifactDocs[rev] {
            return PDFPageSource(
                docKey: "art:\(rev)",
                document: doc,
                pageNumber: 1,
                targetSize: CGSize(width: frame.width, height: sec.artifactHeight ?? frame.height)
            )
        }
        return nil
    }

    private func configureMountedPage(
        id: String,
        rawVisible: NSRect,
        targetScale: CGFloat,
        effectiveScale: CGFloat,
        isFastScrolling: Bool,
        isLiveMagnifying: Bool
    ) {
        guard let sec = sectionsById[id], let targetFrame = sectionFrames[id] else { return }
        let view: SectionCanvasView
        if let existing = mountedPageViews[id] {
            view = existing
        } else if let recycled = reusePool.popLast() {
            recycled.frame = targetFrame
            addSubview(recycled)
            mountedPageViews[id] = recycled
            view = recycled
        } else {
            view = SectionCanvasView(frame: targetFrame, pdfCache: pdfCache)
            addSubview(view)
            mountedPageViews[id] = view
        }
        if view.frame != targetFrame {
            view.frame = targetFrame
        }

        updateMarker(id: id, page: view, visible: rawVisible)
        let isOnScreen = targetFrame.intersects(rawVisible)
        let pdfSource = resolvePDFSource(for: sec, frame: targetFrame)
        view.configure(
            section: sec,
            pdfSource: pdfSource,
            liveStrokes: liveStrokesBySection[id] ?? [],
            isVisibleOnScreen: isOnScreen,
            targetScale: targetScale,
            effectiveScale: effectiveScale,
            isFastScrolling: isFastScrolling,
            isLiveMagnifying: isLiveMagnifying
        )
    }

    private func scheduleDirectionalPrefetch(mountRange: Range<Int>, targetScale: CGFloat) {
        guard !orderedIds.isEmpty else { return }
        let aheadCount = 4
        let behindCount = 2

        var prefetchIndices: [Int] = []
        if scrollingDown {
            let forwardEnd = min(orderedIds.count, mountRange.upperBound + aheadCount)
            if mountRange.upperBound < forwardEnd {
                prefetchIndices.append(contentsOf: mountRange.upperBound..<forwardEnd)
            }
            let backStart = max(0, mountRange.lowerBound - behindCount)
            if backStart < mountRange.lowerBound {
                prefetchIndices.append(contentsOf: (backStart..<mountRange.lowerBound).reversed())
            }
        } else {
            let backStart = max(0, mountRange.lowerBound - aheadCount)
            if backStart < mountRange.lowerBound {
                prefetchIndices.append(contentsOf: (backStart..<mountRange.lowerBound).reversed())
            }
            let forwardEnd = min(orderedIds.count, mountRange.upperBound + behindCount)
            if mountRange.upperBound < forwardEnd {
                prefetchIndices.append(contentsOf: mountRange.upperBound..<forwardEnd)
            }
        }

        let wantedKeys = Set(prefetchIndices.map { orderedIds[$0] })
        for (id, token) in prefetchTokens where !wantedKeys.contains(id) {
            token.cancel()
            prefetchTokens.removeValue(forKey: id)
        }

        for idx in prefetchIndices {
            let id = orderedIds[idx]
            guard prefetchTokens[id] == nil,
                  let sec = sectionsById[id],
                  let frame = sectionFrames[id],
                  let src = resolvePDFSource(for: sec, frame: frame) else { continue }
            if let token = pdfCache.requestPage(
                docKey: src.docKey,
                document: src.document,
                pageNumber: src.pageNumber,
                targetSize: src.targetSize,
                scale: targetScale,
                priority: .prefetch,
                completion: { _, _ in }
            ) {
                prefetchTokens[id] = token
            }
        }
    }

    private func cancelAllPrefetches() {
        guard !prefetchTokens.isEmpty else { return }
        for token in prefetchTokens.values { token.cancel() }
        prefetchTokens.removeAll(keepingCapacity: true)
    }
}

struct PDFPageSource: @unchecked Sendable {
    let docKey: String
    let document: SendablePDFDoc
    let pageNumber: Int
    let targetSize: CGSize

    var identity: String {
        "\(docKey)#\(pageNumber)#\(Int(targetSize.width.rounded()))x\(Int(targetSize.height.rounded()))"
    }
}

/// One page in the native notebook column:
/// - Background `CachedPDFPageView` (GPU-composited cached bitmaps + deep-zoom region overlay on settle)
/// - Middle settled-ink view (off-main-thread cached bitmap for heavy ink/images; zero work when empty)
/// - Top live-ink view (redraws ONLY when this specific page has active iPad strokes)
@MainActor
final class SectionCanvasView: NSView {
    override var isFlipped: Bool { true }

    private let contentContainer = FlippedClipView()
    private let pageView: CachedPDFPageView
    private let settledInkView: SectionSettledInkView
    private let liveInkView = SectionLiveInkView()
    /// The page's drop-downs, marked over its drawing and under the ink.
    private let lines = PageLinesLayer()

    private let ipadMarker = PageMarker(.ipad)
    private var contextMark: PageMarker?

    /// Exposed for unit tests to verify settled ink is not invalidated by live stroke updates.
    var settledRedrawRequests: Int { settledInkView.redrawRequests }
    var liveRedrawRequests: Int { liveInkView.redrawRequests }
    var renderedPDFScale: CGFloat { pageView.displayedScale }
    var hasDeepZoomOverlay: Bool { pageView.hasDetailOverlay }

    init(frame frameRect: NSRect, pdfCache: MacPDFPageCache = .shared) {
        self.pageView = CachedPDFPageView(frame: NSRect(origin: .zero, size: frameRect.size), pdfCache: pdfCache)
        self.settledInkView = SectionSettledInkView(frame: NSRect(origin: .zero, size: frameRect.size), pdfCache: pdfCache)
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.backgroundColor = NSColor.white.cgColor
        layer?.cornerRadius = 6
        layer?.shadowColor = NSColor.black.cgColor
        layer?.shadowOpacity = 0.07
        layer?.shadowRadius = 8
        layer?.shadowOffset = CGSize(width: 0, height: -2)
        updateShadowPath()

        contentContainer.frame = bounds
        contentContainer.autoresizingMask = [.width, .height]
        addSubview(contentContainer)

        for child in [pageView, settledInkView, liveInkView] {
            child.frame = contentContainer.bounds
            child.autoresizingMask = [.width, .height]
            contentContainer.addSubview(child)
        }
        let marks = LinesView(frame: contentContainer.bounds)
        marks.wantsLayer = true
        marks.layer?.addSublayer(lines)
        contentContainer.addSubview(marks, positioned: .above, relativeTo: pageView)
        addSubview(ipadMarker)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func layout() {
        super.layout()
        updateShadowPath()
    }

    // Shared edges stay orange: the iPad's outline is on top.
    func updateMarkers(ipad: CGRect?, context: CGRect?, visible: CGRect, zoom: CGFloat) {
        let screen = ipad?.intersection(bounds) ?? .null
        let area = context?.intersection(bounds) ?? .null
        if !area.isEmpty && area.intersects(visible) {
            if contextMark == nil {
                let mark = PageMarker(.context)
                addSubview(mark, positioned: .below, relativeTo: ipadMarker)
                contextMark = mark
            }
            contextMark?.show(area, zoom: zoom)
        } else if contextMark?.isHidden == false {
            contextMark?.isHidden = true
        }
        if !screen.isEmpty {
            ipadMarker.show(screen, zoom: zoom)
        } else if !ipadMarker.isHidden {
            ipadMarker.isHidden = true
        }
    }

    private func updateShadowPath() {
        guard bounds.width > 0, bounds.height > 0 else { return }
        layer?.shadowPath = CGPath(roundedRect: bounds, cornerWidth: 6, cornerHeight: 6, transform: nil)
    }

    func configure(
        section: MacNotebookModel.SectionBundle,
        pdfSource: PDFPageSource?,
        liveStrokes: [QuartzRenderer.StrokeSpec],
        isVisibleOnScreen: Bool,
        targetScale: CGFloat,
        effectiveScale: CGFloat,
        isFastScrolling: Bool,
        isLiveMagnifying: Bool
    ) {
        pageView.configure(
            pdfSource: pdfSource,
            template: section.template,
            isVisibleOnScreen: isVisibleOnScreen,
            targetScale: targetScale,
            effectiveScale: effectiveScale,
            isFastScrolling: isFastScrolling,
            isLiveMagnifying: isLiveMagnifying
        )
        lines.showDividers(section.dividers, column: FoldSheet.column(of: section.entity.data), width: section.width)
        lines.show(section.lines, hiding: section.hiding, column: FoldSheet.column(of: section.entity.data), scale: max(2, targetScale))
        settledInkView.configure(
            sectionId: section.id,
            settledKey: section.settledKey,
            size: bounds.size,
            targetScale: targetScale,
            compiledStrokes: section.compiledStrokes,
            texts: section.texts,
            images: section.images,
            isVisibleOnScreen: isVisibleOnScreen
        )
        liveInkView.configure(liveStrokes: liveStrokes)
    }

    func updateLiveStrokes(_ liveStrokes: [QuartzRenderer.StrokeSpec]) {
        liveInkView.configure(liveStrokes: liveStrokes)
    }

    func upgradeOnSettle(visibleRectInPage: CGRect, targetScale: CGFloat, effectiveScale: CGFloat) {
        pageView.upgradeOnSettle(
            visibleRectInPage: visibleRectInPage,
            targetScale: targetScale,
            effectiveScale: effectiveScale
        )
        settledInkView.upgradeScaleIfNeeded(targetScale)
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        pageView.prepareForReuse()
        settledInkView.prepareForReuse()
        liveInkView.configure(liveStrokes: [])
    }
}

/// An outline on the page, as thin at any zoom: orange around what the iPad shows, blue around what
/// goes with the next message. Nothing is written on the page; the chat names both above its composer.
@MainActor
final class PageMarker: NSView {
    override var isFlipped: Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
    private var lastZoom: CGFloat = 0

    enum Kind { case ipad, context }

    init(_ kind: Kind) {
        super.init(frame: .zero)
        isHidden = true
        wantsLayer = true
        layer?.borderColor = kind == .ipad ? NSColor(hex: 0xEB852F).cgColor : NSColor(hex: 0x6875ED).withAlphaComponent(0.55).cgColor
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    func show(_ area: CGRect, zoom: CGFloat) {
        guard zoom > 0 else { isHidden = true; return }
        if isHidden { isHidden = false }
        if frame != area { frame = area }
        if lastZoom != zoom {
            lastZoom = zoom
            layer?.borderWidth = 1 / zoom
            layer?.cornerRadius = min(6, 5 / zoom)
        }
    }
}

@MainActor
private final class LinesView: NSView {
    override var isFlipped: Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
}

/// Rounded inner container so PDF & ink clip to `cornerRadius = 6` while the outer card holds `shadowPath`.
@MainActor
private final class FlippedClipView: NSView {
    override var isFlipped: Bool { true }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.cornerRadius = 6
        layer?.masksToBounds = true
        layer?.backgroundColor = NSColor.white.cgColor
    }

    required init?(coder: NSCoder) { fatalError("not used") }
}

/// GPU-composited PDF page / paper background view backed by `MacPDFPageCache`.
/// Uses non-flipped `CALayer` sublayers inside the flipped `NSView` so `CGImage` renders upright
/// while frames stay in top-down page coordinates.
@MainActor
private final class CachedPDFPageView: NSView {
    override var isFlipped: Bool { true }
    override var isOpaque: Bool { true }

    private let pdfCache: MacPDFPageCache
    private let paperView = PaperTemplateView()
    private let pageImageLayer = CALayer()
    private let detailOverlayLayer = CALayer()

    private var currentSource: PDFPageSource?
    private var currentIdentity: String = ""
    private var currentTemplate: String = ""
    private var generation: UInt64 = 0
    private(set) var displayedScale: CGFloat = 0
    private var requestedScale: CGFloat = 0

    private var previewToken: MacPDFPageCache.RenderToken?
    private var sharpToken: MacPDFPageCache.RenderToken?
    private var detailToken: MacPDFPageCache.RenderToken?

    var hasDetailOverlay: Bool { !detailOverlayLayer.isHidden && detailOverlayLayer.contents != nil }

    init(frame frameRect: NSRect, pdfCache: MacPDFPageCache) {
        self.pdfCache = pdfCache
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.isOpaque = true
        layer?.backgroundColor = NSColor.white.cgColor

        paperView.frame = bounds
        paperView.autoresizingMask = [.width, .height]
        addSubview(paperView)

        pageImageLayer.isGeometryFlipped = false
        pageImageLayer.isOpaque = true
        pageImageLayer.backgroundColor = NSColor.white.cgColor
        pageImageLayer.contentsGravity = .resize
        pageImageLayer.magnificationFilter = .trilinear
        pageImageLayer.minificationFilter = .trilinear
        pageImageLayer.isHidden = true
        layer?.addSublayer(pageImageLayer)

        detailOverlayLayer.isGeometryFlipped = false
        detailOverlayLayer.isOpaque = true
        detailOverlayLayer.contentsGravity = .resize
        detailOverlayLayer.isHidden = true
        layer?.addSublayer(detailOverlayLayer)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func layout() {
        super.layout()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        if let src = currentSource {
            pageImageLayer.frame = CGRect(origin: .zero, size: src.targetSize)
        } else {
            pageImageLayer.frame = bounds
        }
        CATransaction.commit()
    }

    func configure(
        pdfSource: PDFPageSource?,
        template: String,
        isVisibleOnScreen: Bool,
        targetScale: CGFloat,
        effectiveScale: CGFloat,
        isFastScrolling: Bool,
        isLiveMagnifying: Bool
    ) {
        guard let src = pdfSource else {
            // Plain paper page (dots/grid/ruled/blank).
            if !currentIdentity.isEmpty {
                cancelRequests()
                currentSource = nil
                currentIdentity = ""
                displayedScale = 0
                requestedScale = 0
                CATransaction.begin()
                CATransaction.setDisableActions(true)
                pageImageLayer.contents = nil
                pageImageLayer.isHidden = true
                detailOverlayLayer.contents = nil
                detailOverlayLayer.isHidden = true
                CATransaction.commit()
            }
            paperView.isHidden = false
            if template != currentTemplate {
                currentTemplate = template
                paperView.setTemplate(template)
            }
            return
        }

        paperView.isHidden = true
        let identity = src.identity
        let cappedTarget = MacPDFPageCache.boundedScale(size: src.targetSize, requestedScale: targetScale)

        if identity != currentIdentity {
            cancelRequests()
            generation &+= 1
            currentSource = src
            currentIdentity = identity
            displayedScale = 0
            requestedScale = 0

            CATransaction.begin()
            CATransaction.setDisableActions(true)
            pageImageLayer.frame = CGRect(origin: .zero, size: src.targetSize)
            pageImageLayer.isHidden = false
            detailOverlayLayer.contents = nil
            detailOverlayLayer.isHidden = true
            if let hit = pdfCache.bestCachedImage(
                docKey: src.docKey,
                page: src.pageNumber,
                targetSize: src.targetSize,
                desiredScale: cappedTarget
            ) {
                pageImageLayer.contents = hit.image
                displayedScale = hit.scale
            } else {
                pageImageLayer.contents = nil
            }
            CATransaction.commit()
        } else {
            currentSource = src
            // Hide stale deep-zoom detail if the user zoomed back down into full-page budget.
            let fullPageCap = MacPDFPageCache.boundedScale(size: src.targetSize, requestedScale: effectiveScale)
            if effectiveScale <= fullPageCap * 1.1 && !detailOverlayLayer.isHidden {
                CATransaction.begin()
                CATransaction.setDisableActions(true)
                detailOverlayLayer.contents = nil
                detailOverlayLayer.isHidden = true
                CATransaction.commit()
            }
        }

        // If we already have a sharp-enough bitmap on screen, nothing more to enqueue right now.
        if displayedScale >= cappedTarget - 0.05 { return }

        // If nothing is painted yet on a visible page, request an ultra-fast 0.5x preview first (~2–3 ms)
        // so rapid scrolling never flashes blank white pages.
        let gen = generation
        if displayedScale == 0 && previewToken == nil && cappedTarget > MacPDFPageCache.previewScale + 0.05 {
            previewToken = pdfCache.requestPage(
                docKey: src.docKey,
                document: src.document,
                pageNumber: src.pageNumber,
                targetSize: src.targetSize,
                scale: MacPDFPageCache.previewScale,
                priority: isVisibleOnScreen ? .visiblePreview : .prefetch
            ) { [weak self] img, actualScale in
                Task { @MainActor [weak self] in
                    guard let self, self.generation == gen else { return }
                    self.previewToken = nil
                    guard let img, actualScale > self.displayedScale else { return }
                    CATransaction.begin()
                    CATransaction.setDisableActions(true)
                    self.pageImageLayer.contents = img
                    self.displayedScale = actualScale
                    CATransaction.commit()
                }
            }
        }

        // During fast flick-scrolling or active pinch-zooming, keep GPU-scaling the preview/existing
        // texture at 120 Hz and wait for settle before queueing heavy full-Retina rasters.
        if isFastScrolling || isLiveMagnifying { return }
        if requestedScale >= cappedTarget - 0.05 && sharpToken != nil { return }

        sharpToken?.cancel()
        requestedScale = cappedTarget
        sharpToken = pdfCache.requestPage(
            docKey: src.docKey,
            document: src.document,
            pageNumber: src.pageNumber,
            targetSize: src.targetSize,
            scale: cappedTarget,
            priority: isVisibleOnScreen ? .visibleSharp : .prefetch
        ) { [weak self] img, actualScale in
            Task { @MainActor [weak self] in
                guard let self, self.generation == gen else { return }
                self.sharpToken = nil
                guard let img else { return }
                if actualScale >= self.displayedScale - 0.01 {
                    CATransaction.begin()
                    CATransaction.setDisableActions(true)
                    self.pageImageLayer.contents = img
                    self.displayedScale = actualScale
                    CATransaction.commit()
                }
            }
        }
    }

    /// Triggered when scroll or zoom settles: ensures full sharp bitmap AND renders a crisp
    /// visible-rect detail overlay when zoomed beyond the full-page pixel budget.
    func upgradeOnSettle(visibleRectInPage: CGRect, targetScale: CGFloat, effectiveScale: CGFloat) {
        guard let src = currentSource else { return }
        let cappedTarget = MacPDFPageCache.boundedScale(size: src.targetSize, requestedScale: targetScale)
        if displayedScale < cappedTarget - 0.05 {
            configure(
                pdfSource: src,
                template: currentTemplate,
                isVisibleOnScreen: true,
                targetScale: targetScale,
                effectiveScale: effectiveScale,
                isFastScrolling: false,
                isLiveMagnifying: false
            )
        }

        let maxFullScale = MacPDFPageCache.boundedScale(size: src.targetSize, requestedScale: effectiveScale)
        guard effectiveScale > maxFullScale * 1.15,
              visibleRectInPage.width >= 8,
              visibleRectInPage.height >= 8 else {
            detailToken?.cancel()
            detailToken = nil
            if !detailOverlayLayer.isHidden {
                CATransaction.begin()
                CATransaction.setDisableActions(true)
                detailOverlayLayer.contents = nil
                detailOverlayLayer.isHidden = true
                CATransaction.commit()
            }
            return
        }

        let padded = visibleRectInPage.insetBy(dx: -48, dy: -48)
        let gen = generation
        detailToken?.cancel()
        detailToken = pdfCache.requestDetailRegion(
            docKey: src.docKey,
            document: src.document,
            pageNumber: src.pageNumber,
            targetSize: src.targetSize,
            regionInPage: padded,
            scale: effectiveScale
        ) { [weak self] img, renderedRegion in
            Task { @MainActor [weak self] in
                guard let self, self.generation == gen else { return }
                self.detailToken = nil
                guard let img, renderedRegion.width > 0, renderedRegion.height > 0 else { return }
                CATransaction.begin()
                CATransaction.setDisableActions(true)
                self.detailOverlayLayer.frame = renderedRegion
                self.detailOverlayLayer.contents = img
                self.detailOverlayLayer.isHidden = false
                CATransaction.commit()
            }
        }
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        cancelRequests()
        generation &+= 1
        currentSource = nil
        currentIdentity = ""
        displayedScale = 0
        requestedScale = 0
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        pageImageLayer.contents = nil
        pageImageLayer.isHidden = true
        detailOverlayLayer.contents = nil
        detailOverlayLayer.isHidden = true
        CATransaction.commit()
    }

    private func cancelRequests() {
        previewToken?.cancel()
        previewToken = nil
        sharpToken?.cancel()
        sharpToken = nil
        detailToken?.cancel()
        detailToken = nil
    }
}

/// Lightweight paper-template view shown only for non-PDF sections.
@MainActor
private final class PaperTemplateView: NSView {
    override var isFlipped: Bool { true }
    override var isOpaque: Bool { true }
    private var template: String = "dots"

    func setTemplate(_ next: String) {
        guard next != template else { return }
        template = next
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let ctx = NSGraphicsContext.current?.cgContext else { return }
        QuartzRenderer.drawPaper(in: ctx, width: bounds.width, height: bounds.height, template: template)
    }
}

/// Settled vector ink, text boxes, and cached pasted images.
/// - Empty pages stay hidden with zero backing-store allocation.
/// - Heavy pages (>40 strokes or pasted images) rasterize asynchronously off the main thread into
///   `MacPDFPageCache.settledInkCache` so scrolling across 2,000+ stroke pages never drops frames.
/// - Skips all work when `settledKey` is unchanged.
@MainActor
private final class SectionSettledInkView: NSView {
    override var isFlipped: Bool { true }
    override var isOpaque: Bool { false }

    private let pdfCache: MacPDFPageCache
    private let bitmapLayer = CALayer()

    private var sectionId: String = ""
    private var lastSettledKey: String = ""
    private var lastSize: CGSize = .zero
    private var compiledStrokes: [QuartzRenderer.CompiledStroke] = []
    private var texts: [QuartzRenderer.TextBoxSpec] = []
    private var images: [QuartzRenderer.ImageSpec] = []
    private var usingBitmapCache = false
    private var renderedScale: CGFloat = 0
    private var renderToken: MacPDFPageCache.RenderToken?
    private var generation: UInt64 = 0
    private(set) var redrawRequests: Int = 0

    init(frame frameRect: NSRect, pdfCache: MacPDFPageCache) {
        self.pdfCache = pdfCache
        super.init(frame: frameRect)
        wantsLayer = true
        bitmapLayer.isGeometryFlipped = false
        bitmapLayer.contentsGravity = .resize
        bitmapLayer.isHidden = true
        layer?.addSublayer(bitmapLayer)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func layout() {
        super.layout()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        bitmapLayer.frame = bounds
        CATransaction.commit()
    }

    func configure(
        sectionId: String,
        settledKey: String,
        size: CGSize,
        targetScale: CGFloat,
        compiledStrokes: [QuartzRenderer.CompiledStroke],
        texts: [QuartzRenderer.TextBoxSpec],
        images: [QuartzRenderer.ImageSpec],
        isVisibleOnScreen: Bool
    ) {
        let sectionChanged = sectionId != self.sectionId
        guard sectionChanged || settledKey != lastSettledKey || size != lastSize else { return }
        self.sectionId = sectionId
        lastSettledKey = settledKey
        lastSize = size
        self.compiledStrokes = compiledStrokes
        self.texts = texts
        self.images = images
        redrawRequests += 1

        renderToken?.cancel()
        renderToken = nil
        generation &+= 1

        let isEmpty = compiledStrokes.isEmpty && texts.isEmpty && images.isEmpty
        if isEmpty {
            usingBitmapCache = false
            renderedScale = 0
            isHidden = true
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            bitmapLayer.contents = nil
            bitmapLayer.isHidden = true
            CATransaction.commit()
            return
        }

        isHidden = false
        let shouldCacheOffMain = compiledStrokes.count > 40 || !images.isEmpty || !texts.isEmpty
        usingBitmapCache = shouldCacheOffMain

        if shouldCacheOffMain {
            let cappedScale = MacPDFPageCache.boundedScale(size: size, requestedScale: targetScale)
            if let hit = pdfCache.bestCachedSettledInk(sectionId: sectionId, settledKey: settledKey, size: size, desiredScale: cappedScale) {
                renderedScale = hit.scale
                CATransaction.begin()
                CATransaction.setDisableActions(true)
                bitmapLayer.frame = bounds
                bitmapLayer.contents = hit.image
                bitmapLayer.isHidden = false
                CATransaction.commit()
                if hit.scale < cappedScale - 0.05 {
                    enqueueInkRaster(size: size, scale: cappedScale, isVisibleOnScreen: isVisibleOnScreen)
                }
            } else {
                // Keep displaying the previous bitmap while the updated settled-ink raster renders
                // off the main thread so adding a stroke doesn't flash blank ink.
                renderedScale = 0
                CATransaction.begin()
                CATransaction.setDisableActions(true)
                bitmapLayer.frame = bounds
                if sectionChanged { bitmapLayer.contents = nil }
                bitmapLayer.isHidden = false
                CATransaction.commit()
                enqueueInkRaster(size: size, scale: cappedScale, isVisibleOnScreen: isVisibleOnScreen)
            }
            needsDisplay = false
        } else {
            renderedScale = 0
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            bitmapLayer.contents = nil
            bitmapLayer.isHidden = true
            CATransaction.commit()
            needsDisplay = true
        }
    }

    func upgradeScaleIfNeeded(_ targetScale: CGFloat) {
        guard usingBitmapCache, !isHidden, bounds.width > 0, bounds.height > 0 else { return }
        let capped = MacPDFPageCache.boundedScale(size: bounds.size, requestedScale: targetScale)
        guard capped > renderedScale + 0.1 else { return }
        enqueueInkRaster(size: bounds.size, scale: capped, isVisibleOnScreen: true)
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        renderToken?.cancel()
        renderToken = nil
        generation &+= 1
        sectionId = ""
        lastSettledKey = ""
        lastSize = .zero
        compiledStrokes = []
        texts = []
        images = []
        usingBitmapCache = false
        renderedScale = 0
        isHidden = true
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        bitmapLayer.contents = nil
        bitmapLayer.isHidden = true
        CATransaction.commit()
    }

    private func enqueueInkRaster(size: CGSize, scale: CGFloat, isVisibleOnScreen: Bool) {
        let gen = generation
        renderToken?.cancel()
        renderToken = pdfCache.requestSettledInk(
            sectionId: sectionId,
            settledKey: lastSettledKey,
            size: size,
            scale: scale,
            compiledStrokes: compiledStrokes,
            texts: texts,
            images: images,
            priority: isVisibleOnScreen ? .visibleSharp : .prefetch
        ) { [weak self] img, actualScale in
            Task { @MainActor [weak self] in
                guard let self, self.generation == gen else { return }
                self.renderToken = nil
                guard let img else { return }
                self.renderedScale = actualScale
                CATransaction.begin()
                CATransaction.setDisableActions(true)
                self.bitmapLayer.frame = self.bounds
                self.bitmapLayer.contents = img
                self.bitmapLayer.isHidden = false
                CATransaction.commit()
            }
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        guard !usingBitmapCache, let ctx = NSGraphicsContext.current?.cgContext else { return }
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
    private var lastDirtyBounds: CGRect = .null
    private(set) var redrawRequests: Int = 0

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        isHidden = true
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    private static func strokeBounds(_ strokes: [QuartzRenderer.StrokeSpec]) -> CGRect {
        var box = CGRect.null
        for s in strokes {
            let pts = s.pts
            let n = pts.count
            guard n >= 2 else { continue }
            var minX = CGFloat.infinity, minY = CGFloat.infinity
            var maxX = -CGFloat.infinity, maxY = -CGFloat.infinity
            var i = 0
            while i + 1 < n {
                let x = CGFloat(pts[i]), y = CGFloat(pts[i + 1])
                if x < minX { minX = x }; if x > maxX { maxX = x }
                if y < minY { minY = y }; if y > maxY { maxY = y }
                i += 6
            }
            let pad = max(CGFloat(s.size) * 2.5, 16)
            box = box.union(CGRect(x: minX - pad, y: minY - pad, width: (maxX - minX) + pad * 2, height: (maxY - minY) + pad * 2))
        }
        return box
    }

    func configure(liveStrokes: [QuartzRenderer.StrokeSpec]) {
        guard liveStrokes != self.liveStrokes else { return }
        let nextBounds = Self.strokeBounds(liveStrokes)
        let dirty = lastDirtyBounds.union(nextBounds)
        self.liveStrokes = liveStrokes
        self.lastDirtyBounds = nextBounds
        isHidden = liveStrokes.isEmpty
        redrawRequests += 1
        if !isHidden {
            if dirty.isNull || dirty.isEmpty {
                needsDisplay = true
            } else {
                setNeedsDisplay(dirty.intersection(bounds))
            }
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        guard !liveStrokes.isEmpty, let ctx = NSGraphicsContext.current?.cgContext else { return }
        QuartzRenderer.drawStrokes(liveStrokes, in: ctx)
    }
}
