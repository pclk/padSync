import PadModel
import SwiftUI

/// The library's dialogs, as src/components/Library.tsx and PaperPicker.tsx have them.
enum LibraryDialog: Identifiable, Equatable {
    case newNotebook(under: String)
    case newCourse(under: String)
    /// A new folder in `under`, or (with `group`) the folder the selection goes into.
    case folderName(under: String, group: [String]?)
    case rename(String)
    case move([String])

    var id: String {
        switch self {
        case .newNotebook: "new-notebook"
        case .newCourse: "new-course"
        case .folderName: "folder-name"
        case .rename(let id): "rename-\(id)"
        case .move: "move"
        }
    }
}


/// A labelled field in a dialog (`text-sm font-medium text-slate-800` over a `.field`).
private struct DialogField<Content: View>: View {
    let label: String
    @ViewBuilder let content: Content
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label).font(Pad.smMedium).foregroundStyle(Pad.slate800)
            content
        }
    }
}

private struct DialogButtons: View {
    let confirm: String
    var kind: PadButtonStyle.Kind = .primary
    var icon: String?
    let enabled: Bool
    let onCancel: () -> Void
    let onConfirm: () -> Void
    var body: some View {
        HStack(spacing: 8) {
            Spacer()
            Button("Cancel", action: onCancel).buttonStyle(LibraryPill()).keyboardShortcut(.cancelAction)
            Button(action: onConfirm) {
                if let icon { Label(confirm, systemImage: icon) } else { Text(confirm) }
            }
            .buttonStyle(LibraryPill(primary: true))
            .opacity(enabled ? 1 : 0.5)
            .disabled(!enabled)
            .keyboardShortcut(.defaultAction)
        }
        .padding(.top, 20)
    }
}

// MARK: - New notebook

private struct LibrarySheet<Content: View>: View {
    let title: String
    let width: CGFloat
    let onClose: () -> Void
    @ViewBuilder let content: () -> Content

    var body: some View {
        ZStack {
            Pad.backdrop.ignoresSafeArea().onTapGesture(perform: onClose)
            GeometryReader { proxy in
                VStack(alignment: .leading, spacing: 0) {
                    HStack {
                        Text(title).modifier(LibraryHeading()).lineLimit(1)
                        Spacer()
                        Button(action: onClose) { Image(systemName: "xmark") }
                            .buttonStyle(.padIcon(size: 32)).background(LibraryStyle.soft, in: Circle()).help("Close")
                    }
                    content()
                }
                .padding(26).frame(width: min(width, max(1, proxy.size.width - 28)), alignment: .leading)
                .background(Pad.surface, in: RoundedRectangle(cornerRadius: 24, style: .continuous))
                .overlay { RoundedRectangle(cornerRadius: 24).strokeBorder(Pad.cardBorder) }
                .shadow(color: Pad.shadowStrong, radius: 25, y: 12)
                .onExitCommand(perform: onClose)
                .padding(.vertical, 12)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
    }
}

private struct LibraryDestinationPicker: View {
    let model: MacLibraryModel
    @Binding var folder: String

    var body: some View {
        Menu {
            Button("Library") { folder = "" }
            Divider()
            ForEach(model.snapshot.folders.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }) { f in
                Button(model.breadcrumb(for: f.id).map(\.name).joined(separator: " › ")) { folder = f.id }
            }
        } label: {
            let f = model.snapshot.folderMap[folder]
            HStack {
                Image(systemName: f?.courseCode == nil ? "folder" : "graduationcap")
                Text([f?.courseCode, f?.name ?? "Library"].compactMap { $0 }.joined(separator: " · ")).lineLimit(1)
                Spacer()
                Image(systemName: "chevron.down").font(.caption)
            }
            .padding(.horizontal, 12).frame(height: 38)
            .background(LibraryStyle.soft, in: RoundedRectangle(cornerRadius: 10))
        }.menuStyle(.button).menuIndicator(.hidden).buttonStyle(.plain)
    }
}

struct NewNotebookDialog: View {
    let model: MacLibraryModel
    let initial: MacPaper.Choice
    let under: String
    let onCancel: () -> Void
    let onCreate: (String, MacPaper.Choice, Int, String, Int?) -> Void
    @State private var title = ""
    @State private var pages = 1
    @State private var paper = MacPaper.Choice()
    @State private var cover: Int? = 0
    @State private var folder = ""
    @State private var more = false
    @State private var all = false

    var body: some View {
        GeometryReader { proxy in
            let wide = proxy.size.width >= 748
            LibrarySheet(title: "New notebook", width: wide ? 808 : 532, onClose: onCancel) {
                ViewThatFits(in: .vertical) {
                    fields(wide: wide).fixedSize(horizontal: false, vertical: true)
                    ScrollView { fields(wide: wide) }.scrollIndicatorsFlash(onAppear: true)
                }.padding(.top, 20)
                DialogButtons(confirm: "Create notebook", enabled: true, onCancel: onCancel, onConfirm: create)
            }
        }
        .onAppear { paper = initial; folder = under }
    }

    private func fields(wide: Bool) -> some View {
        HStack(alignment: .top, spacing: 30) {
            if wide { preview.frame(width: 248, height: 430) }
            VStack(alignment: .leading, spacing: 16) {
                DialogField(label: "Name") { PadField(placeholder: "Untitled notebook", text: $title) { create() } }
                DialogField(label: "Save in") { LibraryDestinationPicker(model: model, folder: $folder) }
                HStack {
                    Text("Cover").font(Pad.smMedium)
                    Spacer()
                    Button("Use first page") { cover = nil }.buttonStyle(.link).disabled(cover == nil)
                }
                HStack(spacing: 14) {
                    ForEach(LibraryStyle.palette.indices, id: \.self) { i in
                        Button { cover = i } label: {
                            Circle().fill(LibraryStyle.color(i)).frame(width: 25, height: 25)
                                .overlay {
                                    if cover == i { Image(systemName: "checkmark").bold().foregroundStyle(.white) }
                                }
                                .overlay { if cover == i { Circle().stroke(LibraryStyle.blue, lineWidth: 2).padding(-4) } }
                        }.buttonStyle(.plain).accessibilityLabel("Cover \(i + 1)")
                    }
                }.padding(.horizontal, 5)
                if !wide, cover != nil { preview.frame(height: 220) }
                HStack {
                    Text("Paper").font(Pad.smMedium)
                    Spacer()
                    Button(all ? "Show fewer" : "All \(MacPaper.presets.count) presets") { all.toggle() }.buttonStyle(.link)
                }
                Grid(horizontalSpacing: 11, verticalSpacing: 12) {
                    ForEach(0..<(all ? 3 : 1), id: \.self) { row in
                        GridRow {
                            ForEach(0..<4, id: \.self) { col in preset(row * 4 + col) }
                        }
                    }
                }
                DisclosureGroup("Customise paper and pages", isExpanded: $more) {
                    PaperPicker(paper: $paper, pages: $pages).padding(.top, 10)
                    if !wide { PaperPreview(paper: paper) }
                }.font(Pad.smMedium).foregroundStyle(Pad.textMuted)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func preset(_ i: Int) -> some View {
        let choice = MacPaper.presets[i]
        let active = choice.paper == paper
        return Button { paper = choice.paper } label: {
            VStack(spacing: 8) {
                PaperSwatch(template: choice.paper.template, color: choice.paper.color, weight: choice.paper.weight, scale: 0.32)
                    .frame(maxWidth: .infinity).frame(height: 92)
                    .clipShape(RoundedRectangle(cornerRadius: 9))
                    .overlay { RoundedRectangle(cornerRadius: 9).strokeBorder(active ? LibraryStyle.blue : Pad.border, lineWidth: active ? 2 : 1) }
                    .overlay(alignment: .bottomTrailing) {
                        if active { Image(systemName: "checkmark.circle.fill").foregroundStyle(.white, LibraryStyle.blue).padding(6) }
                    }
                Text(choice.label).font(.system(size: 12)).foregroundStyle(active ? LibraryStyle.link : Pad.text)
                    .lineLimit(1).minimumScaleFactor(0.72)
            }
        }.buttonStyle(.plain).help(choice.label)
    }

    private var preview: some View {
        GeometryReader { proxy in
            let w = min(181, proxy.size.height * 0.50)
            VStack(spacing: 18) {
                if let cover, !more {
                    let f = model.snapshot.folderMap[folder]
                    LibraryCover(title: title, subtitle: f?.courseCode ?? f?.name ?? "Library", style: cover)
                        .frame(width: w, height: w * 1.38)
                        .shadow(color: Pad.shadowStrong, radius: 10, y: 8)
                    HStack(spacing: 22) {
                        Button { self.cover = (cover + 7) % 8 } label: { Image(systemName: "chevron.left") }.help("Previous cover")
                        Text("Cover preview").font(Pad.sm)
                        Button { self.cover = (cover + 1) % 8 } label: { Image(systemName: "chevron.right") }.help("Next cover")
                    }.buttonStyle(.plain)
                } else {
                    let ratio = min(2.2, MacPaper.pageHeight(paper.size) / MacPaper.pageWidth)
                    let scale = min(1, (proxy.size.height - 84) / (220 * ratio))
                    PaperPreview(paper: paper).scaleEffect(scale).frame(height: 220 * ratio * scale)
                    Text("New pages you add later use this paper too.").font(Pad.xs)
                        .foregroundStyle(Pad.slate500).multilineTextAlignment(.center).padding(.horizontal, 18)
                }
            }.frame(width: proxy.size.width, height: proxy.size.height)
        }.background(LibraryStyle.soft, in: RoundedRectangle(cornerRadius: 16))
    }

    private func create() {
        onCreate(title.trimmingCharacters(in: .whitespaces), paper, pages, folder, cover)
    }
}


private struct PaperPicker: View {
    @Binding var paper: MacPaper.Choice
    @Binding var pages: Int

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            VStack(alignment: .leading, spacing: 6) {
                Text("Pattern").font(Pad.smMedium).foregroundStyle(Pad.slate800)
                LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 8), count: 5), spacing: 8) {
                    ForEach(MacPaper.patternLabels, id: \.id) { p in
                        Button { paper.template = p.id } label: {
                            VStack(spacing: 4) {
                                PaperSwatch(template: p.id, color: paper.color, weight: paper.weight)
                                    .frame(height: 44)
                                    .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                                    .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(paper.template == p.id ? Pad.brand500 : Pad.border, lineWidth: paper.template == p.id ? 2 : 1))
                                Text(p.label).font(Pad.font(11)).foregroundStyle(paper.template == p.id ? Pad.brand700 : Pad.textMuted).lineLimit(1)
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            HStack(alignment: .top, spacing: 16) {
                VStack(alignment: .leading, spacing: 6) {
                    Text("Colour").font(Pad.smMedium).foregroundStyle(Pad.slate800)
                    HStack(spacing: 6) {
                        ForEach(MacPaper.colorLabels, id: \.id) { c in
                            Button { paper.color = c.id } label: {
                                Circle().fill(Color(nsColor: NSColor(hex: MacPaper.paperHex(c.id))))
                                    .frame(width: 22, height: 22)
                                    .overlay(Circle().strokeBorder(paper.color == c.id ? Pad.brand500 : Pad.borderStrong, lineWidth: paper.color == c.id ? 2 : 1))
                            }
                            .buttonStyle(.plain)
                            .help(c.label)
                        }
                    }
                }
                VStack(alignment: .leading, spacing: 6) {
                    Text("Lines").font(Pad.smMedium).foregroundStyle(Pad.slate800)
                    PadSegmented(selection: $paper.weight, items: [
                        .init(value: "faint", label: "Faint", icon: nil, help: "Faint lines"),
                        .init(value: "normal", label: "Normal", icon: nil, help: "Normal lines"),
                        .init(value: "bold", label: "Strong", icon: nil, help: "Strong lines"),
                    ])
                }
            }
            HStack(alignment: .top, spacing: 16) {
                DialogField(label: "Size") {
                    PadSelect(selection: $paper.size, options: MacPaper.sizeLabels.map { ($0.id, $0.label) },
                              width: 220, small: true)
                }
                DialogField(label: "Pages") {
                    HStack(spacing: 4) {
                        Text("\(pages)").font(Pad.numbers(13, .regular)).foregroundStyle(Pad.text).frame(width: 28)
                        Stepper("Pages", value: $pages, in: 1...100).labelsHidden()
                    }.frame(height: 30)
                }
            }
        }
    }
}

/// Wrapping chips (the presets).
private struct FlowChips: View {
    let items: [(String, Bool)]
    let onPick: (Int) -> Void
    var body: some View {
        FlowLayout(spacing: 6) {
            ForEach(items.indices, id: \.self) { i in
                Button { onPick(i) } label: {
                    Text(items[i].0)
                        .font(Pad.font(12, .medium))
                        .foregroundStyle(items[i].1 ? Pad.brand800 : Pad.textBody)
                        .padding(.horizontal, 10)
                        .frame(height: 26)
                        .background(items[i].1 ? Pad.brand50 : Pad.surface, in: Capsule())
                        .overlay(Capsule().strokeBorder(items[i].1 ? Pad.brand300 : Pad.borderStrong))
                }
                .buttonStyle(.plain)
            }
        }
    }
}

/// Lays children out left to right, wrapping.
struct FlowLayout: Layout {
    var spacing: CGFloat = 6
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? 600
        var x: CGFloat = 0, y: CGFloat = 0, row: CGFloat = 0
        for s in subviews {
            let size = s.sizeThatFits(.unspecified)
            if x > 0, x + size.width > width { x = 0; y += row + spacing; row = 0 }
            x += size.width + spacing
            row = max(row, size.height)
        }
        return CGSize(width: width, height: y + row)
    }
    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX, y = bounds.minY, row: CGFloat = 0
        for s in subviews {
            let size = s.sizeThatFits(.unspecified)
            if x > bounds.minX, x + size.width > bounds.maxX { x = bounds.minX; y += row + spacing; row = 0 }
            s.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
            x += size.width + spacing
            row = max(row, size.height)
        }
    }
}

/// A patch of paper at page scale, for the pattern buttons.
struct PaperSwatch: View {
    let template: String
    let color: String
    let weight: String
    var scale: CGFloat = 0.5
    var body: some View {
        Canvas { ctx, size in
            ctx.withCGContext { cg in
                cg.scaleBy(x: scale, y: scale)
                MacPaper.draw(in: cg, width: size.width / scale, height: size.height / scale, template: template, color: color, weight: weight)
            }
        }
    }
}

/// The whole first page in its size's proportions (`PagePreview`).
struct PaperPreview: View {
    let paper: MacPaper.Choice
    var body: some View {
        let h = MacPaper.pageHeight(paper.size)
        let ratio = min(h / MacPaper.pageWidth, 2.2)
        Canvas { ctx, size in
            let s = size.width / MacPaper.pageWidth
            ctx.withCGContext { cg in
                cg.scaleBy(x: s, y: s)
                MacPaper.draw(in: cg, width: MacPaper.pageWidth, height: h, template: paper.template, color: paper.color, weight: paper.weight)
            }
        }
        .frame(width: 220, height: 220 * ratio)
        .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(Pad.border))
        .shadow(color: Pad.shadow, radius: 2, y: 1)
    }
}

// MARK: - New course

struct NewCourseDialog: View {
    let onCancel: () -> Void
    let model: MacLibraryModel?
    let onCreate: (String, String, String) -> Void
    @State private var destination = ""

    init(onCancel: @escaping () -> Void, onCreate: @escaping (String, String) -> Void) {
        self.onCancel = onCancel
        model = nil
        self.onCreate = { name, code, _ in onCreate(name, code) }
    }

    init(model: MacLibraryModel, under: String, onCancel: @escaping () -> Void,
         onCreate: @escaping (String, String, String) -> Void) {
        self.model = model
        self.onCancel = onCancel
        self.onCreate = onCreate
        _destination = State(initialValue: under)
    }
    @State private var name = ""
    @State private var customCode: String?

    static func suggestCode(_ name: String) -> String {
        let first = name.trimmingCharacters(in: .whitespaces).split(whereSeparator: \.isWhitespace).first.map(String.init) ?? ""
        let cleaned = String(first.unicodeScalars.filter { CharacterSet.alphanumerics.contains($0) || "._-".unicodeScalars.contains($0) }.prefix(64))
        return cleaned.isEmpty ? "COURSE" : cleaned
    }
    /// The exact rule a code breaks (L-181), or nil.
    static func codeProblem(_ code: String) -> String? {
        if code.count > 64 { return "64 characters at most (this one has \(code.count))." }
        if let first = code.unicodeScalars.first, !CharacterSet.alphanumerics.contains(first) { return "Start with a letter or digit." }
        if let bad = code.unicodeScalars.first(where: { !(CharacterSet.alphanumerics.contains($0) || " ._-".unicodeScalars.contains($0)) }) {
            return "“\(Character(bad))” isn't allowed: use letters, digits, spaces, . _ or -."
        }
        return codeOK(code) ? nil : "Use letters, digits, spaces, . _ or -."
    }
    static func codeOK(_ code: String) -> Bool {
        code.range(of: "^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$", options: .regularExpression) != nil
    }

    var body: some View {
        let code = customCode ?? (name.trimmingCharacters(in: .whitespaces).isEmpty ? "" : Self.suggestCode(name))
        let trimmedName = name.trimmingCharacters(in: .whitespaces)
        let trimmedCode = code.trimmingCharacters(in: .whitespaces)
        let ok = !trimmedName.isEmpty && Self.codeOK(trimmedCode)
        LibrarySheet(title: "New course", width: 545, onClose: onCancel) {
            VStack(alignment: .leading, spacing: 12) {
                DialogField(label: "Course name") {
                    PadField(placeholder: "Data Structures", text: $name) { if ok { onCreate(trimmedName, trimmedCode, destination) } }
                }
                DialogField(label: "Course code") {
                    PadField(placeholder: "CS2040S", text: Binding(get: { code }, set: { customCode = $0 }))
                        .overlay(alignment: .trailing) {
                            // A code worked out from the name says so until edited (L-180).
                            if customCode == nil && !code.isEmpty {
                                Text("Suggested").font(Pad.font(11, .medium)).foregroundStyle(Pad.textFaint)
                                    .padding(.horizontal, 6).padding(.vertical, 1)
                                    .background(Pad.slate100, in: Capsule()).padding(.trailing, 8).allowsHitTesting(false)
                            }
                        }
                    (Text("Files go in ") + Text("~/padSync/Courses/\(trimmedCode.isEmpty ? "…" : trimmedCode)/").font(Pad.font(12).monospaced()) + Text(" on the Mac."))
                        .font(Pad.xs).foregroundStyle(Pad.slate500)
                    if !trimmedCode.isEmpty, let problem = Self.codeProblem(trimmedCode) {
                        Text(problem).font(Pad.xs).foregroundStyle(Pad.rose700)
                    }
                }
                if let model {
                    DialogField(label: "Location") { LibraryDestinationPicker(model: model, folder: $destination) }
                }
            }
            .padding(.top, 16)
            DialogButtons(confirm: "Create course", enabled: ok, onCancel: onCancel) { onCreate(trimmedName, trimmedCode, destination) }
        }
    }
}

// MARK: - Names

/// New folder, rename (a folder or a notebook), or the folder a selection goes into.
struct NameDialog: View {
    let title: String
    let placeholder: String
    let confirm: String
    let initial: String
    let onCancel: () -> Void
    let onSave: (String) -> Void
    @State private var text = ""

    var body: some View {
        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
        LibrarySheet(title: title, width: 470, onClose: onCancel) {
            PadField(placeholder: placeholder, text: $text) { if !clean.isEmpty { onSave(clean) } }
                .padding(.top, 16)
            DialogButtons(confirm: confirm, enabled: !clean.isEmpty, onCancel: onCancel) { onSave(clean) }
        }
        .onAppear { text = initial }
    }
}

// MARK: - Move

struct MoveDialog: View {
    let model: MacLibraryModel
    let ids: [String]
    let onCancel: () -> Void
    let onMove: (String) -> Void
    @State private var to: String?
    @State private var adding: String?
    @State private var filter = ""
    @State private var error: String?
    @FocusState private var filterFocused: Bool

    private var items: [MacLibraryModel.Item] { model.items(ids) }
    private var source: String? {
        let parents = Set(items.map(model.parentOf))
        return parents.count == 1 ? parents.first : nil
    }
    private var target: String { to ?? source ?? "" }
    private var path: [LibraryFolder] { model.breadcrumb(for: target) }
    private var title: String {
        if items.count == 1, let item = items.first { return "Move “\(item.name)”" }
        return "Move " + plural(items.count, items.contains(where: \.isFolder) ? "item" : "notebook")
    }
    private var canMove: Bool {
        guard adding == nil, to != nil, !blocked(target),
              target.isEmpty || model.snapshot.folderMap[target] != nil else { return false }
        return !model.movable(items, to: target).isEmpty
    }
    private func blocked(_ id: String) -> Bool {
        items.contains { $0.isFolder && Library.isWithin(id, $0.id, folders: model.snapshot.folderMap) }
    }
    private var places: [LibraryFolder] {
        var seen = Set<String>()
        return model.opened.sorted { $0.value > $1.value }.prefix(12).compactMap { pair in
            guard let folder = model.snapshot.notebookMap[pair.key]?.folderId,
                  !blocked(folder), seen.insert(folder).inserted else { return nil }
            return model.snapshot.folderMap[folder]
        }
    }
    private func choose(_ id: String) {
        to = id
        filter = ""
        adding = nil
        error = nil
    }
    private func move() { if canMove { onMove(target) } }

    var body: some View {
        GeometryReader { proxy in
            LibrarySheet(title: title, width: 798, onClose: onCancel) {
                HStack(spacing: 8) {
                    ForEach(items.prefix(2)) { item in
                        if item.isFolder { LibraryFolderIcon().frame(width: 35, height: 38) }
                        else {
                            LibraryCover(title: item.name, subtitle: "padSync", style: model.presentation.covers[item.id] ?? LibraryPersonalization.index(item.id))
                                .frame(width: 32, height: 44)
                        }
                    }
                    Text(items.map(\.name).joined(separator: " · ")).lineLimit(1).foregroundStyle(Pad.textBody)
                    Spacer()
                    PadField(placeholder: "Filter folders", text: $filter, icon: "magnifyingglass", onSubmit: move)
                        .focused($filterFocused).frame(maxWidth: 223)
                }.padding(.top, 12)
                if !places.isEmpty {
                    HStack(spacing: 10) {
                        Label("Recent", systemImage: "clock").foregroundStyle(Pad.slate500)
                        ForEach(places.prefix(3)) { folder in
                            Button { choose(folder.id) } label: { Label(folder.name, systemImage: "folder").lineLimit(1) }
                                .buttonStyle(.pad(.secondary, small: true))
                        }
                    }.padding(.top, 16)
                }
                destinations
                    .frame(height: max(102, min(300, proxy.size.height - 350)))
                    .background(LibraryStyle.background, in: RoundedRectangle(cornerRadius: 14))
                    .clipShape(RoundedRectangle(cornerRadius: 14))
                    .overlay { RoundedRectangle(cornerRadius: 14).strokeBorder(Pad.border) }
                    .padding(.top, 16)
                HStack(spacing: 8) {
                    Button("Library") { choose("") }.buttonStyle(.link)
                    ForEach(path) { folder in
                        Image(systemName: "chevron.right").font(.caption).foregroundStyle(Pad.slate500)
                        Button(folder.courseCode ?? folder.name) { choose(folder.id) }
                            .buttonStyle(.plain).lineLimit(1).foregroundStyle(folder.id == target ? Pad.text : Pad.slate500)
                    }
                    Spacer()
                    Button { adding = "" } label: { Label("New folder", systemImage: "folder.badge.plus") }.buttonStyle(.link)
                        .disabled(blocked(target)).fixedSize()
                }.padding(.top, 17)
                if adding != nil {
                    HStack {
                        PadField(placeholder: "Folder name", text: Binding(get: { adding ?? "" }, set: { adding = $0 }), onSubmit: create)
                        Button("Back") { adding = nil }.buttonStyle(.padSecondary)
                        Button("Create folder", action: create).buttonStyle(.padSecondary)
                    }.padding(.top, 10)
                }
                if let error { Text(error).foregroundStyle(Pad.rose600) }
                DialogButtons(confirm: "Move here", enabled: canMove, onCancel: onCancel, onConfirm: move)
            }
        }
        .onAppear { filterFocused = true }
    }

    @ViewBuilder private var destinations: some View {
        let term = filter.trimmingCharacters(in: .whitespacesAndNewlines)
        if !term.isEmpty {
            let hits = model.snapshot.folders.filter {
                !blocked($0.id) && ($0.name.localizedCaseInsensitiveContains(term) || ($0.courseCode ?? "").localizedCaseInsensitiveContains(term))
            }
            ScrollView {
                LazyVStack(alignment: .leading) {
                    if hits.isEmpty { Text("No folders match “\(term)”").foregroundStyle(Pad.slate500).padding() }
                    ForEach(hits) { f in
                        row(f.id, name: model.breadcrumb(for: f.id).map(\.name).joined(separator: " › "))
                    }
                }.padding(10)
            }
        } else {
            HStack(spacing: 0) {
                let children = model.folders(in: target).filter { !blocked($0.id) }
                let showChildren = !target.isEmpty && !children.isEmpty
                let parent = showChildren ? target : path.dropLast().last?.id ?? ""
                let ancestor = model.snapshot.folderMap[parent]?.folderId ?? ""
                column(ancestor, includeRoot: ancestor.isEmpty)
                if !parent.isEmpty {
                    Divider()
                    column(parent, includeRoot: false)
                }
                Divider()
                VStack(spacing: 13) {
                    LibraryFolderIcon(code: path.last?.courseCode).frame(width: 80, height: 71)
                    Text(path.last?.name ?? "Library").font(.headline).lineLimit(2)
                    Text(source == target ? "Already here" : plural(model.inside(target), "item"))
                        .font(Pad.sm).foregroundStyle(Pad.slate500)
                }.padding(12).frame(maxWidth: .infinity, maxHeight: .infinity).background(LibraryStyle.soft)
            }
        }
    }

    private func column(_ parent: String, includeRoot: Bool) -> some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 3) {
                if includeRoot { row("", name: "Library") }
                else if let f = model.snapshot.folderMap[parent] { row(parent, name: f.name) }
                ForEach(model.folders(in: parent).filter { !blocked($0.id) }) { f in row(f.id, name: f.name) }
            }.padding(10)
        }.frame(maxWidth: .infinity)
    }

    private func row(_ id: String, name: String) -> some View {
        let selected = id == target
        let ancestor = !id.isEmpty && path.contains { $0.id == id }
        return Button { choose(id) } label: {
            HStack(spacing: 9) {
                Image(systemName: id.isEmpty ? "books.vertical" : model.snapshot.folderMap[id]?.courseCode != nil ? "graduationcap" : "folder")
                Text(name).lineLimit(1).truncationMode(.middle)
                Spacer(minLength: 0)
                if selected { Image(systemName: "checkmark.circle.fill").foregroundStyle(LibraryStyle.link) }
                else if !model.folders(in: id).isEmpty { Image(systemName: "chevron.right").font(.caption) }
            }
            .padding(.horizontal, 10).frame(height: 37)
            .background(selected || ancestor ? LibraryStyle.selection : .clear, in: RoundedRectangle(cornerRadius: 10))
            .contentShape(Rectangle())
        }.buttonStyle(.plain)
    }

    private func create() {
        guard let name = adding?.trimmingCharacters(in: .whitespaces), !name.isEmpty, !blocked(target) else { return }
        do {
            let id = try model.createFolder(name: name, parentId: target)
            choose(id)
        } catch { self.error = error.localizedDescription }
    }
}
