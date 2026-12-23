import PadModel
import SwiftUI
import UIKit

/// What a reveal, fold or source on a printed page shows when a finger taps it (plan 7.1): a card
/// floating by the chip, like the web's RevealCard. The page underneath never moves (§6.5).
struct PageActionCard: View {
    let title: String
    let markdown: String

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 10) {
                Text(title).font(.headline)
                RichText(markdown: markdown, fontSize: 17)
            }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(minWidth: 320, idealWidth: 480, maxWidth: 520, minHeight: 80, maxHeight: 420)
    }
}

/// What a drop-down on a printed page holds (PadModel PageFold): the slide a sentence rests on, the
/// textbook's pages, an exercise's answers. Pictures, maths and the drop-downs inside it show as they
/// are, so nothing has to be looked up in the file it came from. It stays open while the Pencil writes
/// beside it, so an exercise can sit by its working.
struct PageFoldCard: View {
    let title: String
    let pieces: [PageFold.Piece]
    /// The height that shows all of it, as its pictures come in and its own drop-downs open.
    var fits: (CGFloat) -> Void = { _ in }
    let close: () -> Void
    @State private var heading: CGFloat = 0
    @State private var contents: CGFloat = 0

    var body: some View {
        VStack(spacing: 0) {
            HStack(alignment: .firstTextBaseline, spacing: 12) {
                RichText(markdown: title, fontSize: 17).fontWeight(.semibold).accessibilityAddTraits(.isHeader)
                Button("Done", action: close).fontWeight(.semibold)
            }
            .padding(.horizontal, 16).padding(.vertical, 12)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { heading = $0; fits(heading + contents + 1) }
            Divider()
            ScrollView {
                PageFoldPieces(pieces: pieces).padding(16)
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { contents = $0; fits(heading + contents + 1) }
            }
        }
    }
}

private struct PageFoldPieces: View {
    let pieces: [PageFold.Piece]

    var body: some View {
        // Lazy: a chapter's scanned pages are read as they come up.
        LazyVStack(alignment: .leading, spacing: 12) {
            ForEach(Array(pieces.enumerated()), id: \.offset) { _, piece in
                switch piece {
                case .text(let markdown): RichText(markdown: markdown, fontSize: 17)
                case .picture(let src, let alt): PagePicture(src: src, alt: alt)
                case .fold(let fold): AnyView(PageFoldInner(fold: fold))
                }
            }
        }
    }
}

/// A drop-down inside a drop-down opens in place: the card isn't the page, nothing is written on it.
private struct PageFoldInner: View {
    let fold: PageFold
    @State private var open = false

    var body: some View {
        DisclosureGroup(isExpanded: $open) {
            PageFoldPieces(pieces: fold.pieces).padding(.top, 8)
        } label: {
            RichText(markdown: fold.title, fontSize: 16).fontWeight(.medium)
        }
    }
}

/// A picture a page carries in itself (a data URL), decoded off the main thread.
private struct PagePicture: View {
    let src: String
    let alt: String
    @State private var image: UIImage?
    @State private var failed = false

    var body: some View {
        Group {
            if let image {
                Image(uiImage: image).resizable().scaledToFit()
                    .frame(maxWidth: max(image.size.width / 1.5, 240))
                    .background(.white, in: .rect(cornerRadius: 4))
                    .clipShape(.rect(cornerRadius: 4))
                    .accessibilityLabel(alt.isEmpty ? "Picture" : alt)
            } else if failed {
                Label("This picture couldn't be read", systemImage: "photo.badge.exclamationmark").font(.footnote).foregroundStyle(.secondary)
            } else {
                ProgressView().frame(maxWidth: .infinity, minHeight: 160)
            }
        }
        .task(id: src.count) {
            let made = await Self.decode(src)
            image = made
            failed = made == nil
        }
    }

    nonisolated static func decode(_ src: String) async -> UIImage? {
        guard src.hasPrefix("data:image/"), let comma = src.firstIndex(of: ",") else { return nil }
        guard let data = Data(base64Encoded: String(src[src.index(after: comma)...])), let image = UIImage(data: data) else { return nil }
        return await image.byPreparingForDisplay() ?? image
    }
}

/// A tap region of the artifact for VoiceOver and Switch Control: a button where the chip is drawn.
final class PageActionElement: UIAccessibilityElement {
    var activate: () -> Bool = { false }
    override func accessibilityActivate() -> Bool { activate() }
}

extension ArtifactGeometry.Action {
    var rect: CGRect { CGRect(x: x, y: y, width: w, height: h) }

    /// What VoiceOver says for it.
    var spokenLabel: String {
        switch kind {
        case "reveal": "Show \(data["label"]?.string ?? "answer")"
        case "link": data["text"]?.string ?? "Link"
        case "fold": data["text"]?.string.map { "Open \($0)" } ?? "Open"
        case "source": data["text"]?.string.map { "Source: \($0)" } ?? "Source"
        case "clip": "Play the recording"
        default: data["text"]?.string ?? kind
        }
    }
}
