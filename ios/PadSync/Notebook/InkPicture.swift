import PencilKit
import UIKit

extension PKDrawing {
    /// The largest piece asked of PencilKit at once, in pixels. It draws a picture into one GPU
    /// texture. A long lesson at 2× (2,752 × 11,386) is past what that takes: an iPad hands back a
    /// solid black picture, with no error, and the simulator stops the app.
    nonisolated static let pictureTile = CGSize(width: 4096, height: 2048)

    /// `area` cut into pieces PencilKit can draw at `scale`, on whole pixels so nothing shows where they meet.
    nonisolated static func pictureTiles(_ area: CGRect, scale: CGFloat) -> [CGRect] {
        guard scale > 0, area.width > 0, area.height > 0, !area.isInfinite else { return [] }
        let w = pictureTile.width / scale, h = pictureTile.height / scale
        // Adding up fractions can leave a sliver thinner than a pixel past the last piece.
        let sliver = 0.01 / scale
        return stride(from: area.minY, to: area.maxY - sliver, by: h).flatMap { y in
            stride(from: area.minX, to: area.maxX - sliver, by: w).map { x in
                CGRect(x: x, y: y, width: min(w, area.maxX - x), height: min(h, area.maxY - y))
            }
        }
    }

    /// Draws the ink in `area` where it is on the page, into the current UIKit context, `scale` pixels
    /// to a page unit. For a page of any height; use it (or `picture`) instead of `image(from:scale:)`.
    /// In light mode, as the paper always is: PencilKit turns dark ink white in dark mode.
    nonisolated func draw(_ area: CGRect, scale: CGFloat) {
        let boxes = strokes.map(\.renderBounds)
        for tile in Self.pictureTiles(area, scale: scale) where boxes.contains(where: { $0.intersects(tile) }) {
            autoreleasepool {
                var ink: UIImage?
                UITraitCollection(userInterfaceStyle: .light).performAsCurrent { ink = image(from: tile, scale: scale) }
                ink?.draw(in: tile)
            }
        }
    }

    /// The ink in `area` as a clear-backed picture, `image(from:scale:)` for a page of any height.
    nonisolated func picture(from area: CGRect, scale: CGFloat) -> UIImage {
        let format = UIGraphicsImageRendererFormat()
        format.scale = scale
        format.opaque = false
        return UIGraphicsImageRenderer(size: area.size, format: format).image { ctx in
            ctx.cgContext.translateBy(x: -area.minX, y: -area.minY)
            draw(area, scale: scale)
        }
    }
}
