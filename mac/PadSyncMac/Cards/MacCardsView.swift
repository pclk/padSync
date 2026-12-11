import PadModel
import SwiftUI

/// The native Cards screen, drawn as src/components/cards/CardsView.tsx and ApprovalQueue.tsx:
/// a top bar with the deck and Review / Browse / Approve, the card on the desk, the four ratings
/// with their intervals; Space to show and 1–4 to rate, A / X / E / D in Approve.
struct MacCardsView: View {
    enum Tab: String, CaseIterable {
        case review = "Review"
        case approve = "Approve"
        case browse = "Browse"
    }

    @Bindable var model: MacCardsModel
    let notebooks: [LibraryNotebook]
    @Binding var tab: Tab
    let onOpenWebCards: () -> Void

    @State private var revealed = false
    @State private var searchQuery = ""
    @State private var editing: Editing?
    @State private var approveFilter = "pending"
    @State private var approveIndex = 0

    struct Editing: Identifiable {
        let id = UUID()
        let card: ReviewCard?
    }

    var body: some View {
        VStack(spacing: 0) {
            topBar
            ZStack {
                Pad.slate50.opacity(0.6)
                switch tab {
                case .review: reviewView
                case .approve: approveView
                case .browse: browseView
                }
            }
        }
        .background(Pad.chrome)
        .overlay {
            if let editing {
                CardEditorDialog(title: editing.card == nil ? "New card" : "Edit card", front: editing.card?.front ?? "", back: editing.card?.back ?? "",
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
        PadTopBar {
            Text("Cards").font(Pad.font(16, .semibold)).foregroundStyle(Pad.text)
            PadSelect(selection: $model.deckNotebookId,
                      options: [("", "All notebooks")] + notebooks.filter { !$0.onShelf }.map { ($0.id, $0.title) },
                      width: 180)
            PadSegmented(selection: $tab, items: [
                .init(value: .review, label: "Review", icon: nil, help: "Review due and new cards"),
                .init(value: .browse, label: "Browse", icon: nil, help: "Every card in this deck"),
                .init(value: .approve, label: model.pendingCards.isEmpty ? "Approve" : "Approve \(model.pendingCards.count)", icon: nil, help: "Cards waiting for approval"),
            ])
            Spacer()
            if model.lastUndo != nil && tab == .review {
                Button {
                    try? model.undoLastAnswer()
                    revealed = false
                } label: { Label("Undo", systemImage: "arrow.uturn.backward") }
                    .buttonStyle(.pad(.ghost, small: true))
                    .keyboardShortcut("z", modifiers: .command)
                    .help("Undo the last rating (Z)")
            }
            Button { editing = Editing(card: nil) } label: { Image(systemName: "plus") }
                .buttonStyle(.padIcon)
                .help("New card")
            Button(action: onOpenWebCards) { Image(systemName: "bubble.left") }
                .buttonStyle(.padIcon)
                .help("Cards chat")
        }
    }

    // MARK: - Review

    @ViewBuilder
    private var reviewView: some View {
        let result = model.queueResult
        let tally = HStack(spacing: 16) {
            Text("\(result.counts.fresh) new").foregroundStyle(Pad.dyn(0x0284C7, 0x6CC8F0))
            Text("\(result.counts.due) due").foregroundStyle(Pad.emerald700)
            if model.reviewedInSession > 0 { Text("\(model.reviewedInSession) done").foregroundStyle(Pad.slate500) }
        }
        .font(Pad.sm.monospacedDigit())

        if let item = result.queue.first {
            ScrollView {
                VStack(spacing: 16) {
                    tally
                    VStack(alignment: .leading, spacing: 18) {
                        MacRichTextView(markdown: renderFront(item, revealed: revealed), fontSize: 18)
                        if revealed, !item.card.back.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            Rectangle().fill(Pad.border).frame(height: 1)
                            MacRichTextView(markdown: item.card.back, fontSize: 16)
                        }
                    }
                    .padding(32)
                    .frame(maxWidth: .infinity, minHeight: 288, alignment: .topLeading)
                    .padCard()
                    .overlay(alignment: .topTrailing) {
                        Button("Edit") { editing = Editing(card: item.card) }.buttonStyle(.pad(.ghost, small: true)).padding(10)
                    }
                    if !revealed {
                        Button { revealed = true } label: {
                            HStack(spacing: 6) { Text("Show answer"); PadKbd(key: "Space") }.frame(minWidth: 160)
                        }
                        .buttonStyle(.padPrimary)
                        .keyboardShortcut(.space, modifiers: [])
                    } else {
                        HStack(spacing: 8) {
                            gradeButton("Again", key: "1", grade: .again, item: item, kind: .secondary, tint: Pad.rose700)
                            gradeButton("Hard", key: "2", grade: .hard, item: item, kind: .secondary)
                            gradeButton("Good", key: "3", grade: .good, item: item, kind: .primary)
                            gradeButton("Easy", key: "4", grade: .easy, item: item, kind: .secondary)
                        }
                        .background {
                            Button("") { try? model.answer(item, grade: .good); revealed = false }
                                .keyboardShortcut(.space, modifiers: []).hidden()
                        }
                    }
                    Text(revealed ? "1 Again · 2 Hard · 3 or Space Good · 4 Easy · ⌘Z undo" : "Recall the answer first, then show it.")
                        .font(Pad.xs).foregroundStyle(Pad.textFaint)
                }
                .frame(maxWidth: 736)
                .padding(.horizontal, 16)
                .padding(.vertical, 24)
                .frame(maxWidth: .infinity)
            }
        } else {
            VStack(spacing: 16) {
                tally
                PadEmpty(icon: "checkmark", title: "All caught up",
                         message: model.reviewedInSession > 0
                            ? "Reviewed \(plural(model.reviewedInSession, "card")) this session."
                            : (result.counts.unseen > 0 ? "\(plural(result.counts.unseen, "new card")) wait for tomorrow's allowance." : "Nothing is scheduled."),
                         tint: Pad.emerald700, fill: Pad.emerald50) {
                    if !model.pendingCards.isEmpty {
                        Button("Approve \(plural(model.pendingCards.count, "card"))") { tab = .approve }.buttonStyle(.padPrimary)
                    }
                }
                .padCard()
                .frame(maxWidth: 736)
            }
            .padding(.top, 40)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        }
    }

    private func gradeButton(_ title: String, key: KeyEquivalent, grade: Grade, item: QueueItem, kind: PadButtonStyle.Kind, tint: Color? = nil) -> some View {
        Button {
            try? model.answer(item, grade: grade)
            revealed = false
        } label: {
            VStack(spacing: 0) {
                Text(title).font(Pad.smMedium).foregroundStyle(tint ?? (kind == .primary ? Pad.onAccent : Pad.textBody))
                Text(model.intervalLabel(for: item, grade: grade)).font(Pad.font(12).monospacedDigit()).opacity(0.75)
            }
            .frame(width: 92)
            .padding(.vertical, 4)
        }
        .buttonStyle(.pad(kind))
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

    // MARK: - Approve

    private func checks(_ card: ReviewCard) -> [String] {
        Cards.checks(type: card.type, front: card.front, back: card.back, sourceQuote: card.data["sourceQuote"]?.string, why: card.data["why"]?.string)
    }

    private var approveGroups: [(id: String, label: String, cards: [ReviewCard])] {
        let all = model.deckReviewCards
        let pending = model.pendingCards
        return [
            ("pending", "To review", pending),
            ("warnings", "With warnings", pending.filter { !checks($0).isEmpty }),
            ("approved", "Approved", all.filter { ($0.status ?? "approved") == "approved" }),
            ("excluded", "Excluded", model.snapshot.reviewCards.filter { $0.status == "excluded" && (model.deckNotebookId.isEmpty || $0.notebookId == model.deckNotebookId) }),
        ]
    }

    @ViewBuilder
    private var approveView: some View {
        let groups = approveGroups
        let shown = groups.first { $0.id == approveFilter }?.cards ?? []
        let index = min(approveIndex, max(0, shown.count - 1))
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                HStack(spacing: 6) {
                    ForEach(groups, id: \.id) { g in
                        PadFilterChip(label: g.label, count: g.cards.count, on: approveFilter == g.id) {
                            approveFilter = g.id
                            approveIndex = 0
                        }
                    }
                }
                if shown.indices.contains(index) {
                    let card = shown[index]
                    VStack(alignment: .leading, spacing: 16) {
                        HStack(spacing: 10) {
                            Button { approveIndex = max(0, index - 1) } label: { Image(systemName: "chevron.left") }
                                .buttonStyle(.padIcon(size: 26)).disabled(index == 0)
                            Text("\(index + 1) / \(shown.count)").font(Pad.font(12).monospacedDigit()).foregroundStyle(Pad.slate500)
                            Button { approveIndex = min(shown.count - 1, index + 1) } label: { Image(systemName: "chevron.right") }
                                .buttonStyle(.padIcon(size: 26)).disabled(index >= shown.count - 1)
                            Text(card.type == "cloze" ? "Cloze" : "Basic").font(Pad.xs).foregroundStyle(Pad.slate500).padding(.leading, 8)
                            Spacer()
                            Button("Edit (E)") { editing = Editing(card: card) }.buttonStyle(.pad(.ghost, small: true)).keyboardShortcut("e", modifiers: [])
                        }
                        MacRichTextView(markdown: card.front, fontSize: 18)
                        Rectangle().fill(Pad.border).frame(height: 1)
                        MacRichTextView(markdown: card.back, fontSize: 16)
                        let notes = checks(card)
                        if !notes.isEmpty {
                            VStack(alignment: .leading, spacing: 4) {
                                ForEach(notes, id: \.self) { Text("Check: \($0)").font(Pad.sm).foregroundStyle(Pad.amber700) }
                            }
                        }
                        HStack(spacing: 8) {
                            if card.status != "excluded" {
                                Button { decide(card, "excluded", count: shown.count) } label: { HStack(spacing: 6) { Text("Exclude"); PadKbd(key: "X") } }
                                    .buttonStyle(.padSecondary).keyboardShortcut("x", modifiers: [])
                            }
                            Button { try? model.deleteCard(cardId: card.id) } label: { HStack(spacing: 6) { Text("Delete"); PadKbd(key: "D") } }
                                .buttonStyle(.pad(.dangerOutline)).keyboardShortcut("d", modifiers: [])
                            if card.status != "approved" && card.status != nil {
                                Button { decide(card, "approved", count: shown.count) } label: { HStack(spacing: 6) { Text("Approve"); PadKbd(key: "A") } }
                                    .buttonStyle(.padPrimary).keyboardShortcut("a", modifiers: [])
                            }
                        }
                    }
                    .padding(20)
                    .padCard()
                } else {
                    PadEmpty(icon: "tray", title: approveFilter == "pending" ? "Nothing to approve" : "No cards here",
                             message: approveFilter == "pending" ? "Cards the AI proposes wait here for you to approve, change or exclude." : "No cards in this group in this deck.")
                        .padCard()
                }
            }
            .frame(maxWidth: 736)
            .padding(.horizontal, 16)
            .padding(.vertical, 16)
            .frame(maxWidth: .infinity)
        }
    }

    private func decide(_ card: ReviewCard, _ status: String, count: Int) {
        try? model.setStatus(cardId: card.id, status: status)
        if approveIndex >= count - 1 { approveIndex = max(0, count - 2) }
    }

    // MARK: - Browse

    private var browseView: some View {
        let cards = model.browseCards(query: searchQuery)
        return ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    PadField(placeholder: "Search cards…", text: $searchQuery, icon: "magnifyingglass").frame(maxWidth: 384)
                    Spacer()
                    Text(plural(cards.count, "card")).font(Pad.xs).foregroundStyle(Pad.slate500)
                    Button { editing = Editing(card: nil) } label: { Label("New card", systemImage: "plus") }.buttonStyle(.pad(.secondary, small: true))
                }
                if cards.isEmpty {
                    PadEmpty(icon: "rectangle.on.rectangle", title: "No cards", message: searchQuery.isEmpty ? "No cards in this deck yet." : "No cards match your search.").padCard()
                } else {
                    VStack(spacing: 0) {
                        ForEach(Array(cards.enumerated()), id: \.element.id) { i, card in
                            BrowseRow(card: card, last: i == cards.count - 1, onEdit: { editing = Editing(card: card) },
                                      onDelete: { try? model.deleteCard(cardId: card.id) })
                        }
                    }
                    .padCard()
                }
            }
            .frame(maxWidth: 960)
            .padding(16)
            .frame(maxWidth: .infinity)
        }
    }
}

private struct BrowseRow: View {
    let card: ReviewCard
    let last: Bool
    let onEdit: () -> Void
    let onDelete: () -> Void
    @State private var hovering = false
    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                Text(card.front).font(Pad.smMedium).foregroundStyle(Pad.text).lineLimit(2)
                if !card.back.isEmpty { Text(card.back).font(Pad.font(13)).foregroundStyle(Pad.slate500).lineLimit(2) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if let status = card.status, status != "approved" {
                PadChip(text: status.capitalized, color: status == "pending" ? Pad.amber700 : Pad.slate500, fill: status == "pending" ? Pad.amber50 : Pad.slate100)
            }
            Button("Edit", action: onEdit).buttonStyle(.pad(.ghost, small: true))
            Button(action: onDelete) { Image(systemName: "trash") }.buttonStyle(.padIcon(size: 30)).help("Delete card")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(hovering ? Pad.slate50 : .clear)
        .overlay(alignment: .bottom) { if !last { Rectangle().fill(Pad.slate100).frame(height: 1) } }
        .onHover { hovering = $0 }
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
