import SwiftUI

struct NotebookGlyph: View {
    let name: String
    let size: CGFloat
    init(_ name: String, size: CGFloat = 19) {
        self.name = name
        self.size = size
    }
    var body: some View {
        Image("Notebook" + name).resizable().scaledToFit()
            .frame(width: size, height: size).accessibilityHidden(true)
    }
}

struct NotebookOutline: View {
    let model: MacNotebookModel
    let remoteID: String?
    @Binding var query: String
    var finding: FocusState<Bool>.Binding
    let visit: (String) -> Void
    @AppStorage("padsync.notebook.showPreviews") private var previews = true

    var body: some View {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let pages = model.sections
        let results = q.isEmpty ? pages : pages.filter { $0.title.localizedStandardContains(q) || String($0.index + 1) == q }
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("Contents").font(Pad.font(14, .semibold)).foregroundStyle(Pad.text)
                Spacer()
                Text("\(pages.count)").font(Pad.numbers(12, .medium)).foregroundStyle(Pad.textMuted)
                Button { previews.toggle() } label: {
                    Image(systemName: previews ? "list.bullet" : "rectangle.grid.1x2")
                }
                .buttonStyle(.padIcon(size: 26))
                .help(previews ? "Compact list" : "Show page previews")
                .accessibilityLabel(previews ? "Compact list" : "Show page previews")
            }.padding(.horizontal, 14).padding(.top, 16)
            PadField(placeholder: "Page number or title", text: $query, icon: "magnifyingglass") {
                guard !q.isEmpty else { return }
                if let index = Int(q), index > 0, index <= pages.count { visit(pages[index - 1].id) }
                else if let first = results.first { visit(first.id) }
            }
            .padding(.horizontal, 10).focused(finding)
            if results.isEmpty {
                Text(pages.isEmpty ? "No pages yet" : "No matching pages")
                    .font(Pad.sm).foregroundStyle(Pad.textMuted).padding(.horizontal, 16)
                if !q.isEmpty {
                    Button("Clear filter") { query = "" }.buttonStyle(PadRowStyle(link: true)).padding(.horizontal, 16)
                }
                Spacer()
            } else {
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(spacing: 3) {
                            ForEach(results) { page in
                                NotebookPageRow(page: page, here: model.activeSectionId == page.id,
                                                remote: page.id == remoteID, previews: previews, model: model) {
                                    visit(page.id)
                                }.id(page.id)
                            }
                        }.padding(.horizontal, 7).padding(.bottom, 12)
                    }
                    .onChange(of: model.activeSectionId, initial: true) {
                        if q.isEmpty, let id = model.activeSectionId { proxy.scrollTo(id) }
                    }
                    .onChange(of: q) {
                        if let id = q.isEmpty ? model.activeSectionId : results.first?.id { proxy.scrollTo(id, anchor: .top) }
                    }
                }
            }
        }
        .background(Pad.chrome)
    }
}

private struct NotebookPageRow: View {
    let page: MacNotebookModel.SectionBundle
    let here: Bool
    let remote: Bool
    let previews: Bool
    let model: MacNotebookModel
    let action: () -> Void
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 10) {
                if previews {
                    OutlinePreview(page: page, model: model)
                        .id(page.settledKey)
                        .shadow(color: .black.opacity(0.09), radius: 2, y: 1)
                } else {
                    Text("\(page.index + 1)").font(Pad.numbers(12, .semibold))
                        .foregroundStyle(here ? Pad.onAccent : Pad.textMuted)
                        .frame(minWidth: 30, minHeight: 36)
                        .background(here ? Pad.accent : Pad.surface, in: RoundedRectangle(cornerRadius: 6))
                        .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(Pad.cardBorder))
                }
                VStack(alignment: .leading, spacing: 3) {
                    Text(page.title).font(Pad.font(13, here ? .semibold : .medium))
                        .foregroundStyle(here ? Pad.brand700 : Pad.text).lineLimit(2)
                    HStack(spacing: 5) {
                        if previews { Text("\(page.index + 1)").font(Pad.numbers(11, .semibold)) }
                        Text(page.pdfRef != nil ? "PDF" : page.hasPrintedContent ? "Printed" : "Notes")
                        if !page.strokes.isEmpty { NotebookGlyph("Pen", size: 13).accessibilityHidden(false).accessibilityLabel("Handwriting") }
                    }.font(Pad.font(11)).foregroundStyle(Pad.textMuted).lineLimit(1)
                }
                Spacer(minLength: 0)
                if remote {
                    NotebookGlyph("Follow", size: 16).foregroundStyle(Pad.amber700)
                } else if here {
                    Image(systemName: "checkmark").font(Pad.font(11, .semibold)).foregroundStyle(Pad.brand700)
                }
            }
            .padding(9)
            .background(here ? Pad.current : hovering ? Pad.slate100 : .clear, in: RoundedRectangle(cornerRadius: 10))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(here ? .isSelected : [])
        .accessibilityValue(remote ? "On iPad" : "")
        .help(page.title).onHover { hovering = $0 }
    }
}

/// Lazy rows reuse the canvas rasterizer. Scrolling the outline never fetches files
/// or takes the drawing lock away from an on-screen page.
private struct OutlinePreview: View {
    let page: MacNotebookModel.SectionBundle
    let model: MacNotebookModel
    @State private var paper: CGImage?
    @State private var ink: CGImage?
    @State private var paperRequest: MacPDFPageCache.RenderToken?
    @State private var inkRequest: MacPDFPageCache.RenderToken?

    var body: some View {
        let size = CGSize(width: page.width, height: page.height)
        return ZStack(alignment: .top) {
            Color.white
            if let paper { Image(decorative: paper, scale: 1).resizable().scaledToFit() }
            if let ink { Image(decorative: ink, scale: 1).resizable().scaledToFit() }
        }
        .aspectRatio(page.width / max(page.height, 1), contentMode: .fit)
        .clipShape(RoundedRectangle(cornerRadius: 3))
        .frame(width: 44, height: 58)
        .accessibilityHidden(true)
        .onChange(of: model.documentsRevision, initial: true) { _, _ in
            guard paper == nil, paperRequest == nil else { return }
            if let ref = page.pdfRef, let doc = model.pdfDocuments[ref.documentId] {
                draw("pdf:\(ref.documentId)", doc, ref.page, CGSize(width: ref.pdfWidth, height: ref.height))
            } else if let rev = page.layoutRevision, let doc = model.artifactDocuments[rev] {
                draw("art:\(rev)", doc, 1, CGSize(width: page.width, height: page.artifactHeight ?? page.height))
            }
        }
        .onAppear {
            guard ink == nil, !page.compiledStrokes.isEmpty || !page.texts.isEmpty || !page.images.isEmpty else { return }
            inkRequest = MacPDFPageCache.shared.requestSettledInk(
                sectionId: page.id, settledKey: page.settledKey, size: size, scale: 0.25,
                compiledStrokes: page.compiledStrokes, texts: page.texts, images: page.images, priority: .prefetch
            ) { image, _ in Task { @MainActor in ink = image } }
        }
        .onDisappear {
            paperRequest?.cancel()
            inkRequest?.cancel()
            paperRequest = nil
            inkRequest = nil
        }
    }

    private func draw(_ key: String, _ doc: CGPDFDocument, _ number: Int, _ size: CGSize) {
        paperRequest = MacPDFPageCache.shared.requestPage(
            docKey: key, document: SendablePDFDoc(doc), pageNumber: number, targetSize: size, scale: 0.25,
            priority: .prefetch
        ) { image, _ in Task { @MainActor in paper = image } }
    }
}
