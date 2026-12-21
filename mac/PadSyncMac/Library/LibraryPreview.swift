import AppKit
import PadModel
import SwiftUI

struct LibraryArrows: View {
    let app: MacAppModel

    var body: some View {
        HStack(spacing: 2) {
            Button(action: app.goBack) { Image(systemName: "chevron.left") }
                .help("Back").disabled(!app.canGoBack)
            Button(action: app.goForward) { Image(systemName: "chevron.right") }
                .help("Forward").disabled(!app.canGoForward)
        }.buttonStyle(.padIcon(size: 26))
    }
}

/// The inspector loads only the selected section, independently of the editor and its presence.
struct LibraryPagePreview: View {
    let thumbs: MacThumbnails
    let notebook: String
    let stamp: Int64
    let count: Int
    @State private var index = 0
    @State private var zoom: CGFloat = 1
    @State private var rendered: MacThumbnails.Rendered?
    @State private var loading = true

    var body: some View {
        VStack(spacing: 12) {
            GeometryReader { bounds in
                if let image = rendered?.image {
                    let w = CGFloat(image.width), h = CGFloat(image.height)
                    let fit = min(bounds.size.width / w, bounds.size.height / h) * zoom
                    ScrollView([.horizontal, .vertical]) {
                        Image(decorative: image, scale: 1).resizable().interpolation(.high)
                            .frame(width: w * fit, height: h * fit)
                            .clipShape(RoundedRectangle(cornerRadius: 5))
                            .shadow(color: Pad.shadowStrong, radius: 10, y: 6)
                            .frame(minWidth: bounds.size.width, minHeight: bounds.size.height)
                    }.scrollClipDisabled(zoom == 1).id(index)
                } else if loading {
                    ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    ContentUnavailableView("No preview available", systemImage: "doc")
                }
            }
            if rendered?.complete == false {
                Text("The original PDF is unavailable. Showing annotations only.").foregroundStyle(Pad.amber700)
            }
            HStack(spacing: 12) {
                Button { index -= 1 } label: { Image(systemName: "chevron.left") }
                    .disabled(index == 0).help("Previous section")
                Text(count > 0 ? "Section \(index + 1) of \(count)" : "No sections").monospacedDigit()
                Button { index += 1 } label: { Image(systemName: "chevron.right") }
                    .disabled(index + 1 >= count).help("Next section")
                Spacer()
                Button { zoom = max(0.5, zoom - 0.25) } label: { Image(systemName: "minus.magnifyingglass") }
                    .disabled(zoom <= 0.5).help("Zoom out")
                Button("Fit page") { zoom = 1 }
                Button { zoom = min(4, zoom + 0.25) } label: { Image(systemName: "plus.magnifyingglass") }
                    .disabled(zoom >= 4).help("Zoom in")
            }.font(Pad.xs).foregroundStyle(Pad.textMuted).buttonStyle(.plain).padding(.top, 4)
        }
        .onChange(of: count) { _, n in index = min(index, max(0, n - 1)) }
        .task(id: "\(notebook):\(stamp):\(index):\(count)") {
            loading = true
            rendered = nil
            let result = await thumbs.preview(notebook, index: index)
            guard !Task.isCancelled else { return }
            rendered = result
            loading = false
        }
    }
}

struct LibraryCover: View {
    let title: String
    let subtitle: String
    let style: Int
    nonisolated static let colors: [UInt32] = [0x4C548E, 0x146059, 0xD5A456, 0xAE4E29, 0x255E92, 0x713748, 0x71785D, 0x3C445C]

    static func color(_ style: Int) -> Color {
        Color(nsColor: NSColor(hex: colors[Int(style.magnitude % UInt(colors.count))]))
    }

    nonisolated static func seed(_ id: String) -> Int {
        Int(id.utf8.reduce(UInt32(0)) { ($0 &* 31) &+ UInt32($1) } % UInt32(colors.count))
    }

    var body: some View {
        GeometryReader { bounds in
            let w = bounds.size.width, h = bounds.size.height
            let ink = style % 8 == 2 ? Color.black.opacity(0.76) : Color.white.opacity(0.93)
            ZStack(alignment: .topLeading) {
                Self.color(style)
                LinearGradient(colors: [.white.opacity(0.09), .clear, .black.opacity(0.12)],
                               startPoint: .topLeading, endPoint: .bottomTrailing)
                Canvas { ctx, size in
                    for line in 0..<20 {
                        let t = CGFloat(line) / 20
                        var path = Path()
                        switch style % 3 {
                        case 0:
                            let r = w * (0.12 + t * 0.32)
                            path.addRoundedRect(in: CGRect(x: w / 2 - r, y: h * 0.88 - r, width: 2 * r, height: h),
                                                cornerSize: CGSize(width: r, height: r))
                        case 1:
                            let r = w * (0.2 + t * 0.21)
                            path.addEllipse(in: CGRect(x: w * (0.43 + t * 0.14) - r, y: h * 0.73 - r, width: r * 2, height: r * 2))
                        default:
                            path.move(to: CGPoint(x: -2, y: h * (0.58 + t * 0.27)))
                            path.addCurve(to: CGPoint(x: w + 2, y: h * (0.66 + t * 0.19)),
                                          control1: CGPoint(x: w * 0.62, y: h * 1.28),
                                          control2: CGPoint(x: w * 0.53, y: h * 0.29))
                        }
                        ctx.stroke(path, with: .color(ink.opacity(0.7)), lineWidth: max(0.4, w * 0.004))
                    }
                }
                Rectangle().fill(.black.opacity(0.17)).frame(width: w * 0.035)
                Rectangle().fill(.white.opacity(0.3)).frame(width: 1).offset(x: w * 0.06)
                VStack(alignment: .leading, spacing: w * 0.06) {
                    Text(subtitle.uppercased()).font(Pad.font(w * 0.048, .semibold)).tracking(0.4).lineLimit(1)
                    Text(title).font(.system(size: w * 0.13, design: .serif)).lineLimit(3).minimumScaleFactor(0.6)
                }.foregroundStyle(ink).padding(.horizontal, w * 0.11).padding(.top, h * 0.08)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 6))
        .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(Pad.cardBorder))
        .shadow(color: Pad.shadowStrong, radius: 6, y: 4)
    }
}
