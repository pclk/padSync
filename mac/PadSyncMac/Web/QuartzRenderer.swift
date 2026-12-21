import AppKit
import CoreGraphics
import Foundation
import ImageIO
import PDFKit
import UniformTypeIdentifiers

/// Pure CoreGraphics / Quartz vector rendering shared by both the Track 1 WebKit native bridge
/// (`NativeBridge.swift`) and the Track 2 native Mac notebook canvas & exporter.
enum QuartzRenderer {
    /// CSS pixels (96 dpi) to PDF points (72 dpi).
    static let cssToPt: CGFloat = 0.75

    struct StrokeSpec: Sendable, Equatable {
        let tool: String
        let color: String
        let size: Double
        let opacity: Double
        let pts: [Double]
        let stride: Int

        init(tool: String, color: String, size: Double, opacity: Double = 1.0, pts: [Double], stride: Int = 6) {
            self.tool = tool
            self.color = color
            self.size = size
            self.opacity = opacity
            self.pts = pts
            self.stride = stride
        }
    }

    struct TextBoxSpec: Sendable, Equatable {
        let x: Double
        let y: Double
        let w: Double
        let text: String
        let fontSize: Double
        let color: String

        var contentWidth: CGFloat { max(20, w - 8) }

        var attributedText: NSAttributedString {
            let style = NSMutableParagraphStyle()
            style.lineBreakMode = .byWordWrapping
            return NSAttributedString(string: text, attributes: [
                .font: NSFont.systemFont(ofSize: max(8, fontSize)),
                .foregroundColor: NSColor(cgColor: QuartzRenderer.cgColor(from: color)) ?? .black,
                .paragraphStyle: style,
            ])
        }

        var frame: CGRect {
            let size = CGSize(width: contentWidth, height: CGFloat.greatestFiniteMagnitude)
            let rect = attributedText.boundingRect(with: size, options: [.usesLineFragmentOrigin, .usesFontLeading])
            return CGRect(x: x, y: y, width: w, height: ceil(max(fontSize, rect.height)) + 8)
        }
    }

    struct ImageSpec: Sendable, Equatable {
        let x: Double
        let y: Double
        let w: Double
        let h: Double
        let src: String
    }

    struct PdfPageRef: Sendable, Equatable {
        let documentId: String
        let page: Int
        let pdfWidth: Double
        let height: Double
    }

    struct PageSpec: Sendable {
        let width: Double
        let height: Double
        let template: String
        let pdf: PdfPageRef?
        let strokes: [StrokeSpec]
        let compiledStrokes: [CompiledStroke]?
        let texts: [TextBoxSpec]
        let images: [ImageSpec]

        init(
            width: Double,
            height: Double,
            template: String,
            pdf: PdfPageRef?,
            strokes: [StrokeSpec],
            compiledStrokes: [CompiledStroke]? = nil,
            texts: [TextBoxSpec],
            images: [ImageSpec]
        ) {
            self.width = width
            self.height = height
            self.template = template
            self.pdf = pdf
            self.strokes = strokes
            self.compiledStrokes = compiledStrokes
            self.texts = texts
            self.images = images
        }
    }

    // MARK: - Color parsing

    /// Parses `#rgb`, `#rrggbb`, or `#rrggbbaa` into CGColor without ObjC `Scanner` allocation.
    static func cgColor(from raw: String, alphaOverride: CGFloat? = nil) -> CGColor {
        let s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if s.hasPrefix("#") {
            let hex = s.dropFirst()
            if let val = UInt64(hex, radix: 16) {
                let r, g, b, a: CGFloat
                switch hex.count {
                case 3:
                    r = CGFloat((val >> 8) & 0xF) / 15.0
                    g = CGFloat((val >> 4) & 0xF) / 15.0
                    b = CGFloat(val & 0xF) / 15.0
                    a = 1.0
                case 6:
                    r = CGFloat((val >> 16) & 0xFF) / 255.0
                    g = CGFloat((val >> 8) & 0xFF) / 255.0
                    b = CGFloat(val & 0xFF) / 255.0
                    a = 1.0
                case 8:
                    r = CGFloat((val >> 24) & 0xFF) / 255.0
                    g = CGFloat((val >> 16) & 0xFF) / 255.0
                    b = CGFloat((val >> 8) & 0xFF) / 255.0
                    a = CGFloat(val & 0xFF) / 255.0
                default:
                    return CGColor(red: 0.067, green: 0.094, blue: 0.153, alpha: alphaOverride ?? 1.0)
                }
                return CGColor(red: r, green: g, blue: b, alpha: alphaOverride ?? a)
            }
        }
        return CGColor(red: 0.067, green: 0.094, blue: 0.153, alpha: alphaOverride ?? 1.0)
    }

    // MARK: - Paper templates

    /// Draws paper background + template pattern in top-down CSS-pixel coordinates (MacPaper: every
    /// pattern, colour and line weight of src/lib/paper.ts).
    static func drawPaper(in ctx: CGContext, width: CGFloat, height: CGFloat, template: String, color: String? = nil, weight: String? = nil) {
        MacPaper.draw(in: ctx, width: width, height: height, template: template, color: color, weight: weight)
    }

    // MARK: - PDF page drawing

    /// Draws a 1-based PDFPage scaled to fit `(0, 0, targetWidth, targetHeight)` in a top-down context,
    /// respecting `.cropBox` (with `.mediaBox` fallback) and intrinsic page `/Rotate` angles.
    static func drawPDFPage(_ page: CGPDFPage, in ctx: CGContext, targetWidth: CGFloat, targetHeight: CGFloat) {
        let crop = page.getBoxRect(.cropBox)
        let media = page.getBoxRect(.mediaBox)
        let box = (crop.width > 0 && crop.height > 0) ? crop : media
        guard box.width > 0, box.height > 0, targetWidth > 0, targetHeight > 0 else { return }

        let rot = ((page.rotationAngle % 360) + 360) % 360
        let rotated = (rot == 90 || rot == 270)
        let effW = rotated ? box.height : box.width
        let effH = rotated ? box.width : box.height

        ctx.saveGState()
        ctx.clip(to: CGRect(x: 0, y: 0, width: targetWidth, height: targetHeight))
        // Flip from top-down section coordinates back to PDF bottom-up coordinates.
        ctx.translateBy(x: 0, y: targetHeight)
        ctx.scaleBy(x: targetWidth / effW, y: -(targetHeight / effH))

        switch rot {
        case 90:
            ctx.translateBy(x: 0, y: box.width)
            ctx.rotate(by: -.pi / 2)
        case 180:
            ctx.translateBy(x: box.width, y: box.height)
            ctx.rotate(by: .pi)
        case 270:
            ctx.translateBy(x: box.height, y: 0)
            ctx.rotate(by: .pi / 2)
        default:
            break
        }

        ctx.translateBy(x: -box.minX, y: -box.minY)
        ctx.interpolationQuality = .high
        ctx.drawPDFPage(page)
        ctx.restoreGState()
    }

    // MARK: - Vector ink stroke drawing

    /// Pre-built vector geometry for a stroke so repeated canvas redraws don't re-tessellate ribbon polygons.
    struct CompiledStroke: @unchecked Sendable {
        let isHighlighter: Bool
        let color: CGColor
        let lineWidth: CGFloat
        let path: CGPath
        let startCap: CGRect?
        let endCap: CGRect?
    }

    /// Compiles a stroke into a reusable `CGPath` + caps once off or on the main thread.
    static func compileStroke(_ stroke: StrokeSpec) -> CompiledStroke? {
        let step = max(4, stroke.stride)
        let count = stroke.pts.count / step
        guard count > 0 else { return nil }

        let isHighlighter = stroke.tool == "highlighter"
        let baseAlpha: CGFloat = isHighlighter ? 0.38 : 1.0
        let alpha = baseAlpha * CGFloat(max(0, min(1, stroke.opacity)))
        let color = cgColor(from: stroke.color, alphaOverride: alpha)

        if count == 1 {
            let x = CGFloat(stroke.pts[0])
            let y = CGFloat(stroke.pts[1])
            let r = max(0.8, CGFloat(stroke.size) * 0.5)
            let p = CGMutablePath()
            p.addEllipse(in: CGRect(x: x - r, y: y - r, width: r * 2, height: r * 2))
            return CompiledStroke(isHighlighter: false, color: color, lineWidth: 0, path: p, startCap: nil, endCap: nil)
        }

        if isHighlighter {
            let path = CGMutablePath()
            let x0 = CGFloat(stroke.pts[0]), y0 = CGFloat(stroke.pts[1])
            path.move(to: CGPoint(x: x0, y: y0))
            for i in 1..<count {
                let x = CGFloat(stroke.pts[i * step])
                let y = CGFloat(stroke.pts[i * step + 1])
                if i < count - 1 {
                    let nx = CGFloat(stroke.pts[(i + 1) * step])
                    let ny = CGFloat(stroke.pts[(i + 1) * step + 1])
                    path.addQuadCurve(to: CGPoint(x: (x + nx) * 0.5, y: (y + ny) * 0.5), control: CGPoint(x: x, y: y))
                } else {
                    path.addLine(to: CGPoint(x: x, y: y))
                }
            }
            return CompiledStroke(isHighlighter: true, color: color, lineWidth: CGFloat(max(1.0, stroke.size)), path: path, startCap: nil, endCap: nil)
        }

        // Variable-width filled ribbon polygon for pen strokes (pressure-sensitive, crisp vector in PDF).
        var leftPts: [CGPoint] = []
        var rightPts: [CGPoint] = []
        leftPts.reserveCapacity(count)
        rightPts.reserveCapacity(count)

        let baseWidth = CGFloat(max(0.8, stroke.size))
        for i in 0..<count {
            let x = CGFloat(stroke.pts[i * step])
            let y = CGFloat(stroke.pts[i * step + 1])
            let rawP = CGFloat(stroke.pts[i * step + 2])
            let pressure = (rawP > 0 && rawP <= 1) ? rawP : 0.5
            let radius = max(0.45, baseWidth * (0.35 + 0.65 * pressure) * 0.5)

            let prevIdx = max(0, i - 1)
            let nextIdx = min(count - 1, i + 1)
            let dx = CGFloat(stroke.pts[nextIdx * step] - stroke.pts[prevIdx * step])
            let dy = CGFloat(stroke.pts[nextIdx * step + 1] - stroke.pts[prevIdx * step + 1])
            let len = hypot(dx, dy)
            let nx: CGFloat = len > 0.001 ? -dy / len : 0
            let ny: CGFloat = len > 0.001 ? dx / len : 1

            leftPts.append(CGPoint(x: x + nx * radius, y: y + ny * radius))
            rightPts.append(CGPoint(x: x - nx * radius, y: y - ny * radius))
        }

        let outline = CGMutablePath()
        outline.move(to: leftPts[0])
        for i in 1..<leftPts.count {
            let p = leftPts[i]
            if i + 1 < leftPts.count {
                let n = leftPts[i + 1]
                outline.addQuadCurve(to: CGPoint(x: (p.x + n.x) * 0.5, y: (p.y + n.y) * 0.5), control: p)
            } else {
                outline.addLine(to: p)
            }
        }
        let lastX = CGFloat(stroke.pts[(count - 1) * step])
        let lastY = CGFloat(stroke.pts[(count - 1) * step + 1])
        outline.addQuadCurve(to: rightPts[count - 1], control: CGPoint(x: lastX, y: lastY))
        for i in stride(from: count - 2, through: 0, by: -1) {
            let p = rightPts[i]
            if i > 0 {
                let n = rightPts[i - 1]
                outline.addQuadCurve(to: CGPoint(x: (p.x + n.x) * 0.5, y: (p.y + n.y) * 0.5), control: p)
            } else {
                outline.addLine(to: p)
            }
        }
        outline.closeSubpath()

        let r0 = max(0.45, baseWidth * (0.35 + 0.65 * CGFloat(stroke.pts[2] > 0 ? stroke.pts[2] : 0.5)) * 0.5)
        let r1 = max(0.45, baseWidth * (0.35 + 0.65 * CGFloat(stroke.pts[(count - 1) * step + 2] > 0 ? stroke.pts[(count - 1) * step + 2] : 0.5)) * 0.5)
        let cap0 = CGRect(x: CGFloat(stroke.pts[0]) - r0, y: CGFloat(stroke.pts[1]) - r0, width: r0 * 2, height: r0 * 2)
        let cap1 = CGRect(x: lastX - r1, y: lastY - r1, width: r1 * 2, height: r1 * 2)
        return CompiledStroke(isHighlighter: false, color: color, lineWidth: 0, path: outline, startCap: cap0, endCap: cap1)
    }

    /// Draws pre-compiled strokes (highlighters first with multiply blend, then pens).
    static func drawCompiledStrokes(_ strokes: [CompiledStroke], in ctx: CGContext) {
        var hasHighlighters = false
        for s in strokes where s.isHighlighter {
            if !hasHighlighters {
                ctx.saveGState()
                ctx.setBlendMode(.multiply)
                ctx.setLineCap(.butt)
                ctx.setLineJoin(.round)
                hasHighlighters = true
            }
            ctx.setStrokeColor(s.color)
            ctx.setLineWidth(s.lineWidth)
            ctx.addPath(s.path)
            ctx.strokePath()
        }
        if hasHighlighters { ctx.restoreGState() }

        for s in strokes where !s.isHighlighter {
            ctx.setFillColor(s.color)
            ctx.addPath(s.path)
            ctx.fillPath()
            if let cap0 = s.startCap { ctx.fillEllipse(in: cap0) }
            if let cap1 = s.endCap { ctx.fillEllipse(in: cap1) }
        }
    }

    /// Draws all strokes in top-down CSS coordinates: highlighters first (multiply blend), then pens.
    static func drawStrokes(_ strokes: [StrokeSpec], in ctx: CGContext) {
        drawCompiledStrokes(strokes.compactMap(compileStroke), in: ctx)
    }

    /// Draws one stroke smoothly with quadratic midpoint interpolation and pressure-modulated width.
    static func drawStroke(_ stroke: StrokeSpec, in ctx: CGContext) {
        guard let compiled = compileStroke(stroke) else { return }
        drawCompiledStrokes([compiled], in: ctx)
    }

    // MARK: - Text boxes & pasted images

    static func drawImages(_ images: [ImageSpec], in ctx: CGContext) {
        for im in images {
            guard let cgImg = decodeDataURIImage(im.src) else { continue }
            ctx.saveGState()
            let rect = CGRect(x: im.x, y: im.y, width: im.w, height: im.h)
            // Flip locally so image draws right-side up in top-down coordinates.
            ctx.translateBy(x: rect.minX, y: rect.maxY)
            ctx.scaleBy(x: 1, y: -1)
            ctx.draw(cgImg, in: CGRect(origin: .zero, size: rect.size))
            ctx.restoreGState()
        }
    }

    static func drawTextBoxes(_ boxes: [TextBoxSpec], in ctx: CGContext) {
        guard !boxes.isEmpty else { return }
        ctx.saveGState()
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(cgContext: ctx, flipped: true)
        for box in boxes {
            box.attributedText.draw(with: CGRect(x: box.x + 4, y: box.y + 4, width: box.contentWidth, height: .greatestFiniteMagnitude),
                                    options: [.usesLineFragmentOrigin, .usesFontLeading])
        }
        NSGraphicsContext.restoreGraphicsState()
        ctx.restoreGState()
    }

    private nonisolated(unsafe) static let decodedImageCache: NSCache<NSString, CGImage> = {
        let c = NSCache<NSString, CGImage>()
        c.countLimit = 64
        c.totalCostLimit = 64 * 1024 * 1024
        return c
    }()

    static func decodeDataURIImage(_ src: String) -> CGImage? {
        guard src.hasPrefix("data:image/"), let comma = src.firstIndex(of: ",") else { return nil }
        let key = src as NSString
        if let hit = decodedImageCache.object(forKey: key) { return hit }
        let b64 = String(src[src.index(after: comma)...])
        guard let data = Data(base64Encoded: b64),
              let source = CGImageSourceCreateWithData(data as CFData, nil),
              let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else { return nil }
        let cost = image.bytesPerRow * image.height
        decodedImageCache.setObject(image, forKey: key, cost: cost)
        return image
    }

    // MARK: - Complete page rendering (Vector PDF & PNG)

    static func drawPage(_ spec: PageSpec, pdfProvider: (String) -> CGPDFDocument?, in ctx: CGContext) {
        let w = CGFloat(max(1, spec.width))
        let h = CGFloat(max(1, spec.height))
        if let pdf = spec.pdf, let doc = pdfProvider(pdf.documentId), let cgPage = doc.page(at: pdf.page) {
            ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
            ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
            drawPDFPage(cgPage, in: ctx, targetWidth: CGFloat(pdf.pdfWidth), targetHeight: CGFloat(pdf.height))
        } else {
            drawPaper(in: ctx, width: w, height: h, template: spec.template)
        }
        drawImages(spec.images, in: ctx)
        drawTextBoxes(spec.texts, in: ctx)
        if let compiled = spec.compiledStrokes {
            drawCompiledStrokes(compiled, in: ctx)
        } else {
            drawStrokes(spec.strokes, in: ctx)
        }
    }

    /// Builds a true vector PDF for one or more pages directly in memory using Quartz CGPDFContext.
    static func buildVectorPDF(pages: [PageSpec], pdfProvider: (String) -> CGPDFDocument?) -> Data? {
        guard !pages.isEmpty else { return nil }
        let data = NSMutableData()
        guard let consumer = CGDataConsumer(data: data as CFMutableData) else { return nil }
        var firstBox = CGRect(x: 0, y: 0, width: CGFloat(pages[0].width) * cssToPt, height: CGFloat(pages[0].height) * cssToPt)
        guard let ctx = CGContext(consumer: consumer, mediaBox: &firstBox, nil) else { return nil }

        for page in pages {
            let ptW = CGFloat(max(1, page.width)) * cssToPt
            let ptH = CGFloat(max(1, page.height)) * cssToPt
            var box = CGRect(x: 0, y: 0, width: ptW, height: ptH)
            let boxData = Data(bytes: &box, count: MemoryLayout<CGRect>.size) as CFData
            let info = [kCGPDFContextMediaBox as String: boxData] as CFDictionary
            ctx.beginPDFPage(info)
            ctx.saveGState()
            // Top-down CSS-pixel coordinate system scaled to PDF points (0.75).
            ctx.translateBy(x: 0, y: ptH)
            ctx.scaleBy(x: cssToPt, y: -cssToPt)
            drawPage(page, pdfProvider: pdfProvider, in: ctx)
            ctx.restoreGState()
            ctx.endPDFPage()
        }
        ctx.closePDF()
        return data as Data
    }

    /// Renders a single page spec into a PNG bitmap via CoreGraphics.
    static func renderPNG(page: PageSpec, scale: CGFloat, crop: CGRect? = nil, pdfProvider: (String) -> CGPDFDocument?) -> Data? {
        let bounds = CGRect(x: 0, y: 0, width: page.width, height: page.height)
        let area = bounds.intersection(crop ?? bounds)
        guard !area.isEmpty, area.width.isFinite, area.height.isFinite else { return nil }
        let clampedScale = min(max(0.25, min(3.0, scale)), 8192 / max(area.width, area.height))
        let pxW = max(1, Int(ceil(area.width * clampedScale)))
        let pxH = max(1, Int(ceil(area.height * clampedScale)))
        guard let space = CGColorSpace(name: CGColorSpace.sRGB),
              let ctx = CGContext(data: nil, width: pxW, height: pxH, bitsPerComponent: 8, bytesPerRow: 0,
                                  space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        ctx.translateBy(x: 0, y: CGFloat(pxH))
        ctx.scaleBy(x: clampedScale, y: -clampedScale)
        ctx.translateBy(x: -area.minX, y: -area.minY)
        ctx.clip(to: area)
        drawPage(page, pdfProvider: pdfProvider, in: ctx)
        guard let image = ctx.makeImage() else { return nil }
        return encodeImage(image, type: UTType.png.identifier as CFString, quality: nil)
    }

    /// Renders one 1-based page from a `CGPDFDocument` directly into PNG or JPEG bytes.
    static func renderPDFPage(_ doc: CGPDFDocument, pageNumber: Int, width: CGFloat, height: CGFloat, scale: CGFloat, asJPEG: Bool = false) -> (data: Data, width: Int, height: Int)? {
        guard let page = doc.page(at: pageNumber) else { return nil }
        let clamped = max(0.25, min(3.0, scale))
        let pxW = max(1, Int(ceil(width * clamped)))
        let pxH = max(1, Int(ceil(height * clamped)))
        guard let space = CGColorSpace(name: CGColorSpace.sRGB),
              let ctx = CGContext(data: nil, width: pxW, height: pxH, bitsPerComponent: 8, bytesPerRow: 0,
                                  space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
        ctx.fill(CGRect(x: 0, y: 0, width: CGFloat(pxW), height: CGFloat(pxH)))
        ctx.translateBy(x: 0, y: CGFloat(pxH))
        ctx.scaleBy(x: clamped, y: -clamped)
        drawPDFPage(page, in: ctx, targetWidth: width, targetHeight: height)
        guard let image = ctx.makeImage(),
              let encoded = encodeImage(image,
                                        type: (asJPEG ? UTType.jpeg : UTType.png).identifier as CFString,
                                        quality: asJPEG ? 0.90 : nil) else { return nil }
        return (encoded, pxW, pxH)
    }

    static func encodeImage(_ image: CGImage, type: CFString, quality: CGFloat?) -> Data? {
        let out = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(out as CFMutableData, type, 1, nil) else { return nil }
        if let quality {
            let props = [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary
            CGImageDestinationAddImage(dest, image, props)
        } else {
            CGImageDestinationAddImage(dest, image, nil)
        }
        guard CGImageDestinationFinalize(dest) else { return nil }
        return out as Data
    }
}
