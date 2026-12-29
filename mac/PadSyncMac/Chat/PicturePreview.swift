import AppKit
import ImageIO
import PadModel
import PDFKit
import SwiftUI

/// A picture or PDF being looked at, over the notebook: what a question was sent with, or one on the page.
struct ShownPicture: Identifiable, Equatable {
    let id: String
    let title: String
    let data: Data
    var isPDF: Bool { data.starts(with: Data("%PDF-".utf8)) }

    init(id: String, title: String, data: Data) {
        self.id = id
        self.title = title
        self.data = data
    }

    /// One placed on a page: its `data:` URL.
    init?(id: String, title: String, src: String) {
        guard src.hasPrefix("data:"), let comma = src.firstIndex(of: ","),
              let data = Data(base64Encoded: String(src[src.index(after: comma)...])) else { return nil }
        self.init(id: id, title: title, data: data)
    }

    /// Decoded no wider than `width` pixels. A long lesson's page is over 11,000 pixels tall, too
    /// much to hold at full size for a thumbnail.
    static func image(_ data: Data, width: CGFloat) -> CGImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let w = props[kCGImagePropertyPixelWidth] as? CGFloat,
              let h = props[kCGImagePropertyPixelHeight] as? CGFloat, w > 0, h > 0 else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: max(1, (max(w, h) * min(1, width / w)).rounded()),
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
    }

    /// The first page of a PDF, or the picture, for a thumbnail.
    static func thumbnail(_ data: Data, width: CGFloat) -> CGImage? {
        guard data.starts(with: Data("%PDF-".utf8)) else { return image(data, width: width) }
        guard let page = PDFDocument(data: data)?.page(at: 0) else { return nil }
        let box = page.bounds(for: .cropBox)
        guard box.width > 0 else { return nil }
        return page.thumbnail(of: CGSize(width: width, height: width * box.height / box.width), for: .cropBox)
            .cgImage(forProposedRect: nil, context: nil, hints: nil)
    }
}

/// At the width of the window and scrolled, so a long page stays readable. Esc, Space or Done closes it.
struct PictureSheet: View {
    let picture: ShownPicture
    @State private var image: CGImage?
    @State private var failed = false
    @Environment(\.dismiss) private var dismiss
    private nonisolated static let width: CGFloat = 860

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text(picture.title).font(Pad.font(15, .semibold)).foregroundStyle(Pad.text).lineLimit(1)
                Spacer()
                Button("Done") { dismiss() }.buttonStyle(.padPrimary).keyboardShortcut(.cancelAction)
            }
            Group {
                if picture.isPDF {
                    ContextPDF(data: picture.data)
                } else if let image {
                    ScrollView {
                        Image(decorative: image, scale: 1).resizable().scaledToFit()
                            .frame(maxWidth: min(Self.width, CGFloat(image.width)))
                            .frame(maxWidth: .infinity)
                            .accessibilityElement().accessibilityLabel(picture.title)
                    }
                } else if failed {
                    Text("This picture couldn’t be opened.").foregroundStyle(Pad.textMuted).frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .background(Color.white, in: RoundedRectangle(cornerRadius: 10))
            .clipShape(RoundedRectangle(cornerRadius: 10))
            .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Pad.cardBorder))
        }
        .padding(18).frame(width: Self.width + 36, height: 640)
        .background {
            Button("Close") { dismiss() }.keyboardShortcut(.space, modifiers: []).opacity(0).accessibilityHidden(true)
        }
        .task {
            let data = picture.data
            image = await Task.detached(priority: .userInitiated) { ShownPicture.image(data, width: Self.width * 2) }.value
            failed = image == nil && !picture.isPDF
        }
    }
}

extension MacChatModel {
    /// The pictures to look at: the page, the lassoed part, attached photos and PDFs, not every figure printed on the page.
    static func sentPictures(_ turn: JSONValue) -> [String] {
        (turn["attachments"]?.array ?? []).compactMap { file in
            guard let path = file["path"]?.string, let mime = file["mime"]?.string, !path.hasPrefix("assets/"),
                  mime.hasPrefix("image/") || mime == "application/pdf" else { return nil }
            return path
        }
    }

    private static let sent: NSCache<NSString, NSData> = {
        let cache = NSCache<NSString, NSData>()
        cache.totalCostLimit = 48 * 1024 * 1024
        return cache
    }()

    /// One as the AI got it. The room lets go of it with the next question, so it's kept here once seen.
    func sentPicture(_ path: String, jobId: String) async -> Data? {
        let key = "\(jobId)/\(path)" as NSString
        if let hit = Self.sent.object(forKey: key) { return hit as Data }
        guard let data = try? await client.sentFile(jobId: jobId, path: path) else { return nil }
        Self.sent.setObject(data as NSData, forKey: key, cost: data.count)
        return data
    }
}

/// The pictures a question was sent with, as the AI got them: a blank or cut-off page shows here at once.
struct SentPictures: View {
    let model: MacChatModel
    let turn: JSONValue
    @State private var shown: ShownPicture?

    var body: some View {
        let job = turn["jobId"]?.string ?? ""
        let paths = MacChatModel.sentPictures(turn)
        if !job.isEmpty, !paths.isEmpty {
            ScrollView(.horizontal) {
                HStack(spacing: 8) {
                    ForEach(paths, id: \.self) { path in
                        Thumbnail(path: path, load: { await model.sentPicture(path, jobId: job) }) { data in
                            shown = ShownPicture(id: "\(job)/\(path)", title: "Sent with your question", data: data)
                        }
                    }
                }
            }
            .scrollIndicators(.never).defaultScrollAnchor(.trailing)
            .padSheet(item: $shown) { PictureSheet(picture: $0) }
        }
    }

    private struct Thumbnail: View {
        let path: String
        let load: () async -> Data?
        let open: (Data) -> Void
        @State private var data: Data?
        @State private var image: CGImage?

        var body: some View {
            ZStack {
                // Nothing at all once the picture is no longer kept.
                if let data, let image {
                    Button { open(data) } label: {
                        Image(decorative: image, scale: 2).resizable().scaledToFill()
                            .frame(width: 112, height: 80, alignment: .top).clipped()
                            .background(Color.white)
                            .clipShape(RoundedRectangle(cornerRadius: 10))
                            .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Pad.cardBorder))
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain).help("See what the AI got")
                    .accessibilityLabel("Open the picture sent: \(path)")
                }
            }
            .task(id: path) {
                guard image == nil, let bytes = await load() else { return }
                image = await Task.detached(priority: .utility) { ShownPicture.thumbnail(bytes, width: 224) }.value
                data = bytes
            }
        }
    }
}
