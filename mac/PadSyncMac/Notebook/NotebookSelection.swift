import AppKit
import PadModel

struct NotebookDrag {
    let item: NotebookObject
    let grip: NotebookGeometry.Grip
    let start: CGPoint
    let original: CGRect
    var preview: CGRect?
}

extension MacNotebookEditor {
    func refreshHandles() {
        guard let item = selection, let column, let page = column.mountedPageViews[item.row.parentId] else {
            if handles.superview != nil { handles.removeFromSuperview() }
            return
        }
        if handles.superview !== page { page.addSubview(handles) }
        let zoom = column.enclosingScrollView?.magnification ?? 1
        handles.show(item, crop: crop, preview: drag?.preview, zoom: zoom)
    }

    func mouseDown(_ p: CGPoint, double: Bool, menu: Bool = false) {
        guard !processing, draft == nil, let column else { return }
        column.window?.makeFirstResponder(column)
        drag = nil
        let target = column.target(at: p)
        insertion = target

        // Test the selected handles first, including the part outside the image or page.
        if !menu, let item = selection, let page = column.mountedPageViews[item.row.parentId] {
            let local = page.convert(p, from: column)
            let box = crop ?? item.frame
            let hit = handles.grip(at: local)
            if hit != nil || crop != nil {
                if hit != nil || box.contains(local) {
                    drag = NotebookDrag(item: item, grip: hit ?? .body, start: local, original: box)
                }
                return
            }
        }
        guard crop == nil else { return }
        guard let target, let item = column.object(at: target) else { select(nil); return }
        select(item)
        if menu { return }
        if double {
            if item.text != nil { editText() } else { beginCrop() }
        } else {
            drag = NotebookDrag(item: item, grip: .body, start: target.point, original: item.frame)
        }
    }

    func mouseDragged(_ point: CGPoint) {
        guard var drag, let column, let page = column.mountedPageViews[drag.item.row.parentId] else { return }
        let p = page.convert(point, from: column)
        let delta = CGPoint(x: p.x - drag.start.x, y: p.y - drag.start.y)
        if crop != nil {
            drag.preview = NotebookGeometry.crop(drag.original, grip: drag.grip, delta: delta, inside: drag.item.frame)
        } else {
            let rect = NotebookGeometry.transform(drag.original, grip: drag.grip, delta: delta,
                                                  pageWidth: page.bounds.width, text: drag.item.text != nil)
            if drag.item.text != nil, drag.grip != .body {
                drag.preview = NotebookObject(drag.item.positioned(rect))?.frame
            } else { drag.preview = rect }
        }
        self.drag = drag
        refreshHandles()
    }

    func mouseUp() {
        guard let drag else { return }
        self.drag = nil
        if let rect = drag.preview {
            if crop != nil { setCrop(rect) } else { move(drag.item, to: rect) }
        }
        refreshHandles()
    }

    func nudge(dx: CGFloat, dy: CGFloat) {
        guard let item = selection, let page = column?.mountedPageViews[item.row.parentId] else { return }
        let delta = CGPoint(x: dx, y: dy)
        if let crop {
            setCrop(NotebookGeometry.crop(crop, grip: .body, delta: delta, inside: item.frame))
        } else {
            move(item, to: NotebookGeometry.transform(item.frame, grip: .body, delta: delta,
                                                     pageWidth: page.bounds.width, text: item.text != nil))
        }
    }

    func escape() {
        if drag != nil { drag = nil; refreshHandles() }
        else if crop != nil { setCrop(nil) }
        else { select(nil) }
    }
}

/// Only this small overlay redraws while dragging. The cached page, ink and PDF remain untouched.
@MainActor
final class NotebookHandlesView: NSView {
    override var isFlipped: Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    private var item: NotebookObject?
    private var box = CGRect.zero
    private var cropping = false
    private var previewing = false
    private var unit: CGFloat = 1

    func show(_ item: NotebookObject, crop: CGRect?, preview: CGRect?, zoom: CGFloat) {
        let rect = preview ?? crop ?? item.frame
        let scale = 1 / max(0.25, zoom)
        guard self.item?.row.id != item.row.id || self.item?.row.hlc != item.row.hlc ||
              box != rect || cropping != (crop != nil) || previewing != (preview != nil) || unit != scale else { return }
        self.item = item
        box = rect
        cropping = crop != nil
        previewing = preview != nil
        unit = scale
        frame = (cropping ? item.frame : box).insetBy(dx: -8 * unit, dy: -8 * unit)
        bounds = frame
        needsDisplay = true
    }

    private var grips: [NotebookGeometry.Grip] {
        NotebookGeometry.Grip.handles(text: item?.text != nil, cropping: cropping)
    }

    func grip(at p: CGPoint) -> NotebookGeometry.Grip? {
        func distance(_ grip: NotebookGeometry.Grip) -> CGFloat {
            let center = grip.point(in: box)
            return hypot(center.x - p.x, center.y - p.y)
        }
        guard let nearest = grips.min(by: { distance($0) < distance($1) }), distance(nearest) <= 9 * unit else { return nil }
        return nearest
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let item, let ctx = NSGraphicsContext.current?.cgContext else { return }
        if cropping {
            ctx.addRect(item.frame)
            ctx.addRect(box)
            ctx.setFillColor(gray: 0, alpha: 0.48)
            ctx.fillPath(using: .evenOdd)
            ctx.setLineWidth(unit)
            ctx.setStrokeColor(gray: 1, alpha: 0.8)
            for i in [CGFloat(1) / 3, CGFloat(2) / 3] {
                let x = box.minX + i * box.width, y = box.minY + i * box.height
                ctx.move(to: CGPoint(x: x, y: box.minY))
                ctx.addLine(to: CGPoint(x: x, y: box.maxY))
                ctx.move(to: CGPoint(x: box.minX, y: y))
                ctx.addLine(to: CGPoint(x: box.maxX, y: y))
            }
            ctx.strokePath()
        } else if previewing, let preview = NotebookObject(item.positioned(box)) {
            ctx.saveGState()
            ctx.setAlpha(0.72)
            if let image = preview.image { QuartzRenderer.drawImages([image], in: ctx) }
            if let text = preview.text { QuartzRenderer.drawTextBoxes([text], in: ctx) }
            ctx.restoreGState()
        }
        ctx.setStrokeColor(NSColor.controlAccentColor.cgColor)
        ctx.setLineWidth(1.5 * unit)
        ctx.stroke(box)
        ctx.setFillColor(gray: 1, alpha: 1)
        for grip in grips {
            let p = grip.point(in: box)
            let r = CGRect(x: p.x - 4 * unit, y: p.y - 4 * unit, width: 8 * unit, height: 8 * unit)
            ctx.fill(r)
            ctx.stroke(r)
        }
    }
}
