import PadModel
import SwiftUI

/// The native Cards screen (owner's answers P-50, P-33, P-34, P-35):
/// - **Review** is the place: it opens straight into a focus mode, with the card centred, a thin
///   progress line, ratings only after the answer shows, and Esc to leave.
/// - **To approve** is an inbox that appears only while cards wait: one card at a time with its
///   evidence beside it; A approves, X excludes, E changes it, ⌘Z undoes the last decision.
/// - **Browse** lives with the deck: a list, with the selected card edited live beside it.
struct MacCardsView: View {
    enum Tab: String, CaseIterable {
        case review = "Review"
        case approve = "To approve"
        case browse = "Browse"
    }

    @Bindable var model: MacCardsModel
    let notebooks: [LibraryNotebook]
    @Binding var tab: Tab
    /// The shell hides its sidebar while this is true (focus mode, P-33).
    @Binding var focus: Bool
    let onOpenWebCards: () -> Void
    let onLeave: () -> Void

    @State private var revealed = false
    @State private var searchQuery = ""
    @State private var editing: Editing?
    @State private var approveFilter = "pending"
    @State private var approveIndex = 0
    @State private var lastDecision: (id: String, status: String?)?
    @State private var browseSelection: String?

    struct Editing: Identifiable {
        let id = UUID()
        let card: ReviewCard?
    }

    private var reviewing: Bool { tab == .review && model.queueResult.queue.first != nil }

    var body: some View {
        VStack(spacing: 0) {
            if !reviewing { topBar }
            ZStack {
                switch tab {
                case .review: reviewView
                case .approve: approveView
                case .browse: browseView
                }
            }
        }
        .background(Pad.chrome)
        .onAppear { focus = reviewing }
        .onDisappear { focus = false }
        .onChange(of: reviewing) { _, on in focus = on }
        .onChange(of: model.queueResult.queue.first?.card.id) { _, _ in revealed = false }
        .onChange(of: tab) { _, _ in revealed = false }
        .overlay {
            if let editing {
                CardEditorDialog(title: editing.card == nil ? "New card" : "Change card", front: editing.card?.front ?? "", back: editing.card?.back ?? "",
                                 onCancel: { self.editing = nil }) { front, back in
                    if let card = editing.card {
                        try? model.updateCard(cardId: card.id, front: front, back: back)
                    } else {
                        let target = model.deckNotebookId.isEmpty ? (notebooks.first?.id ?? "") : model.deckNotebookId
                        _ = try? model.createCard(notebookId: target, front: front, back: back)
                    }
                    self.editing = nil
                }
            }
        }
    }

    // MARK: - Top bar

    private var topBar: some View {
        let pending = model.pendingCards.count
        return PadTopBar {
            Text("Cards").font(Pad.font(Pad.title, .semibold)).foregroundStyle(Pad.text)
            PadSegmented(selection: $tab, items: [
                .init(value: .review, label: "Review", icon: nil, help: "Study this deck"),
                .init(value: .browse, label: "Browse", icon: nil, help: "Every card in this deck"),
            ])
            PadSelect(selection: $model.deckNotebookId,
                      options: [("", "All notebooks")] + notebooks.filter { !$0.onShelf }.map { ($0.id, $0.title) },
                      width: 150)
            Spacer()
            // The inbox shows only while cards wait (P-50, P-04).
            if pending > 0 || tab == .approve {
                Button { tab = tab == .approve ? .review : .approve } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "tray").font(Pad.font(12))
                        Text("To approve")
                        PadCount(value: pending, tint: Pad.amber600)
                    }
                }
                .buttonStyle(.pad(.ghost, small: true, pressed: tab == .approve))
                .help("AI-made cards waiting for you")
            }
            Button { editing = Editing(card: nil) } label: { Image(systemName: "plus") }
                .buttonStyle(.padIcon)
                .help("New card")
            Menu {
                Button("Cards Chat…", action: onOpenWebCards)
            } label: {
                Image(systemName: "ellipsis").font(Pad.font(14, .semibold)).foregroundStyle(Pad.textMuted).frame(width: 30, height: 30).contentShape(Rectangle())
            }
            .menuStyle(.button).buttonStyle(PadIconButtonStyle(size: 30)).menuIndicator(.hidden).fixedSize()
        }
    }

    // MARK: - Review (focus mode)

    @ViewBuilder
    private var reviewView: some View {
        let result = model.queueResult
        if let item = result.queue.first {
            let total = model.reviewedInSession + result.queue.count
            VStack(spacing: 0) {
                // A thin progress line; nothing else at the top but a way out.
                ZStack(alignment: .leading) {
                    Rectangle().fill(Pad.slate100)
                    Rectangle().fill(Pad.accent).frame(width: nil).scaleEffect(x: total > 0 ? CGFloat(model.reviewedInSession) / CGFloat(total) : 0, anchor: .leading)
                }
                .frame(height: 2)
                HStack {
                    Color.clear.frame(width: 64, height: 1)
                    Button(action: onLeave) { Image(systemName: "xmark") }
                        .buttonStyle(.padIcon(size: 28))
                        .keyboardShortcut(.cancelAction)
                        .help("Leave review (Esc)")
                    Button { tab = .browse } label: { Label("Browse", systemImage: "list.bullet.rectangle") }
                        .buttonStyle(.pad(.ghost, small: true))
                    if !model.pendingCards.isEmpty {
                        Button { tab = .approve } label: {
                            Label("To approve (\(model.pendingCards.count))", systemImage: "tray")
                        }.buttonStyle(.pad(.ghost, small: true))
                    }
                    Spacer()
                    if model.lastUndo != nil {
                        Button {
                            try? model.undoLastAnswer()
                            revealed = false
                        } label: { Image(systemName: "arrow.uturn.backward") }
                            .buttonStyle(.padIcon(size: 28))
                            .keyboardShortcut("z", modifiers: .command)
                            .help("Undo the last rating (⌘Z)")
                    }
                    Button { editing = Editing(card: item.card) } label: { Image(systemName: "pencil") }
                        .buttonStyle(.padIcon(size: 28)).help("Change this card")
                }
                .padding(.horizontal, 12)
                .frame(height: 40)
                .background(WindowDragArea())
                Spacer(minLength: 16)
                VStack(spacing: 22) {
                    VStack(alignment: .leading, spacing: 18) {
                        MacRichTextView(markdown: renderFront(item, revealed: revealed), fontSize: 20)
                        if revealed, !item.card.back.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            Rectangle().fill(Pad.cardBorder).frame(height: 1)
                            MacRichTextView(markdown: item.card.back, fontSize: 17)
                        }
                    }
                    .padding(36)
                    .frame(maxWidth: 720, minHeight: 280, alignment: .topLeading)
                    .padCard(radius: 14)
                    if !revealed {
                        Button { revealed = true } label: { Text("Show answer").frame(minWidth: 160) }
                            .buttonStyle(.padPrimary)
                            .keyboardShortcut(.space, modifiers: [])
                            .help("Show the answer (Space)")
                    } else {
                        HStack(spacing: 8) {
                            gradeButton("Again", key: "1", grade: .again, item: item)
                            gradeButton("Hard", key: "2", grade: .hard, item: item)
                            gradeButton("Good", key: "3", grade: .good, item: item)
                            gradeButton("Easy", key: "4", grade: .easy, item: item)
                        }
                        .background {
                            Button("") { try? model.answer(item, grade: .good); revealed = false }
                                .keyboardShortcut(.space, modifiers: []).hidden()
                        }
                    }
                }
                .padding(.horizontal, 24)
                Spacer(minLength: 40)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            PadEmpty(icon: "checkmark", title: "All caught up",
                     message: model.reviewedInSession > 0
                        ? "Reviewed \(plural(model.reviewedInSession, "card")) this session."
                        : (result.counts.unseen > 0 ? "\(plural(result.counts.unseen, "new card")) wait for tomorrow." : "Nothing is due.")) {
                if !model.pendingCards.isEmpty {
                    Button("Approve \(plural(model.pendingCards.count, "card"))") { tab = .approve }.buttonStyle(.padPrimary)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    /// One exact colour per grade, the same on every device (L-090).
    static func gradeColor(_ grade: Grade) -> Color {
        switch grade {
        case .again: Pad.rose600
        case .hard: Pad.amber700
        case .good: Pad.emerald700
        case .easy: Pad.brand500
        }
    }

    private func gradeButton(_ title: String, key: KeyEquivalent, grade: Grade, item: QueueItem) -> some View {
        Button {
            try? model.answer(item, grade: grade)
            revealed = false
        } label: {
            VStack(spacing: 1) {
                Text(title).font(Pad.smMedium).foregroundStyle(Self.gradeColor(grade))
                Text(model.intervalLabel(for: item, grade: grade)).font(Pad.numbers(12, .regular)).foregroundStyle(Pad.textMuted)
            }
            .frame(width: 92)
            .padding(.vertical, 4)
        }
        .buttonStyle(.padSecondary)
        .keyboardShortcut(key, modifiers: [])
        .help("\(title) (\(String(key.character)))")
    }

    private func renderFront(_ item: QueueItem, revealed: Bool) -> String {
        guard item.card.type == "cloze" else { return item.card.front }
        let parsed = Cards.clozeText(item.card.front, n: item.n)
        var text = parsed.src
        for (i, blank) in parsed.blanks.enumerated() {
            let token = Cards.blank(i)
            let replacement = revealed ? "[\(blank.answer)]" : (blank.hint.isEmpty ? "[…]" : "[\(blank.hint)]")
            text = text.replacingOccurrences(of: token, with: replacement)
        }
        return text
    }

    // MARK: - To approve (a keyboard triage queue)

    private func checks(_ card: ReviewCard) -> [String] {
        Cards.checks(type: card.type, front: card.front, back: card.back, sourceQuote: card.data["sourceQuote"]?.string, why: card.data["why"]?.string)
    }

    private var approveGroups: [(id: String, label: String, cards: [ReviewCard])] {
        let all = model.deckReviewCards
        let pending = model.pendingCards
        return [
            ("pending", "Needs approval", pending),
            ("warnings", "With warnings", pending.filter { !checks($0).isEmpty }),
            ("approved", "Approved", all.filter { ($0.status ?? "approved") == "approved" }),
            ("excluded", "Excluded", model.snapshot.reviewCards.filter { $0.status == "excluded" && (model.deckNotebookId.isEmpty || $0.notebookId == model.deckNotebookId) }),
        ]
    }

    @ViewBuilder
    private var approveView: some View {
        let groups = approveGroups
        let group = groups.first { $0.id == approveFilter } ?? groups[0]
        let shown = group.cards
        let index = min(approveIndex, max(0, shown.count - 1))
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                // The groups behind one filter (P-34).
                PadDropdown(items: groups.map { g in
                    PadDropdownItem(id: g.id, title: "\(g.label) (\(g.cards.count))", selected: group.id == g.id) {
                        approveFilter = g.id
                        approveIndex = 0
                    }
                }) {
                    HStack(spacing: 4) { Text(group.label); Image(systemName: "chevron.down").font(Pad.font(9, .semibold)) }
                        .font(Pad.smMedium).foregroundStyle(Pad.textBody)
                }
                .fixedSize()
                if !shown.isEmpty {
                    Text("\(index + 1) of \(shown.count)").font(Pad.numbers(12, .regular)).foregroundStyle(Pad.textFaint)
                }
                Spacer()
                if let last = lastDecision {
                    Button("Undo") { try? model.setStatus(cardId: last.id, status: last.status ?? "pending"); lastDecision = nil }
                        .buttonStyle(.pad(.ghost, small: true))
                        .keyboardShortcut("z", modifiers: .command)
                }
            }
            if shown.indices.contains(index) {
                let card = shown[index]
                HStack(alignment: .top, spacing: 16) {
                    VStack(alignment: .leading, spacing: 16) {
                        MacRichTextView(markdown: card.front, fontSize: 18)
                        Rectangle().fill(Pad.cardBorder).frame(height: 1)
                        MacRichTextView(markdown: card.back, fontSize: 16)
                        let notes = checks(card)
                        if !notes.isEmpty {
                            VStack(alignment: .leading, spacing: 4) {
                                ForEach(notes, id: \.self) { Text($0).font(Pad.sm).foregroundStyle(Pad.amber700) }
                            }
                        }
                    }
                    .padding(22)
                    .frame(maxWidth: .infinity, alignment: .topLeading)
                    .padCard()
                    evidence(card).frame(width: 280)
                }
                HStack(spacing: 8) {
                    Spacer()
                    if card.status != "excluded" {
                        Button("Exclude") { decide(card, "excluded", count: shown.count) }
                            .buttonStyle(.padSecondary).keyboardShortcut("x", modifiers: []).help("Exclude (X)")
                    }
                    Button("Change…") { editing = Editing(card: card) }
                        .buttonStyle(.padSecondary).keyboardShortcut("e", modifiers: []).help("Change it (E)")
                    if card.status != "approved" && card.status != nil {
                        Button("Approve") { decide(card, "approved", count: shown.count) }
                            .buttonStyle(.padPrimary).keyboardShortcut("a", modifiers: []).help("Approve (A)")
                    }
                }
                .background {
                    // ← and → move between cards; D deletes, as before.
                    Button("") { approveIndex = max(0, index - 1) }.keyboardShortcut(.leftArrow, modifiers: []).hidden()
                    Button("") { approveIndex = min(shown.count - 1, index + 1) }.keyboardShortcut(.rightArrow, modifiers: []).hidden()
                    Button("") { try? model.deleteCard(cardId: card.id) }.keyboardShortcut("d", modifiers: []).hidden()
                }
            } else {
                PadEmpty(icon: "tray", title: approveFilter == "pending" ? "Nothing to approve" : "No cards here",
                         message: approveFilter == "pending" ? "Cards the AI makes wait here." : "") { EmptyView() }
            }
            Spacer(minLength: 0)
        }
        .frame(maxWidth: 1040)
        .padding(.horizontal, 24)
        .padding(.vertical, 18)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
    }

    /// Where the card came from and why, beside it (P-34).
    private func evidence(_ card: ReviewCard) -> some View {
        let quote = card.data["source"]?["quote"]?.string ?? card.data["sourceQuote"]?.string
        let cite = card.data["source"]?["cite"]?.string
        let why = card.data["why"]?.string
        let deck = notebooks.first { $0.id == card.notebookId }?.title
        return VStack(alignment: .leading, spacing: 10) {
            Text("Evidence").font(Pad.font(Pad.small, .semibold)).foregroundStyle(Pad.textMuted)
            if let quote, !quote.isEmpty {
                Text("“\(quote)”").font(Pad.sm).foregroundStyle(Pad.textBody).textSelection(.enabled)
            }
            if let cite { Text(cite).font(Pad.xs).foregroundStyle(Pad.textFaint) }
            if let why, !why.isEmpty { Text(why).font(Pad.xs).foregroundStyle(Pad.textMuted) }
            if quote == nil && why == nil { Text("No source was attached.").font(Pad.xs).foregroundStyle(Pad.textFaint) }
            if let deck { Label(deck, systemImage: "doc.text").font(Pad.xs).foregroundStyle(Pad.textFaint) }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .topLeading)
        .background(Pad.slate50, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private func decide(_ card: ReviewCard, _ status: String, count: Int) {
        lastDecision = (card.id, card.status)
        try? model.setStatus(cardId: card.id, status: status)
        if approveIndex >= count - 1 { approveIndex = max(0, count - 2) }
    }

    // MARK: - Browse (a list with the editor beside it)

    private var browseView: some View {
        let cards = model.browseCards(query: searchQuery)
        let selected = cards.first { $0.id == browseSelection } ?? cards.first
        return HStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 8) {
                PadField(placeholder: "Search cards…", text: $searchQuery, icon: "magnifyingglass")
                if cards.isEmpty {
                    PadEmpty(icon: "rectangle.on.rectangle.angled", title: searchQuery.isEmpty ? "No cards in this deck" : "No cards match “\(searchQuery)”", message: "") {
                        Button("New card") { editing = Editing(card: nil) }.buttonStyle(.padSecondary)
                    }
                } else {
                    ScrollView {
                        LazyVStack(spacing: 1) {
                            ForEach(cards) { card in
                                BrowseRow(card: card, selected: card.id == selected?.id) { browseSelection = card.id }
                            }
                        }
                    }
                }
            }
            .padding(12)
            .frame(width: 340)
            .frame(maxHeight: .infinity, alignment: .top)
            Rectangle().fill(Pad.cardBorder).frame(width: 1)
            if let selected {
                InlineCardEditor(card: selected, onSave: { f, b in try? model.updateCard(cardId: selected.id, front: f, back: b) },
                                 onDelete: { try? model.deleteCard(cardId: selected.id) })
                    .id(selected.id)
            } else {
                Color.clear
            }
        }
    }
}

private struct BrowseRow: View {
    let card: ReviewCard
    let selected: Bool
    let onSelect: () -> Void
    @State private var hovering = false
    var body: some View {
        Button(action: onSelect) {
            HStack(alignment: .top, spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(card.front).font(Pad.sm).foregroundStyle(Pad.text).lineLimit(2)
                    if !card.back.isEmpty { Text(card.back).font(Pad.xs).foregroundStyle(Pad.textMuted).lineLimit(1) }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                if card.status == "pending" {
                    PadChip(text: "Needs approval", color: Pad.amber700, fill: Pad.amber50)
                } else if card.status == "excluded" {
                    PadChip(text: "Excluded", color: Pad.slate500, fill: Pad.slate100)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(selected ? Pad.slate100 : hovering ? Pad.slate50 : .clear, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
    }
}

/// The selected card, edited in place with a rendered preview (P-35). Changes save as you pause.
private struct InlineCardEditor: View {
    let card: ReviewCard
    let onSave: (String, String) -> Void
    let onDelete: () -> Void
    @State private var front = ""
    @State private var back = ""
    @State private var saveTask: Task<Void, Never>?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Text(card.type == "cloze" ? "Cloze card" : "Card").font(Pad.font(Pad.small, .semibold)).foregroundStyle(Pad.textMuted)
                    Spacer()
                    Button("Delete", role: .destructive, action: onDelete).buttonStyle(.pad(.danger, small: true))
                }
                Text("Front").font(Pad.smMedium).foregroundStyle(Pad.textBody)
                PadTextArea(placeholder: "Question, or cloze text with {{c1::answer}}", text: $front)
                Text("Back").font(Pad.smMedium).foregroundStyle(Pad.textBody)
                PadTextArea(placeholder: "Answer", text: $back)
                Text("Preview").font(Pad.font(Pad.small, .semibold)).foregroundStyle(Pad.textMuted).padding(.top, 8)
                VStack(alignment: .leading, spacing: 12) {
                    MacRichTextView(markdown: front, fontSize: 16)
                    Rectangle().fill(Pad.cardBorder).frame(height: 1)
                    MacRichTextView(markdown: back, fontSize: 14)
                }
                .padding(18)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padCard()
            }
            .padding(20)
            .frame(maxWidth: 720, alignment: .leading)
        }
        .onAppear { front = card.front; back = card.back }
        .onChange(of: front) { _, _ in scheduleSave() }
        .onChange(of: back) { _, _ in scheduleSave() }
        .onDisappear { flush() }
    }

    private func scheduleSave() {
        saveTask?.cancel()
        saveTask = Task {
            try? await Task.sleep(for: .milliseconds(600))
            guard !Task.isCancelled else { return }
            flush()
        }
    }

    private func flush() {
        guard front != card.front || back != card.back, !front.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        onSave(front, back)
    }
}

/// New card / Edit card, as the web's card editor dialog.
private struct CardEditorDialog: View {
    let title: String
    @State var front: String
    @State var back: String
    let onCancel: () -> Void
    let onSave: (String, String) -> Void

    var body: some View {
        PadDialog(title: title, width: 520, onClose: onCancel) {
            VStack(alignment: .leading, spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Front").font(Pad.smMedium).foregroundStyle(Pad.slate800)
                    PadTextArea(placeholder: "Question, or cloze text with {{c1::answer}}", text: $front)
                }
                VStack(alignment: .leading, spacing: 4) {
                    Text("Back").font(Pad.smMedium).foregroundStyle(Pad.slate800)
                    PadTextArea(placeholder: "Answer", text: $back)
                }
                Text("Markdown and LaTeX ($…$) work on both sides.").font(Pad.xs).foregroundStyle(Pad.slate500)
            }
            .padding(.top, 16)
            HStack(spacing: 8) {
                Spacer()
                Button("Cancel", action: onCancel).buttonStyle(.padSecondary).keyboardShortcut(.cancelAction)
                Button("Save") { onSave(front, back) }
                    .buttonStyle(.padPrimary)
                    .keyboardShortcut(.return, modifiers: .command)
                    .disabled(front.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            .padding(.top, 20)
        }
    }
}
