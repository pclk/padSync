import PencilKit
import UIKit

/// PencilKit draws a canvas's ink as 512 pt tiles, built in the background, and when builds overlap it
/// can lose one: the tile's layer stays empty for good, and the page shows a blank square where there
/// is ink. Builds overlap when a canvas is changed while it's still building (ink set on a canvas just
/// sized, a new height), or when several canvases build at once, as when a notebook opens. Measured in
/// the simulator, 2026-12-22: 29 of 120 pages opened with a blank square; canvases given their ink
/// first and joining one at a time (TileTurns), none of 840. SectionView mends what is still lost.
enum InkTiles {
    static let side: CGFloat = 512

    /// The canvas's tiles with nothing drawn in them, in the drawing's coordinates. Most are simply
    /// parts of the page without ink. None if PencilKit ever stops drawing this way.
    @MainActor
    static func empty(in canvas: PKCanvasView) -> [CGRect] {
        layers(in: canvas).filter { $0.contents == nil }.map { $0.convert($0.bounds, to: canvas.layer) }
    }

    @MainActor
    static func layers(in canvas: PKCanvasView) -> [CALayer] {
        var found: [CALayer] = []
        func walk(_ layer: CALayer) {
            if layer.delegate == nil, layer.bounds.size == CGSize(width: side, height: side) { found.append(layer) }
            layer.sublayers?.forEach(walk)
        }
        walk(canvas.layer)
        return found
    }

    /// Those of `empty` that a stroke goes through, so should have been drawn. Goes by the stroke's
    /// own points: a big loop's bounds cover tiles with no ink in them.
    static func lost(_ empty: [CGRect], drawing: PKDrawing) -> [CGRect] {
        guard !empty.isEmpty else { return [] }
        var left = empty
        var out: [CGRect] = []
        for stroke in drawing.strokes where stroke.mask == nil {
            let bounds = stroke.renderBounds
            left.removeAll { tile in
                let inner = tile.insetBy(dx: 2, dy: 2)
                guard bounds.intersects(inner), stroke.path.contains(where: { inner.contains($0.location.applying(stroke.transform)) }) else { return false }
                out.append(tile)
                return true
            }
            if left.isEmpty { break }
        }
        return out
    }
}

/// Whose canvas may build its tiles: one page's at a time, the ones on screen first. The first page's
/// ink shows as soon as it did when all built at once; the last of six, up to about 0.1 s later.
@MainActor
enum TileTurns {
    private struct Turn {
        weak var page: SectionView?
        let start: () -> Bool
    }
    private static var waiting: [Turn] = []
    private static weak var building: SectionView?
    private static var busy = false
    private static var limit: Task<Void, Never>?
    /// PencilKit doesn't say it's done after every change; nobody waits longer than this for it.
    private static let longest = 0.25

    /// `start` runs when it's `page`'s turn, and says whether it set its canvas building.
    static func take(_ page: SectionView, start: @escaping () -> Bool) {
        waiting.append(Turn(page: page, start: start))
        next()
    }

    /// `page` has closed.
    static func leave(_ page: SectionView) {
        waiting.removeAll { $0.page === page }
        finished(page)
    }

    /// `page`'s canvas has drawn.
    static func finished(_ page: SectionView) {
        guard busy, building === page else { return }
        end()
    }

    private static func end() {
        limit?.cancel()
        busy = false
        next()
    }

    private static func next() {
        waiting.removeAll { $0.page == nil }
        guard !busy, !waiting.isEmpty else { return }
        let turn = waiting.remove(at: waiting.firstIndex { $0.page?.isOnScreen == true } ?? 0)
        busy = true
        building = turn.page
        limit = Task {
            try? await Task.sleep(for: .seconds(longest))
            guard !Task.isCancelled else { return }
            end()
        }
        if !turn.start() { end() }
    }
}
