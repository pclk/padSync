import SwiftUI

/// The answer tones (`COLOR` in src/lib/colors.ts): Again red, Hard orange, Good green, Easy blue.
extension Grade {
    var label: String {
        switch self {
        case .again: "Again"
        case .hard: "Hard"
        case .good: "Good"
        case .easy: "Easy"
        }
    }

    var tone: Color {
        switch self {
        case .again: Color(uiColor: MarkdownColor.red.uiColor)
        case .hard: Color(uiColor: MarkdownColor.orange.uiColor)
        case .good: Color(uiColor: MarkdownColor.green.uiColor)
        case .easy: Color(uiColor: MarkdownColor.blue.uiColor)
        }
    }
}

/// A cloze card's text with number `n` (every number if nil) blanked: `[…]` (or `[hint]`) until
/// revealed, then the answer (`ClozeText` in CardFace.tsx).
struct ClozeText: View {
    let text: String
    let n: Int?
    let revealed: Bool
    var fontSize: CGFloat = 19
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let (src, blanks) = Cards.clozeText(text, n: n)
        let inline = InlineText(fontSize: fontSize, dark: scheme == .dark)
        RichText(markdown: src, fontSize: fontSize) { i in
            guard i < blanks.count else { return Text("") }
            let b = blanks[i]
            if revealed { return inline.text(b.answer).bold().foregroundStyle(Color.brand) }
            return Text("[") + (b.hint.isEmpty ? Text("…") : inline.text(b.hint)) + Text("]")
        }
    }
}

/// One side of a card as it is asked (`CardFace`): the front, and once revealed, the answer under
/// a rule, the handwriting it was made from and its source.
struct CardFaceView: View {
    let data: JSONValue
    let n: Int
    let revealed: Bool
    var fontSize: CGFloat = 19
    @Environment(AppModel.self) private var model: AppModel?
    @State private var citation: JSONValue?

    var body: some View {
        let cloze = data["type"]?.string == "cloze"
        let back = data["back"]?.string ?? ""
        VStack(alignment: .leading, spacing: 16) {
            if cloze {
                ClozeText(text: data["front"]?.string ?? "", n: n, revealed: revealed, fontSize: fontSize)
            } else {
                RichText(markdown: data["front"]?.string ?? "", fontSize: fontSize)
            }
            if revealed {
                if !cloze || !back.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    Divider()
                    RichText(markdown: back.isEmpty ? "_(no answer written)_" : back, fontSize: fontSize)
                }
                if let crop = data["mistakeRef"]?["cropSrc"]?.string, let image = DataURL.image(crop) {
                    VStack(alignment: .leading, spacing: 4) {
                        Image(uiImage: image).resizable().scaledToFit().frame(maxHeight: 256)
                        Text("Your working").font(.caption).foregroundStyle(.secondary)
                    }
                    .padding(8)
                    .overlay(RoundedRectangle(cornerRadius: 8).stroke(Color.secondary.opacity(0.25)))
                }
                if let quote = data["source"]?["quote"]?.string, !quote.isEmpty {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(quote).font(.subheadline).foregroundStyle(.secondary)
                        if let anchor = Citations.parseAnchor(data["source"]?["anchor"]), model != nil {
                            // The source opens over the card; Done comes back to it as it was (plan 9.2).
                            Button {
                                citation = anchor
                            } label: {
                                Label(data["source"]?["cite"]?.string ?? anchor["label"]?.string ?? "Source", systemImage: "quote.opening")
                                    .font(.caption.weight(.medium))
                            }
                            .buttonStyle(.bordered).controlSize(.small)
                            .accessibilityHint("Opens the source")
                        } else if let cite = data["source"]?["cite"]?.string ?? data["source"]?["anchor"]?["label"]?.string, !cite.isEmpty {
                            Text("— \(cite)").font(.caption).foregroundStyle(.tertiary)
                        }
                    }
                    .padding(.leading, 12)
                    .overlay(alignment: .leading) { Rectangle().fill(Color.secondary.opacity(0.3)).frame(width: 2) }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .sheet(isPresented: Binding(get: { citation != nil }, set: { if !$0 { citation = nil } })) {
            if let citation, let model { CitationViewer(anchor: citation, database: model.database) }
        }
    }
}

/// A card waiting for approval (`CandidateBody`): both sides, its warnings, what changed, why it
/// was made and its source.
struct CandidateBody: View {
    let data: JSONValue
    var fontSize: CGFloat = 18

    var body: some View {
        let cloze = data["type"]?.string == "cloze"
        let warnings = (data["warnings"]?.array ?? []).compactMap(\.string)
        let back = data["back"]?.string ?? ""
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 6) {
                if let concept = data["concept"]?.string, !concept.isEmpty { Chip(text: concept, tone: .secondary, mono: true) }
                if data["revisionOf"] != nil, data["revisionOf"] != .null { Chip(text: "Revised as you asked", tone: Color(uiColor: MarkdownColor.blue.uiColor)) }
                if !warnings.isEmpty { Chip(text: "\(warnings.count) warning\(warnings.count == 1 ? "" : "s")", tone: Color(uiColor: MarkdownColor.yellow.uiColor)) }
            }
            if cloze {
                ClozeText(text: data["front"]?.string ?? "", n: nil, revealed: true, fontSize: fontSize)
            } else {
                RichText(markdown: data["front"]?.string ?? "", fontSize: fontSize)
            }
            if !cloze || !back.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Divider()
                RichText(markdown: back, fontSize: fontSize)
            }
            ForEach(Array(warnings.enumerated()), id: \.offset) { _, w in
                Text(w).font(.subheadline).foregroundStyle(w.lowercased().hasPrefix("error") ? Color(uiColor: MarkdownColor.red.uiColor) : Color(uiColor: MarkdownColor.orange.uiColor))
            }
            if let rev = data["revisionOf"], rev != .null {
                Disclosure(title: "Before the change") {
                    VStack(alignment: .leading, spacing: 8) {
                        RichText(markdown: rev["front"]?.string ?? "", fontSize: 15)
                        RichText(markdown: rev["back"]?.string ?? "", fontSize: 15)
                    }
                    .strikethrough().foregroundStyle(.secondary)
                }
            }
            if let why = data["why"]?.string, !why.isEmpty {
                Disclosure(title: "Why this card") { RichText(markdown: why, fontSize: 15) }
            }
            if let quote = data["source"]?["quote"]?.string, !quote.isEmpty {
                Disclosure(title: "Source") {
                    VStack(alignment: .leading, spacing: 4) {
                        RichText(markdown: quote, fontSize: 15).foregroundStyle(.secondary)
                        if let cite = data["source"]?["cite"]?.string, !cite.isEmpty { Text("— \(cite)").font(.caption).foregroundStyle(.tertiary) }
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct Chip: View {
    let text: String
    let tone: Color
    var mono = false
    var body: some View {
        Text(text).font(mono ? .caption.monospaced() : .caption.weight(.medium)).foregroundStyle(tone)
            .padding(.horizontal, 6).padding(.vertical, 2)
            .background(tone.opacity(0.12), in: .rect(cornerRadius: 4))
    }
}

struct Disclosure<Content: View>: View {
    let title: String
    @ViewBuilder var content: Content
    @State private var open = false
    var body: some View {
        DisclosureGroup(isExpanded: $open) { content.padding(.top, 6) } label: {
            Text(title).font(.subheadline.weight(.medium)).foregroundStyle(.secondary)
        }
        .padding(12)
        .background(Color(uiColor: .secondarySystemBackground), in: .rect(cornerRadius: 10))
    }
}
