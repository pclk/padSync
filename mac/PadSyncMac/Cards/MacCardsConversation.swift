import GRDB
import PadData
import PadModel
import SwiftUI

struct MacCardsConversation: View {
    let app: MacAppModel
    let deck: String
    let card: ReviewCard?
    let chatOnly: Bool
    @AppStorage("padsync.cards.withNotes") private var withNotes = true

    private var title: String {
        app.deckName(deck)
    }
    private var scope: String { "cards:" + deck }
    /// One notebook, whose pages the chat can read too; not a course or everything.
    private var oneNotebook: Bool { app.library.snapshot.notebookMap[deck] != nil }
    private var cardContext: String {
        let count = app.cards.deckReviewCards.count
        let summary = count == 1 ? "1 card" : "\(count) cards"
        guard let card else { return summary }
        if chatOnly, !card.front.isEmpty {
            let excerpt = card.front.prefix(64).replacingOccurrences(of: "\n", with: " ")
            return summary + " · " + excerpt + (card.front.count > 64 ? "…" : "")
        }
        return "This card · " + summary
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text(title).font(Pad.smMedium).lineLimit(1)
                Spacer()
                if oneNotebook {
                    Toggle("Include notes", isOn: $withNotes).help("Include this notebook’s page text and typed notes")
                }
                Button { app.setCardChat(false) } label: { Image(systemName: "xmark") }.help("Close Cards Chat")
            }.padding(.horizontal, 14).padding(.vertical, 8)
            if let chat = app.cardChat, chat.scopeId == scope {
                MacChatView(model: chat, onReview: { job in
                    let destination = oneNotebook ? deck : card?.notebookId ?? ""
                    app.tool = .review(job, destination, card?.notebookId == destination ? card?.sectionId ?? "" : "")
                }, contextPages: chat.contextScope == .none ? nil : cardContext)
                .id(scope)
                .onChange(of: card?.id, initial: true) { configure(chat) }
                .onChange(of: withNotes) { configure(chat) }
            } else { ProgressView().frame(maxHeight: .infinity) }
        }
        .background(Pad.surface)
        .task(id: app.cardThread) {
            let chat = app.cardChat.flatMap { $0.scopeId == scope ? $0 : nil } ?? MacChatModel(scopeId: scope)
            chat.openCitation = { [weak app = app] in app?.openCitation($0) }
            configure(chat)
            app.cardChat = chat
            if let id = app.cardThread {
                await chat.selectThread(id)
                if app.cardThread == id { app.cardThread = nil }
            }
        }
    }

    private func configure(_ chat: MacChatModel) {
        let db = app.store.database, id = card?.id, name = title, notes = withNotes, deck = deck
        let course = app.library.snapshot.folderMap[deck] == nil ? nil : app.library.notebooks(within: deck)
        chat.contextProvider = { scope in
            guard scope != .none else { return .init() }
            let bundle = try await db.writer.read { db in
                try Self.context(db, deck: deck, course: course, current: id, title: name, notes: notes)
            }
            let files = try await MacFileCodec.convert(.object(["op":"bundle", "bundle":bundle]))
            guard let files = files.array else { throw CocoaError(.fileReadCorruptFile) }
            let count = bundle["cards"]?.array?.count ?? 0
            let label = "\(count) cards" + (bundle["notes"] != nil ? " + notebook" : "") + (bundle["study"] != nil ? " + dialogues" : "")
            return MacChatModel.Attachment(files: files, label: label, scope: "cards", allowEdits: true)
        }
    }

    /// `course` holds the notebooks of a deck that is a whole course: its cards and study record are sent,
    /// not every page of it.
    nonisolated static func context(_ db: Database, deck: String, course: Set<String>? = nil, current: String?, title: String, notes: Bool) throws -> JSONValue {
        let cards = try MacCardsModel.read(db).cards.filter { deck.isEmpty || course?.contains($0.notebookId) ?? ($0.notebookId == deck) }
        var input: [String: JSONValue] = [
            "deckTitle": .string(title), "cards": .array(cards.map(MacFileCodec.row)), "allowEdits": .bool(true),
            "current": cards.first { $0.id == current }.map(MacFileCodec.row) ?? .null,
        ]
        guard !deck.isEmpty else { return .object(input) }
        guard let place = try Entity.fetchOne(db, key: deck), place.kind == (course == nil ? .notebook : .folder), !place.deleted else {
            throw MacChatClient.Failure.server("This deck is missing. Check sync or select a different one.")
        }
        if notes, course == nil {
            let text = try Entity.fetchAll(db, sql: "SELECT * FROM entity WHERE notebookId = ? AND kind = 'textbox' AND deleted = 0", arguments: [deck])
            let grouped = Dictionary(grouping: text, by: \.parentId)
            let pages = try AppDatabase.liveSections(db, notebookId: deck).map { page in
                let typed = (grouped[page.id] ?? []).map { $0.data.str("text") }
                return ([page.data.str("title"), MacNotebookModel.pageText(page.data)] + typed).joined(separator: "\n")
            }
            input["notes"] = .string(String(("# " + title + "\n\n" + pages.joined(separator: "\n\n---\n\n")).prefix(200_000)))
        }
        var folder = course == nil ? place.data.str("folderId") : deck, seen = Set<String>()
        while !folder.isEmpty, seen.insert(folder).inserted, let row = try Entity.fetchOne(db, key: folder), !row.deleted {
            if row.data["course"]?.object != nil {
                let study = try Entity.fetchAll(db, sql: "SELECT * FROM entity WHERE kind = 'study' AND notebookId = ? AND deleted = 0 ORDER BY id", arguments: [folder])
                var sections: [String] = []
                for record in study {
                    let d = record.data
                    var lines = (d["gaps"]?.array ?? []).map { gap -> String in
                        let kind = gap.yes("misconception") ? "Misconception" : "Gap"
                        let state = gap["closedAt"]?.jsNumber != nil ? " (resolved)" : ""
                        return "- " + kind + state + ": " + gap.str("text")
                    }
                    lines += (d["questions"]?.array ?? []).map { question -> String in
                        let state = question["closedAt"]?.jsNumber != nil ? " (answered)" : ""
                        return "- Question" + state + ": " + question.str("text")
                    }
                    if !lines.isEmpty { sections.append("## " + d.str("concept") + "\n" + lines.joined(separator: "\n")) }
                }
                if !sections.isEmpty { input["study"] = .string(sections.joined(separator: "\n\n")) }
                break
            }
            folder = row.data.str("folderId")
        }
        return .object(input)
    }
}

struct MacRevisionSheet: View {
    let app: MacAppModel
    let decks: [String]
    @Binding var busy: Bool
    @State private var sent = Set<String>()
    @State private var errors: [String: String] = [:]
    private func requests(_ deck: String) -> [ReviewCard] {
        app.cards.snapshot.reviewCards.filter { $0.notebookId == deck && !$0.isDraft && $0.status == "pending" && !$0.changeRequest.isEmpty }
    }
    var body: some View {
        VStack {
            Text("The AI receives each week’s reference pages, handwriting, study record and related discussions. Revisions return for approval.")
                .foregroundStyle(.secondary).padding(.horizontal)
            List(decks, id: \.self) { deck in
                Section(app.library.snapshot.notebooks.first { $0.id == deck }?.title ?? "Notebook") {
                    ForEach(requests(deck)) { card in
                        VStack(alignment: .leading) { Text(card.front).lineLimit(2); Text(card.changeRequest).foregroundStyle(.secondary) }
                    }
                    if sent.contains(deck) { Label("Sent for revision", systemImage: "checkmark.circle") }
                    if let error = errors[deck] { Text(error).foregroundStyle(.red) }
                }
            }
            HStack {
                Spacer()
                Button(errors.isEmpty ? "Send to AI" : "Retry failed requests") {
                    busy = true
                    Task {
                        defer { busy = false }
                        for deck in decks where !sent.contains(deck) {
                            let ids = Set(requests(deck).map(\.id))
                            guard !ids.isEmpty else { continue }
                            let versions = Dictionary(uniqueKeysWithValues: app.cards.snapshot.cards.filter { ids.contains($0.id) }.map { ($0.id, JSONValue.string($0.hlc)) })
                            app.store.sync.requestSync(after: 0)
                            do {
                                _ = try await app.webController.sharedTool("revise", id: deck, input: .object(versions))
                                sent.insert(deck)
                                errors[deck] = nil
                            } catch { errors[deck] = error.localizedDescription }
                        }
                    }
                }.buttonStyle(.padPrimary).disabled(busy || decks.allSatisfy { sent.contains($0) || requests($0).isEmpty })
            }.padding()
        }.padding(.top, 14)
    }
}
