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
            Button("Cancel", action: onCancel).buttonStyle(.padSecondary).keyboardShortcut(.cancelAction)
            Button(action: onConfirm) {
                if let icon { Label(confirm, systemImage: icon) } else { Text(confirm) }
            }
            .buttonStyle(.pad(kind))
            .disabled(!enabled)
            .keyboardShortcut(.defaultAction)
        }
        .padding(.top, 20)
    }
}

// MARK: - New notebook

struct NewNotebookDialog: View {
    let initial: MacPaper.Choice
    let onCancel: () -> Void
    let onCreate: (String, MacPaper.Choice, Int) -> Void
    @State private var title = ""
    @State private var pages = 1
    @State private var paper = MacPaper.Choice()

    @State private var more = false

    /// A name and a preset; pattern, colour, lines, size and pages are folded away (P-18).
    var body: some View {
        GeometryReader { bounds in
            let width = min(more ? 760 : 480, max(0, bounds.size.width - 32))
            PadDialog(title: "New notebook", width: width, onClose: onCancel) {
                DialogField(label: "Title") { PadField(placeholder: "Untitled notebook", text: $title) { create() } }
                    .padding(.top, 16)
                ViewThatFits(in: .vertical) {
                    paperOptions(sideBySide: width >= 740).fixedSize(horizontal: false, vertical: true)
                    ScrollView { paperOptions(sideBySide: width >= 740) }
                        .scrollIndicatorsFlash(onAppear: true)
                }
                .padding(.top, 16)
                DialogButtons(confirm: "Create notebook", enabled: true, onCancel: onCancel, onConfirm: create)
            }
        }
        .onAppear { paper = initial }
    }

    private func paperOptions(sideBySide: Bool) -> some View {
        let layout = sideBySide ? AnyLayout(HStackLayout(alignment: .top, spacing: 24)) : AnyLayout(VStackLayout(spacing: 16))
        return layout {
            VStack(alignment: .leading, spacing: 16) {
                DialogField(label: "Paper") {
                    FlowChips(items: MacPaper.presets.map { ($0.label, $0.paper == paper) }) { i in paper = MacPaper.presets[i].paper }
                }
                DisclosureGroup(isExpanded: $more) {
                    PaperPicker(paper: $paper, pages: $pages)
                        .padding(.top, 10)
                } label: {
                    Text("Customise paper and pages").font(Pad.smMedium).foregroundStyle(Pad.textMuted)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if more {
                VStack(spacing: 8) {
                    PaperPreview(paper: paper)
                    Text("New pages you add later use this paper too.").font(Pad.xs).foregroundStyle(Pad.slate500).multilineTextAlignment(.center)
                }
                .frame(width: 220)
            }
        }
    }

    private func create() { onCreate(title.trimmingCharacters(in: .whitespaces), paper, pages) }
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
    let onCreate: (String, String) -> Void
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
        PadDialog(title: "New course", onClose: onCancel) {
            VStack(alignment: .leading, spacing: 12) {
                DialogField(label: "Course name") {
                    PadField(placeholder: "Data Structures", text: $name) { if ok { onCreate(trimmedName, trimmedCode) } }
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
            }
            .padding(.top, 16)
            DialogButtons(confirm: "Create course", enabled: ok, onCancel: onCancel) { onCreate(trimmedName, trimmedCode) }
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
        PadDialog(title: title, onClose: onCancel) {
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
    @FocusState private var filterFocused: Bool

    var body: some View {
        let items = model.items(ids)
        let froms = Set(items.map(model.parentOf))
        let from = froms.count == 1 ? froms.first : nil
        let rows = destinationRows(items)
        let target = to ?? from
        let canMove = target.map { $0 != from && !model.movable(items, to: $0).isEmpty } ?? false
        let title = items.count == 1 ? "Move “\(items[0].name)”" : "Move \(plural(items.count, "item"))"
        PadDialog(title: title, onClose: onCancel) {
            // Type to filter, recent places first (L-213), so a move takes a few keystrokes.
            PadField(placeholder: "Filter folders", text: $filter, icon: "magnifyingglass") { if canMove, let target { onMove(target) } }
                .focused($filterFocused)
                .padding(.top, 12)
            ScrollView {
                VStack(spacing: 2) {
                    ForEach(rows, id: \.key) { r in
                        if r.id == nil {
                            Text(r.name).font(Pad.font(11, .medium)).foregroundStyle(Pad.textFaint).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 8).padding(.top, 6)
                        } else {
                            let id = r.id!
                            let on = target == id
                            let isCourse = model.snapshot.folderMap[id]?.courseCode != nil
                            HStack(spacing: 8) {
                                Image(systemName: id.isEmpty ? "books.vertical" : isCourse ? "graduationcap" : "folder").font(Pad.font(13)).foregroundStyle(Pad.textMuted)
                                Text(r.name).lineLimit(1).truncationMode(.middle).frame(maxWidth: .infinity, alignment: .leading)
                                if id == from { Text("Already here").font(Pad.xs).foregroundStyle(Pad.textFaint) }
                            }
                            .font(Pad.sm)
                            .foregroundStyle(on ? Pad.text : Pad.textBody)
                            .padding(.leading, 8 + CGFloat(r.depth) * 16)
                            .padding(.trailing, 8)
                            .frame(height: 30)
                            .background(on ? Pad.slate100 : .clear, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                            .contentShape(Rectangle())
                            // A click (or double-click) only selects; Move here confirms (L-183).
                            .onTapGesture { to = id }
                        }
                    }
                }
                .padding(4)
            }
            .frame(maxHeight: 320)
            .fixedSize(horizontal: false, vertical: true)
            .background(Pad.chrome, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .padding(.top, 8)
            if let adding {
                HStack(spacing: 8) {
                    PadField(placeholder: "Folder name", text: Binding(get: { adding }, set: { self.adding = $0 })) { create() }
                    Button("Back to destinations") { self.adding = nil }.buttonStyle(.pad(.ghost, small: true))
                    Button("Create folder", action: create).buttonStyle(.pad(.secondary, small: true)).disabled(adding.trimmingCharacters(in: .whitespaces).isEmpty)
                }
                .padding(.top, 8)
            } else {
                Button { adding = "" } label: { Label("New folder here…", systemImage: "folder.badge.plus") }
                    .buttonStyle(.pad(.ghost, small: true))
                    .padding(.top, 8)
            }
            if let target {
                // The chosen place in full above a short button (L-185).
                Text(target.isEmpty ? "Library (top level)" : model.breadcrumb(for: target).map(\.name).joined(separator: " › "))
                    .font(Pad.xs).foregroundStyle(Pad.textMuted).lineLimit(1).truncationMode(.head).padding(.top, 12)
            }
            DialogButtons(confirm: "Move here", enabled: canMove, onCancel: onCancel) { if let target { onMove(target) } }
        }
        .onAppear { filterFocused = true }
    }

    private func create() {
        guard let name = adding?.trimmingCharacters(in: .whitespaces), !name.isEmpty else { return }
        adding = nil
        if let id = try? model.createFolder(name: name, parentId: to ?? "") { to = id }
    }

    /// Recent places first (where recently opened notebooks live), then the whole tree; a filter
    /// shows matching folders flat, with their path.
    private func destinationRows(_ items: [MacLibraryModel.Item]) -> [(key: String, id: String?, name: String, depth: Int)] {
        let folders = model.snapshot.folderMap
        func blocked(_ id: String) -> Bool { items.contains { $0.isFolder && Library.isWithin(id, $0.id, folders: folders) } }
        let q = filter.trimmingCharacters(in: .whitespaces).localizedLowercase
        if !q.isEmpty {
            return model.snapshot.folders.filter { !blocked($0.id) && $0.name.localizedLowercase.contains(q) }
                .map { (key: $0.id, id: Optional($0.id), name: model.breadcrumb(for: $0.id).map(\.name).joined(separator: " › "), depth: 0) }
        }
        var rows: [(key: String, id: String?, name: String, depth: Int)] = []
        let recentIds = model.snapshot.notebooks
            .sorted { (model.opened[$0.id] ?? 0) > (model.opened[$1.id] ?? 0) }
            .prefix(12)
            .map { Library.folderOf($0.folderId, folders: folders) }
            .filter { !$0.isEmpty && !blocked($0) }
        var seen = Set<String>()
        let recent = recentIds.filter { seen.insert($0).inserted }.prefix(3)
        if !recent.isEmpty {
            rows.append((key: "h-recent", id: nil, name: "Recent", depth: 0))
            for id in recent { rows.append((key: "r-\(id)", id: id, name: folders[id]?.name ?? "", depth: 0)) }
            rows.append((key: "h-all", id: nil, name: "All folders", depth: 0))
        }
        rows.append((key: "", id: "", name: "Library (top level)", depth: 0))
        func walk(_ parent: String, _ depth: Int) {
            for f in model.folders(in: parent) where !blocked(f.id) {
                rows.append((key: f.id, id: f.id, name: f.name, depth: depth))
                walk(f.id, depth + 1)
            }
        }
        walk("", 1)
        return rows
    }
}

