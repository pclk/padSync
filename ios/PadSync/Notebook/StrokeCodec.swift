import PencilKit
import UIKit

/// Converts between padSync strokes (`StrokeData` in src/lib/types.ts) and PencilKit strokes.
///
/// Web strokes are rebuilt from their samples: x, y, pressure, altitude, azimuth, t (stride 6).
/// Strokes drawn here also keep their PencilKit original (`pk`, a one-stroke PKDrawing) so they
/// reopen exactly as drawn; `pkAt` is the first sample when it was saved, and the web's lasso
/// only ever translates `pts`, so any difference is applied as a move. `pkScale` is how much bigger
/// it is since, when its slide changed size (PadModel.SlideLayout).
enum StrokeCodec {
    static let stride = 6
    /// Apple Pencil's UITouch.maximumPossibleForce; web pressure is force / max.
    static let maxForce: CGFloat = 4.166_666_7
    /// perfect-freehand's thinning for pen strokes (DEFAULT_PEN in src/ink/pen-feel.ts).
    static let defaultThinning = 0.3

    // A PKStrokePoint's size isn't the width PencilKit draws. Measured (RenderWidthTests): pen,
    // monoline and fountain pen draw 2·(size − 2) pt, so size 2 is invisible; the marker draws
    // 0.485·size. These convert a line width in points to a point size and back.
    static func pointSize(forWidth width: Double, marker: Bool) -> Double {
        marker ? width / 0.485 : width / 2 + 2
    }

    static func width(forPointSize size: Double, marker: Bool) -> Double {
        marker ? size * 0.485 : max(0.25, 2 * (size - 2))
    }

    /// Identifies a stroke across drawing changes on iPadOS 26 (PKStroke.id needs iPadOS 27).
    /// A lasso move changes the transform, not the path, so the key survives it.
    struct Key: Hashable {
        let created: TimeInterval
        let count: Int
        let seed: UInt32
    }

    static func key(_ stroke: PKStroke) -> Key {
        Key(created: stroke.path.creationDate.timeIntervalSinceReferenceDate, count: stroke.path.count, seed: stroke.randomSeed)
    }

    // MARK: padSync → PencilKit

    static func stroke(id: String, data: JSONValue) -> PKStroke? {
        guard let rawPts = data["pts"]?.array, rawPts.count >= stride else { return nil }
        // Fast path: PencilKit strokes only need first & last point to verify transform — avoid allocating [Double] for every sample.
        if let original = original(data, rawPts: rawPts) { return original }
        let pts = rawPts.compactMap(\.double)
        guard pts.count >= stride else { return nil }

        let highlighter = data["tool"]?.string == "highlighter"
        let pen = data["input"]?.string == "pen"
        let size = data["size"]?.double ?? 2.2
        let thinning = data["pen"]?["thinning"]?.double ?? defaultThinning
        let t0 = data["t0"]?.double ?? 0
        // Touchdown and lift-off report ~0 pressure; hold the nearest real value (like smoothPressure).
        var firstReal = 0.5
        for i in Swift.stride(from: 2, to: pts.count, by: stride) {
            if pts[i] >= 0.05 { firstReal = pts[i]; break }
        }
        var pressure = firstReal
        var points: [PKStrokePoint] = []
        points.reserveCapacity(pts.count / stride)
        for i in Swift.stride(from: 0, to: pts.count - stride + 1, by: stride) {
            if pts[i + 2] >= 0.05 { pressure = pts[i + 2] }
            // perfect-freehand's radius: size · (0.5 − thinning · (0.5 − pressure)), linear easing.
            let lineWidth = highlighter || !pen ? size : 2 * size * (0.5 - thinning * (0.5 - pressure))
            let width = pointSize(forWidth: lineWidth, marker: highlighter)
            let altitude = pts[i + 3] > 0 ? pts[i + 3] : .pi / 2
            points.append(PKStrokePoint(location: CGPoint(x: pts[i], y: pts[i + 1]), timeOffset: max(0, pts[i + 5]) / 1000,
                                        size: CGSize(width: width, height: width), opacity: 1,
                                        force: pressure * maxForce, azimuth: pts[i + 4], altitude: altitude))
        }
        if points.count == 1 { points.append(points[0]) } // a tap: PencilKit needs two points for a dot
        let ink = PKInk(highlighter ? .marker : .pen, color: UIColor(hex: data["color"]?.string) ?? .black)
        let path = PKStrokePath(controlPoints: points, creationDate: Date(timeIntervalSince1970: t0 / 1000))
        return PKStroke(ink: ink, path: path, randomSeed: seed(id))
    }

    /// The PencilKit stroke kept in the row, when the row still describes it: moved (translated) is
    /// fine, recoloured takes the new colour, but resized or reshaped elsewhere (the end no longer
    /// where the move puts it) means the copy is stale, and the stroke is rebuilt from `pts`.
    private static func original(_ data: JSONValue, rawPts: [JSONValue]) -> PKStroke? {
        guard let encoded = data["pk"]?.string, let at = data["pkAt"]?.array, at.count == 2,
              let ax = at[0].double, let ay = at[1].double,
              let p0x = rawPts[0].double, let p0y = rawPts[1].double,
              let bytes = Data(base64Encoded: encoded), let drawing = try? PKDrawing(data: bytes),
              var stroke = drawing.strokes.first else { return nil }
        let k = data["pkScale"]?.double ?? 1
        guard k > 0 else { return nil }
        // Each point p of the copy is at p·k + (dx, dy).
        let dx = p0x - ax * k, dy = p0y - ay * k
        if stroke.path.count > 1, rawPts.count >= stride,
           let lastX = rawPts[rawPts.count - stride].double, let lastY = rawPts[rawPts.count - stride + 1].double {
            let end = stroke.path.interpolatedPoint(at: CGFloat(stroke.path.count - 1)).location.applying(stroke.transform)
            if abs(lastX - dx - end.x * k) > 4 || abs(lastY - dy - end.y * k) > 4 { return nil }
        }
        if k != 1 || dx != 0 || dy != 0 { stroke.transform = stroke.transform.concatenating(CGAffineTransform(a: k, b: 0, c: 0, d: k, tx: dx, ty: dy)) }
        if let color = UIColor(hex: data["color"]?.string), color.hex.lowercased() != stroke.ink.color.hex.lowercased() {
            stroke.ink = PKInk(stroke.ink.inkType, color: color)
        }
        return stroke
    }

    /// A stable seed per id, so a rebuilt stroke keeps its Key.
    static func seed(_ id: String) -> UInt32 {
        var hash: UInt32 = 2_166_136_261 // FNV-1a
        for byte in id.utf8 { hash = (hash ^ UInt32(byte)) &* 16_777_619 }
        return hash
    }

    // MARK: PencilKit → padSync

    /// `layerId`: the handwriting layer it's on (FT-037); nil or "default" leaves it untagged, as the web does.
    static func data(for stroke: PKStroke, device: String, layerId: String? = nil) -> JSONValue {
        let highlighter = stroke.ink.inkType == .marker
        // A lasso Bigger or Smaller scales the transform; line widths scale with it.
        let t = stroke.transform
        let scale = sqrt(abs(Double(t.a * t.d - t.b * t.c)))
        // Points along the curve every 2 pt, ending exactly at the end, like the web's own Pencil
        // samples. One per control point was too sparse: the web's smoothing and tap detection
        // shortened quick strokes (an "=" drew as ":"). Positions include any lasso move.
        var samples = Array(stroke.path.interpolatedPoints(by: .distance(2)))
        if stroke.path.count > 1 {
            let end = stroke.path.interpolatedPoint(at: CGFloat(stroke.path.count - 1))
            if let last = samples.last, hypot(last.location.x - end.location.x, last.location.y - end.location.y) > 0.25 { samples.append(end) }
        }
        var pts: [JSONValue] = []
        pts.reserveCapacity(samples.count * stride)
        var impliedSizes: [Double] = []
        impliedSizes.reserveCapacity(samples.count)
        for p in samples {
            let at = p.location.applying(stroke.transform)
            let pressure = p.force > 0 ? min(1, Double(p.force / maxForce)) : 0.5
            pts.append(.double(round2(at.x)))
            pts.append(.double(round2(at.y)))
            pts.append(.double(round3(pressure)))
            pts.append(.double(round3(p.altitude)))
            pts.append(.double(round3(p.azimuth)))
            pts.append(.int(Int64((p.timeOffset * 1000).rounded())))
            let width = width(forPointSize: Double(p.size.width), marker: highlighter) * scale
            impliedSizes.append(highlighter ? width : width / (2 * (0.5 - defaultThinning * (0.5 - pressure))))
        }
        if pts.isEmpty, let p = stroke.path.first {
            let at = p.location.applying(stroke.transform)
            pts = [.double(round2(at.x)), .double(round2(at.y)), .double(0.5), .double(round3(p.altitude)), .double(round3(p.azimuth)), .int(0)]
            impliedSizes = [width(forPointSize: Double(p.size.width), marker: highlighter)]
        }
        impliedSizes.sort()
        let size = impliedSizes.isEmpty ? 2.2 : impliedSizes[impliedSizes.count / 2]
        let original = (try? PKDrawing(strokes: [stroke]).dataRepresentation().base64EncodedString()) ?? ""
        var out: [String: JSONValue] = [
            "tool": .string(highlighter ? "highlighter" : "pen"),
            "color": .string(stroke.ink.color.hex),
            "size": .double(round2(size)),
            "pts": .array(pts),
            "t0": .int(Int64((stroke.path.creationDate.timeIntervalSince1970 * 1000).rounded())),
            "input": .string("pen"),
            "device": .string(device),
            "ink": .string(stroke.ink.inkType.rawValue),
            "pk": .string(original),
            "pkAt": .array(Array(pts.prefix(2))),
        ]
        if let layerId, layerId != InkLayers.defaultLayer { out["layerId"] = .string(layerId) }
        return .object(out)
    }

    private static func round2(_ v: CGFloat) -> Double { (Double(v) * 100).rounded() / 100 }
    private static func round2(_ v: Double) -> Double { (v * 100).rounded() / 100 }
    private static func round3(_ v: CGFloat) -> Double { (Double(v) * 1000).rounded() / 1000 }
    private static func round3(_ v: Double) -> Double { (v * 1000).rounded() / 1000 }

    /// Lowest edge of a stroke's samples plus its width, for section growth.
    static func bottom(_ data: JSONValue) -> Double {
        guard case .object(let o) = data, case .array(let pts) = o["pts"] else { return 0 }
        var maxY = 0.0
        var i = 1
        let count = pts.count
        while i < count {
            switch pts[i] {
            case .double(let y): if y > maxY { maxY = y }
            case .int(let y): let d = Double(y); if d > maxY { maxY = d }
            default: break
            }
            i += stride
        }
        return maxY + (o["size"]?.double ?? 0)
    }
}

/// 21-character URL-safe ids, like nanoid() on the web.
func newId() -> String {
    let alphabet = Array("useandom-26T198340PX75pxJACKVERYMINDBUSHWOLF_GQZbfghjklqvwyzrict")
    return String((0..<21).map { _ in alphabet.randomElement()! })
}

extension UIColor {
    /// `#rgb`, `#rrggbb` or `#rrggbbaa`.
    convenience init?(hex: String?) {
        guard var s = hex?.trimmingCharacters(in: .whitespaces), s.hasPrefix("#") else { return nil }
        s.removeFirst()
        if s.count == 3 { s = s.map { "\($0)\($0)" }.joined() }
        guard s.count == 6 || s.count == 8, let v = UInt64(s, radix: 16) else { return nil }
        let rgba = s.count == 6 ? (v << 8) | 0xff : v
        self.init(red: CGFloat((rgba >> 24) & 0xff) / 255, green: CGFloat((rgba >> 16) & 0xff) / 255,
                  blue: CGFloat((rgba >> 8) & 0xff) / 255, alpha: CGFloat(rgba & 0xff) / 255)
    }

    private static let lightTraits = UITraitCollection(userInterfaceStyle: .light)
    private static let hexDigits: [UInt8] = Array("0123456789abcdef".utf8)

    /// `#rrggbb`, light appearance (paper is always light).
    var hex: String {
        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        resolvedColor(with: Self.lightTraits).getRed(&r, green: &g, blue: &b, alpha: &a)
        let ri = Int((min(1, max(0, r)) * 255).rounded())
        let gi = Int((min(1, max(0, g)) * 255).rounded())
        let bi = Int((min(1, max(0, b)) * 255).rounded())
        let d = Self.hexDigits
        return String(decoding: [0x23, d[ri >> 4], d[ri & 0xf], d[gi >> 4], d[gi & 0xf], d[bi >> 4], d[bi & 0xf]], as: UTF8.self)
    }
}
