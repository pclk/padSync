import PadModel
import SwiftUI

/// Native macOS Flashcards Review, Keyboard Approval Queue, and Deck Browser.
/// Built around Mac keyboard strengths: Space to flip, 1-4 to grade FSRS, A/X/D/E in Approve.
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
    @State private var editingCard: ReviewCard?
    @State private var showingNewCard = false

    var body: some View {
        VStack(spacing: 0) {
            topBar
            Divider()
            switch tab {
            case .review:
                reviewView
            case .approve:
                approveView
            case .browse:
                browseView
            }
        }
        .sheet(item: $editingCard) { card in
            CardEditorSheet(title: "Edit Card", front: card.front, back: card.back) { front, back in
                try? model.updateCard(cardId: card.id, front: front, back: back)
            }
        }
        .sheet(isPresented: $showingNewCard) {
            CardEditorSheet(title: "New Card", front: "", back: "") { front, back in
                let targetNb = model.deckNotebookId.isEmpty ? (notebooks.first?.id ?? "") : model.deckNotebookId
                _ = try? model.createCard(notebookId: targetNb, front: front, back: back)
            }
        }
    }

    private var topBar: some View {
        let q = model.queueResult
        let pending = model.pendingCards.count
        return HStack(spacing: 12) {
            Picker("Tab", selection: $tab) {
                Text("Review (\(q.queue.count))").tag(Tab.review)
                Text(pending > 0 ? "Approve (\(pending))" : "Approve").tag(Tab.approve)
                Text("Browse (\(model.deckReviewCards.count))").tag(Tab.browse)
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .frame(maxWidth: 360)

            Picker("Deck", selection: $model.deckNotebookId) {
                Text("All Decks").tag("")
                ForEach(notebooks) { nb in
                    Text(nb.title).tag(nb.id)
                }
            }
            .frame(maxWidth: 220)

            Spacer()

            if model.lastUndo != nil && tab == .review {
                Button {
                    try? model.undoLastAnswer()
                    revealed = false
                } label: {
                    Label("Undo", systemImage: "arrow.uturn.backward")
                }
                .keyboardShortcut("z", modifiers: .command)
            }

            Button {
                showingNewCard = true
            } label: {
                Label("New Card", systemImage: "plus")
            }

            Button {
                onOpenWebCards()
            } label: {
                Label("Cards Chat", systemImage: "bubble.left.and.bubble.right")
            }
            .help("Open Cards & AI Card Chat in the web view")
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 12)
    }

    // MARK: - Review Tab

    @ViewBuilder
    private var reviewView: some View {
        let result = model.queueResult
        if let item = result.queue.first {
            VStack(spacing: 20) {
                HStack {
                    Text("\(result.counts.due) due · \(result.counts.fresh) new · \(model.reviewedInSession) reviewed")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.secondary)
                    Spacer()
                    Button("Edit") { editingCard = item.card }
                        .controlSize(.small)
                }
                .frame(maxWidth: 680)

                ScrollView {
                    VStack(alignment: .leading, spacing: 18) {
                        Text(renderFront(item, revealed: revealed))
                            .font(.title3)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)

                        if revealed {
                            Divider()
                            if !item.card.back.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                                Text(item.card.back)
                                    .font(.body)
                                    .foregroundStyle(.primary)
                                    .textSelection(.enabled)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                            }
                        }
                    }
                    .padding(28)
                }
                .frame(maxWidth: 680, maxHeight: 460)
                .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 14))
                .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(Color(nsColor: .separatorColor)))

                if !revealed {
                    Button {
                        revealed = true
                    } label: {
                        Text("Show Answer  (Space)")
                            .frame(minWidth: 200)
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.large)
                    .keyboardShortcut(.space, modifiers: [])
                } else {
                    HStack(spacing: 12) {
                        gradeButton("Again", key: "1", grade: .again, item: item, tint: .red)
                        gradeButton("Hard", key: "2", grade: .hard, item: item, tint: .orange)
                        gradeButton("Good", key: "3", grade: .good, item: item, tint: .green)
                        gradeButton("Easy", key: "4", grade: .easy, item: item, tint: .blue)
                    }
                }
            }
            .padding(24)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            ContentUnavailableView {
                Label("All caught up", systemImage: "checkmark.circle.fill")
            } description: {
                Text(model.reviewedInSession > 0
                     ? "Reviewed \(model.reviewedInSession) card\(model.reviewedInSession == 1 ? "" : "s") this session."
                     : "No cards are due right now in this deck.")
            } actions: {
                if !model.pendingCards.isEmpty {
                    Button("Review \(model.pendingCards.count) Pending Approvals") { tab = .approve }
                        .buttonStyle(.borderedProminent)
                }
            }
        }
    }

    private func gradeButton(_ title: String, key: KeyEquivalent, grade: Grade, item: QueueItem, tint: Color) -> some View {
        Button {
            try? model.answer(item, grade: grade)
            revealed = false
        } label: {
            VStack(spacing: 2) {
                Text("\(title) (\(String(key.character)))").font(.subheadline.weight(.semibold))
                Text(model.intervalLabel(for: item, grade: grade))
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(.secondary)
            }
            .frame(minWidth: 112)
            .padding(.vertical, 6)
        }
        .buttonStyle(.bordered)
        .tint(tint)
        .keyboardShortcut(key, modifiers: [])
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

    // MARK: - Keyboard Approval Queue Tab

    @ViewBuilder
    private var approveView: some View {
        let pending = model.pendingCards
        if let card = pending.first {
            VStack(spacing: 18) {
                HStack {
                    Text("\(pending.count) card\(pending.count == 1 ? "" : "s") waiting for approval")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(.secondary)
                    Spacer()
                    Text("Shortcuts: A Approve · X Exclude · D Delete · E Edit")
                        .font(.caption)
                        .foregroundStyle(.tertiary)
                }
                .frame(maxWidth: 700)

                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        Text("FRONT").font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
                        Text(card.front).font(.title3).textSelection(.enabled)
                        Divider()
                        Text("BACK").font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
                        Text(card.back).font(.body).textSelection(.enabled)

                        let checks = Cards.checks(
                            type: card.type,
                            front: card.front,
                            back: card.back,
                            sourceQuote: card.data["sourceQuote"]?.string,
                            why: card.data["why"]?.string
                        )
                        if !checks.isEmpty {
                            Divider()
                            VStack(alignment: .leading, spacing: 4) {
                                ForEach(checks, id: \.self) { note in
                                    Label(note, systemImage: "info.circle")
                                        .font(.caption)
                                        .foregroundStyle(.orange)
                                }
                            }
                        }
                    }
                    .padding(24)
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(maxWidth: 700, maxHeight: 420)
                .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 14))
                .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(Color(nsColor: .separatorColor)))

                HStack(spacing: 12) {
                    Button {
                        try? model.setStatus(cardId: card.id, status: "approved")
                    } label: {
                        Label("Approve (A)", systemImage: "checkmark")
                    }
                    .buttonStyle(.borderedProminent)
                    .keyboardShortcut("a", modifiers: [])

                    Button {
                        try? model.setStatus(cardId: card.id, status: "excluded")
                    } label: {
                        Label("Exclude (X)", systemImage: "nosign")
                    }
                    .keyboardShortcut("x", modifiers: [])

                    Button {
                        editingCard = card
                    } label: {
                        Label("Edit (E)", systemImage: "pencil")
                    }
                    .keyboardShortcut("e", modifiers: [])

                    Button(role: .destructive) {
                        try? model.deleteCard(cardId: card.id)
                    } label: {
                        Label("Delete (D)", systemImage: "trash")
                    }
                    .keyboardShortcut("d", modifiers: [])
                }
            }
            .padding(24)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            ContentUnavailableView("No cards waiting for approval", systemImage: "tray", description: Text("AI-proposed flashcards will appear here automatically."))
        }
    }

    // MARK: - Browse Tab

    private var browseView: some View {
        VStack(spacing: 0) {
            HStack {
                Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                TextField("Filter cards…", text: $searchQuery).textFieldStyle(.plain)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
            .background(Color(nsColor: .controlBackgroundColor))
            Divider()

            let cards = model.browseCards(query: searchQuery)
            if cards.isEmpty {
                ContentUnavailableView("No cards", systemImage: "rectangle.stack", description: Text("No matching cards in this deck."))
            } else {
                List(cards) { card in
                    HStack(alignment: .top, spacing: 12) {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(card.front).font(.subheadline.weight(.medium)).lineLimit(2)
                            if !card.back.isEmpty {
                                Text(card.back).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                            }
                        }
                        Spacer()
                        if let status = card.status, status != "approved" {
                            Text(status)
                                .font(.caption2)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(Color.orange.opacity(0.15), in: Capsule())
                        }
                        Button("Edit") { editingCard = card }.controlSize(.small)
                        Button(role: .destructive) {
                            try? model.deleteCard(cardId: card.id)
                        } label: {
                            Image(systemName: "trash")
                        }
                        .buttonStyle(.borderless)
                    }
                    .padding(.vertical, 4)
                }
            }
        }
    }
}

private struct CardEditorSheet: View {
    let title: String
    @State var front: String
    @State var back: String
    let onSave: (String, String) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(title).font(.headline)
            Text("Front").font(.caption).foregroundStyle(.secondary)
            TextEditor(text: $front)
                .font(.body)
                .frame(height: 110)
                .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(Color(nsColor: .separatorColor)))
            Text("Back").font(.caption).foregroundStyle(.secondary)
            TextEditor(text: $back)
                .font(.body)
                .frame(height: 110)
                .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(Color(nsColor: .separatorColor)))
            HStack {
                Spacer()
                Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
                Button("Save") {
                    onSave(front, back)
                    dismiss()
                }
                .keyboardShortcut(.defaultAction)
                .disabled(front.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .padding(20)
        .frame(width: 460)
    }
}
