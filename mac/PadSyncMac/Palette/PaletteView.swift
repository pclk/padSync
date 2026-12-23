import AppKit
import PadModel
import SwiftUI

/// ⌘K, in padSync's window or in its own panel over another app (GlobalPalette): a line to type in,
/// rows under it, what the highlighted row looks like beside them, and the keys that act on it.
struct PaletteView: View {
    static let width: CGFloat = 740
    @Bindable var model: PaletteModel
    var width = PaletteView.width
    var height: CGFloat = 470
    @FocusState private var typing: Bool

    var body: some View {
        VStack(spacing: 0) {
            if let receipt = model.app.receipt, model.done {
                PaletteReceiptToast(receipt: receipt, app: model.app, bare: true)
            } else {
                header
                Rectangle().fill(Pad.cardBorder).frame(height: 1)
                content
                footer
            }
        }
        .frame(width: width)
        .background(Pad.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Pad.cardBorder))
        .shadow(color: Pad.shadowStrong, radius: 24, y: 12)
        .background(PaletteKeys(model: model))
        .onAppear { typing = true }
        .onChange(of: model.takesText) { _, takes in if takes { typing = true } }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Go to or do anything")
    }

    // MARK: The line you type in

    private var header: some View {
        HStack(spacing: 10) {
            if let level = model.level {
                Button { model.pop() } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "chevron.left").font(Pad.font(10, .semibold))
                        Text(level.title).font(Pad.font(Pad.small, .medium)).lineLimit(1).truncationMode(.middle)
                    }
                    .foregroundStyle(Pad.textBody)
                    .padding(.horizontal, 8).padding(.vertical, 4)
                    .background(Pad.slate100, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                }
                .buttonStyle(.plain).help("Back (Esc)")
                .frame(maxWidth: 220, alignment: .leading).fixedSize(horizontal: true, vertical: false)
            } else {
                Image(systemName: "magnifyingglass").foregroundStyle(Pad.textFaint)
            }
            if model.takesText {
                TextField(model.prompt, text: $model.query)
                    .textFieldStyle(.plain)
                    .font(Pad.font(Pad.title))
                    .focused($typing)
            } else {
                Text(model.plan?.request ?? "").font(Pad.font(Pad.title)).foregroundStyle(Pad.text).lineLimit(1)
                Spacer(minLength: 0)
            }
            if model.searching { ProgressView().controlSize(.small).transition(.opacity) }
        }
        .padding(.horizontal, 16)
        .frame(height: 50)
    }

    // MARK: Under it

    @ViewBuilder private var content: some View {
        if let question = model.question { questionPanel(question) }
        else if let confirm = model.confirm { confirmPanel(confirm) }
        else if let plan = model.plan { PalettePlanView(plan: plan, submit: model.submit) }
        else { results }
    }

    private var results: some View {
        let sections = model.sections
        let beside = width >= 640 && sections.contains { $0.items.contains { $0.preview != nil } }
        return HStack(spacing: 0) {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 1) {
                        if sections.isEmpty {
                            Text(empty).font(Pad.sm).foregroundStyle(Pad.textMuted)
                                .frame(maxWidth: .infinity).padding(28)
                        }
                        ForEach(sections) { section in
                            if sections.count > 1 || model.levels.isEmpty {
                                Text(section.group.title).font(Pad.font(Pad.caption, .semibold)).foregroundStyle(Pad.textFaint)
                                    .padding(.horizontal, 10).padding(.top, section.id == sections.first?.id ? 4 : 12).padding(.bottom, 3)
                                    .accessibilityAddTraits(.isHeader)
                            }
                            ForEach(section.items) { item in
                                PaletteRow(item: item, words: model.text, selected: item.id == model.selected, more: model.hasActions(item)) {
                                    model.selected = item.id
                                    model.run(item)
                                } showMore: {
                                    model.selected = item.id
                                    model.showActions()
                                }
                                .id(item.id)
                            }
                        }
                    }
                    .padding(6)
                }
                .onChange(of: model.selected) { _, id in
                    guard let id else { return }
                    // The first row brings its heading with it.
                    if id == sections.first?.items.first?.id { proxy.scrollTo(id, anchor: .bottom) } else { proxy.scrollTo(id) }
                }
            }
            if beside {
                Rectangle().fill(Pad.cardBorder).frame(width: 1)
                PalettePreviewPane(item: model.current, app: model.app).frame(width: 264)
            }
        }
        .frame(height: height)
    }

    private var empty: String {
        if model.text.isEmpty { return "Nothing here yet" }
        return model.searching ? "Searching…" : "Nothing matches “\(model.text)”"
    }

    private func questionPanel(_ question: PaletteModel.Question) -> some View {
        let problem = question.problem(model.text)
        return HStack(alignment: .firstTextBaseline, spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                if let note = question.note { Text(note).font(Pad.sm).foregroundStyle(Pad.textMuted).lineLimit(3) }
                if let problem, !problem.isEmpty, !model.text.isEmpty { Text(problem).font(Pad.sm).foregroundStyle(Pad.rose700) }
            }
            Spacer(minLength: 0)
            Button(question.button) { model.submit() }.buttonStyle(.padPrimary).disabled(problem != nil)
        }
        .padding(16)
    }

    private func confirmPanel(_ confirm: PaletteModel.Confirm) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Image(systemName: confirm.icon).foregroundStyle(Pad.accent)
                Text(confirm.message).font(Pad.base).foregroundStyle(Pad.text).fixedSize(horizontal: false, vertical: true)
            }
            if !confirm.lines.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(Array(confirm.lines.enumerated()), id: \.offset) { _, line in
                        Text(line).font(Pad.sm).foregroundStyle(Pad.textMuted).lineLimit(1).truncationMode(.middle)
                    }
                }.padding(.leading, 28)
            }
            HStack {
                Spacer()
                Button("Back") { model.pop() }.buttonStyle(.padGhost)
                Button(confirm.button) { model.submit() }.buttonStyle(.padPrimary)
            }
        }
        .padding(16)
    }

    // MARK: The keys that act on the row

    private var footer: some View {
        HStack(spacing: 14) {
            ForEach(model.hints, id: \.key) { hint in
                HStack(spacing: 5) {
                    Text(hint.key).font(Pad.numbers(11, .medium)).foregroundStyle(Pad.textMuted)
                    Text(hint.what).font(Pad.font(Pad.caption)).foregroundStyle(Pad.textFaint)
                }
            }
            Spacer(minLength: 0)
        }
        .lineLimit(1)
        .padding(.horizontal, 16)
        .frame(height: 30)
        .background(Pad.chrome)
        .overlay(alignment: .top) { Rectangle().fill(Pad.cardBorder).frame(height: 1) }
        .accessibilityHidden(true)
    }
}

/// One row: what it is, where it is, and the line that matched when it was found by its text.
private struct PaletteRow: View {
    let item: PaletteItem
    let words: String
    let selected: Bool
    let more: Bool
    let run: () -> Void
    let showMore: () -> Void
    @State private var hovering = false

    /// Long details read better under the title.
    private var below: String? {
        item.line ?? ([.ask, .routines, .typed].contains(item.group) ? item.subtitle : nil)
    }

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: item.checked ? "checkmark" : item.icon)
                .font(Pad.font(13)).foregroundStyle(item.destructive ? Pad.rose600 : item.checked ? Pad.accent : Pad.textMuted)
                .frame(width: 20)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 10) {
                    Text(item.title).font(Pad.sm).foregroundStyle(item.destructive ? Pad.rose700 : Pad.text).lineLimit(1).layoutPriority(1)
                    Spacer(minLength: 0)
                    if let subtitle = item.subtitle, subtitle != below {
                        Text(subtitle).font(Pad.xs).foregroundStyle(Pad.textFaint).lineLimit(1).truncationMode(.middle)
                    }
                    if let shortcut = item.shortcut {
                        Text(shortcut).font(Pad.numbers(11, .regular)).foregroundStyle(Pad.textFaint).fixedSize()
                    }
                }
                if let below {
                    Text(Self.marked(below, words)).font(Pad.xs).foregroundStyle(Pad.textMuted).lineLimit(1)
                }
            }
            if more, hovering || selected {
                Button(action: showMore) { Image(systemName: "ellipsis").font(Pad.font(11, .semibold)).foregroundStyle(Pad.textMuted).frame(width: 20, height: 18).contentShape(Rectangle()) }
                    .buttonStyle(.plain).help("What else you can do (→)").accessibilityLabel("Actions")
            }
        }
        .padding(.horizontal, 10)
        .frame(minHeight: below == nil ? 32 : 44)
        .background(selected ? Pad.current : hovering ? Pad.slate50 : .clear, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
        .contentShape(Rectangle())
        .onTapGesture(perform: run)
        .onHover { hovering = $0 }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(selected ? [.isButton, .isSelected] : .isButton)
        .accessibilityAction(.default, run)
    }

    /// The words that matched, in a heavier weight.
    static func marked(_ text: String, _ query: String) -> AttributedString {
        var out = AttributedString(text)
        for word in query.split(whereSeparator: \.isWhitespace) where word.count > 1 {
            var from = out.startIndex
            while from < out.endIndex, let range = out[from...].range(of: String(word), options: [.caseInsensitive, .diacriticInsensitive]) {
                out[range].font = Pad.font(Pad.small, .semibold)
                out[range].foregroundColor = Pad.text
                from = range.upperBound
            }
        }
        return out
    }
}

/// The highlighted notebook's or page's picture, a card's two sides, or a file's facts.
private struct PalettePreviewPane: View {
    let item: PaletteItem?
    let app: MacAppModel

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            switch item?.preview {
            case .notebook(let id):
                paper { NotebookThumbView(thumbs: app.thumbs, notebookId: id, stamp: app.library.snapshot.thumbStamps[id] ?? 0) }
                if let book = app.library.snapshot.notebookMap[id] {
                    let pages = app.library.snapshot.pages[id] ?? 0
                    facts(book.title, ["\(pages) page\(pages == 1 ? "" : "s")", "Edited " + app.library.editedLabel(for: book).lowercasedFirst])
                }
            case .page(let notebook, let index):
                paper { PalettePagePicture(app: app, notebook: notebook, index: index) }
                facts(item?.title ?? "", [app.library.snapshot.notebookMap[notebook]?.title ?? "", "Page \(index + 1)"])
            case .text(let title, let body):
                Image(systemName: item?.icon ?? "doc").font(Pad.font(24)).foregroundStyle(Pad.textFaint).padding(.top, 12)
                facts(title, body.components(separatedBy: "\n"))
            case .card(let front, let back, let note):
                ScrollView {
                    VStack(alignment: .leading, spacing: 10) {
                        MacRichTextView(markdown: PaletteModel.uncloze(front), fontSize: 13)
                        if !back.isEmpty {
                            Rectangle().fill(Pad.cardBorder).frame(height: 1)
                            MacRichTextView(markdown: PaletteModel.uncloze(back), fontSize: 13)
                        }
                    }
                }
                Text(note).font(Pad.xs).foregroundStyle(Pad.textFaint)
            case nil:
                if let item {
                    Image(systemName: item.icon).font(Pad.font(24)).foregroundStyle(Pad.textFaint).padding(.top, 12)
                    facts(item.title, [item.subtitle, item.line].compactMap { $0 })
                }
            }
            Spacer(minLength: 0)
        }
        .padding(14)
        .frame(maxHeight: .infinity, alignment: .topLeading)
        .accessibilityHidden(true)
    }

    private func paper(@ViewBuilder _ picture: () -> some View) -> some View {
        picture()
            .frame(width: 236, height: 300, alignment: .top)
            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Pad.cardBorder))
    }

    private func facts(_ title: String, _ lines: [String]) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(title).font(Pad.smMedium).foregroundStyle(Pad.text).lineLimit(3)
            ForEach(Array(lines.filter { !$0.isEmpty }.enumerated()), id: \.offset) { _, line in
                Text(line).font(Pad.xs).foregroundStyle(Pad.textMuted).lineLimit(4)
            }
        }
    }
}

/// One page, drawn when the selection rests on it. The last picture stays until the next is ready.
private struct PalettePagePicture: View {
    let app: MacAppModel
    let notebook: String
    let index: Int
    @State private var image: CGImage?

    var body: some View {
        ZStack(alignment: .top) {
            Pad.paper
            if let image { Image(decorative: image, scale: 2).resizable().aspectRatio(contentMode: .fill).frame(width: 236, height: 300, alignment: .top) }
        }
        .task(id: "\(notebook)-\(index)") {
            try? await Task.sleep(for: .milliseconds(120))
            guard !Task.isCancelled, let drawn = await app.thumbs.preview(notebook, index: index), !Task.isCancelled else { return }
            image = drawn.image
        }
    }
}

/// "File all week 3 notebooks": what is sent, then the steps to approve.
struct PalettePlanView: View {
    @Bindable var plan: PalettePlan
    let submit: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            switch plan.phase {
            case .ready:
                Text("The AI on your Mac proposes steps. Nothing changes until you approve them.").font(Pad.base).foregroundStyle(Pad.text)
                Text(plan.sends).font(Pad.sm).foregroundStyle(Pad.textMuted)
                buttons("Ask \(plan.model)", enabled: true)
            case .asking:
                HStack(spacing: 10) {
                    ProgressView().controlSize(.small)
                    Text("\(plan.model) is planning the steps…").font(Pad.base).foregroundStyle(Pad.text)
                }.padding(.vertical, 6)
            case .failed(let why):
                PadInlineError(message: why, detail: why)
                buttons("Ask again", enabled: true)
            case .review:
                if !plan.note.isEmpty { Text(plan.note).font(Pad.sm).foregroundStyle(Pad.textBody) }
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(spacing: 1) {
                            ForEach(Array(plan.steps.enumerated()), id: \.element.id) { i, step in
                                HStack(spacing: 10) {
                                    Image(systemName: step.on ? "checkmark.square.fill" : "square").foregroundStyle(step.on ? Pad.accent : Pad.textFaint)
                                    Image(systemName: step.icon).foregroundStyle(Pad.textMuted).frame(width: 20)
                                    Text(step.title).foregroundStyle(step.on ? Pad.text : Pad.textFaint).lineLimit(2)
                                    Spacer(minLength: 0)
                                }
                                .font(Pad.sm)
                                .padding(.horizontal, 10).padding(.vertical, 7)
                                .background(i == plan.selected ? Pad.current : .clear, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                                .contentShape(Rectangle())
                                .onTapGesture { plan.toggle(i) }
                                .accessibilityElement(children: .combine)
                                .accessibilityAddTraits(.isToggle)
                                .accessibilityValue(step.on ? "On" : "Off")
                                .id(step.id)
                            }
                        }
                    }
                    .frame(maxHeight: min(CGFloat(plan.steps.count) * 34 + 4, 320))
                    .onChange(of: plan.selected) { _, i in proxy.scrollTo(i) }
                }
                if plan.leftOut > 0 {
                    Text("\(plan.leftOut) step\(plan.leftOut == 1 ? "" : "s") named something that isn't in your library, so \(plan.leftOut == 1 ? "it was" : "they were") left out.")
                        .font(Pad.xs).foregroundStyle(Pad.textMuted)
                }
                let on = plan.steps.filter(\.on).count
                buttons("Do \(on) step\(on == 1 ? "" : "s")", enabled: on > 0)
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func buttons(_ title: String, enabled: Bool) -> some View {
        HStack {
            Spacer()
            Button(title, action: submit).buttonStyle(.padPrimary).disabled(!enabled)
        }
    }
}

/// What ⌘K just did, with Undo (or the next step), for a few seconds.
struct PaletteReceiptToast: View {
    let receipt: PaletteReceipt
    let app: MacAppModel
    /// In the panel over another app, which is a card already.
    var bare = false
    /// ⌘Z answers it. Not beside text, where ⌘Z takes back typing.
    var undoKey = false

    var body: some View {
        if bare {
            HStack(spacing: 12) {
                Text(receipt.message).font(Pad.sm).foregroundStyle(Pad.textBody).lineLimit(1).truncationMode(.middle)
                    .frame(maxWidth: .infinity, alignment: .leading)
                buttons
            }
            .padding(.leading, 16).padding(.trailing, 8)
            .frame(height: 50)
            .help(receipt.message)
        } else {
            PadToast(message: receipt.message) { buttons }
                .frame(maxWidth: 520)
                .help(receipt.message)
        }
    }

    @ViewBuilder private var buttons: some View {
        if receipt.undo != nil {
            Button(receipt.button) { app.answer(receipt) }
                .buttonStyle(.pad(.ghost, small: true)).foregroundStyle(Pad.brand700)
                .keyboardShortcut(undoKey && receipt.button == "Undo" ? KeyboardShortcut("z", modifiers: .command) : nil)
        }
        Button { app.dismiss(receipt) } label: { Image(systemName: "xmark") }.buttonStyle(.padIcon(size: 28)).help("Dismiss")
    }
}

private extension String {
    /// "Just now" inside a sentence.
    var lowercasedFirst: String { prefix(1).lowercased() + dropFirst() }
}
