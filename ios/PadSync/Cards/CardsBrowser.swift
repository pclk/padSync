import SwiftUI

/// Cards on the iPad (H-082): the big screen for the iPhone remote first, and a read-only list to
/// look cards up. The phone reviews and approves, the Mac edits in bulk, and cards are made from
/// ink with the lasso's Make card.
struct CardsBrowser: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var mode = Mode.display
    @State private var selected: String?
    @State private var query = ""
    @State private var filter = Filter.all
    @State private var answer = false

    enum Mode: String { case display, browse }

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
        Group {
            switch mode {
            case .display:
                RemoteDisplayView(inline: true)
            case .browse:
                let all = cards.deckCards
                let labels = Dictionary(uniqueKeysWithValues: all.map { ($0.id, cards.stateLabel($0)) })
                let shown = all.filter { filter.matches(labels[$0.id] ?? "") && matches($0) }
                HStack(spacing: 0) {
                    list(all: all, shown: shown, labels: labels).frame(width: 320)
                    Divider()
                    preview(all: all, shown: shown).frame(maxWidth: .infinity)
                }
                .searchable(text: $query, prompt: "Search cards")
            }
        }
        .navigationTitle(cards.deck.isEmpty ? "Cards" : model.library.notebook(cards.deck)?.title ?? "Cards")
        .toolbar {
            ToolbarItem(placement: .principal) {
                Picker("Cards view", selection: $mode) {
                    Text("Display").tag(Mode.display)
                    Text("Browse").tag(Mode.browse)
                }
                .pickerStyle(.segmented).frame(width: 220)
            }
            ToolbarItem(placement: .topBarLeading) {
                Menu {
                    DeckPicker(cards: cards, library: model.library)
                } label: { Label("Deck", systemImage: "square.stack") }
            }
        }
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
                                           description: Text(query.isEmpty ? "Lasso ink in a notebook and choose Make card." : ""))
                }
            }
        }
    }

    /// The card as it is asked, or its answer. Editing is on the Mac.
    @ViewBuilder private func preview(all: [Entity], shown: [Entity]) -> some View {
        if let id = selected ?? shown.first?.id, let card = all.first(where: { $0.id == id }) {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Picker("Side", selection: $answer) {
                        Text("Asked").tag(false)
                        Text("Answer").tag(true)
                    }
                    .pickerStyle(.segmented).frame(width: 200)
                    CardFaceView(data: card.data, n: Cards.clozeNumbers(card.data["front"]?.string ?? "").first ?? 0, revealed: answer, fontSize: 22)
                        .padding(28)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Color(uiColor: .secondarySystemBackground), in: .rect(cornerRadius: 16))
                        .accessibilityIdentifier("card.preview")
                    if let cite = card.data["source"]?["cite"]?.string, !cite.isEmpty {
                        Text(cite).font(.footnote).foregroundStyle(Color.quiet)
                    }
                    Text("Edit cards on your Mac.").font(.footnote).foregroundStyle(Color.quiet)
                }
                .padding(24)
                .frame(maxWidth: 760)
                .frame(maxWidth: .infinity)
            }
            .id(card.id)
        } else {
            ContentUnavailableView("No card selected", systemImage: "rectangle.on.rectangle.angled", description: Text("Pick a card on the left."))
        }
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
