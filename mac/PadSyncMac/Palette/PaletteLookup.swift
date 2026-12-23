import Foundation
import GRDB
import PadData
import PadModel

/// What ⌘K looks up as you type: pages by title and words, cards by either side, chats with the line
/// that matched, and the guide's sections.
extension PaletteModel {
    func lookUp(_ words: String, inside: PaletteItem.Inside?, show: @escaping @MainActor ([PaletteItem]) -> Void) async {
        let scope = inside?.notebooks ?? []
        let everywhere = inside == nil
        // Archived notebooks are found only from inside their folder.
        let archived = archivedBooks
        var out: [PaletteItem] = []
        if everywhere || !scope.isEmpty {
            out += await pageItems((try? await search.pages(words, in: scope, except: scope.isEmpty ? archived : [])) ?? [])
            guard !Task.isCancelled else { return }
        }
        if everywhere || inside?.cards == true {
            let cards = app.cards.snapshot.reviewCards.filter { scope.isEmpty ? !archived.contains($0.notebookId) : scope.contains($0.notebookId) }
            let hits = await Task.detached(priority: .userInitiated) { Self.cards(cards, matching: words) }.value
            guard !Task.isCancelled else { return }
            out += hits.map(cardItem)
        }
        if everywhere {
            let chapters = await MacGuide.loadedChapters()
            let hits = await Task.detached(priority: .userInitiated) { Self.help(chapters, matching: words) }.value
            guard !Task.isCancelled else { return }
            out += hits.map(helpItem)
        }
        show(out)
        guard everywhere || inside?.chats == true else { return }
        // Chats are on the server. Everything above still works offline.
        try? await Task.sleep(for: .milliseconds(120))
        guard !Task.isCancelled, let rows = try? await MacChatClient().listThreads(query: words, matches: true) else { return }
        guard !Task.isCancelled else { return }
        show(out + rows.compactMap(chatItem))
    }

    // MARK: Pages

    /// Number each page by its place in its notebook, as the notebook does.
    private func pageItems(_ pages: [PaletteSearch.Page]) async -> [PaletteItem] {
        guard !pages.isEmpty else { return [] }
        let notebooks = Array(Set(pages.map(\.notebookId)))
        let order = (try? await app.store.database.writer.read { db in try Self.pageOrder(db, notebooks: notebooks) }) ?? [:]
        let open = app.currentNotebook?.notebookId
        let sorted = pages.enumerated().sorted { a, b in
            let x = a.element.notebookId == open ? 0 : 1, y = b.element.notebookId == open ? 0 : 1
            return x != y ? x < y : a.offset < b.offset
        }.map(\.element)
        return sorted.compactMap { page in
            guard let book = app.library.snapshot.notebookMap[page.notebookId], let index = order[page.sectionId] else { return nil }
            return pageItem(page.sectionId, title: page.title, notebook: book, index: index, line: page.line, handwritten: page.handwritten)
        }
    }

    nonisolated static func pageOrder(_ db: Database, notebooks: [String]) throws -> [String: Int] {
        guard !notebooks.isEmpty else { return [:] }
        let rows = try Row.fetchAll(db, sql: """
            SELECT id, notebookId, coalesce(json_extract(data, '$.order'), 0) AS place FROM entity
            WHERE kind = 'section' AND deleted = 0 AND notebookId IN (\(databaseQuestionMarks(count: notebooks.count)))
            """, arguments: StatementArguments(notebooks)).map { (id: $0["id"] as String, notebook: $0["notebookId"] as String, place: $0["place"] as Double) }
        var out: [String: Int] = [:]
        for (_, pages) in Dictionary(grouping: rows, by: \.notebook) {
            let sorted = pages.sorted { $0.place != $1.place ? $0.place < $1.place : Library.codeUnitCompare($0.id, $1.id) < 0 }
            for (i, page) in sorted.enumerated() { out[page.id] = i }
        }
        return out
    }

    func pageItem(_ id: String, title: String, notebook: LibraryNotebook, index: Int, line: String? = nil, handwritten: Bool = false, group: PaletteItem.Group = .pages) -> PaletteItem {
        let app = app
        let name = title.isEmpty ? "Page \(index + 1)" : title
        let here = app.currentNotebook?.notebookId == notebook.id
        return PaletteItem("p-\(id)", name, subtitle: (here ? "" : notebook.title + " · ") + "Page \(index + 1)", line: line.map { handwritten ? "Handwritten: " + $0 : $0 },
                           icon: handwritten ? "pencil.line" : "doc.text", group: group, preview: .page(notebook: notebook.id, index: index),
                           actions: { [
            PaletteItem("open", "Open", icon: "arrow.right", group: .commands, effect: .run { app.openPage(notebook: notebook.id, section: id) }),
            PaletteItem("ipad", "Open on the iPad", icon: "ipad.landscape", group: .commands, effect: .quiet { app.openOnIPad(notebook: notebook.id, section: id) }),
            PaletteItem("image", "Copy as an image", icon: "doc.on.doc", group: .commands, effect: .run {
                app.openPage(notebook: notebook.id, section: id)
                let model = app.notebookModel(for: notebook.id)
                Task { await model.copySectionPNGToClipboard(sectionId: id) }
            }),
            PaletteItem("ask", "Ask the AI about it", icon: "sparkles", group: .commands, effect: .run {
                app.openPage(notebook: notebook.id, section: id)
                let model = app.notebookModel(for: notebook.id)
                model.showChatPanel = true
                model.chat.contextScope = .activePage
            }),
        ] }, effect: .run { app.openPage(notebook: notebook.id, section: id) })
    }

    // MARK: Cards

    /// Cards with every word on either side; those with it on the front first.
    nonisolated static func cards(_ cards: [ReviewCard], matching query: String, limit: Int = 40) -> [ReviewCard] {
        let words = query.split(whereSeparator: \.isWhitespace).map(String.init)
        guard !words.isEmpty else { return [] }
        var front: [ReviewCard] = [], back: [ReviewCard] = []
        for card in cards where card.status != "excluded" {
            if words.allSatisfy({ card.front.localizedStandardContains($0) }) { front.append(card) }
            else if words.allSatisfy({ card.front.localizedStandardContains($0) || card.back.localizedStandardContains($0) }) { back.append(card) }
            if front.count >= limit { break }
        }
        return Array((front + back).prefix(limit))
    }

    nonisolated static func plain(_ card: String) -> String {
        card.replacingOccurrences(of: #"\{\{c\d+::(.*?)(::.*?)?\}\}"#, with: "$1", options: .regularExpression)
            .split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }

    func cardItem(_ card: ReviewCard) -> PaletteItem {
        let app = app, cards = app.cards
        let front = Self.plain(card.front), back = Self.plain(card.back)
        let deck = app.library.snapshot.notebookMap[card.notebookId]?.title ?? "Deck"
        let open: @MainActor () -> Void = {
            app.navigate(to: MacAppModel.cardPath(tab: card.needsApproval ? "approve" : "cards", deck: card.needsApproval ? "" : card.notebookId, card: card.id))
        }
        let status = card.needsApproval ? "Needs approval" : card.suspended ? "Suspended" : ""
        return PaletteItem("card-\(card.id)", String(front.prefix(160)).isEmpty ? "Card" : String(front.prefix(160)), subtitle: deck, line: back.isEmpty ? nil : String(back.prefix(160)),
                           icon: "rectangle.on.rectangle.angled", group: .cards, preview: .card(front: card.front, back: card.back, note: [deck, status].filter { !$0.isEmpty }.joined(separator: " · ")),
                           actions: {
            var out = [
                PaletteItem("open", "Show in Cards", icon: "arrow.right", group: .commands, effect: .run(open)),
                PaletteItem("edit", "Edit…", icon: "pencil", group: .commands, effect: .run {
                    app.navigate(to: MacAppModel.cardPath(tab: "cards", deck: card.notebookId, card: card.id))
                    cards.request = .edit(card.id)
                }),
                PaletteItem("deck", "Review \(deck)", icon: "play", group: .commands, effect: .run { app.reviewDeck(card.notebookId) }),
            ]
            if let page = app.library.snapshot.notebookMap[card.notebookId], !card.sectionId.isEmpty {
                out.append(PaletteItem("page", "Open the page it came from", icon: "doc.text", group: .commands, effect: .run { app.openPage(notebook: page.id, section: card.sectionId) }))
            }
            if card.needsApproval {
                out.append(PaletteItem("approve", "Approve", icon: "checkmark", group: .commands, effect: .quiet { app.decide(card, "approved") }))
                out.append(PaletteItem("exclude", "Exclude", icon: "xmark", group: .commands, effect: .quiet { app.decide(card, "excluded") }))
            }
            return out
        }, effect: .run(open))
    }

    // MARK: Chats

    func chatItem(_ json: JSONValue) -> PaletteItem? {
        guard let row = MacChatModel.ThreadRow(json: json), !row.archived, let scope = row.notebookId, let place = app.chatPlace(scope), !archivedScope(scope) else { return nil }
        let app = app
        return PaletteItem("thread-\(row.id)", row.title, subtitle: place, line: json["match"]?.string.flatMap { PaletteMatcher.line(in: $0, matching: text) ?? $0 },
                           icon: row.pinned ? "pin" : "bubble.left", group: .chats, actions: { [
            PaletteItem("open", "Open", icon: "arrow.right", group: .commands, effect: .run { app.openChat(threadId: row.id, notebookId: scope) }),
            PaletteItem("pin", row.pinned ? "Unpin" : "Pin", icon: "pin", group: .commands, effect: .quiet { app.updateChat(row.id, ["pinned": .bool(!row.pinned)], done: row.pinned ? "Unpinned" : "Pinned", title: row.title) }),
            PaletteItem("archive", "Archive", icon: "archivebox", group: .commands, effect: .quiet { app.updateChat(row.id, ["archived": .bool(true)], done: "Archived", title: row.title, back: ["archived": .bool(false)]) }),
        ] }, effect: .run { app.openChat(threadId: row.id, notebookId: scope) })
    }

    /// A chat about an archived notebook, or its cards.
    private func archivedScope(_ scope: String) -> Bool {
        let id = scope.hasPrefix("cards:") ? String(scope.dropFirst(6)) : scope
        return app.library.snapshot.archivedIds.contains(id) || app.library.snapshot.notebookMap[id].map(app.library.isArchived) == true
    }

    // MARK: Help

    struct HelpHit: Sendable, Equatable {
        let chapter: String
        let chapterTitle: String
        let heading: String
        let line: String?
    }

    nonisolated static func help(_ chapters: [MacGuide.Chapter], matching query: String, limit: Int = 12) -> [HelpHit] {
        let words = query.split(whereSeparator: \.isWhitespace).map(String.init)
        guard !words.isEmpty else { return [] }
        // The guide is long prose: "rough" shouldn't find every "through" in it, nor "week 3" every week.
        var patterns: [String] = []
        for word in words {
            if word.allSatisfy(\.isNumber), let last = patterns.popLast() { patterns.append(last + "\\s+" + word + "\\b") }
            else { patterns.append("\\b" + NSRegularExpression.escapedPattern(for: word)) }
        }
        let starts = patterns.compactMap { try? Regex($0).ignoresCase() }
        func mentions(_ text: String) -> Bool { starts.count == patterns.count && starts.allSatisfy { text.contains($0) } }
        var named: [HelpHit] = [], inside: [HelpHit] = []
        for chapter in chapters {
            var heading = chapter.title, body = "", found: String?
            func close() {
                let title = heading
                if mentions(title) {
                    named.append(HelpHit(chapter: chapter.id, chapterTitle: chapter.title, heading: title, line: nil))
                } else if let found {
                    inside.append(HelpHit(chapter: chapter.id, chapterTitle: chapter.title, heading: title, line: PaletteMatcher.line(in: found, matching: query)))
                }
                found = nil
            }
            // All the words in one paragraph, not scattered over a section.
            func paragraph() {
                if found == nil, !body.isEmpty, mentions(body) { found = body }
                body = ""
            }
            for line in chapter.markdown.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).dropFirst() {
                if line.isEmpty { paragraph() }
                else if line.hasPrefix("#"), let text = line.split(separator: " ", maxSplits: 1).last, line.prefix(while: { $0 == "#" }).count <= 4 {
                    paragraph()
                    close()
                    heading = String(text)
                } else { body += line + " " }
            }
            paragraph()
            close()
        }
        // Sections named after the words, then a few that only mention them.
        return Array((named + inside.prefix(3)).prefix(limit))
    }

    /// Without the marks of the Markdown it was written in.
    nonisolated static func unmarked(_ line: String) -> String {
        line.replacingOccurrences(of: #"[*`]+|^[-#>\s]+|^\d+\.\s+"#, with: "", options: .regularExpression)
    }

    func helpItem(_ hit: HelpHit) -> PaletteItem {
        let app = app
        return PaletteItem("help-\(hit.chapter)-\(hit.heading)", hit.heading, subtitle: hit.heading == hit.chapterTitle ? "Developer guide" : hit.chapterTitle, line: hit.line.map(Self.unmarked),
                           icon: "questionmark.circle", group: .help, effect: .run { app.navigate(to: "/doc#" + hit.chapter) })
    }
}
