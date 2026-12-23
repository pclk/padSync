import AppKit
import PadData
import PadModel

/// What → offers on notebooks and folders, and what typing a whole instruction does.
extension PaletteModel {
    // MARK: Notebooks and folders

    func itemActions(_ item: MacLibraryModel.Item) -> [PaletteItem] {
        let app = app, id = item.id
        func action(_ key: String, _ title: String, _ icon: String, shortcut: String? = nil, words: String = "", destructive: Bool = false, _ effect: PaletteItem.Effect) -> PaletteItem {
            PaletteItem(key, title, icon: icon, shortcut: shortcut, group: .commands, words: words, destructive: destructive, effect: effect)
        }
        var out: [PaletteItem] = []
        if let book = item.notebook {
            out.append(action("open", "Open", "arrow.right", .run { app.openNotebook(id) }))
            out.append(action("ipad", "Open on the iPad", "ipad.landscape", .quiet { app.openOnIPad(notebook: id, section: nil) }))
            if app.cards.snapshot.reviewCards.contains(where: { $0.notebookId == id }) {
                out.append(action("review", "Review its cards", "rectangle.on.rectangle.angled", .run { app.reviewDeck(id) }))
            }
            out.append(action("export", "Export as PDF…", "arrow.down.doc", words: "save", .run { app.exportNotebooksVectorPDF([id]) }))
            out.append(action("shelf", book.onShelf ? "Take off the Books shelf" : "Put on the Books shelf", "books.vertical", .quiet {
                let undo = app.library.setShelf([id], !book.onShelf)
                app.tell(book.onShelf ? "Took “\(book.title)” off the Books shelf" : "Put “\(book.title)” on the Books shelf", undo: undo)
            }))
        } else {
            out.append(action("open", "Open", "arrow.right", .run { app.currentFolderId = id; app.route = .library }))
            out.append(action("new", "New notebook here…", "plus", .run { app.currentFolderId = id; app.route = .library; app.libraryDialog = .newNotebook(under: id) }))
        }
        out.append(action("rename", "Rename…", "pencil", words: "title name", .stay { $0.pushRename(item) }))
        out.append(action("move", "Move to…", "folder", words: "file", .stay { $0.pushMove([id]) }))
        out.append(action("show", "Show in the library", "rectangle.grid.2x2", words: "reveal folder", .run {
            app.currentFolderId = app.library.parentOf(item)
            app.route = item.notebook?.onShelf == true ? .books : .library
            app.librarySelection = [id]
        }))
        out.append(action("copy-name", "Copy its name", "doc.on.doc", .quiet {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(item.name, forType: .string)
        }))
        if case .folder(let folder) = item {
            if folder.archivedAt != nil {
                out.append(action("unarchive", "Unarchive", "archivebox", words: "bring back restore", .quiet { app.archive([item], false) }))
            } else if !app.library.snapshot.archivedIds.contains(id) {
                out.append(action("archive", "Archive", "archivebox", words: "hide finished semester", .quiet { app.archive([item], true) }))
            }
        }
        out.append(action("delete", "Delete", "trash", words: "remove bin", destructive: true, .quiet { app.deleteItems([id]) }))
        return out
    }

    func manyActions(_ items: [MacLibraryModel.Item]) -> [PaletteItem] {
        let app = app, ids = items.map(\.id), books = items.filter { !$0.isFolder }.map(\.id)
        var out = [PaletteItem("move", "Move to…", icon: "folder", group: .commands, effect: .stay { $0.pushMove(ids) })]
        out.append(PaletteItem("group", "Put in a new folder…", icon: "folder.badge.plus", group: .commands, effect: .stay { model in
            model.ask("New folder", prompt: "Folder name…", .init(note: "Holds the \(ids.count) selected items.", button: "Create folder") { name in
                model.finish(showing: false) {
                    if let made = app.library.group(ids, name: name, under: app.currentFolderId) { app.tell("Made “\(name)” with \(made.count) items", undo: made.undo) }
                }
            })
        }))
        if !books.isEmpty { out.append(PaletteItem("export", "Export as one PDF…", icon: "arrow.down.doc", group: .commands, effect: .run { app.exportNotebooksVectorPDF(books) })) }
        if items.allSatisfy(\.isFolder), items.allSatisfy({ !app.library.snapshot.archivedIds.contains($0.id) }) {
            out.append(PaletteItem("archive", "Archive", icon: "archivebox", group: .commands, words: "hide finished semester", effect: .quiet { app.archive(items, true) }))
        }
        out.append(PaletteItem("delete", "Delete", icon: "trash", group: .commands, destructive: true, effect: .quiet { app.deleteItems(ids) }))
        return out
    }

    func pushRename(_ item: MacLibraryModel.Item) {
        let app = app
        ask("Rename", prompt: item.isFolder ? "Folder name…" : "Notebook title…", .init(note: "Now “\(item.name)”", initial: item.name, button: "Rename") { [weak self] name in
            self?.finish(showing: false) { app.renameItem(item, to: name) }
        })
    }

    func pushMove(_ ids: [String]) {
        let app = app
        push("Move to", prompt: "Which folder?", typed: { [weak self] name in
            guard self?.liveFolders.contains(where: { $0.name.caseInsensitiveCompare(name) == .orderedSame }) != true else { return [] }
            return [PaletteItem("typed-folder", "New folder “\(name)”", subtitle: "Makes it here and moves in", icon: "folder.badge.plus", group: .commands, words: name, weight: -30, effect: .quiet {
                if let made = app.library.group(ids, name: name, under: app.library.items(ids).first.map(app.library.parentOf) ?? "") { app.tell("Moved to the new folder “\(name)”", undo: made.undo) }
            })]
        }) { [weak self] in self?.destinations(for: ids) ?? [] }
    }

    private func destinations(for ids: [String]) -> [PaletteItem] {
        let app = app, items = app.library.items(ids)
        var out: [PaletteItem] = []
        if !app.library.movable(items, to: "").isEmpty {
            out.append(PaletteItem("to-top", "Top level of Library", icon: "books.vertical", group: .commands, words: "root none home", effect: .quiet { app.moveItems(ids, to: "") }))
        }
        return out + liveFolders.filter { !app.library.movable(items, to: $0.id).isEmpty }.map { folder in
            PaletteItem("to-\(folder.id)", folder.name, subtitle: folder.courseCode ?? app.library.location(.folder(folder)), icon: folder.courseCode == nil ? "folder" : "graduationcap", group: .commands,
                        effect: .quiet { app.moveItems(ids, to: folder.id) })
        }
    }

    // MARK: Whole instructions

    /// Rows for "page 12", "new notebook Week 7 in Linear Algebra", "move to Archive"…
    func typedItems() -> [PaletteItem] {
        guard let phrase = PaletteLanguage.parse(text) else { return [] }
        let app = app
        func typed(_ key: String, _ title: String, _ icon: String, subtitle: String? = nil, weight: Double = 0, preview: PaletteItem.Preview? = nil, _ effect: PaletteItem.Effect) -> PaletteItem {
            PaletteItem("typed-" + key, title, subtitle: subtitle, icon: icon, group: .typed, weight: weight, preview: preview, effect: effect)
        }
        switch phrase {
        case .page(let n):
            guard let notebook = app.currentNotebook, notebook.sections.indices.contains(n - 1) else { return [] }
            let page = notebook.sections[n - 1]
            return [typed("page", "Go to page \(n)", "number", subtitle: page.title == "Page \(n)" ? notebook.title : page.title, preview: .page(notebook: notebook.notebookId, index: n - 1),
                          .run { notebook.ask(.visit(page.id)) })]
        case .create(let kind, let rest):
            return create(kind, rest, typed: typed)
        case .move(let place):
            let ids = subjects()
            guard let first = app.library.items(ids).first else { return [] }
            let name = ids.count == 1 ? "“\(first.name)”" : "\(ids.count) items"
            return folders(matching: place).filter { !app.library.movable(app.library.items(ids), to: $0.id).isEmpty }.prefix(3).enumerated().map { i, folder in
                typed("move-\(folder.id)", "Move \(name) to \(folder.name)", "folder", weight: Double(-i), .quiet { app.moveItems(ids, to: folder.id) })
            }
        case .rename(let name):
            guard let item = app.library.items(subjects()).first, subjects().count == 1 else { return [] }
            return [typed("rename", "Rename “\(item.name)” to “\(name)”", "pencil", .quiet { app.renameItem(item, to: name) })]
        }
    }

    /// What "it" is: the library's selection, or the notebook you're in.
    private func subjects() -> [String] {
        if let notebook = app.currentNotebook { return [notebook.notebookId] }
        return app.showsListScreen ? app.librarySelection.sorted() : []
    }

    /// Folders that fit a name, best first; "library" and "top level" are the top.
    func folders(matching place: String) -> [(id: String, name: String)] {
        if ["library", "top level", "the library", "top"].contains(place.lowercased()) { return [("", "the top level")] }
        let words = PaletteMatcher.Query(place)
        guard !words.isEmpty else { return [] }
        return liveFolders.compactMap { folder in
            PaletteMatcher.score(words, .init(folder.name, extra: folder.courseCode ?? "")).map { (folder, $0) }
        }.sorted { $0.1 > $1.1 }.map { ($0.0.id, $0.0.name) }
    }

    private func create(_ kind: PaletteLanguage.Kind, _ rest: String,
                        typed: (String, String, String, String?, Double, PaletteItem.Preview?, PaletteItem.Effect) -> PaletteItem) -> [PaletteItem] {
        let app = app
        guard !rest.isEmpty else { return [] }
        switch kind {
        case .notebook, .folder:
            let (title, place) = PaletteLanguage.place(in: rest) { self.folders(matching: $0).first }
            guard !title.isEmpty else { return [] }
            let here = app.currentNotebook.flatMap { app.library.item($0.notebookId) }.map(app.library.parentOf) ?? app.currentFolderId
            let folder = place?.id ?? here
            let subtitle = "in " + (place?.name ?? (here.isEmpty ? "the top level" : app.library.folderName(here)))
            if kind == .notebook {
                return [typed("notebook", "Create the notebook “\(title)”", "plus", subtitle, 0, nil, .run { app.makeNotebook(title, in: folder) })]
            }
            return [typed("folder", "Create the folder “\(title)”", "folder.badge.plus", subtitle, 0, nil, .quiet { app.makeFolder(title, in: folder) })]
        case .course:
            let code = NewCourseDialog.suggestCode(rest)
            guard NewCourseDialog.codeOK(code) else { return [] }
            return [typed("course", "Create the course “\(rest)”", "graduationcap", "Files go in ~/padSync/Courses/\(code)", 0, nil, .run {
                app.attempt { app.showCourse(try app.library.createCourse(name: rest, code: code, under: ""), panel: "Overview") }
            })]
        case .card:
            let (text, place) = PaletteLanguage.place(in: rest) { self.deck(named: $0) }
            let card = PaletteLanguage.card(text)
            guard !card.front.isEmpty, let deck = place ?? defaultDeck() else { return [] }
            let effect: PaletteItem.Effect = card.back.isEmpty ? .stay { model in
                model.ask("New card", prompt: "The answer…", .init(note: card.front, button: "Add to \(deck.title)") { back in
                    model.finish(showing: false) { app.makeCard(front: card.front, back: back, deck: deck) }
                })
            } : .quiet { app.makeCard(front: card.front, back: card.back, deck: deck) }
            return [typed("card", "Add the card “\(String(card.front.prefix(80)))”" + (card.back.isEmpty ? "…" : ""), "rectangle.badge.plus", "to \(deck.title)", 0,
                          card.back.isEmpty ? nil : .card(front: card.front, back: card.back, note: deck.title), effect)]
        case .chat:
            guard let place = askPlace() else { return [] }
            return [typed("chat", "Start a chat: “\(rest)”", "sparkles", place.what, 0, nil, .run { place.send(rest) })]
        }
    }

    private func deck(named name: String) -> LibraryNotebook? {
        let words = PaletteMatcher.Query(name)
        let best = liveBooks.compactMap { book in PaletteMatcher.score(words, .init(book.title, extra: app.library.location(.notebook(book)))).map { (book, $0) } }
        return best.max { $0.1 < $1.1 }?.0
    }

    private func defaultDeck() -> LibraryNotebook? {
        let map = app.library.snapshot.notebookMap
        return app.currentNotebook.flatMap { map[$0.notebookId] } ?? map[app.cards.deckNotebookId] ?? app.library.continueNotebooks(limit: 1).first
    }

    // MARK: Asking the AI

    struct AskPlace {
        /// What is sent, and to which model.
        let what: String
        let send: @MainActor (String) -> Void
    }

    /// Where a question goes: the chat of what you're looking at.
    func askPlace() -> AskPlace? {
        let app = app
        func to(_ what: String, _ chat: MacChatModel?) -> String { what + " to " + (chat.map(modelName) ?? "the AI") }
        if let notebook = app.currentNotebook {
            let scope = notebook.chat.contextScope
            let what = switch scope {
            case .none: "Sends only your words"
            case .wholeNotebook: "Sends all of “\(notebook.title)”"
            case .screen: "Sends what's on screen in “\(notebook.title)”"
            default: "Sends \(scope.rawValue.lowercased()) of “\(notebook.title)”"
            }
            return AskPlace(what: to(what, notebook.chat)) { question in
                notebook.showChatPanel = true
                Task { await notebook.chat.ask(question) }
            }
        }
        if case .cards = app.route {
            return AskPlace(what: to("Sends the deck “\(app.deckName(app.cards.deckNotebookId))”", app.cardChat)) { app.askInCards($0) }
        }
        let course: LibraryFolder? = if case .sources = app.route { app.sources.selectedCourse } else { app.library.course(around: app.currentFolderId) }
        if let course {
            return AskPlace(what: to("Sends the file list of \(course.name)", app.sources.chat)) { question in
                app.openSources(courseId: course.id)
                app.sources.chat.contextScope = .activePage
                app.sources.request = .chat
                Task { await app.sources.chat.ask(question) }
            }
        }
        if let book = app.library.continueNotebooks(limit: 1).first {
            let chat = app.notebookModel(for: book.id).chat
            return AskPlace(what: to("Sends only your words, in the chat of “\(book.title)”,", chat)) { question in
                let notebook = app.notebookModel(for: book.id), chat = notebook.chat
                notebook.showChatPanel = true
                app.openNotebook(book.id)
                // For this question only: the next one, asked in the chat, sees the page again.
                let scope = chat.contextScope
                chat.contextScope = .none
                Task {
                    await chat.ask(question)
                    if chat.contextScope == .none { chat.contextScope = scope }
                }
            }
        }
        return nil
    }

    func askItems() -> [PaletteItem] {
        let words = text
        guard words.count >= 2, app.store.sync.status != .localOnly else { return [] }
        var out: [PaletteItem] = []
        let short = words.count > 60 ? String(words.prefix(60)) + "…" : words
        if let place = askPlace() {
            out.append(PaletteItem("ask-ai", "Ask AI: “\(short)”", subtitle: place.what, icon: "sparkles", shortcut: "⌘Return", group: .ask, effect: .run { place.send(words) }))
        }
        if words.split(whereSeparator: \.isWhitespace).count >= 2 {
            out.append(PaletteItem("ask-plan", "Do this with AI: “\(short)”", subtitle: "It proposes steps. Nothing changes until you approve.", icon: "wand.and.stars", group: .ask, effect: .stay { $0.startPlan(words) }))
        }
        // An instruction ("file all week 3 notebooks") is for the second; a question for the first.
        if out.count == 2, PaletteLanguage.isInstruction(words) { out.reverse() }
        return out
    }

    /// ⌘Return, whatever is highlighted.
    func askNow() {
        guard levels.isEmpty, text.count >= 2, let item = askItems().first(where: { $0.id == "ask-ai" }) else { return submit() }
        run(item)
    }
}

// MARK: - The app's side

extension MacAppModel {
    /// Runs a change and says what went wrong, if it did.
    func attempt(_ work: () throws -> Void) {
        do { try work() } catch { tell(error.localizedDescription) }
    }

    func openPage(notebook: String, section: String) {
        if let open = currentNotebook, open.notebookId == notebook { open.ask(.visit(section)) } else { openNotebook(notebook, sectionId: section) }
    }

    /// One deck: a notebook, a course (all its notebooks) or, with "", everything.
    func reviewDeck(_ id: String) {
        navigate(to: Self.cardPath(tab: "review", deck: id, card: nil))
    }

    nonisolated static func cardPath(tab: String, deck: String, card: String?) -> String {
        var path = URLComponents()
        path.path = "/cards"
        path.queryItems = [URLQueryItem(name: "tab", value: tab)] + (deck.isEmpty ? [] : [URLQueryItem(name: "notebook", value: deck)])
            + (card.map { [URLQueryItem(name: "card", value: $0)] } ?? [])
        return path.string ?? "/cards"
    }

    func deckName(_ id: String) -> String {
        id.isEmpty ? "All notebooks" : library.snapshot.notebookMap[id]?.title ?? library.snapshot.folderMap[id]?.name ?? "Deck"
    }

    /// Where a chat lives, or nil when that place is gone.
    func chatPlace(_ scope: String) -> String? {
        if scope == "sources" { return "Sources" }
        if scope.hasPrefix("cards:") { return "Cards · " + deckName(String(scope.dropFirst(6))) }
        return library.snapshot.notebookMap[scope]?.title
    }

    func updateChat(_ id: String, _ patch: [String: JSONValue], done: String, title: String, back: [String: JSONValue]? = nil) {
        Task {
            do {
                _ = try await MacChatClient().updateThread(id: id, patch: patch)
                var undo: (@MainActor () -> Void)?
                if let back { undo = { Task { _ = try? await MacChatClient().updateThread(id: id, patch: back) } } }
                tell("\(done) “\(title)”", undo: undo)
            } catch { tell("Couldn't change the chat. " + error.localizedDescription) }
        }
    }

    func decide(_ card: ReviewCard, _ status: String) {
        attempt {
            try cards.decide(card, status: status)
            let cards = cards
            tell(status == "approved" ? "Approved the card" : "Excluded the card", undo: { _ = try? cards.undoDecision() })
        }
    }

    // MARK: Library

    func moveItems(_ ids: [String], to folder: String) {
        guard let moved = library.move(ids, to: folder) else { return tell("Already there") }
        let what = moved.moved.count == 1 ? "“\(moved.moved[0].name)”" : "\(moved.moved.count) items"
        tell("Moved \(what) to \(folder.isEmpty ? "the top level" : library.folderName(folder))", undo: moved.undo)
    }

    func deleteItems(_ ids: [String]) {
        let items = library.items(ids)
        guard !items.isEmpty else { return }
        // Leave what is going away first: its page or its folder.
        if let open = currentNotebook, ids.contains(open.notebookId) { goBack() }
        if let gone = items.first(where: { $0.isFolder && Library.isWithin(currentFolderId, $0.id, folders: library.snapshot.folderMap) }), !currentFolderId.isEmpty {
            currentFolderId = library.parentOf(gone)
        }
        guard let undo = library.delete(ids) else { return tell("Couldn't delete it") }
        librarySelection.subtract(ids)
        tell(items.count == 1 ? "Deleted “\(items[0].name)”" : "Deleted \(items.count) items", undo: undo)
    }

    func renameItem(_ item: MacLibraryModel.Item, to name: String) {
        let library = library, old = item.name, id = item.id, folder = item.isFolder
        guard name != old else { return }
        func rename(_ name: String) throws { if folder { try library.renameFolder(id: id, name: name) } else { try library.renameNotebook(id: id, title: name) } }
        attempt {
            try rename(name)
            tell("Renamed “\(old)” to “\(name)”", undo: { try? rename(old) })
        }
    }

    func archive(_ items: [MacLibraryModel.Item], _ on: Bool) {
        guard let undo = setArchived(items.map(\.id), on) else { return }
        tell((on ? "Archived " : "Unarchived ") + (items.count == 1 ? "“\(items[0].name)”" : "\(items.count) folders"), undo: undo)
    }

    func restoreDeleted(_ item: MacLibraryModel.DeletedItem) {
        let library = library
        attempt {
            try library.setDeleted(id: item.id, deleted: false)
            tell("Restored “\(item.name)”", undo: { try? library.setDeleted(id: item.id, deleted: true) })
        }
    }

    func makeNotebook(_ title: String, in folder: String) {
        let library = library
        attempt {
            let id = try library.createNotebook(title: title, paper: library.lastPaper(), pages: 1, folderId: folder)
            openNotebook(id)
            tell("Created “\(title)”", undo: { [weak self] in
                if self?.currentNotebook?.notebookId == id { self?.goBack() }
                _ = library.delete([id])
            })
        }
    }

    func makeFolder(_ name: String, in folder: String) {
        let library = library
        attempt {
            let id = try library.createFolder(name: name, parentId: folder)
            tell("Created the folder “\(name)”", undo: { _ = library.delete([id]) })
        }
    }

    func makeCard(front: String, back: String, deck: LibraryNotebook) {
        let cards = cards
        attempt {
            let id = try cards.createCard(notebookId: deck.id, front: front, back: back)
            tell("Added a card to “\(deck.title)”", undo: { try? cards.remove(id) })
        }
    }

    // MARK: Courses

    func reveal(_ url: URL, open: Bool) {
        guard FileManager.default.fileExists(atPath: url.path) else { return tell("That file isn't on this Mac") }
        if open { NSWorkspace.shared.open(url) } else { NSWorkspace.shared.activateFileViewerSelecting([url]) }
    }

    private func course(_ request: [String: Any], done: String, failed: String) {
        Task {
            do {
                _ = try await webController.materials(request)
                sources.materialsRevision += 1
                tell(done)
            } catch { tell(failed + ". " + error.localizedDescription) }
        }
    }

    func scan(_ course: LibraryFolder) {
        self.course(["action": "scan", "courseId": course.id], done: "Scanning \(course.name) for new files", failed: "Couldn't scan \(course.name)")
    }

    func course(_ id: String, command: String, done: String) {
        course(["action": "command", "courseId": id, "note": command], done: done, failed: "Couldn't change the run")
    }

    func cancelJob(_ id: String, course: String) {
        Task {
            do {
                try await MacChatClient().cancelJob(jobId: id)
                tell("Cancelled the run for \(course)")
            } catch { tell("Couldn't cancel the run. " + error.localizedDescription) }
        }
    }

    func process(_ course: LibraryFolder, _ files: [MacSourcesModel.SourceItem]) {
        let picked = Dictionary(files.map { ($0.id, $0.fingerprint) }, uniquingKeysWith: { a, _ in a })
        self.course(["action": "processFiles", "courseId": course.id, "files": picked], done: "Processing \(files.count) file\(files.count == 1 ? "" : "s") in \(course.name)", failed: "Couldn't start")
    }

    func practise(_ course: LibraryFolder, op: String, args: [String: Any], title: String) {
        showCourse(course.id, panel: "Study")
        var request = args
        request["action"] = "workspace"
        request["op"] = "tool:" + op
        request["courseId"] = course.id
        self.course(request, done: "\(title) requested. It opens from Study when it's ready.", failed: "Couldn't start")
    }

    // MARK: The rest

    func showSetting(_ section: String, _ title: String? = nil) {
        settingsSection = section
        settingsDestination = title
        route = .settings
    }

    func syncNow() {
        settings.syncNow()
        tell("Syncing")
    }

    var syncLine: String {
        switch store.sync.status {
        case .synced, .idle: "Everything is synced"
        case .syncing: "Syncing…"
        case .offline: "Offline. Changes are kept on this Mac"
        case .needsLogin: "Sign in to sync"
        case .localOnly: "Kept on this Mac only"
        case .error: "Can't sync right now"
        }
    }

    /// The cards' chat, shown and ready with the deck's cards, then asked.
    func askInCards(_ question: String) {
        let scope = "cards:" + cards.deckNotebookId
        let chat = cardChat.flatMap { $0.scopeId == scope ? $0 : nil } ?? MacChatModel(scopeId: scope)
        cardChat = chat
        setCardChat(true)
        Task {
            // The panel hands the chat its cards as it appears.
            for _ in 0..<60 where chat.contextProvider == nil { try? await Task.sleep(for: .milliseconds(50)) }
            await chat.ask(question)
        }
    }

    /// Asks the iPad to open a page. It opens when the iPad's padSync is on, or next comes on within a few minutes.
    func openOnIPad(notebook: String, section: String?, offset: Double = 0) {
        let row = OpenRequest.row(device: store.database.device, notebook: notebook, section: section, offset: offset)
        attempt {
            try store.database.save([row])
            store.sync.requestSync(after: 0, reason: "open on iPad")
            tell("Sent “\(library.snapshot.notebookMap[notebook]?.title ?? "the notebook")” to the iPad")
        }
    }
}

extension MacLibraryModel {
    /// The course a folder is in, itself included.
    func course(around folder: String) -> LibraryFolder? {
        var at = snapshot.folderMap[folder], seen = Set<String>()
        while let here = at, seen.insert(here.id).inserted {
            if here.courseCode != nil { return here }
            at = here.folderId.flatMap { snapshot.folderMap[$0] }
        }
        return nil
    }
}
