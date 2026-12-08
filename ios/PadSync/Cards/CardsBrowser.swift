import SwiftUI

/// Cards on the iPad (plan 9.7; device roles: the iPad browses and edits, the phone reviews and
/// approves, the Mac manages). A deck's cards in a list, filtered by where they stand and searched,
/// beside an editor that saves as you type, with a preview of the card as it is asked.
struct CardsBrowser: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var selected: String?
    @State private var query = ""
    @State private var filter = Filter.all
    @State private var toast: UndoToast?
    @State private var displaying = false

    enum Filter: String, CaseIterable, Identifiable {
        case all, due, later, new
        var id: String { rawValue }
        func matches(_ label: String) -> Bool {
            switch self {
            case .all: true
            case .due: label == "due"
            case .later: label.hasPrefix("in ")
            case .new: label == "new"
            }
        }
    }

    var body: some View {
        let cards = model.cards
        let all = cards.deckCards
        let labels = Dictionary(uniqueKeysWithValues: all.map { ($0.id, cards.stateLabel($0)) })
        let shown = all.filter { filter.matches(labels[$0.id] ?? "") && matches($0) }
        HStack(spacing: 0) {
            list(all: all, shown: shown, labels: labels).frame(width: 320)
            Divider()
            editor(all: all, shown: shown).frame(maxWidth: .infinity)
        }
        .searchable(text: $query, prompt: "Search cards")
        .navigationTitle(cards.deck.isEmpty ? "Cards" : model.library.notebook(cards.deck)?.title ?? "Cards")
        .toolbar { toolbar(all: all) }
        .overlay(alignment: .bottom) { UndoToastView(toast: $toast) }
        .fullScreenCover(isPresented: $displaying) { RemoteDisplayView() }
        .onAppear { cards.tick() }
    }

    private func matches(_ c: Entity) -> Bool {
        let q = query.trimmingCharacters(in: .whitespaces).lowercased()
        if q.isEmpty { return true }
        let tags = (c.data["tags"]?.array ?? []).compactMap(\.string).joined(separator: " ")
        let text = (c.data["front"]?.string ?? "") + "\n" + (c.data["back"]?.string ?? "") + "\n" + tags
        return text.lowercased().contains(q)
    }

    private func list(all: [Entity], shown: [Entity], labels: [String: String]) -> some View {
        let count = { (f: Filter) in all.filter { f.matches(labels[$0.id] ?? "") }.count }
        return VStack(spacing: 0) {
            Picker("Show cards", selection: $filter) {
                Text("All \(all.count)").tag(Filter.all)
                Text("Due \(count(.due))").tag(Filter.due)
                Text("Coming up \(count(.later))").tag(Filter.later)
                Text("New \(count(.new))").tag(Filter.new)
            }
            .segmentedUnlessLarge(typeSize)
            .padding(10)
            List(selection: $selected) {
                ForEach(shown) { card in
                    CardRow(card: card, label: labels[card.id] ?? "").tag(card.id)
                }
            }
            .listStyle(.plain)
            .overlay {
                if shown.isEmpty {
                    ContentUnavailableView(query.isEmpty ? "No cards" : "No cards match", systemImage: "rectangle.on.rectangle.angled",
                                           description: Text(query.isEmpty ? "Make cards from a notebook’s Study strip, or tap + for one." : ""))
                }
            }
        }
    }

    @ViewBuilder private func editor(all: [Entity], shown: [Entity]) -> some View {
        let cards = model.cards
        if let id = selected ?? shown.first?.id, let card = all.first(where: { $0.id == id }) {
            CardEditor(card: card, cards: cards) { delete(card, shown: shown) }.id(card.id)
        } else {
            ContentUnavailableView("No card selected", systemImage: "rectangle.on.rectangle.angled", description: Text("Pick a card on the left, or make a new one."))
        }
    }

    private func delete(_ card: Entity, shown: [Entity]) {
        let cards = model.cards
        let i = shown.firstIndex { $0.id == card.id } ?? 0
        selected = (shown.indices.contains(i + 1) ? shown[i + 1] : shown.indices.contains(i - 1) ? shown[i - 1] : nil)?.id
        guard let before = try? cards.delete(card) else { return }
        toast = UndoToast(message: "Card deleted") {
            try? cards.restore(before)
            selected = before.id
        }
    }

    @ToolbarContentBuilder private func toolbar(all: [Entity]) -> some ToolbarContent {
        let cards = model.cards
        ToolbarItem(placement: .topBarLeading) {
            Menu {
                DeckPicker(cards: cards, library: model.library)
            } label: { Label("Deck", systemImage: "square.stack") }
        }
        ToolbarItem(placement: .secondaryAction) {
            // The big screen for the iPhone remote (plan 9.4): the phone grades, the iPad shows.
            Button("Show for iPhone remote", systemImage: "iphone.and.arrow.forward") { displaying = true }
                .accessibilityIdentifier("cards.display")
        }
        ToolbarItem(placement: .primaryAction) {
            Button("New card", systemImage: "plus") { add(all: all) }
                .keyboardShortcut("n", modifiers: .command)
                .disabled(cards.deck.isEmpty && all.isEmpty)
        }
    }

    private func add(all: [Entity]) {
        let cards = model.cards
        let target = cards.deck.isEmpty ? (all.first { $0.id == selected }?.notebookId ?? all.first?.notebookId ?? "") : cards.deck
        guard !target.isEmpty, let id = try? cards.add(notebookId: target) else { return }
        query = ""
        filter = .all
        selected = id
    }
}

struct DeckPicker: View {
    @Bindable var cards: CardsModel
    let library: LibraryModel
    var body: some View {
        Picker("Deck", selection: $cards.deck) {
            Text("All notebooks").tag("")
            ForEach(cards.deckIds, id: \.self) { Text(library.notebook($0)?.title ?? "Notebook").tag($0) }
        }
    }
}

private struct CardRow: View {
    let card: Entity
    let label: String
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(plain(card.data["front"]?.string ?? "")).lineLimit(2).font(.subheadline)
                .foregroundStyle((card.data["front"]?.string ?? "").isEmpty ? .secondary : .primary)
            HStack(spacing: 6) {
                Text(label).font(.caption.monospacedDigit())
                    .foregroundStyle(label == "due" ? Color.brand : Color.quiet)
                if card.data["type"]?.string == "cloze" { Text("cloze").font(.caption).foregroundStyle(Color.quiet) }
                if let status = card.data["status"]?.string, status != "approved" { Text(status).font(.caption).foregroundStyle(Color.warning) }
            }
        }
        .padding(.vertical, 2)
    }

    /// The question without its Markdown and cloze markup, for a list row.
    private func plain(_ s: String) -> String {
        if s.isEmpty { return "New card" }
        let unclozed = s.replacingOccurrences(of: #"\{\{c\d+::([^}:]*)(::[^}]*)?\}\}"#, with: "$1", options: .regularExpression)
        return unclozed.replacingOccurrences(of: #"[*_`#>]"#, with: "", options: .regularExpression)
    }
}

/// Edits save shortly after you stop typing and when you leave (the web's Editor). A change from
/// another device shows unless you're mid-edit.
private struct CardEditor: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    let card: Entity
    let cards: CardsModel
    var onDelete: () -> Void

    @State private var front = ""
    @State private var back = ""
    @State private var quote = ""
    @State private var cite = ""
    @State private var cloze = false
    @State private var suspended = false
    @State private var pending = false
    @State private var save: Task<Void, Never>?
    @State private var answer = false
    @State private var loadedFrom: JSONValue?

    private var typePicker: some View {
        Picker("Card type", selection: $cloze) {
            Text("Basic").tag(false)
            Text("Cloze").tag(true)
        }
        .segmentedUnlessLarge(typeSize).frame(width: typeSize.isAccessibilitySize ? nil : 180)
    }

    private var deleteButton: some View {
        Button("Delete", systemImage: "trash", role: .destructive, action: onDelete)
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                // One row where it fits; on a narrow pane (an 11-inch iPad's detail column) the
                // switch drops below, so Delete is never squeezed to a sliver.
                // At the accessibility text sizes, one control to a line (plan 13.1).
                if typeSize.isAccessibilitySize {
                    VStack(alignment: .leading, spacing: 10) {
                        typePicker
                        Toggle("Suspended", isOn: $suspended)
                        deleteButton
                    }
                } else {
                    ViewThatFits(in: .horizontal) {
                        HStack {
                            typePicker
                            Toggle("Suspended", isOn: $suspended).fixedSize()
                            Spacer()
                            deleteButton.fixedSize()
                        }
                        VStack(alignment: .leading, spacing: 10) {
                            HStack {
                                typePicker
                                Spacer()
                                deleteButton.fixedSize()
                            }
                            Toggle("Suspended", isOn: $suspended).fixedSize()
                        }
                    }
                }
                field(cloze ? "Text" : "Front", hint: cloze ? "Hide parts with {{c1::answer}} or {{c1::answer::hint}}. Each number is asked on its own." : "The question. Markdown and $maths$.", text: $front, lines: 6, mono: true)
                field(cloze ? "Extra" : "Back", hint: cloze ? "Optional, shown with the answer." : "The answer.", text: $back, lines: 5, mono: true)
                field("Source quote", hint: "The passage the card is based on, quoted exactly.", text: $quote, lines: 2)
                TextField("Where it’s from (e.g. Rosen §9.5, p. 608)", text: $cite).textFieldStyle(.roundedBorder).disabled(quote.isEmpty)
                VStack(alignment: .leading, spacing: 10) {
                    HStack {
                        Text("Preview").font(.headline)
                        Picker("Side", selection: $answer) {
                            Text("Asked").tag(false)
                            Text("Answer").tag(true)
                        }
                        .pickerStyle(.segmented).frame(width: 180)
                        Spacer()
                        if cloze {
                            let ns = Cards.clozeNumbers(front)
                            Text(ns.isEmpty ? "No {{c1::…}} yet" : "\(ns.count) cloze\(ns.count == 1 ? "" : "s"), showing c\(ns[0])").font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    CardFaceView(data: draft, n: Cards.clozeNumbers(front).first ?? 0, revealed: answer, fontSize: 18)
                        .padding(20)
                        .background(Color(uiColor: .secondarySystemBackground), in: .rect(cornerRadius: 16))
                    let problems = Cards.checks(type: cloze ? "cloze" : "basic", front: front, back: back, sourceQuote: quote, why: card.data["why"]?.string)
                        .filter { !$0.hasPrefix("No note") }
                    ForEach(problems, id: \.self) { Text($0).font(.footnote).foregroundStyle(Color.warning) }
                }
            }
            .padding(24)
            .frame(maxWidth: 760)
            .frame(maxWidth: .infinity)
        }
        .onAppear(perform: load)
        .onChange(of: card.data) { _, _ in if !pending { load() } }
        .onChange(of: front) { _, new in
            if new != card.data["front"]?.string, !cloze, !Cards.clozeNumbers(new).isEmpty, back.trimmingCharacters(in: .whitespaces).isEmpty { cloze = true }
            schedule()
        }
        .onChange(of: back) { _, _ in schedule() }
        .onChange(of: quote) { _, _ in schedule() }
        .onChange(of: cite) { _, _ in schedule() }
        .onChange(of: cloze) { _, _ in schedule() }
        .onChange(of: suspended) { _, _ in schedule() }
        .onDisappear { flush() }
    }

    private var draft: JSONValue {
        guard case .object(var d) = card.data else { return card.data }
        d["front"] = .string(front)
        d["back"] = .string(back)
        d["type"] = .string(cloze ? "cloze" : "basic")
        d["source"] = quote.isEmpty ? nil : .object(cite.isEmpty ? ["quote": .string(quote)] : ["quote": .string(quote), "cite": .string(cite)])
        return .object(d)
    }

    private func field(_ title: String, hint: String, text: Binding<String>, lines: Int, mono: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).font(.subheadline.weight(.medium))
            TextField(title, text: text, axis: .vertical)
                .lineLimit(lines...max(lines, 14))
                .font(mono ? .system(.body, design: .monospaced) : .body)
                .autocorrectionDisabled(mono)
                .textInputAutocapitalization(mono ? .never : .sentences)
                .padding(10)
                .background(Color(uiColor: .secondarySystemBackground), in: .rect(cornerRadius: 10))
                .accessibilityIdentifier("card.\(title)")
            Text(hint).font(.caption).foregroundStyle(Color.quiet)
        }
    }

    private func load() {
        loadedFrom = card.data
        front = card.data["front"]?.string ?? ""
        back = card.data["back"]?.string ?? ""
        quote = card.data["source"]?["quote"]?.string ?? ""
        cite = card.data["source"]?["cite"]?.string ?? ""
        cloze = card.data["type"]?.string == "cloze"
        suspended = card.data["suspended"]?.bool == true
    }

    private func schedule() {
        guard loadedFrom != nil else { return }
        pending = true
        save?.cancel()
        save = Task {
            try? await Task.sleep(for: .milliseconds(600))
            guard !Task.isCancelled else { return }
            flush()
        }
    }

    private func flush() {
        save?.cancel()
        guard pending else { return }
        pending = false
        var source: JSONValue? = nil
        if !quote.isEmpty {
            // Keep what else the source holds (its anchor), as the web's spread does.
            var s = card.data["source"]?.object ?? [:]
            s["quote"] = .string(quote)
            s["cite"] = cite.isEmpty ? nil : .string(cite)
            source = .object(s)
        }
        try? cards.update(card.id, ["front": .string(front), "back": .string(back), "type": .string(cloze ? "cloze" : "basic"),
                                    "suspended": suspended ? .bool(true) : nil, "source": source])
    }
}
