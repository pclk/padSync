import CoreGraphics
import PadData
import PadModel
import SwiftUI

extension PageOpening.Line {
    /// The question rows recognised by LessonSpacing and src/lib/lesson-spacing.ts, including old PDFs.
    var previewsReply: Bool {
        guard !open, !wide else { return false }
        switch title {
        case "Hint", "Answer", "Solution", "Worked solution", "Check your guess", "Selected printed answers": return true
        default: return title.hasPrefix("Printed answers for ")
        }
    }

    /// Leave both controls visible when a hint and answer share a question.
    func replyAnchor(in lines: [Self]) -> CGRect {
        var box = CGRect(x: x, y: y, width: w, height: h)
        for l in lines where l.previewsReply && l.y <= y + h + 10 && l.y + l.h >= y - 10 {
            box = box.union(CGRect(x: l.x, y: l.y, width: l.w, height: l.h))
        }
        return box
    }
}

/// A local reading copy. Only the explicit expansion button goes through the notebook's
/// synced fold rows. The pad remains usable throughout, including while getting the sheet.
struct QuestionPreview: View {
    let line: PageOpening.Line
    let written: Bool
    let load: @MainActor () async -> LayoutArtifact?
    let expand: () -> Void
    let close: () -> Void
    let fitted: (CGFloat) -> Void

    struct Picture: Sendable {
        let image: CGImage
        let words: String
    }
    @State private var picture: Picture?
    @State private var finished = false

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Text(line.title).font(.headline).lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
                Button(written ? "Open with notes" : "Open in page", action: expand)
                    .font(.subheadline.weight(.medium)).foregroundStyle(Color.accentColor)
                    .accessibilityHint("Expands the page on all devices so you can annotate it")
                Button(action: close) {
                    Image(systemName: "xmark").font(.body.weight(.medium)).foregroundStyle(.secondary)
                        .frame(width: 44, height: 44).contentShape(Rectangle())
                }.accessibilityLabel("Close preview")
            }
            .buttonStyle(.plain)
            .padding(.leading, 14)
            Divider()
            if let picture {
                ScrollView {
                    Image(decorative: picture.image, scale: 1).resizable().scaledToFit()
                        .accessibilityElement().accessibilityLabel(picture.words.isEmpty ? "Picture from \(line.title)" : picture.words)
                        .padding(.horizontal, 12).padding(.vertical, 6)
                }
                .background(Color.white)
            } else if finished {
                Text("Preview unavailable. Open in page to try again.").font(.callout).padding(12)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(.background)
        .task {
            defer { finished = true }
            guard let sheet = await load(), !Task.isCancelled else { return }
            let result = await Task.detached(priority: .userInitiated) { Self.cut(line, from: sheet) }.value
            guard let result, !Task.isCancelled else { return }
            picture = result
            fitted(CGFloat(result.image.height) / CGFloat(result.image.width))
        }
    }

    /// In screen points, with y increasing down. Long answers scroll inside the card.
    static func frame(anchor: CGRect, column: CGRect, screen: CGRect, ratio: CGFloat?) -> CGRect {
        let left = max(screen.minX, column.minX + 10), right = min(screen.maxX, column.maxX - 10)
        let width = min(screen.width, 700, max(250, right - left))
        let top = screen.minY
        let below = screen.maxY - anchor.maxY - 6, above = anchor.minY - top - 6
        let wanted = max(100, min(screen.height * 0.65, ratio.map { 60 + ceil((width - 24) * $0) } ?? 120))
        let up = below < wanted && above > below
        let height = max(96, min(wanted, up ? above : below))
        let y = up ? anchor.minY - height - 6 : anchor.maxY + 6
        return CGRect(x: min(left, screen.maxX - width), y: max(top, min(y, screen.maxY - height)), width: width, height: height)
    }

    /// Draw just the requested body, keeping equations and figures exactly as printed. The
    /// sheet has *every* row open, so omit any nested disclosures, including their headers.
    nonisolated static func cut(_ line: PageOpening.Line, from sheet: LayoutArtifact) -> Picture? {
        let g = sheet.geometry, actions = g.actions.filter { $0.kind == "fold" }
        guard actions.indices.contains(line.n) else { return nil }
        let a = actions[line.n]
        guard let fold = SheetFold(a.data["fold"]), fold.key == line.key, !fold.wide,
              a.w > 0, fold.h > 0, fold.y >= 0, fold.y + fold.h <= g.snapshotHeight + 1,
              let doc = CGPDFDocument(sheet.pdf as CFURL), let page = doc.page(at: 1) else { return nil }
        let media = page.getBoxRect(.mediaBox)
        guard media.width > 0, g.width > 0 else { return nil }
        var slices: [Range<Double>] = [], y = fold.y
        for child in actions.sorted(by: { $0.y < $1.y }) {
            guard let body = SheetFold(child.data["fold"]), body.up == line.n else { continue }
            if child.y > y { slices.append(y..<min(child.y, fold.y + fold.h)) }
            y = max(y, body.y + body.h)
        }
        if y < fold.y + fold.h { slices.append(y..<(fold.y + fold.h)) }
        let height = slices.reduce(0) { $0 + ($1.upperBound - $1.lowerBound) }
        guard height > 0 else { return nil }
        // Bound even a multi-page answer key. The full vector version is available in the page.
        let scale = min(2.5, sqrt(8_000_000 / (a.w * height)), 16_000 / height)
        guard let ctx = CGContext(data: nil, width: Int(ceil(a.w * scale)), height: Int(ceil(height * scale)),
                                  bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        ctx.scaleBy(x: scale, y: scale)
        var top = height
        let unit = g.width / media.width
        for range in slices {
            let h = range.upperBound - range.lowerBound
            ctx.saveGState()
            ctx.clip(to: CGRect(x: 0, y: top - h, width: a.w, height: h))
            ctx.translateBy(x: -a.x, y: top + range.lowerBound - media.height * unit)
            ctx.scaleBy(x: unit, y: unit)
            ctx.translateBy(x: -media.minX, y: -media.minY)
            ctx.drawPDFPage(page)
            ctx.restoreGState()
            top -= h
        }
        let words = g.text.filter { t in slices.contains { $0.contains(t.y + t.h / 2) } }.map(\.t).joined(separator: " ")
        guard let image = ctx.makeImage() else { return nil }
        return Picture(image: image, words: words)
    }
}
