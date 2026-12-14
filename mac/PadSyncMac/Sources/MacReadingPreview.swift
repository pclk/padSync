import PadModel
import SwiftUI

/// Reading can run for hours before the first composed study page exists.
/// Keep draft OCR, passage titles and original text separate from publishable pages.
struct MacReadingPreview: View {
    let reading: JSONValue
    let sourceText: String?
    @State private var plain = false
    private var excerpts: [JSONValue] { reading.rows("excerpts") }
    private var markdown: String {
        excerpts.map { excerpt in
            "### " + excerpt.str("title") + "\n\n" + excerpt.str("text")
        }.joined(separator: "\n\n") + (reading.str("outcome").isEmpty ? "" : "\n\n---\n\n" + reading.str("outcome"))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            VStack(alignment: .leading, spacing: 5) {
                Label(reading.str("title"), systemImage: "text.viewfinder").font(Pad.smMedium)
                Text(reading.str("file")).font(.headline).lineLimit(1).truncationMode(.middle)
                    .help(reading.str("file"))
                let pages = reading.rows("pages").compactMap(\.int)
                if !pages.isEmpty {
                    HStack {
                        Text(pages.count == 1 ? "Page" : "Pages")
                        ForEach(pages, id: \.self) { page in
                            let selected = reading["page"]?.int == page
                            Text(String(page)).monospacedDigit()
                                .padding(.horizontal, 6).padding(.vertical, 2)
                                .background(selected ? Color.accentColor.opacity(0.22) : Color.secondary.opacity(0.1), in: Capsule())
                        }
                    }.font(Pad.xs)
                }
                Text(excerpts.isEmpty ? "Waiting for model output" : reading.yes("streaming") ? "Draft extraction · Streaming" : "Latest extraction · Before page review")
                    .font(Pad.xs).foregroundStyle(.secondary)
            }.padding(.horizontal, 14).padding(.top, 6)
            Divider()
            if !excerpts.isEmpty && !plain {
                SourceMarkdownView(text: markdown) { plain = true }
                    .id(reading.str("key"))
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 10) {
                        if !excerpts.isEmpty {
                            Text(markdown).textSelection(.enabled)
                        } else if let sourceText, !sourceText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            Text("Original text").font(Pad.smMedium).foregroundStyle(.secondary)
                            Text(String(sourceText.prefix(8_000))).textSelection(.enabled)
                        } else {
                            Text("The extraction will appear here as the model returns text.")
                        }
                    }.padding(14).frame(maxWidth: .infinity, alignment: .leading)
                }.id(reading.str("key"))
            }
            Text("The study page opens here when writing begins.")
                .font(Pad.xs).foregroundStyle(.secondary).padding(.horizontal, 14).padding(.bottom, 8)
        }.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }
}
