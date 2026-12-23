import AppKit
import SwiftUI

/// Only the bundled guide resolves local illustrations. User-supplied Markdown
/// in chats, courses and cards never gets access to the app's resources here.
struct MacGuideFigure: Identifiable, Sendable {
    let id: String
    let description: String
    var image: NSImage? {
        guard let url = Bundle.main.url(forResource: id, withExtension: "svg", subdirectory: "developer/figures")
        else { return nil }
        return NSImage(contentsOf: url)
    }

    enum Block: Sendable {
        case markdown(String)
        case figure(MacGuideFigure)
    }

    // Keep sections lazy and split out only standalone ![description](figures/name.svg) lines.
    private static let pattern = try? NSRegularExpression(
        pattern: #"^!\[([^\]\n]+)\]\(figures/([a-z0-9-]+)\.svg\)$"#, options: .anchorsMatchLines)

    static func blocks(_ markdown: String) -> [Block] {
        var blocks: [Block] = []
        func text(_ part: String) {
            let trimmed = part.trimmingCharacters(in: .newlines)
            if !trimmed.isEmpty { blocks.append(.markdown(trimmed)) }
        }
        for (index, section) in markdown.components(separatedBy: "\n## ").enumerated() {
            let source = ((index == 0 ? "" : "## ") + section) as NSString
            var cursor = 0
            for match in pattern?.matches(in: source as String, range: NSRange(location: 0, length: source.length)) ?? [] {
                text(source.substring(with: NSRange(location: cursor, length: match.range.location - cursor)))
                blocks.append(.figure(MacGuideFigure(id: source.substring(with: match.range(at: 2)),
                                                    description: source.substring(with: match.range(at: 1)))))
                cursor = NSMaxRange(match.range)
            }
            text(source.substring(from: cursor))
        }
        return blocks
    }
}

struct MacGuideIllustration: View {
    let figure: MacGuideFigure
    @State private var image: NSImage?
    @State private var expanded = false
    @State private var zoom = false

    var body: some View {
        Group {
            if let image {
                Button {
                    zoom = false
                    expanded = true
                } label: {
                    Image(nsImage: image).resizable().scaledToFit()
                        .clipShape(RoundedRectangle(cornerRadius: 10))
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Enlarge diagram. " + figure.description)
                .help("Enlarge diagram")
                .padSheet(isPresented: $expanded) { viewer(image) }
            } else {
                Text(figure.description).foregroundStyle(.secondary)
            }
        }
        .task { if image == nil { image = figure.image } }
    }

    private func viewer(_ image: NSImage) -> some View {
        let screen = NSScreen.main?.visibleFrame.size ?? CGSize(width: 1024, height: 768)
        return VStack(spacing: 12) {
            HStack {
                Spacer()
                Button(zoom ? "Fit" : "Zoom in") { zoom.toggle() }
                Button("Close") { expanded = false }.keyboardShortcut(.cancelAction)
            }
            GeometryReader { bounds in
                ScrollView([.horizontal, .vertical]) {
                    Image(nsImage: image).resizable().scaledToFit()
                        .frame(width: bounds.size.width * (zoom ? 2 : 1),
                               height: bounds.size.height * (zoom ? 2 : 1))
                        .accessibilityHidden(true)
                }
            }
            Text(figure.description).font(.callout).foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(20)
        .frame(width: min(1100, screen.width * 0.86), height: min(850, screen.height * 0.83))
    }
}
