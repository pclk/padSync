import GRDB
import PadData
import PadModel
import PDFKit
import PencilKit
import SwiftUI

/// How a PDF's slides go in a new notebook (`SlidesChoice` in src/lib/pdf-meta.ts): on the left half of
/// each page with paper around them, or as wide as the page.
struct SlidesChoice: Equatable, Sendable {
    var half = true
    var paper = "dots"

    static let papers: [(id: String, label: String)] = [("plain", "Blank"), ("dots", "Dotted"), ("lines", "Lined"), ("grid", "Grid")]

    private static let key = "padsync.slides"

    /// What was chosen last on this device; nil until something was.
    static var last: SlidesChoice? {
        get {
            guard let kept = UserDefaults.standard.string(forKey: key)?.split(separator: " "), kept.count == 2 else { return nil }
            return SlidesChoice(half: kept[0] == "half", paper: papers.contains { $0.id == kept[1] } ? String(kept[1]) : "dots")
        }
        set { UserDefaults.standard.set(newValue.map { "\($0.half ? "half" : "full") \($0.paper)" }, forKey: key) }
    }
}

/// The two sizes a slide can be, each drawn as the page it makes.
struct SlideTiles: View {
    /// Whether the left half is chosen; nil: neither yet.
    @Binding var half: Bool?
    var picture: SlidePicture
    var paper: JSONValue
    /// Says where you'd write, under each.
    var explains = true

    var body: some View {
        HStack(alignment: .top, spacing: 14) {
            tile(true, "Left half", "Write on the right")
            tile(false, "Full width", "Write on the slide")
        }
        .padding(.vertical, 6)
    }

    private func tile(_ onHalf: Bool, _ label: String, _ hint: String) -> some View {
        let on = half == onHalf
        return Button { half = onHalf } label: {
            VStack(alignment: .leading, spacing: 2) {
                SlidePage(half: onHalf, picture: picture, paper: paper)
                    .clipShape(.rect(cornerRadius: 8))
                    .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(on ? Color.brand : Color.secondary.opacity(0.3), lineWidth: on ? 3 : 1))
                    .overlay(alignment: .bottomTrailing) {
                        if on {
                            Image(systemName: "checkmark.circle.fill")
                                .symbolRenderingMode(.palette).foregroundStyle(.white, Color(UIColor(padHex: 0x4755D4)))
                                .padding(7).accessibilityHidden(true)
                        }
                    }
                    .padding(.bottom, 5)
                Text(label).font(.callout.weight(.semibold)).foregroundStyle(.primary)
                if explains { Text(hint).font(.footnote).foregroundStyle(Color.quiet) }
            }
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(label). \(hint)")
        .accessibilityAddTraits(on ? [.isButton, .isSelected] : .isButton)
        .accessibilityIdentifier(onHalf ? "slides-half" : "slides-full")
    }
}

/// A page with its slide at one size: its paper, the slide, and what's written on it there.
private struct SlidePage: View {
    let half: Bool
    let picture: SlidePicture
    let paper: JSONValue

    var body: some View {
        let frame = SlideLayout.frame(1, picture.ratio, half: half), width = Double(Paper.pageWidth)
        GeometryReader { g in
            let scale = g.size.width / width
            ZStack(alignment: .topLeading) {
                // Drawn closer than the page is, so its pattern shows.
                PaperSwatch(paper: paper)
                    .frame(width: g.size.width * 2, height: g.size.height * 2)
                    .scaleEffect(0.5, anchor: .topLeading)
                Group {
                    if let slide = picture.slide {
                        Image(uiImage: slide).resizable()
                    } else {
                        Color.white.overlay { Image(systemName: "doc.richtext").font(.title2).foregroundStyle(.tertiary) }
                    }
                }
                .frame(width: frame.width * scale, height: frame.height * scale)
                .overlay(Rectangle().stroke(Color.secondary.opacity(0.35), lineWidth: 0.5))
                if let ink = half ? picture.half : picture.full {
                    Image(uiImage: ink).resizable().frame(width: g.size.width, height: picture.height * scale)
                }
            }
            .frame(width: g.size.width, height: g.size.height, alignment: .topLeading)
            .clipped()
        }
        .aspectRatio(width / picture.height, contentMode: .fit)
    }
}

/// What a slide's page shows at either size.
struct SlidePicture: Sendable {
    /// The slide's height for its width.
    var ratio = 9.0 / 16
    var slide: UIImage?
    /// What's written on the page, where it goes at each size.
    var half: UIImage?, full: UIImage?
    /// How much of the page is shown, in page units: the same for both sizes.
    var height: Double = SlideLayout.frame(16, 9, half: true).minHeight

    init() {}

    /// The first page of a PDF about to be a notebook.
    static func first(of url: URL) async -> SlidePicture? {
        await Task.detached(priority: .userInitiated) {
            let access = url.startAccessingSecurityScopedResource()
            defer { if access { url.stopAccessingSecurityScopedResource() } }
            guard let page = PDFDocument(url: url)?.page(at: 0) else { return nil }
            let box = page.bounds(for: .cropBox), turned = page.rotation % 180 != 0
            let w = Double(turned ? box.height : box.width), h = Double(turned ? box.width : box.height)
            guard w > 0, h > 0, h / w <= 8 else { return nil }
            var out = SlidePicture()
            out.ratio = h / w
            out.slide = page.thumbnail(of: CGSize(width: 900, height: 900 * h / w), for: .cropBox)
            out.height = SlideLayout.frame(w, h, half: true).minHeight
            return out
        }.value
    }

    /// A page of a notebook, with everything on it.
    static func page(_ section: Entity, database: AppDatabase) async -> SlidePicture {
        var out = SlidePicture()
        guard let pdf = section.data["pdf"], let h = pdf["height"]?.double, h > 0 else { return out }
        out.ratio = h / (pdf["width"]?.double ?? Double(Paper.pageWidth))
        if let id = pdf["documentId"]?.string, let page = pdf["page"]?.int {
            out.slide = try? await PDFStore.shared.image(documentId: id, page: Int(page), size: CGSize(width: 688, height: 688 * out.ratio), scale: 1)
        }
        let base = SlideLayout.frame(1, out.ratio, half: true).minHeight
        guard let rows = try? await database.writer.read({ try RowMove.rows($0, section: section.id) }), !rows.isEmpty else {
            out.height = base
            return out
        }
        let drawn = await Task.detached(priority: .userInitiated) { () -> (half: UIImage, full: UIImage, height: Double) in
            let pages = [true, false].map { half -> [Entity] in
                guard let change = SlideLayout.change(section.data, rows: rows, half: half) else { return rows }
                return rows.map { r in change.moves[r.id].map { SlideLayout.moved(r, by: $0) } ?? r }
            }.map { on in (on, on.compactMap { $0.kind == .stroke ? StrokeCodec.stroke(id: $0.id, data: $0.data) : nil }) }
            let foot = pages.flatMap { $0.1.map { Double($0.renderBounds.maxY) } }.max() ?? 0
            // Room for notes that go under a full slide, as far as a tile can show them.
            let height = max(base, min(foot + 30, base * 1.6))
            let images = pages.map { draw($0.0, strokes: $0.1, height: height) }
            return (images[0], images[1], height)
        }.value
        (out.half, out.full, out.height) = drawn
        return out
    }

    private static func draw(_ rows: [Entity], strokes: [PKStroke], height: Double) -> UIImage {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 0.5
        format.opaque = false
        let area = CGRect(x: 0, y: 0, width: 1376, height: height)
        return UIGraphicsImageRenderer(size: area.size, format: format).image { _ in
            for row in rows where row.kind != .stroke {
                let d = row.data, at = CGRect(x: d["x"]?.double ?? 0, y: d["y"]?.double ?? 0, width: d["w"]?.double ?? 0, height: d["h"]?.double ?? height)
                if row.kind == .image { d["src"]?.string.flatMap(DataURL.image)?.draw(in: at) }
                else if let text = d["text"]?.string {
                    (text as NSString).draw(in: at, withAttributes: [.font: UIFont.systemFont(ofSize: d["fontSize"]?.double ?? 20), .foregroundColor: UIColor(hex: d["color"]?.string) ?? .black])
                }
            }
            PKDrawing(strokes: strokes).draw(area, scale: 0.5)
        }
    }
}
