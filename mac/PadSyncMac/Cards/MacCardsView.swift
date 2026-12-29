import PadModel
import SwiftUI

/// The native Cards screen (owner's answers P-50, P-33, P-34, P-35):
/// - **Review** keeps the sidebar and deck controls visible, with the card centred, a thin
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
    let app: MacAppModel
    @State private var availableWidth: CGFloat = 900
    private var chatOnly: Bool { app.cardChatVisible && availableWidth < 1060 }
    var active = true
    let onLeave: () -> Void

    @State private var revealed = false
    @State private var searchQuery = ""
    @State private var editing: Editing?
    @State private var filter = "All"
    @State private var showSettings = false
    @State private var requesting: ReviewCard?
    @State private var feedback = ""
    @State private var offerRetry = 0

    struct Editing: Identifiable {
        let id = UUID()
        let card: ReviewCard?
    }

    var body: some View {
        VStack(spacing: 0) {
            ViewThatFits(in: .horizontal) {
                topBar(compact: false)
                topBar(compact: true)
            }
            if let error = model.changeError {
                PadInlineError(message: error, fixTitle: "Dismiss") { model.changeError = nil }.padding(8)
            }
            if model.remote.connected { Text("Phone remote connected").font(Pad.xs).foregroundStyle(Pad.emerald700) }
            if app.cardChatVisible {
                if !chatOnly {
                    HSplitView {
                        cardContent.frame(minWidth: 680)
                        conversation.frame(minWidth: 350, idealWidth: 410, maxWidth: 600)
                    }
                } else { conversation }
            } else { cardContent }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { availableWidth = $0 }
        .onChange(of: model.deckNotebookId) { _, deck in
            if app.cardChat?.scopeId != "cards:" + deck { app.cardChat = nil }
        }
        .background(Pad.chrome)
        .disabled(!active)
        .onChange(of: model.request, initial: true) { _, request in answer(request) }
        .onChange(of: model.queueResult.queue.first?.stateId, initial: true) { _, id in
            model.hold(id)
            revealed = false
        }
        .onChange(of: tab) { _, _ in revealed = false }
        .onChange(of: remoteStep, initial: true) { _, step in
            model.remote.show(step) { action in
                guard remoteStep == step else { return }
                if tab == .approve {
                    if action == .undo { undo() }
                    else if let card = candidate { decide(card, action == .right ? "approved" : "excluded") }
                } else if action == .tap { revealed = true }
                else if action == .undo { perform { try model.undoLastAnswer(); revealed = false } }
                else if let item = model.queueResult.queue.first {
                    perform { try model.answer(item, grade: action == .right ? .good : .again); revealed = false }
                }
                offerRetry += 1
            }
        }
        .onDisappear { model.remote.close() }
        .padSheet(item: $editing) { edit in
            CardEditor(model: model, notebooks: notebooks, card: edit.card,
                       defaultDeck: model.deckNotebook ?? displayedCard?.notebookId ?? "",
                       dismiss: { editing = nil })
        }
        .padSheet(item: $requesting) { card in
            VStack(alignment: .leading, spacing: 16) {
                Text("Request a change").font(.headline)
                Text(card.front).lineLimit(3)
                PadTextArea(placeholder: "What should the AI change?", text: $feedback)
                Text("Save the request, then use Send to AI in Change requests.").font(Pad.xs)
                HStack {
                    Spacer()
                    Button("Cancel") { requesting = nil }.keyboardShortcut(.cancelAction)
                    Button("Save request") {
                        perform {
                            try model.decide(card, status: "pending", request: feedback.trimmingCharacters(in: .whitespacesAndNewlines))
                            model.approvalFilter = "requests"
                            model.approvalIndex = 0
                        }
                        requesting = nil
                    }.buttonStyle(.padPrimary).keyboardShortcut(.defaultAction).disabled(feedback.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }.padding(24).frame(width: 460)
        }
        .padSheet(isPresented: $showSettings) {
            VStack(alignment: .leading, spacing: 12) {
                Text("Review on this Mac").font(.headline)
                Text("Target recall · \(Int((model.retention * 100).rounded()))%")
                PadSlider(value: $model.retention, range: 0.8...0.97, step: 0.01).accessibilityLabel("Target recall")
                PadStepper("New cards a day · \(model.newPerDay)", value: $model.newPerDay, in: 0...500)
                Button("Done") { showSettings = false }.buttonStyle(.padPrimary).keyboardShortcut(.defaultAction)
            }.padding(24).frame(width: 360)
        }
    }

    @ViewBuilder private var cardContent: some View {
        if tab == .review { reviewView }
        else if tab == .approve { approveView }
        else { browseView }
    }
    private var conversation: some View {
        MacCardsConversation(app: app, deck: model.deckNotebookId, card: displayedCard, chatOnly: chatOnly)
            .id(model.deckNotebookId)
    }

    private var displayedCard: ReviewCard? {
        switch tab {
        case .review: model.queueResult.queue.first?.card
        case .browse: filtered.first { $0.id == model.selectedID } ?? filtered.first
        case .approve: candidate
        }
    }

    /// The deck itself is empty, not only what's due today.
    private var noCards: Bool { model.snapshot.loaded && model.deckReviewCards.isEmpty }

    private var remoteStep: RemoteOffer? {
        guard active, !chatOnly, editing == nil, requesting == nil, !showSettings, tab != .browse else { return nil }
        let card = displayedCard
        let stamp = model.snapshot.cards.first { $0.id == card?.id }?.hlc ?? ""
        let step = "\(card?.id ?? "")-\(stamp)-\(offerRetry)"
        var labels: [RemoteAction: String] = [:]
        if tab == .approve ? model.decision != nil : model.lastUndo != nil { labels[.undo] = "Undo" }
        guard let card else { return RemoteOffer(token: step, stage: "done", title: noCards ? "No cards yet" : "All caught up", labels: labels) }
        let n = tab == .review ? model.queueResult.queue.first?.n : nil
        let snippet = Remote.promptSnippet(type: card.type, front: card.front, n: n)
        if tab == .approve {
            guard card.needsApproval else { return nil }
            labels[.left] = "Exclude"
            labels[.right] = "Approve"
            var offer = RemoteOffer(token: step, stage: "approve", title: "To approve", snippet: snippet, labels: labels)
            if !card.issues.isEmpty { offer.badge = ("Warnings", .hard) }
            return offer
        }
        if revealed { labels[.left] = "Again"; labels[.right] = "Good" }
        else { labels[.tap] = "Show answer" }
        return RemoteOffer(token: step + "-\(n ?? 0)", stage: revealed ? "answer" : "question",
                           title: "\(model.queueResult.queue.count) left", snippet: snippet, labels: labels)
    }

    private func perform(_ block: () throws -> Void) {
        do { try block(); model.changeError = nil } catch { model.changeError = error.localizedDescription }
    }

    // MARK: - Top bar

    // A tab click also returns from full-width chat, even on the already selected tab.
    private func selectTab(_ next: Tab) {
        tab = next
        if chatOnly { app.setCardChat(false) }
    }

    /// A course's cards as one deck, for those with cards in more than one notebook.
    private var courseDecks: [(String, String)] {
        let decks = Set(model.snapshot.reviewCards.map(\.notebookId))
        return app.library.snapshot.courses.filter { $0.id == model.deckNotebookId || app.library.notebooks(within: $0.id).intersection(decks).count > 1 }.map { ($0.id, $0.name) }
    }

    /// What ⌘K asked for: a new card, a card's editor, or the review settings.
    private func answer(_ request: MacCardsModel.Request?) {
        guard let request else { return }
        model.request = nil
        switch request {
        case .newCard: editing = Editing(card: nil)
        case .settings: showSettings = true
        case .edit(let id):
            if let card = model.snapshot.reviewCards.first(where: { $0.id == id }) { editing = Editing(card: card) }
        }
    }

    private func topBar(compact: Bool) -> some View {
        let pending = model.pendingCards.count
        return PadTopBar {
            if !compact {
                Text("Cards").font(Pad.font(Pad.title, .semibold)).foregroundStyle(Pad.text)
            }
            PadSegmented(selection: Binding(get: { tab }, set: selectTab), items: [
                .init(value: .review, label: "Review", icon: nil, help: "Study this deck"),
                .init(value: .browse, label: "Browse", icon: nil, help: "Every card in this deck"),
            ])
            PadSelect(selection: Binding(get: { model.deckNotebookId }, set: {
                model.deckNotebookId = $0
                model.approvalIndex = 0
                model.selectedID = nil
            }),
                      options: [("", "All notebooks")] + courseDecks + notebooks.filter { !$0.onShelf }.map { ($0.id, $0.title) },
                      width: compact ? 108 : 150)
            Spacer()
            // The inbox shows only while cards wait (P-50, P-04).
            if pending > 0 || tab == .approve || model.deckReviewCards.contains(where: { !$0.changeRequest.isEmpty }) {
                Button { selectTab(tab == .approve && !chatOnly ? .review : .approve) } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "tray").font(Pad.font(12))
                        if !compact { Text("To approve") }
                        PadCount(value: pending, tint: Pad.amber600)
                    }
                }
                .buttonStyle(.pad(.ghost, small: true, pressed: tab == .approve))
                .accessibilityLabel("To approve, \(pending)")
                .help("AI-made cards waiting for you")
            }
            Button { app.setCardChat(!app.cardChatVisible) } label: {
                Image(systemName: app.cardChatVisible ? "bubble.left.fill" : "bubble.left")
            }.buttonStyle(.padIcon).help(app.cardChatVisible ? "Hide Cards Chat" : "Show Cards Chat")
            Button { editing = Editing(card: nil) } label: { Image(systemName: "plus") }
                .buttonStyle(.padIcon)
                .help("New card")
            PadMenu {
                Button("Review settings…") { showSettings = true }
                Button("To approve") { selectTab(.approve) }
            } label: {
                Image(systemName: "ellipsis").font(Pad.font(14, .semibold)).foregroundStyle(Pad.textMuted).frame(width: 30, height: 30).contentShape(Rectangle())
            }
            .buttonStyle(PadIconButtonStyle(size: 30)).fixedSize()
        }
    }

    // MARK: - Review

    @ViewBuilder
    private var reviewView: some View {
        let result = model.queueResult
        if let item = result.queue.first {
            let total = model.reviewedInSession + result.queue.count
            VStack(spacing: 0) {
                ZStack(alignment: .leading) {
                    Rectangle().fill(Pad.slate100)
                    Rectangle().fill(Pad.accent).frame(width: nil).scaleEffect(x: total > 0 ? CGFloat(model.reviewedInSession) / CGFloat(total) : 0, anchor: .leading)
                }
                .frame(height: 2)
                HStack {
                    Button(action: onLeave) { Image(systemName: "xmark") }
                        .buttonStyle(.padIcon(size: 28))
                        .keyboardShortcut(.cancelAction)
                        .help("Leave review (Esc)")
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
                GeometryReader { space in
                    ScrollView {
                        VStack(spacing: 22) {
                            VStack(alignment: .leading, spacing: 18) {
                                MacRichTextView(markdown: renderFront(item, revealed: revealed), fontSize: 20)
                                if revealed, !item.card.back.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                                    Rectangle().fill(Pad.cardBorder).frame(height: 1)
                                    MacRichTextView(markdown: item.card.back, fontSize: 17)
                                }
                            }
                            .padding(36)
                            .frame(maxWidth: 720, minHeight: min(280, space.size.height * 0.7), alignment: .topLeading)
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
                        .padding(.vertical, 16)
                        .frame(maxWidth: .infinity, minHeight: space.size.height)
                    }
                    .id(item.card.id)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if noCards {
            PadEmpty(icon: "rectangle.on.rectangle.angled", title: "No cards yet", message: "Ask the chat to make cards from a notebook.") {
                Button("New card") { editing = Editing(card: nil) }.buttonStyle(.padPrimary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            PadEmpty(icon: "checkmark", title: "All caught up",
                     message: model.reviewedInSession > 0
                        ? "Reviewed \(plural(model.reviewedInSession, "card")) this session."
                        : (result.counts.unseen > 0 ? "\(plural(result.counts.unseen, "new card")) wait for tomorrow." : "Nothing is due.")) {
                if !model.pendingCards.isEmpty {
                    Button("Approve \(plural(model.pendingCards.count, "card"))") { selectTab(.approve) }.buttonStyle(.padPrimary)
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
            .frame(maxWidth: 92)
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

    private var approveGroups: [(id: String, label: String, cards: [ReviewCard])] {
        let all = model.deckReviewCards.filter { !$0.isDraft }
        return [
            ("pending", "Needs approval", model.pendingCards),
            ("requests", "Change requests", all.filter { $0.status == "pending" && !$0.changeRequest.isEmpty }),
            ("recheck", "Re-check", model.pendingCards.filter { $0.data["revisionOf"] != nil }),
            ("warnings", "With warnings", all.filter { $0.status == "pending" && !$0.verdicts.isEmpty }),
            ("approved", "Approved", all.filter { ($0.status ?? "approved") == "approved" }),
            ("excluded", "Excluded", all.filter { $0.status == "excluded" })
        ]
    }

    private var shown: [ReviewCard] {
        approveGroups.first { $0.id == model.approvalFilter }?.cards ?? []
    }

    private var candidate: ReviewCard? {
        let rows = shown
        return rows.isEmpty ? nil : rows[min(model.approvalIndex, rows.count - 1)]
    }

    private var approveView: some View {
        let rows = shown
        let index = min(model.approvalIndex, max(0, rows.count - 1))
        return GeometryReader { space in
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    PadSelect(selection: Binding(get: { model.approvalFilter }, set: { model.approvalFilter = $0; model.approvalIndex = 0 }),
                        options: approveGroups.map { ($0.id, $0.cards.isEmpty ? $0.label : "\($0.label) (\($0.cards.count))") }).frame(maxWidth: 280, alignment: .leading).accessibilityLabel("Queue")
                    if !rows.isEmpty { Text("\(index + 1) of \(rows.count)").font(Pad.xs) }
                    Spacer()
                    if model.decision != nil {
                        Button("Undo", action: undo).keyboardShortcut("z", modifiers: .command)
                    }
                }
                if let card = candidate {
                    ScrollView {
                        let layout = space.size.width < 740 ? AnyLayout(VStackLayout(alignment: .leading, spacing: 14)) : AnyLayout(HStackLayout(alignment: .top, spacing: 16))
                        layout {
                            VStack(alignment: .leading, spacing: 14) {
                                MacRichTextView(markdown: card.front, fontSize: 18)
                                Divider()
                                MacRichTextView(markdown: card.back, fontSize: 16)
                                if !card.changeRequest.isEmpty { Text("Requested change · \(card.changeRequest)").font(Pad.sm) }
                                if let old = card.data["revisionOf"]?.object {
                                    DisclosureGroup("Revised card · see previous version") {
                                        Text([old["front"]?.string, old["back"]?.string].compactMap { $0 }.joined(separator: "\n"))
                                            .font(Pad.sm).frame(maxWidth: .infinity, alignment: .leading)
                                    }
                                }
                                ForEach(Array(card.issues.enumerated()), id: \.offset) { _, note in
                                    Text(note).font(Pad.sm).foregroundStyle(Pad.amber700)
                                }
                            }.padding(20).frame(maxWidth: .infinity, alignment: .leading).padCard()
                            evidence(card).frame(maxWidth: space.size.width < 740 ? .infinity : 270)
                        }.padding(2)
                    }
                    HStack {
                        Button { model.approvalIndex = max(0, index - 1) } label: { Image(systemName: "chevron.left") }
                            .keyboardShortcut(.leftArrow, modifiers: []).disabled(index == 0).help("Previous card")
                        Button { model.approvalIndex = index + 1 } label: { Image(systemName: "chevron.right") }
                            .keyboardShortcut(.rightArrow, modifiers: []).disabled(index + 1 >= rows.count).help("Next card")
                        Spacer()
                        PadMenu {
                            Button("Delete card", role: .destructive) { perform { try model.change(card) { $0.deleted = true } } }
                        } label: { Image(systemName: "ellipsis") }.buttonStyle(.padIcon).fixedSize().help("More actions")
                        if card.status != "excluded" {
                            Button("Exclude") { decide(card, "excluded") }.keyboardShortcut("x", modifiers: []).help("Exclude (X or Q)")
                        }
                        Button("Edit…") { editing = Editing(card: card) }.keyboardShortcut("e", modifiers: []).help("Edit (E)")
                        if card.changeRequest.isEmpty {
                            Button("Request change…") { feedback = ""; requesting = card }.keyboardShortcut("w", modifiers: []).help("Request change (W)")
                            if card.status != "approved" && card.status != nil {
                                Button("Approve") { decide(card, "approved") }.buttonStyle(.padPrimary)
                                    .help("Approve (A or D)")
                                    .background {
                                        Button("") { decide(card, "approved") }.keyboardShortcut("a", modifiers: []).hidden()
                                        Button("") { decide(card, "approved") }.keyboardShortcut("d", modifiers: []).hidden()
                                    }
                            }
                        } else {
                            Button("Send to AI…") { app.tool = .revisions(Array(Set(shown.map(\.notebookId))).sorted()) }.buttonStyle(.padPrimary)
                        }
                    }.background {
                        if card.status != "excluded" { Button("") { decide(card, "excluded") }.keyboardShortcut("q", modifiers: []).hidden() }
                    }
                } else {
                    PadEmpty(icon: "tray", title: "Nothing waiting", message: "") { EmptyView() }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .padding(space.size.width < 600 ? 10 : 20)
            .frame(maxWidth: 1040, maxHeight: .infinity, alignment: .top)
            .frame(width: space.size.width, height: space.size.height, alignment: .top)
        }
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

    private func decide(_ card: ReviewCard, _ status: String) {
        perform {
            try model.decide(card, status: status)
            model.approvalIndex = min(model.approvalIndex, max(0, shown.count - 2))
        }
    }

    private func undo() {
        perform {
            let previous = model.decision?.before
            _ = try model.undoDecision()
            if let previous {
                model.approvalFilter = previous.data["feedback"]?.string != nil ? "requests" : previous.data["status"]?.string ?? "approved"
                model.approvalIndex = model.deckReviewCards.prefix { $0.id != previous.id }.filter {
                    switch model.approvalFilter {
                    case "pending": return $0.needsApproval
                    case "requests": return !$0.changeRequest.isEmpty
                    default: return ($0.status ?? "approved") == model.approvalFilter
                    }
                }.count
            }
        }
    }

    private var filtered: [ReviewCard] {
        let base = model.browseCards(query: searchQuery)
        switch filter {
        case "All": return base
        case "Suspended": return base.filter(\.suspended)
        case "New":
            return base.filter { card in
                card.scheduled && !Cards.prompts(card).contains { model.snapshot.schedules[Cards.stateId(card.id, $0)] != nil }
            }
        case "Due":
            return base.filter { card in
                card.scheduled && Cards.prompts(card).contains { (model.snapshot.schedules[Cards.stateId(card.id, $0)]?.due ?? .max) <= model.now }
            }
        case "Upcoming":
            return base.filter { card in
                card.scheduled && Cards.prompts(card).contains { (model.snapshot.schedules[Cards.stateId(card.id, $0)]?.due ?? .min) > model.now }
            }
        default:
            return base
        }
    }

    // MARK: - Browse (a list with the editor beside it)

    private var browseView: some View {
        let cards = filtered
        let selected = cards.first { $0.id == model.selectedID } ?? cards.first
        return HStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 8) {
                PadField(placeholder: "Search cards…", text: $searchQuery, icon: "magnifyingglass")
                PadSelect(selection: $filter,
                    options: ["All", "New", "Due", "Upcoming", "Suspended"].map { ($0, $0) }, expands: true)
                if model.decision != nil { Button("Undo last decision", action: undo) }
                if cards.isEmpty {
                    PadEmpty(icon: "rectangle.on.rectangle.angled", title: searchQuery.isEmpty ? "No cards in this deck" : "No cards match “\(searchQuery)”", message: "") {
                        Button("New card") { editing = Editing(card: nil) }.buttonStyle(.padSecondary)
                    }
                } else {
                    ScrollView {
                        LazyVStack(spacing: 1) {
                            ForEach(cards) { card in
                                BrowseRow(card: card, selected: card.id == selected?.id) { model.selectedID = card.id }
                            }
                        }
                    }
                }
            }
            .padding(12)
            .frame(minWidth: 160, idealWidth: 240, maxWidth: 300)
            .frame(maxHeight: .infinity, alignment: .top)
            Rectangle().fill(Pad.cardBorder).frame(width: 1)
            if let selected {
                CardEditor(model: model, notebooks: notebooks, card: selected, defaultDeck: selected.notebookId)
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
