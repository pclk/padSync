import Foundation

/// All coordinates are local to one flipped page. Zoom only affects handle size and hit slop.
enum NotebookGeometry {
    enum Grip: CaseIterable {
        case topLeft, top, topRight, right, bottomRight, bottom, bottomLeft, left, body

        var leading: Bool { self == .topLeft || self == .bottomLeft || self == .left }
        var trailing: Bool { self == .topRight || self == .bottomRight || self == .right }
        var upper: Bool { self == .topLeft || self == .topRight || self == .top }
        var lower: Bool { self == .bottomLeft || self == .bottomRight || self == .bottom }

        func point(in r: CGRect) -> CGPoint {
            CGPoint(x: leading ? r.minX : trailing ? r.maxX : r.midX,
                    y: upper ? r.minY : lower ? r.maxY : r.midY)
        }

        static func handles(text: Bool, cropping: Bool) -> [Grip] {
            if cropping { return allCases.filter { $0 != .body } }
            return text ? [.left, .right] : [.topLeft, .topRight, .bottomLeft, .bottomRight]
        }
    }

    static func place(_ size: CGSize, at point: CGPoint, pageWidth: CGFloat) -> CGRect {
        let x = min(max(0, point.x - size.width / 2), max(0, pageWidth - size.width))
        return CGRect(x: x, y: max(0, point.y - size.height / 2), width: size.width, height: size.height)
    }

    /// Keep the opposite corner fixed. Pictures preserve aspect ratio. Text reflows at its new width.
    static func transform(_ r: CGRect, grip: Grip, delta: CGPoint, pageWidth: CGFloat, text: Bool) -> CGRect {
        if grip == .body {
            return CGRect(x: min(max(0, r.minX + delta.x), max(0, pageWidth - r.width)),
                          y: max(0, r.minY + delta.y), width: r.width, height: r.height)
        }
        let anchor = grip.leading ? r.maxX : r.minX
        let available = grip.leading ? anchor : pageWidth - anchor
        let dx = grip.leading ? -delta.x : delta.x
        if text {
            let width = min(max(80, r.width + dx), max(1, available))
            return CGRect(x: grip.leading ? anchor - width : anchor, y: r.minY, width: width, height: r.height)
        }
        let dy = grip.upper ? -delta.y : delta.y
        let change = (dx * r.width + dy * r.height) / (r.width * r.width + r.height * r.height)
        let limit = min(available / r.width, grip.upper ? r.maxY / r.height : .infinity)
        let scale = min(limit, max(min(1, 24 / max(r.width, r.height)), 1 + change))
        guard scale > 0 else { return r }
        let w = r.width * scale, h = r.height * scale
        return CGRect(x: grip.leading ? anchor - w : anchor, y: grip.upper ? r.maxY - h : r.minY, width: w, height: h)
    }

    static func crop(_ r: CGRect, grip: Grip, delta: CGPoint, inside image: CGRect) -> CGRect {
        if grip == .body {
            return CGRect(x: max(image.minX, min(image.maxX - r.width, r.minX + delta.x)),
                          y: max(image.minY, min(image.maxY - r.height, r.minY + delta.y)),
                          width: r.width, height: r.height)
        }
        let w = min(image.width, 12), h = min(image.height, 12)
        let x = grip.leading ? max(image.minX, min(r.maxX - w, r.minX + delta.x)) : r.minX
        let y = grip.upper ? max(image.minY, min(r.maxY - h, r.minY + delta.y)) : r.minY
        let right = grip.trailing ? min(image.maxX, max(x + w, r.maxX + delta.x)) : r.maxX
        let bottom = grip.lower ? min(image.maxY, max(y + h, r.maxY + delta.y)) : r.maxY
        return CGRect(x: x, y: y, width: right - x, height: bottom - y)
    }

    static func pixels(for keep: CGRect, in image: CGRect, size: CGSize) -> CGRect {
        let sx = size.width / image.width, sy = size.height / image.height
        return CGRect(x: (keep.minX - image.minX) * sx, y: (keep.minY - image.minY) * sy,
                      width: keep.width * sx, height: keep.height * sy)
            .integral.intersection(CGRect(origin: .zero, size: size))
    }
}
