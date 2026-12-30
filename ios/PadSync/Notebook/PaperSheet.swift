import SwiftUI

/// Paper and page size inside a notebook (plan 7.11, `PaperDialog` in src/components/PaperPicker.tsx):
/// this page or every page, the pattern, colour, line weight and page size, whether to resize the
/// pages (PDF pages keep their size) and whether new pages get it too. Written as `setPaper` in
/// src/lib/store.ts writes it.
struct PaperChoice: Equatable {
    var template = "dots"
    var color = "white"
    var weight = "normal"
    var size = "screen"

    static let patterns: [(group: String, items: [(id: String, label: String)])] = [
        ("Basic", [("plain", "Blank"), ("dots", "Dots"), ("dots-small", "Fine dots"), ("dots-large", "Wide dots")]),
        ("Ruled", [("lines", "Lined"), ("lines-narrow", "Narrow ruled"), ("lines-wide", "Wide ruled"), ("college", "College ruled"), ("legal", "Legal pad"), ("handwriting", "Handwriting")]),
        ("Grid", [("grid", "Grid"), ("grid-small", "Fine grid"), ("grid-large", "Large grid"), ("graph", "Graph"), ("isometric", "Isometric"), ("isometric-dots", "Isometric dots")]),
        ("Special", [("cornell", "Cornell notes"), ("columns", "Two columns"), ("checklist", "Checklist"), ("music", "Music staves")]),
    ]
    static let colors: [(id: String, label: String)] = [("white", "White"), ("ivory", "Ivory"), ("yellow", "Legal yellow"), ("grey", "Grey"), ("blue", "Blue"), ("green", "Green"), ("pink", "Pink")]
    static let weights: [(id: String, label: String)] = [("faint", "Faint"), ("normal", "Normal"), ("bold", "Strong")]
    static let sizes: [(id: String, label: String, hint: String)] = [
        ("screen", "Fit the screen", "4:3, one iPad screen"), ("wide", "Widescreen", "16:9, short and wide"), ("a4-landscape", "A4 landscape", "297 × 210"),
        ("letter-landscape", "Letter landscape", "11 × 8.5 in"), ("square", "Square", "1:1"), ("a4-portrait", "A4 portrait", "210 × 297, also A5, A3"),
        ("letter-portrait", "Letter portrait", "8.5 × 11 in"), ("legal-portrait", "Legal portrait", "8.5 × 14 in"), ("tall", "Long page", "Three screens of scroll"),
    ]

    /// `paperOf`: a page's paper; its size is the one nearest its starting height.
    init(section d: JSONValue) {
        let t = d["template"]?.string ?? "dots"
        template = Paper.templates.contains(t) ? t : "dots"
        color = d["paperColor"]?.string ?? "white"
        weight = d["lineWeight"]?.string ?? "normal"
        let h = CGFloat(d["minHeight"]?.double ?? Double(Paper.screenHeight))
        size = Self.sizes.map(\.id).reduce("screen") { best, z in abs(Paper.pageHeight(z) - h) < abs(Paper.pageHeight(best) - h) ? z : best }
    }

    init(template: String, color: String, weight: String, size: String) { (self.template, self.color, self.weight, self.size) = (template, color, weight, size) }

    var json: JSONValue { .object(["template": .string(template), "color": .string(color), "weight": .string(weight), "size": .string(size)]) }

    /// `withPaper`: the section's data on this paper; with `resize`, its starting height too.
    func apply(to data: JSONValue, resize: Bool) -> JSONValue {
        guard case .object(var o) = data else { return data }
        o["paperColor"] = nil
        o["lineWeight"] = nil
        o["template"] = .string(template)
        if color != "white" { o["paperColor"] = .string(color) }
        if weight != "normal" { o["lineWeight"] = .string(weight) }
        if resize { o["minHeight"] = .int(Int64(Paper.pageHeight(size))) }
        return .object(o)
    }
}

/// The slides a notebook's paper sheet can put at another size: PDF pages, but not a book's.
struct PaperSlides {
    /// The page on screen, or the first slide when that isn't one.
    var shown: Entity
    /// Whether each is on the left half: this page (nil: not a slide) and, when they agree, every slide.
    var page: Bool?, notebook: Bool?

    init?(_ sections: [Entity], current: Entity) {
        let slides = sections.filter { SlideLayout.isSlide($0.data) }
        guard let first = slides.first else { return nil }
        let isSlide = SlideLayout.isSlide(current.data), sizes = Set(slides.map { SlideLayout.onLeftHalf($0.data) })
        shown = isSlide ? current : first
        page = isSlide ? SlideLayout.onLeftHalf(current.data) : nil
        notebook = sizes.count == 1 ? sizes.first : nil
    }
}

struct PaperSheet: View {
    @State var paper: PaperChoice
    let pageCount: Int
    /// Nil in a notebook without slides.
    var slides: PaperSlides?
    /// What the slide's page shows at either size.
    var picture: () async -> SlidePicture = { SlidePicture() }
    /// `half`: whether slides go on the left half of the page; nil: as they are.
    var apply: (PaperChoice, _ all: Bool, _ resize: Bool, _ asDefault: Bool, _ half: Bool?) -> Void
    @Environment(\.dismiss) private var modalDismiss
    @Environment(\.closePanel) private var closePanel
    /// Closes the side panel it's shown in, or a modal presentation.
    private func dismiss() { if let closePanel { closePanel() } else { modalDismiss() } }
    @State private var all = false
    @State private var resize = false
    @State private var asDefault = true
    /// The size picked here; nil: none yet.
    @State private var half: Bool?
    @State private var drawn = SlidePicture()

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Picker("Apply to", selection: $all) {
                        Text("This page").tag(false)
                        Text("All \(pageCount) pages").tag(true)
                    }
                    .pickerStyle(.segmented)
                }
                if let slides, all || slides.page != nil {
                    let now = half ?? (all ? slides.notebook : slides.page)
                    Section {
                        SlideTiles(half: Binding(get: { now }, set: { half = $0 }), picture: drawn, paper: paper.json, explains: false)
                    } header: { Text("Slides") } footer: {
                        Text(now == nil ? "Some slides are on the left half and some fill the page. Pick one to make them the same."
                             : now == true ? "Writing on a slide shrinks with it and stays on the same words."
                             : "Writing on a slide grows with it. Notes beside a slide move under it.")
                    }
                    .task { drawn = await picture() }
                }
                Section {
                    HStack(alignment: .top, spacing: 16) {
                        PaperSwatch(paper: paper.json)
                            .frame(width: 120, height: 120 * Paper.pageHeight(paper.size) / Paper.pageWidth)
                            .frame(maxHeight: 200, alignment: .top)
                            .clipShape(.rect(cornerRadius: 4))
                            .overlay(RoundedRectangle(cornerRadius: 4).stroke(Color.secondary.opacity(0.3)))
                        VStack(alignment: .leading, spacing: 4) {
                            Text(PaperChoice.patterns.flatMap(\.items).first { $0.id == paper.template }?.label ?? paper.template).font(.headline)
                            Text("\(PaperChoice.colors.first { $0.id == paper.color }?.label ?? paper.color) · \(PaperChoice.sizes.first { $0.id == paper.size }?.label ?? paper.size)")
                                .foregroundStyle(.secondary)
                        }
                    }
                }
                Section("Start from") {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack {
                            ForEach(NewNotebookSheet.presets, id: \.label) { p in
                                let choice = PaperChoice(template: p.template, color: p.color, weight: p.weight, size: p.size)
                                Button(p.label) { paper = choice }
                                    .buttonStyle(.bordered).tint(choice == paper ? Color.brand : .secondary)
                            }
                        }
                    }
                }
                ForEach(PaperChoice.patterns, id: \.group) { group in
                    Section(group.group) {
                        LazyVGrid(columns: [GridItem(.adaptive(minimum: 96), spacing: 10)], spacing: 10) {
                            ForEach(group.items, id: \.id) { item in
                                Button { paper.template = item.id } label: {
                                    VStack(spacing: 4) {
                                        PaperSwatch(paper: .object(["template": .string(item.id), "color": .string(paper.color), "weight": .string(paper.weight)]))
                                            .frame(height: 56).clipShape(.rect(cornerRadius: 6))
                                            .overlay(RoundedRectangle(cornerRadius: 6).stroke(paper.template == item.id ? Color.brand : Color.secondary.opacity(0.25), lineWidth: paper.template == item.id ? 2 : 1))
                                        Text(item.label).font(.caption).lineLimit(1)
                                    }
                                }
                                .buttonStyle(.plain)
                                .accessibilityAddTraits(paper.template == item.id ? .isSelected : [])
                            }
                        }
                    }
                }
                Section("Colour and lines") {
                    HStack {
                        ForEach(PaperChoice.colors, id: \.id) { c in
                            Button { paper.color = c.id } label: {
                                Circle().fill(Color(uiColor: Paper.paperColor(c.id))).frame(width: 30, height: 30)
                                    .overlay(Circle().stroke(paper.color == c.id ? Color.brand : Color.secondary.opacity(0.4), lineWidth: paper.color == c.id ? 3 : 1))
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(c.label)
                        }
                    }
                    Picker("Lines", selection: $paper.weight) {
                        ForEach(PaperChoice.weights, id: \.id) { Text($0.label).tag($0.id) }
                    }
                    .pickerStyle(.segmented)
                    .disabled(Paper.pattern(paper.template).tile == nil)
                }
                Section {
                    Picker("Page size", selection: $paper.size) {
                        ForEach(PaperChoice.sizes, id: \.id) { s in Text("\(s.label) — \(s.hint)").tag(s.id) }
                    }
                    Toggle("Resize \(all ? "the pages" : "the page") to \((PaperChoice.sizes.first { $0.id == paper.size }?.label ?? "").lowercased())", isOn: $resize)
                    Toggle("Use this paper for new pages in this notebook", isOn: $asDefault)
                } footer: {
                    Text("Pages are as wide as the iPad screen; the size sets their shape. Pages from a PDF keep their size. Writing past the foot of a page still makes it longer.")
                }
            }
            .navigationTitle("Paper")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) { Button("Apply") { apply(paper, all, resize, asDefault, slides == nil || (!all && slides?.page == nil) ? nil : half) } }
            }
        }
    }
}
