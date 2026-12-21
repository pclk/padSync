import AppKit
import ImageIO
import PadModel
import UniformTypeIdentifiers

/// Retain the original row, including fields like a phone note's audio, across geometry edits.
struct NotebookObject: Sendable {
    let row: Entity
    let frame: CGRect
    let text: QuartzRenderer.TextBoxSpec?
    let image: QuartzRenderer.ImageSpec?

    init?(_ row: Entity) {
        self.row = row
        let d = row.data
        let x = d["x"]?.double ?? 40, y = d["y"]?.double ?? 40
        switch row.kind {
        case .image:
            guard let src = d["src"]?.string else { return nil }
            let w = d["w"]?.double ?? 200, h = d["h"]?.double ?? 200
            guard w > 0, h > 0 else { return nil }
            frame = CGRect(x: x, y: y, width: w, height: h)
            image = .init(x: x, y: y, w: w, h: h, src: src)
            text = nil
        case .textbox:
            guard let string = d["text"]?.string else { return nil }
            let box = QuartzRenderer.TextBoxSpec(x: x, y: y, w: d["w"]?.double ?? 320, text: string,
                                                 fontSize: d["fontSize"]?.double ?? 18, color: d["color"]?.string ?? "#111827")
            frame = box.frame
            text = box
            image = nil
        default: return nil
        }
    }

    func positioned(_ rect: CGRect) -> Entity {
        var result = row
        result.data["x"] = .double(rect.minX)
        result.data["y"] = .double(rect.minY)
        result.data["w"] = .double(rect.width)
        if image != nil { result.data["h"] = .double(rect.height) }
        return result
    }
}

/// Like src/lib/page-images.ts, prefer lossless screenshots, cap the long edge at 2400 pixels
/// and keep the data URL under the notebook's size budget. Run the codec off the main thread.
struct NotebookPicture: Sendable {
    let src: String
    let pixels: CGSize

    func pageSize(pageWidth: CGFloat) -> CGSize {
        let width = min(pageWidth, 900, max(24, pixels.width / 2), 1200 * pixels.width / pixels.height)
        return CGSize(width: width, height: width * pixels.height / pixels.width)
    }

    static func read(_ data: Data) -> NotebookPicture? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let w = props[kCGImagePropertyPixelWidth] as? Int,
              let h = props[kCGImagePropertyPixelHeight] as? Int, w > 0, h > 0 else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: min(2400, max(w, h))
        ]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        return encode(image)
    }

    static func cropped(_ src: String, frame: CGRect, keep: CGRect) -> NotebookPicture? {
        guard let image = QuartzRenderer.decodeDataURIImage(src), !frame.isEmpty else { return nil }
        let pixels = NotebookGeometry.pixels(for: keep, in: frame, size: CGSize(width: image.width, height: image.height))
        guard !pixels.isEmpty, let part = image.cropping(to: pixels) else { return nil }
        return encode(part)
    }

    private static func encode(_ image: CGImage) -> NotebookPicture? {
        func result(_ bitmap: CGImage, quality: CGFloat? = nil) -> NotebookPicture? {
            let type: UTType = quality == nil ? .png : .jpeg
            guard let data = QuartzRenderer.encodeImage(bitmap, type: type.identifier as CFString, quality: quality) else { return nil }
            let prefix = quality == nil ? "data:image/png;base64," : "data:image/jpeg;base64,"
            guard prefix.utf8.count + 4 * ((data.count + 2) / 3) <= 1_100_000 else { return nil }
            let src = prefix + data.base64EncodedString()
            return .init(src: src, pixels: CGSize(width: bitmap.width, height: bitmap.height))
        }
        if max(image.width, image.height) <= 2400, let png = result(image) { return png }
        // Flatten transparency onto paper for JPEG. Noisy photos may need a smaller raster.
        for limit in [2400, 1600, 1000] {
            let scale = min(1, Double(limit) / Double(max(image.width, image.height)))
            let w = max(1, Int(Double(image.width) * scale)), h = max(1, Int(Double(image.height) * scale))
            guard let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
                                      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
            else { return nil }
            let rect = CGRect(x: 0, y: 0, width: w, height: h)
            ctx.setFillColor(gray: 1, alpha: 1)
            ctx.fill(rect)
            ctx.interpolationQuality = .high
            ctx.draw(image, in: rect)
            guard let bitmap = ctx.makeImage() else { return nil }
            for quality in [0.85, 0.7, 0.5] {
                if let jpeg = result(bitmap, quality: quality) { return jpeg }
            }
        }
        return nil
    }
}
