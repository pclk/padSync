import AppKit
import SwiftUI

enum LibraryStyle {
    static let palette: [UInt32] = [0x515792, 0x165850, 0xD8AC5F, 0xAC4D2D, 0x20598D, 0x72394B, 0x6F7760, 0x40465B]
    static func color(_ n: Int) -> Color { Color(nsColor: NSColor(hex: palette[n])) }
    static func tint(_ code: String) -> Color {
        switch LibraryPersonalization.courseStyle(code) {
        case 0: return Pad.brand700
        case 1: return Pad.dyn(0xB4501B, 0xFFB17C)
        case 2: return Pad.dyn(0x117767, 0x64D8B8)
        case 3: return Pad.dyn(0x1475AC, 0x86D0FF)
        case 4: return Pad.dyn(0x8E4498, 0xDFB0F4)
        default: return Pad.dyn(0x936329, 0xFFD389)
        }
    }
}

/// The same folder artwork is rasterised once per subject for recycled AppKit rows.
struct LibraryFolderIcon: View {
    var code: String? = nil
    private var style: Int { code.map(LibraryPersonalization.courseStyle) ?? 3 }
    private static let top: [UInt32] = [0x9CB8FF, 0xFFC790, 0x83E0C9, 0x99DDFF, 0xE7B2F1, 0xF8D989]
    private static let base: [UInt32] = [0x5275ED, 0xF68952, 0x21AE8B, 0x46A6EE, 0xB879D1, 0xD6A246]
    private static let symbols = ["point.3.connected.trianglepath.dotted", "chart.xyaxis.line", "feather", "book", "atom", "pencil.and.ruler"]

    var body: some View {
        GeometryReader { proxy in
            let w = proxy.size.width
            let h = w * 0.79
            let hi = Color(nsColor: NSColor(hex: Self.top[style]))
            let lo = Color(nsColor: NSColor(hex: Self.base[style]))
            ZStack(alignment: .bottomLeading) {
                RoundedRectangle(cornerRadius: w * 0.08).fill(lo)
                    .frame(width: w * 0.49, height: h).brightness(-0.11)
                RoundedRectangle(cornerRadius: w * 0.07).fill(lo)
                    .frame(height: h * 0.89).brightness(-0.11)
                RoundedRectangle(cornerRadius: w * 0.05).fill(.white)
                    .frame(width: w * 0.85, height: h * 0.82)
                    .rotationEffect(.degrees(-5)).offset(x: w * 0.07)
                RoundedRectangle(cornerRadius: w * 0.07)
                    .fill(LinearGradient(colors: [hi, lo], startPoint: .top, endPoint: .bottom))
                    .overlay { RoundedRectangle(cornerRadius: w * 0.07).strokeBorder(.white.opacity(0.3)) }
                    .overlay {
                        if code != nil {
                            Image(systemName: Self.symbols[style]).font(.system(size: w * 0.28, weight: .medium))
                                .foregroundStyle(.white).shadow(color: .black.opacity(0.12), radius: 1, y: 1)
                        }
                    }
                    .frame(height: h * 0.76)
            }
            .frame(width: w, height: h).position(x: w / 2, y: proxy.size.height / 2)
            .shadow(color: .black.opacity(0.12), radius: 2, y: 2)
        }
        .accessibilityHidden(true)
    }

    @MainActor private static var images: [Int: NSImage] = [:]
    @MainActor static func image(_ code: String?) -> NSImage? {
        let key = code.map(LibraryPersonalization.courseStyle) ?? -1
        if let image = images[key] { return image }
        let renderer = ImageRenderer(content: LibraryFolderIcon(code: code).frame(width: 84, height: 70).padding(4))
        renderer.scale = 2
        images[key] = renderer.nsImage
        return images[key]
    }
}

struct LibraryCover: View {
    let title: String
    let subtitle: String
    let style: Int

    // Gallery cells reuse the eight backgrounds. The title is a separate text layer
    // so recycling a card never requires rasterizing a whole new cover.
    @MainActor private static var backgrounds: [Int: CGImage] = [:]

    @MainActor static func galleryBackground(style: Int) -> CGImage? {
        if let hit = backgrounds[style] { return hit }
        let renderer = ImageRenderer(content: LibraryCoverBackground(style: style).frame(width: 400, height: 400 * LibraryGridMetrics.thumbnailShape))
        renderer.scale = 2
        backgrounds[style] = renderer.cgImage
        return backgrounds[style]
    }

    private var ink: Color { Color(nsColor: Self.inkColor(style)) }

    static func inkColor(_ style: Int) -> NSColor {
        let colors: [UInt32] = [0xE1E3FF, 0xFFE0A9, 0x4A2B18, 0xFFDEB5, 0xCEE8FF, 0xFFE2A8, 0xFFF0C2, 0xE2DFFF]
        return NSColor(hex: colors[style])
    }

    var body: some View {
        GeometryReader { proxy in
            let size = proxy.size
            let unit = min(size.width, size.height * 0.8)
            ZStack(alignment: .topLeading) {
                LibraryStyle.color(style)
                LibraryOrnament(style: style)
                    .frame(height: size.height * 0.51)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
                VStack(alignment: .leading, spacing: unit * 0.09) {
                    Text(subtitle.uppercased()).font(.system(size: max(6, unit * 0.05), weight: .medium))
                        .tracking(unit * 0.005).lineLimit(2)
                    Text(title.isEmpty ? "Untitled notebook" : title)
                        .font(.system(size: unit * 0.136, weight: .medium, design: .serif))
                        .tracking(-unit * 0.004).lineLimit(3).minimumScaleFactor(0.65)
                }
                .foregroundStyle(ink)
                .frame(width: size.width * 0.8, alignment: .leading)
                .padding(.leading, unit * 0.13).padding(.top, unit * 0.11)
                LibrarySpine().frame(width: unit * 0.085)
            }
            .frame(width: size.width, height: size.height)
            .clipShape(RoundedRectangle(cornerRadius: unit * 0.043))
            .overlay { RoundedRectangle(cornerRadius: unit * 0.043).strokeBorder(.white.opacity(0.23)) }
        }
        .accessibilityLabel(title)
    }
}

/// A gallery card's cover without its words: the colour, the spine, and the drawing along the bottom, clear of
/// the title above it.
private struct LibraryCoverBackground: View {
    let style: Int
    /// The waves run from one side to the other. Every other drawing is whole in a box of its own shape.
    private var waves: Bool { style == 3 || style == 5 }
    var body: some View {
        GeometryReader { proxy in
            let height = proxy.size.height * 0.6
            ZStack(alignment: .leading) {
                LibraryStyle.color(style)
                LibraryOrnament(style: style)
                    .frame(width: waves ? proxy.size.width : height * LibraryOrnament.box.width / LibraryOrnament.box.height, height: height)
                    .padding(.trailing, waves ? 0 : proxy.size.width * 0.05)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomTrailing)
                LibrarySpine().frame(width: proxy.size.width * 0.05)
            }
        }
    }
}

/// The fold down a cover's left side.
private struct LibrarySpine: View {
    var body: some View {
        LinearGradient(colors: [.black.opacity(0.32), .white.opacity(0.12), .black.opacity(0.16), .clear],
                       startPoint: .leading, endPoint: .trailing)
    }
}

private struct LibraryOrnament: View {
    let style: Int
    static let box = CGSize(width: 220, height: 164)

    var body: some View {
        let color = Color(nsColor: LibraryCover.inkColor(style))
        let pattern = style
        return Canvas { context, size in
            let x = size.width / Self.box.width, y = size.height / Self.box.height
            context.scaleBy(x: x, y: y)
            var lines = Path()
            for n in 0..<19 {
                let i = CGFloat(n)
                let r = 39 + 2.8 * i
                switch pattern {
                case 0:
                    lines.move(to: CGPoint(x: 110-r, y: 170))
                    lines.addLine(to: CGPoint(x: 110-r, y: 104))
                    lines.addArc(center: CGPoint(x: 110, y: 104), radius: r, startAngle: .degrees(180), endAngle: .degrees(360), clockwise: false)
                    lines.addLine(to: CGPoint(x: 110+r, y: 170))
                case 1, 4, 7:
                    let angle = i * .pi / 19
                    let rect = CGRect(x: pattern == 7 ? -94 : -65, y: -52, width: pattern == 7 ? 188 : 130, height: 104)
                    let transform = CGAffineTransform(translationX: 110, y: 88).rotated(by: angle)
                    if pattern == 1 { lines.addRect(rect, transform: transform) }
                    else { lines.addEllipse(in: rect, transform: transform) }
                case 2, 6:
                    lines.move(to: CGPoint(x: i*6, y: 166))
                    lines.addLine(to: CGPoint(x: 110 + 85*cos(i*0.17), y: 106 - 92*sin(i*0.17)))
                    lines.addLine(to: CGPoint(x: 220-i*6, y: 166))
                default:
                    lines.move(to: CGPoint(x: -3, y: 40+i*5))
                    lines.addCurve(to: CGPoint(x: 231, y: 34+i*5), control1: CGPoint(x: 131, y: 220+i*4),
                                   control2: CGPoint(x: 106, y: -84+i*5))
                }
            }
            context.stroke(lines, with: .color(color.opacity(0.86)), lineWidth: 1.05)
            if [0, 3, 5].contains(pattern) {
                let center = pattern == 0 ? CGPoint(x: 110, y: 104) : CGPoint(x: 77, y: 38)
                // Round, also where the lines around it are stretched.
                let r = 18 * min(x, y)
                context.fill(Path(ellipseIn: CGRect(x: center.x - r / x, y: center.y - r / y, width: 2 * r / x, height: 2 * r / y)), with: .color(color))
            }
        }
    }
}

struct LibraryHeading: ViewModifier {
    func body(content: Content) -> some View {
        content.font(.system(size: 22, weight: .semibold)).tracking(-0.55).foregroundStyle(Pad.text)
    }
}

struct LibraryPill: ButtonStyle {
    var primary = false
    @Environment(\.isEnabled) private var isEnabled
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 13, weight: .medium))
            .foregroundStyle(primary ? Color.white : Pad.text)
            .padding(.horizontal, 15).frame(height: 36)
            .background(primary ? Pad.accent : Pad.surface, in: Capsule())
            .overlay { Capsule().strokeBorder(Pad.cardBorder) }
            .shadow(color: Pad.shadow, radius: 2, y: 1)
            .opacity(!isEnabled ? 0.42 : configuration.isPressed ? 0.72 : 1)
    }
}
