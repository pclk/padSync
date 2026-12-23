import AppKit
import GRDB
import PadData
import PadModel

/// Every row ⌘K has at hand, made when it opens. Order matters only with nothing typed.
extension PaletteModel {
    func rootItems() -> [PaletteItem] {
        hereItems() + answerItems() + routineItems() + placeItems() + createItems() + commandItems()
            + libraryItems() + courseItems() + deckItems() + settingItems() + deletedItems()
    }

    // MARK: - This screen

    private func hereItems() -> [PaletteItem] {
        var out: [PaletteItem] = []
        switch app.route {
        case .notebook: if let notebook = app.currentNotebook { out += notebookItems(notebook) }
        case .cards: out += cardItems()
        case .sources: if let course = app.sources.selectedCourse { out += courseCommands(course, group: .here) }
        case .library, .books: out += selectionItems()
        case .chats, .archive, .deleted, .settings, .guide, .web: break
        }
        return out
    }

    private func notebookItems(_ notebook: MacNotebookModel) -> [PaletteItem] {
        let app = app, id = notebook.notebookId
        func here(_ key: String, _ title: String, _ icon: String, subtitle: String? = nil, shortcut: String? = nil, words: String = "", checked: Bool = false,
                  hidden: Bool = false, step: Bool = false, effect: PaletteItem.Effect) -> PaletteItem {
            PaletteItem("nb-" + key, title, subtitle: subtitle, icon: icon, shortcut: shortcut, group: .here, words: "notebook page " + words, weight: 6, checked: checked, hidden: hidden, step: step, effect: effect)
        }
        var out: [PaletteItem] = []
        if !notebook.sections.isEmpty {
            out.append(here("page", "Go to page…", "number", subtitle: notebook.activePage.map { "On \($0.index + 1) of \(notebook.sections.count)" }, words: "jump number", effect: .stay { $0.pushPages(notebook) }))
            out.append(here("find", MacCommand.find.title, "text.magnifyingglass", shortcut: MacCommand.find.shortcut, words: "search", effect: .run { notebook.findPages += 1 }))
            out.append(here("follow", notebook.followIPad ? "Stop following iPad" : "Follow iPad", "ipad.landscape", words: "scroll resume", hidden: notebook.followIPad && !notebook.iPadRecentlyActive, effect: .run {
                if notebook.followIPad { notebook.followIPad = false } else { notebook.ask(.follow) }
            }))
            out.append(here("chat", notebook.showChatPanel ? "Hide the chat" : "Show the chat", "bubble.right", shortcut: MacCommand.chat.shortcut, words: "panel ai", effect: .run { notebook.showChatPanel.toggle() }))
            if let page = notebook.activePage {
                out.append(here("ipad", "Open this page on the iPad", "ipad.and.arrow.forward", words: "send handoff", effect: .quiet {
                    app.openOnIPad(notebook: id, section: page.id, offset: notebook.innerOffset(page.id))
                }))
            }
            out.append(here("copy", "Copy page as image", "doc.on.doc", words: "png picture clipboard screenshot", effect: .run { Task { await notebook.copySectionPNGToClipboard(sectionId: notebook.activeSectionId) } }))
            out.append(here("fit", "Fit width", "arrow.left.and.right", words: "zoom", checked: notebook.fitsWidth, hidden: true, effect: .run { notebook.ask(.fitWidth) }))
            out.append(here("actual", "Actual size", "1.magnifyingglass", shortcut: "⌘0", words: "zoom 100", hidden: true, effect: .run { notebook.fitsWidth = false; notebook.zoom = 1 }))
            if notebook.editor.available {
                out.append(here("text", "Add text box…", "character.textbox", words: "type note insert", hidden: true, effect: .run { notebook.editor.addText() }))
                out.append(here("picture", "Insert image…", "photo", words: "add picture", hidden: true, effect: .run { notebook.editor.choosePicture() }))
                out.append(here("paste", "Paste onto page", "doc.on.clipboard", words: "clipboard insert", hidden: true, effect: .run { notebook.editor.paste() }))
            }
            out.append(here("export", MacCommand.export.title, "arrow.down.doc", shortcut: MacCommand.export.shortcut, words: "save", hidden: true, effect: .run { app.exportNotebookVectorPDF(id) }))
        }
        out += chatItems(notebook.chat, group: .here) { notebook.showChatPanel = true }
        if let item = app.library.item(id) {
            out += itemActions(item).filter { ["rename", "move", "delete", "review"].contains($0.id) }.map { action in
                PaletteItem("nb-" + action.id, action.title.replacingOccurrences(of: "…", with: " this notebook…"), icon: action.icon, group: .here, words: "notebook", weight: 6,
                            destructive: action.destructive, hidden: true, effect: action.effect)
            }
        }
        out.append(here("write", "Write on this Mac…", "pencil", words: "editor draw", hidden: true, effect: .run { app.openWeb("/notebook?id=\(id)", title: "Write on this Mac") }))
        return out
    }

    /// The conversation beside what you're looking at.
    private func chatItems(_ chat: MacChatModel, group: PaletteItem.Group, show: @escaping @MainActor () -> Void) -> [PaletteItem] {
        func item(_ key: String, _ title: String, _ icon: String, subtitle: String? = nil, words: String = "", hidden: Bool = true, effect: PaletteItem.Effect) -> PaletteItem {
            PaletteItem("chat-" + key, title, subtitle: subtitle, icon: icon, group: group, words: "chat ai " + words, weight: 6, hidden: hidden, effect: effect)
        }
        var out = [
            item("new", "New chat", "square.and.pencil", words: "conversation start", hidden: false, effect: .run { show(); chat.startNewThread() }),
            item("model", "Change model…", "cpu", subtitle: modelName(chat), words: "use switch opus sonnet gpt gemini claude codex", effect: .stay { $0.pushModels(chat, show: show) }),
            item("context", "Change what the chat sees…", "doc.text.viewfinder", subtitle: chat.contextScope.rawValue, words: "context pages selection screen whole notebook", effect: .stay { $0.pushContext(chat, show: show) }),
            item("voice", chat.dialogue.active ? "Stop talking with the AI" : "Talk with the AI", chat.dialogue.active ? "mic.slash" : "mic", words: "voice dialogue speak start microphone", effect: .run { show(); chat.toggleDialogue() }),
        ]
        let efforts = chat.catalog.first { $0.agent == chat.selectedAgent && $0.model == chat.selectedModel }?.efforts ?? []
        for effort in efforts {
            out.append(item("effort-" + effort, "\(Self.effortName(effort)) effort", "gauge.with.dots.needle.33percent", subtitle: chat.selectedEffort == effort ? "Now" : nil, words: "thinking reasoning use", effect: .run { show(); chat.selectedEffort = effort }))
        }
        for choice in chat.catalog {
            out.append(item("use-" + choice.id, "Use \(choice.label.components(separatedBy: " · ").last ?? choice.label)", "cpu", subtitle: choice.label.components(separatedBy: " · ").first, words: "model switch " + choice.model, effect: .run { show(); chat.choose(choice) }))
        }
        if chat.isStreaming { out.append(item("stop", "Stop the reply", "stop.circle", words: "cancel", effect: .run { Task { await chat.stopActiveTurn() } })) }
        if let turn = chat.turns.last?["turn"]?.int, !chat.isStreaming {
            out.append(item("again", "Answer the last question again…", "arrow.clockwise", words: "regenerate retry", effect: .stay { model in
                model.push(.init(title: "Answer again", kind: .confirm(.init(icon: "arrow.clockwise", message: "Sends the last question of this chat to \(model.modelName(chat)) again. Its answer replaces the one there.", button: "Answer again") {
                    model.finish(showing: true) { show(); Task { await chat.regenerate(turnNumber: Int(turn)) } }
                })))
            }))
        }
        if let thread = chat.selectedThread {
            out.append(item("pin", thread.pinned ? "Unpin this chat" : "Pin this chat", "pin", effect: .run { Task { await chat.togglePinSelected() } }))
            out.append(item("copy", "Copy conversation as Markdown", "doc.on.doc", words: "transcript export markdown", effect: .run {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(chat.exportTranscriptMarkdown(), forType: .string)
            }))
        }
        return out
    }

    func modelName(_ chat: MacChatModel) -> String {
        chat.catalog.first { $0.agent == chat.selectedAgent && $0.model == chat.selectedModel && ($0.account.isEmpty || chat.selectedAccount.isEmpty || $0.account == chat.selectedAccount) }?.label
            ?? (chat.selectedModel.isEmpty ? chat.selectedAgent.capitalized : chat.selectedModel)
    }

    static func effortName(_ effort: String) -> String { effort == "xhigh" ? "Extra high" : effort.capitalized }

    private func pushModels(_ chat: MacChatModel, show: @escaping @MainActor () -> Void) {
        push("Model", prompt: "Choose a model…") {
            chat.catalog.map { choice in
                let current = choice.agent == chat.selectedAgent && choice.model == chat.selectedModel
                return PaletteItem("use-" + choice.id, choice.label, icon: "cpu", group: .commands, words: choice.model, checked: current, effect: .run { show(); chat.choose(choice) })
            }
        }
    }

    private func pushContext(_ chat: MacChatModel, show: @escaping @MainActor () -> Void) {
        let scopes: [MacChatModel.ContextScope] = app.currentNotebook?.chat === chat ? [.activePage, .screen, .above, .below, .wholeNotebook, .none] : [.activePage, .none]
        push("What the chat sees", prompt: "Choose what to send…") {
            scopes.map { scope in
                let title = self.app.currentNotebook?.chat === chat || scope == .none ? scope.rawValue : chat.scopeId == "sources" ? "Course files" : "Cards"
                return PaletteItem("context-" + scope.id, title, icon: scope == .none ? "bubble.left" : "doc.text", group: .commands, checked: chat.contextScope == scope, effect: .run { show(); chat.contextScope = scope })
            }
        }
    }

    func pushPages(_ notebook: MacNotebookModel) {
        guard let book = app.library.snapshot.notebookMap[notebook.notebookId] else { return }
        push(notebook.title, prompt: "Page number or title…") { [weak self] in
            guard let self else { return [] }
            return notebook.sections.map { page in
                self.pageItem(page.id, title: page.title == "Page \(page.index + 1)" ? "" : page.title, notebook: book, index: page.index)
            }
        }
    }

    private func cardItems() -> [PaletteItem] {
        let app = app, cards = app.cards
        func here(_ key: String, _ title: String, _ icon: String, subtitle: String? = nil, words: String = "", effect: PaletteItem.Effect) -> PaletteItem {
            PaletteItem("cards-" + key, title, subtitle: subtitle, icon: icon, group: .here, words: "cards " + words, weight: 6, effect: effect)
        }
        var out = [here("new", "New card…", "plus", words: "add create", effect: .run { cards.request = .newCard })]
        if app.cardsTab == .approve, cards.decision != nil {
            out.append(here("undo", "Undo the last decision", "arrow.uturn.backward", words: "approve exclude", effect: .run { app.attempt { _ = try cards.undoDecision() } }))
        }
        if app.cardsTab == .review, cards.lastUndo != nil {
            out.append(here("undo-answer", "Undo the last answer", "arrow.uturn.backward", words: "grade again", effect: .run { app.attempt { try cards.undoLastAnswer() } }))
        }
        out.append(here("deck", "Choose a deck…", "rectangle.stack", subtitle: app.deckName(cards.deckNotebookId), words: "review one", effect: .stay { model in
            model.push("Decks", prompt: "Choose a deck…") { model.decks(everything: true) }
        }))
        out.append(here("chat", app.cardChatVisible ? "Hide the chat" : "Show the chat", "bubble.right", words: "ai", effect: .run { app.setCardChat(!app.cardChatVisible) }))
        out.append(here("settings", "Review settings…", "slider.horizontal.3", words: "target recall new a day", effect: .run { cards.request = .settings }))
        if let chat = app.cardChat { out += chatItems(chat, group: .here) { app.setCardChat(true) } }
        return out
    }

    private func selectionItems() -> [PaletteItem] {
        let ids = app.librarySelection.sorted(), items = app.library.items(ids)
        guard !items.isEmpty else { return [] }
        if items.count == 1 { return itemActions(items[0]).map { relabel($0, "“\(items[0].name)”") } }
        return manyActions(items).map { relabel($0, "\(items.count) selected") }
    }

    private func relabel(_ action: PaletteItem, _ subtitle: String) -> PaletteItem {
        PaletteItem("sel-" + action.id, action.title, subtitle: subtitle, icon: action.icon, shortcut: action.shortcut, group: .here, words: "selection", weight: 6, destructive: action.destructive, effect: action.effect)
    }

    // MARK: - Answers

    /// What people ask for as often as they go there: what's due, what's next, what's running.
    private func answerItems() -> [PaletteItem] {
        let app = app
        var out: [PaletteItem] = []
        if let last = app.lastUndo, Date.now.timeIntervalSince(last.at) < 300 {
            out.append(PaletteItem("undo", "Undo: " + last.receipt.message, icon: "arrow.uturn.backward", group: .answers, matching: "Undo", words: "revert take back", weight: 14, effect: .quiet { app.undoLast() }))
        }
        func answer(_ key: String, _ title: String, _ icon: String, subtitle: String? = nil, words: String, hidden: Bool = false, effect: PaletteItem.Effect) {
            out.append(PaletteItem("now-" + key, title, subtitle: subtitle, icon: icon, group: .answers, words: words, weight: 14, hidden: hidden, effect: effect))
        }
        for job in app.sources.jobs where job.running {
            let course = app.library.snapshot.folderMap[job.courseId]
            let progress = job.progressTotal.flatMap { total in total > 0 ? "\(job.progressDone ?? 0) of \(total)" : nil }
            answer("job-" + job.id, job.runningLabel, "gearshape.2", subtitle: [course?.name, progress].compactMap { $0 }.joined(separator: " · "), words: "running jobs activity progress status",
                   effect: .run { app.showCourse(job.courseId, panel: "Activity") })
        }
        if app.sources.jobs.allSatisfy({ !$0.running }) {
            answer("job-none", "No jobs running", "gearshape.2", words: "running jobs activity progress status", hidden: true, effect: .run { app.openSources() })
        }
        let snapshot = app.cards.snapshot
        if snapshot.loaded {
            let now = MacCardsModel.clock()
            let counts = Cards.queue(snapshot.reviewCards, states: snapshot.schedules, now: now, newPerDay: app.cards.newPerDay,
                                     introducedToday: Cards.introducedToday(snapshot.schedules.values, now: now)).counts
            let title = counts.due + counts.fresh == 0 ? "No cards due" : counts.due == 0 ? "\(counts.fresh) new card\(counts.fresh == 1 ? "" : "s") today" : "\(counts.due) card\(counts.due == 1 ? "" : "s") due"
            answer("due", title, "rectangle.on.rectangle.angled", subtitle: counts.due > 0 && counts.fresh > 0 ? "and \(counts.fresh) new" : nil, words: "cards due review how many", hidden: counts.due + counts.fresh == 0,
                   effect: .run { app.reviewDeck("") })
            let waiting = snapshot.reviewCards.filter(\.needsApproval).count
            if waiting > 0 {
                answer("approve", "\(waiting) card\(waiting == 1 ? "" : "s") to approve", "tray", words: "cards approve pending waiting", effect: .run { app.navigate(to: "/cards?tab=approve") })
            }
        }
        let exams = nextExams
        if let exam = exams.first {
            answer("exam", exam.countdown(from: .now), "calendar", subtitle: [app.library.snapshot.folderMap[exam.courseId]?.name, exam.when].compactMap { $0 }.joined(separator: " · "),
                   words: "next exam test quiz midterm final when date", hidden: exam.date.timeIntervalSinceNow > 21 * 86_400, effect: .stay { model in
                       model.push("Exams and quizzes") {
                           model.nextExams.map { exam in
                               PaletteItem("exam-\(exam.courseId)-\(exam.title)", exam.countdown(from: .now), subtitle: [app.library.snapshot.folderMap[exam.courseId]?.name, exam.when].compactMap { $0 }.joined(separator: " · "),
                                           icon: "calendar", group: .answers, effect: .run { app.showCourse(exam.courseId, panel: "Overview") })
                           }
                       }
                   })
        } else {
            answer("exam-none", "No exam dates known", "calendar", subtitle: "They come from each course's files", words: "next exam test quiz midterm final when date", hidden: true, effect: .run { app.openSources() })
        }
        if let id = app.library.ipadNotebookId, let book = app.library.snapshot.notebookMap[id], !app.library.isArchived(book), app.currentNotebook?.notebookId != id {
            // Its name finds the notebook itself; "ipad" finds this.
            let same = bookItem(book)
            out.append(PaletteItem("now-ipad", book.title, subtitle: "Open on your iPad", icon: "ipad.landscape", group: .answers, matching: "Open on iPad", words: "ipad now current", weight: 14,
                                   preview: same.preview, inside: same.inside, actions: same.actions, effect: same.effect))
        }
        for course in app.library.snapshot.courses {
            let files = MacSourcesModel.pendingFiles(app.sources.sourcesByCourse[course.id] ?? [])
            if files.count > 0 {
                answer("files-" + course.id, "\(files.count) course file\(files.count == 1 ? "" : "s") waiting", "tray.and.arrow.down", subtitle: "\(course.name) · \(files.reasons.joined(separator: ", "))", words: "new files process", hidden: true,
                       effect: .run { app.showCourse(course.id, panel: "Pipeline") })
            }
        }
        answer("sync", app.syncLine, "arrow.triangle.2.circlepath", words: "sync status up to date offline", hidden: app.store.sync.status != .offline && app.store.sync.status != .error, effect: .quiet { app.syncNow() })
        return out
    }

    // MARK: - Places

    private func placeItems() -> [PaletteItem] {
        let app = app
        func go(_ key: String, _ title: String, _ icon: String, subtitle: String? = nil, shortcut: String? = nil, words: String = "", hidden: Bool = false, inside: PaletteItem.Inside? = nil, _ run: @escaping @MainActor () -> Void) -> PaletteItem {
            PaletteItem("go-" + key, title, subtitle: subtitle, icon: icon, shortcut: shortcut, group: .go, words: words, weight: 4, hidden: hidden, step: true, inside: inside, effect: .run(run))
        }
        var out = [
            go("library", "Library", "books.vertical", shortcut: "⌘1", words: "home notebooks") { app.currentFolderId = ""; app.route = .library },
            go("cards", "Cards", "rectangle.on.rectangle.angled", subtitle: "Review", shortcut: "⌘2", words: "flashcards deck study",
               inside: .init(title: "Cards", cards: true) { [weak self] in self?.decks(everything: true) ?? [] }) { app.reviewDeck("") },
            go("approve", "To approve", "tray", subtitle: "Cards", shortcut: "⌘3", words: "pending inbox") { app.navigate(to: "/cards?tab=approve") },
            go("browse", "Browse cards", "list.bullet.rectangle", subtitle: "Cards", words: "list all") { app.navigate(to: "/cards?tab=cards") },
            go("chats", "Chats", "bubble.left.and.bubble.right", words: "conversations ai", inside: .init(title: "Chats", chats: true) { [] }) { app.route = .chats },
            go("books", "Books", "book", words: "shelf reading epub") { app.route = .books },
            go("sources", "Sources", "doc.on.doc", subtitle: "Course files and jobs", words: "pipeline") { app.openSources() },
            go("settings", "Settings", "gearshape", shortcut: "⌘,", words: "preferences options", inside: .init(title: "Settings") { [weak self] in self?.settingItems() ?? [] }) { app.route = .settings },
            go("deleted", "Recently deleted", "trash", words: "bin restore", inside: .init(title: "Recently deleted") { [weak self] in self?.deletedItems() ?? [] }) { app.route = .deleted },
            go("help", "Help and developer documentation", "questionmark.circle", words: "guide docs", inside: nil) { app.navigate(to: "/doc") },
        ]
        if !app.library.snapshot.archived.isEmpty {
            out.append(go("archive", "Archive", "archivebox", words: "archived old finished semester", inside: .init(title: "Archive", notebooks: archivedBooks) { [weak self] in
                self.map { model in model.app.library.snapshot.archived.map(model.folderItem) } ?? []
            }) { app.route = .archive })
        }
        if app.canGoBack { out.append(go("back", "Back", "chevron.left", shortcut: "⌘[", words: "previous", hidden: true) { app.goBack() }) }
        if app.canGoForward { out.append(go("forward", "Forward", "chevron.right", shortcut: "⌘]", words: "next", hidden: true) { app.goForward() }) }
        return out
    }

    // MARK: - Making and doing

    private func createItems() -> [PaletteItem] {
        let app = app, folder = app.currentFolderId
        func item(_ key: String, _ title: String, _ icon: String, subtitle: String? = nil, shortcut: String? = nil, words: String = "", _ run: @escaping @MainActor () -> Void) -> PaletteItem {
            PaletteItem("new-" + key, title, subtitle: subtitle, icon: icon, shortcut: shortcut, group: .commands, words: "create add make " + words, weight: 3, effect: .run(run))
        }
        return [
            item("notebook", "New notebook…", "plus", subtitle: "or type “new notebook Week 7 in …”", shortcut: "⌘N") { app.route = .library; app.libraryDialog = .newNotebook(under: folder) },
            item("folder", "New folder…", "folder.badge.plus") { app.route = .library; app.libraryDialog = .folderName(under: folder, group: nil) },
            item("course", "New course…", "graduationcap", words: "module class") { app.route = .library; app.libraryDialog = .newCourse(under: "") },
            item("card", "New card…", "rectangle.badge.plus", subtitle: "or type “new card front | back”", words: "flashcard") { app.navigate(to: "/cards?tab=cards"); app.cards.request = .newCard },
        ]
    }

    private func commandItems() -> [PaletteItem] {
        let app = app, bridge = AppDelegate.shared?.bridge
        func item(_ key: String, _ title: String, _ icon: String, subtitle: String? = nil, shortcut: String? = nil, words: String = "", hidden: Bool = true, checked: Bool = false, step: Bool = false, effect: PaletteItem.Effect) -> PaletteItem {
            PaletteItem("do-" + key, title, subtitle: subtitle, icon: icon, shortcut: shortcut, group: .commands, words: words, weight: 2, checked: checked, hidden: hidden, step: step, effect: effect)
        }
        var out: [PaletteItem] = []
        for command in MacCommand.allCases where command.enabled(app) && ![.find, .chat].contains(command) {
            if command == .export, app.currentNotebook != nil { continue }
            out.append(item(command.rawValue, command.title, command.icon, shortcut: command.shortcut, words: command.words, hidden: command != .importFiles, step: command == .resume || command == .sidebar, effect: .run { command.run(app) }))
        }
        out.append(item("sync", "Sync now", "arrow.triangle.2.circlepath", subtitle: app.syncLine, words: "refresh update pull", step: true, effect: .quiet { app.syncNow() }))
        for look in MacSettingsModel.AppearancePreference.allCases {
            out.append(item("look-" + look.rawValue.lowercased(), look == .system ? "Match the system's light or dark" : "\(look.rawValue) appearance", look == .dark ? "moon" : look == .light ? "sun.max" : "circle.lefthalf.filled",
                            words: "theme mode light dark", checked: app.settings.appearance == look, step: true, effect: .quiet { app.settings.appearance = look }))
        }
        if let bridge {
            if bridge.status?.installed == true {
                out.append(item("bridge", "Restart AI on this Mac", "arrow.clockwise.circle", subtitle: bridge.status?.summary.first, words: "bridge fix broken stuck", effect: .quiet { bridge.restartBridge(); app.tell("Restarting AI on this Mac") }))
            }
            out.append(item("setup", "Set up AI on this Mac…", "brain", words: "bridge token install", effect: .run { bridge.setUp() }))
            if FileManager.default.fileExists(atPath: Bridge.logURL.path) {
                out.append(item("log", "View diagnostic log", "doc.plaintext", words: "bridge error debug", effect: .quiet { bridge.openLog() }))
            }
        }
        out.append(item("shortcuts", "Keyboard shortcuts", "keyboard", shortcut: "⌘/", words: "keys help", hidden: false, effect: .run { app.shortcutsOpen = true }))
        out.append(item("resync", "Re-download everything…", "icloud.and.arrow.down", words: "sync recovery repair missing", effect: .run { app.showSetting("account", "Sync recovery") }))
        return out
    }

    // MARK: - Library

    /// Archived folders and what's inside them stay out of ⌘K. Tab on the Archive looks in there.
    var liveFolders: [LibraryFolder] {
        let archived = app.library.snapshot.archivedIds
        return app.library.snapshot.folders.filter { !archived.contains($0.id) }
    }
    var liveBooks: [LibraryNotebook] { app.library.byRecency().filter { !app.library.isArchived($0) } }
    private var nextExams: [MacSourcesModel.Exam] {
        let archived = app.library.snapshot.archivedIds
        return app.sources.nextExams(from: .now).filter { !archived.contains($0.courseId) }
    }
    var archivedBooks: Set<String> { Set(app.library.snapshot.notebooks.filter(app.library.isArchived).map(\.id)) }

    /// The notebooks Tab searches in a folder: without the archived ones, unless the folder is archived itself.
    private func inside(_ folder: String) -> Set<String> {
        let all = app.library.notebooks(within: folder)
        return app.library.snapshot.archivedIds.contains(folder) ? all : all.subtracting(archivedBooks)
    }

    private func libraryItems() -> [PaletteItem] {
        let documents = app.sources.weekDocuments
        var out = app.library.continueNotebooks(limit: 5).map { bookItem($0, documents: documents).moved(to: .recent) }
        out += liveFolders.filter { $0.courseCode == nil }.map(folderItem)
        out += liveBooks.map { bookItem($0, documents: documents, hidden: true) }
        return out
    }

    func bookItem(_ book: LibraryNotebook, documents: [String: (course: LibraryFolder, page: MacWeekPage)] = [:], hidden: Bool = false) -> PaletteItem {
        let app = app
        let item = MacLibraryModel.Item.notebook(book)
        // "linear algebra week 5 lesson" finds the page whatever its notebook is called.
        let words = documents[book.id].map { "\($0.course.name) \($0.course.courseCode ?? "") \($0.page.name) \($0.page.kind == .reference ? "reference" : "")" } ?? ""
        return PaletteItem("n-\(book.id)", book.title, subtitle: book.onShelf ? "Book" : app.library.location(item), icon: book.onShelf ? "book" : book.isExam ? "timer" : "doc.text",
                           group: .notebooks, words: words + (book.onShelf ? "" : " notebook"), weight: documents[book.id] == nil ? 0 : 5, hidden: hidden, step: true, preview: .notebook(id: book.id),
                           inside: .init(title: book.title, notebooks: [book.id], cards: true) { [weak self] in self?.pagesInside(book) ?? [] },
                           actions: { [weak self] in self?.itemActions(item) ?? [] }, effect: .run { app.openNotebook(book.id) })
    }

    /// A notebook's pages by number, for Tab. Its words are looked up as you type.
    private func pagesInside(_ book: LibraryNotebook) -> [PaletteItem] {
        if let open = app.currentNotebook, open.notebookId == book.id {
            return open.sections.map { pageItem($0.id, title: $0.title == "Page \($0.index + 1)" ? "" : $0.title, notebook: book, index: $0.index) }
        }
        let rows = (try? app.store.database.writer.read { db -> [(id: String, title: String)] in
            let order = try Self.pageOrder(db, notebooks: [book.id])
            return try Row.fetchAll(db, sql: "SELECT id, coalesce(json_extract(data, '$.title'), '') AS title FROM entity WHERE notebookId = ? AND kind = 'section' AND deleted = 0", arguments: [book.id])
                .map { (id: $0["id"] as String, title: $0["title"] as String) }.sorted { (order[$0.id] ?? 0) < (order[$1.id] ?? 0) }
        }) ?? []
        return rows.enumerated().map { pageItem($1.id, title: $1.title, notebook: book, index: $0) }
    }

    private func folderItem(_ folder: LibraryFolder) -> PaletteItem {
        let app = app, item = MacLibraryModel.Item.folder(folder)
        return PaletteItem("f-\(folder.id)", folder.name, subtitle: app.library.location(item), icon: "folder", group: .notebooks, words: "folder", hidden: true, step: true,
                           inside: .init(title: folder.name, notebooks: inside(folder.id)) { [weak self] in self?.contents(of: folder.id) ?? [] },
                           actions: { [weak self] in self?.itemActions(item) ?? [] }, effect: .run { app.currentFolderId = folder.id; app.route = .library })
    }

    private func contents(of folder: String) -> [PaletteItem] {
        let documents = app.sources.weekDocuments, books = inside(folder), archived = app.library.snapshot.archivedIds.contains(folder)
        // A course in the Archive is one more folder there: its own rows are for courses in use.
        return app.library.folders(in: folder).filter { $0.courseCode == nil || archived }.map(folderItem)
            + app.library.snapshot.notebooks.filter { books.contains($0.id) }.map { bookItem($0, documents: documents) }
    }

    func deletedItems() -> [PaletteItem] {
        let app = app
        return app.library.snapshot.deleted.map { item in
            PaletteItem("deleted-\(item.id)", "Restore “\(item.name)”", subtitle: "Deleted " + PadDate.short(Date(timeIntervalSince1970: Double(item.deletedAt) / 1000)), icon: item.isFolder ? "folder" : "arrow.uturn.backward",
                        group: .deleted, words: "bin trash undelete recover", hidden: true, effect: .quiet { app.restoreDeleted(item) })
        }
    }

    // MARK: - Courses

    private func courseItems() -> [PaletteItem] {
        app.library.snapshot.courses.flatMap { course in
            [courseItem(course)] + courseParts(course)
        }
    }

    private func courseItem(_ course: LibraryFolder) -> PaletteItem {
        let app = app, id = course.id
        return PaletteItem("f-\(id)", course.name, subtitle: course.courseCode, icon: "graduationcap", group: .courses, words: "course module", weight: 8, hidden: true, step: true,
                           inside: .init(title: course.name, notebooks: inside(id), cards: true) { [weak self] in
                               guard let self else { return [] }
                               return self.courseParts(course) + self.contents(of: id) + self.courseCommands(course, group: .commands)
                           },
                           actions: { [weak self] in
                               guard let self else { return [] }
                               return self.courseCommands(course, group: .commands) + self.itemActions(.folder(course))
                           }, effect: .run { app.showCourse(id, panel: "Overview") })
    }

    /// A course's tabs, weeks, topics and files.
    private func courseParts(_ course: LibraryFolder) -> [PaletteItem] {
        let app = app, id = course.id
        let name = "\(course.name) \(course.courseCode ?? "")"
        let materials = app.sources.materials[id] ?? .init()
        var out: [PaletteItem] = []
        let panels: [(String, String, String)] = [("Overview", "Overview", "home notebooks"), ("Pipeline", "Course files and weeks", "sources update"), ("Activity", "Run history", "activity jobs"), ("Review", "Material review", "approve changes"),
                                                  ("Study", "Study tools", "practice print offline workbook reference sheet"), ("Topics", "Topics", "concepts"), ("Settings", "Course settings", "options models")]
        for (panel, title, words) in panels {
            out.append(PaletteItem("course-\(id)-\(panel)", title, subtitle: course.name, icon: "graduationcap", group: .courses, words: name + " " + words, hidden: true, step: true, effect: .run { app.showCourse(id, panel: panel) }))
        }
        var weeks = Set(materials.weeks.map(\.id))
        weeks.formUnion(materials.topics.compactMap { $0.week.map(Int.init) })
        for week in weeks.sorted() where week > 0 {
            let topic = materials.weeks.first { $0.id == week }?.label ?? materials.topics.first { $0.week == Int64(week) }?.label ?? ""
            out.append(PaletteItem("week-\(id)-\(week)", "Week \(week)" + (topic.isEmpty || topic == "Week \(week)" ? "" : " · " + topic), subtitle: course.name + " · files", icon: "calendar", group: .courses, words: name + " week \(week)", hidden: true, step: true,
                                   effect: .run { app.openSources(courseId: id); app.sources.request = .week(week) }))
        }
        for topic in materials.topics {
            let when = topic.week.map { "Week \($0)" }
            out.append(PaletteItem("topic-\(id)-\(topic.id)", topic.label, subtitle: [course.name, when].compactMap { $0 }.joined(separator: " · "), icon: "tag", group: .topics, words: "topic concept", hidden: true,
                                   actions: { [weak self] in self?.practice(course, topic: topic) ?? [] }, effect: .run { app.showCourse(id, panel: "Topics") }))
        }
        for file in app.sources.sourcesByCourse[id] ?? [] { out.append(fileItem(file, course: course)) }
        out += practice(course, topic: nil)
        return out
    }

    private func fileItem(_ file: MacSourcesModel.SourceItem, course: LibraryFolder) -> PaletteItem {
        let app = app
        let local = course.courseCode.map { MacSourcesModel.localFileURL(courseCode: $0, relativePath: file.path) }
        let states = ["new": "New", "changed": "Changed", "failed": "Failed", "processed": "Processed"]
        let state = states[file.state] ?? file.state.capitalized
        let open: @MainActor () -> Void = { app.openSources(courseId: course.id); app.sources.request = .file(file.id) }
        return PaletteItem("file-\(file.id)", file.name, subtitle: "\(course.name) · \(state)", icon: file.previewKind.icon, group: .files, words: file.path + " file source " + (course.courseCode ?? ""), hidden: true, step: true,
                           preview: .text(title: file.name, body: [file.path, state, ByteCountFormatter.string(fromByteCount: file.sizeBytes, countStyle: .file)].joined(separator: "\n")),
                           actions: {
            var out = [PaletteItem("open", "Preview", icon: "eye", group: .commands, effect: .run(open))]
            if let local {
                out.append(PaletteItem("finder", "Show in Finder", icon: "folder", group: .commands, effect: .quiet { app.reveal(local, open: false) }))
                out.append(PaletteItem("app", "Open in its own app", icon: "arrow.up.forward.app", group: .commands, effect: .quiet { app.reveal(local, open: true) }))
            }
            if file.needsProcessing {
                out.append(PaletteItem("process", "Process this file…", icon: "gearshape.2", group: .commands, effect: .stay { $0.confirmProcessing(course, [file]) }))
            }
            return out
        }, effect: .run(open))
    }

    /// What a course can do. The palette's own steps say what runs before anything uses the AI.
    private func courseCommands(_ course: LibraryFolder, group: PaletteItem.Group) -> [PaletteItem] {
        let app = app, id = course.id
        let running = app.sources.runningJob(courseId: id)
        let pending = (app.sources.sourcesByCourse[id] ?? []).filter(\.needsProcessing)
        func item(_ key: String, _ title: String, _ icon: String, words: String = "", destructive: Bool = false, effect: PaletteItem.Effect) -> PaletteItem {
            PaletteItem("run-\(key)-\(id)", title, subtitle: course.name, icon: icon, group: group, words: (course.courseCode ?? "") + " course " + words, weight: group == .here ? 6 : 1, destructive: destructive, hidden: group != .here && group != .commands, effect: effect)
        }
        var out: [PaletteItem] = []
        if let running {
            if running.kind != "scan" {
                let paused = running.status == "paused" || running.activity.yes("paused")
                out.append(item("pause", paused ? "Resume the run" : "Pause the run", paused ? "play" : "pause", words: "job pipeline", effect: .quiet { app.course(id, command: paused ? "/resume" : "/pause", done: paused ? "Resuming \(course.name)" : "Pausing \(course.name) after this step") }))
            }
            out.append(item("cancel", "Cancel the run…", "xmark.circle", words: "stop job pipeline", destructive: true, effect: .stay { model in
                model.push(.init(title: "Cancel the run", kind: .confirm(.init(icon: "xmark.circle", message: "Stops “\(running.runningLabel)” for \(course.name). Pages already published stay.", button: "Cancel the run") {
                    model.finish(showing: false) { app.cancelJob(running.id, course: course.name) }
                })))
            }))
            out.append(item("activity", "Show the run", "list.bullet.rectangle", words: "activity progress", effect: .run { app.showCourse(id, panel: "Activity") }))
        } else {
            out.append(item("scan", "Scan folder", "arrow.triangle.2.circlepath", words: "folder refresh check", effect: .quiet { app.scan(course) }))
            if !pending.isEmpty {
                out.append(item("process", "Process \(pending.count) waiting file\(pending.count == 1 ? "" : "s")…", "gearshape.2", words: "new update run pipeline", effect: .stay { $0.confirmProcessing(course, pending) }))
            }
        }
        if let code = course.courseCode, let folder = try? MacSourcesModel.courseDirectory(code) {
            out.append(item("folder", "Open the files in Finder", "folder", words: "sources", effect: .quiet { app.reveal(folder, open: true) }))
        }
        out.append(item("ask", "Ask about its files…", "bubble.left", words: "chat ai", effect: .run { app.openSources(courseId: id); app.sources.request = .chat }))
        return out
    }

    func confirmProcessing(_ course: LibraryFolder, _ files: [MacSourcesModel.SourceItem]) {
        let app = app
        push(.init(title: "Process files", kind: .confirm(.init(icon: "gearshape.2",
            message: "Your Mac's AI reads \(files.count == 1 ? "this file" : "these \(files.count) files") and updates \(course.name)'s pages and cards, with the models set for the course.",
            lines: files.prefix(6).map(\.name) + (files.count > 6 ? ["and \(files.count - 6) more"] : []), button: "Start") { [weak self] in
                self?.finish(showing: true) {
                    app.showCourse(course.id, panel: "Pipeline")
                    app.process(course, files)
                }
            })))
    }

    /// Practice made by the AI. Each says what it writes first; the notebook opens from Study when it's ready.
    private func practice(_ course: LibraryFolder, topic: MacSourcesModel.Topic?) -> [PaletteItem] {
        let app = app, id = course.id
        func item(_ key: String, _ title: String, _ icon: String, words: String, op: String, args: [String: Any], what: String) -> PaletteItem {
            PaletteItem("practice-\(key)-\(id)" + (topic.map { "-" + $0.id } ?? ""), title, subtitle: topic?.label ?? course.name, icon: icon, group: .practice, words: "\(course.name) \(course.courseCode ?? "") practise test " + words, hidden: topic == nil, effect: .stay { model in
                model.push(.init(title: title, kind: .confirm(.init(icon: icon, message: what + " It uses your Mac's AI and opens from \(course.name) › Study when it's ready.", button: "Start") {
                    model.finish(showing: true) { app.practise(course, op: op, args: args, title: title) }
                })))
            })
        }
        if let topic {
            return [
                item("own", "Try a problem", "pencil", words: "exercise question", op: "own", args: ["section": topic.id], what: "Writes one problem on “\(topic.label)” for you to work."),
                item("diagnostic", "Run a diagnostic", "stethoscope", words: "check gaps weak", op: "diagnostic", args: ["section": topic.id], what: "Writes a few short questions on “\(topic.label)” to find what's missing."),
                item("transfer", "Try a new setting", "shuffle", words: "transfer apply", op: "transfer", args: ["section": topic.id], what: "Writes a problem that uses “\(topic.label)” somewhere unfamiliar."),
            ]
        }
        let topics = app.sources.materials[id]?.topics ?? []
        var out = [
            item("exam", "Practice exam", "doc.questionmark", words: "mock paper", op: "exam", args: ["mode": "practice"], what: "Writes a practice exam for \(course.name) in the format saved under Study."),
            item("mock", "Timed mock exam", "timer", words: "practice paper", op: "exam", args: ["mode": "timed-mock"], what: "Writes a mock exam for \(course.name) in the format saved under Study, with its clock."),
            item("weak", "Practise weak spots", "target", words: "gaps mistakes conversations", op: "practice", args: [:], what: "Writes practice on what your chats about \(course.name) showed you're unsure of."),
        ]
        if !topics.isEmpty {
            for (key, title, icon) in [("own", "Try a problem…", "pencil"), ("diagnostic", "Run a diagnostic…", "stethoscope")] {
                out.append(PaletteItem("practice-pick-\(key)-\(id)", title, subtitle: course.name, icon: icon, group: .practice, words: "\(course.courseCode ?? "") practise exercise topic", hidden: true, effect: .stay { model in
                    model.push(title.replacingOccurrences(of: "…", with: ""), prompt: "On which topic?") {
                        topics.compactMap { topic in
                            guard let action = model.practice(course, topic: topic).first(where: { $0.id.hasPrefix("practice-\(key)-") }) else { return nil }
                            return PaletteItem(action.id, topic.label, subtitle: topic.week.map { "Week \($0)" }, icon: "tag", group: .topics, effect: action.effect)
                        }
                    }
                }))
            }
        }
        return out
    }

    // MARK: - Decks

    private func deckItems() -> [PaletteItem] { decks(everything: false) }

    /// Decks with cards in them: each notebook, and each course as one.
    func decks(everything: Bool) -> [PaletteItem] {
        let app = app
        let live = app.cards.snapshot.reviewCards.filter { $0.status != "excluded" }
        let counts = Dictionary(grouping: live, by: \.notebookId).mapValues(\.count)
        func deck(_ id: String, _ title: String, _ count: Int, _ words: String, icon: String) -> PaletteItem {
            PaletteItem("deck-\(id)", everything ? title : "Review \(title)", subtitle: "\(count) card\(count == 1 ? "" : "s")", icon: icon, group: .practice, words: words + " cards deck flashcards study", weight: 2,
                        hidden: !everything, step: true, effect: .run { app.reviewDeck(id) })
        }
        var out: [PaletteItem] = everything ? [deck("", "All notebooks", live.count, "everything", icon: "rectangle.stack")] : []
        for course in app.library.snapshot.courses {
            let count = app.library.notebooks(within: course.id).reduce(0) { $0 + (counts[$1] ?? 0) }
            if count > 0 { out.append(deck(course.id, course.name, count, course.courseCode ?? "", icon: "graduationcap")) }
        }
        for book in liveBooks {
            if let count = counts[book.id] { out.append(deck(book.id, book.title, count, "", icon: "rectangle.on.rectangle.angled")) }
        }
        return out
    }

    // MARK: - Settings

    func settingItems() -> [PaletteItem] {
        let app = app
        var out: [PaletteItem] = []
        for section in MacSettingsView.sections {
            out.append(PaletteItem("set-" + section.id, section.title, subtitle: "Settings", icon: section.icon, group: .settings, words: section.keywords, hidden: true, step: true, effect: .run { app.showSetting(section.id) }))
            for title in MacSettingsView.settings[section.id] ?? [] {
                out.append(PaletteItem("set-\(section.id)-\(title)", title, subtitle: "Settings › \(section.title)", icon: section.icon, group: .settings, words: MacSettingsView.words(for: title), hidden: true, effect: .run { app.showSetting(section.id, title) }))
            }
        }
        for (title, words) in [("Target recall", "retention cards review"), ("New cards a day", "limit cards review daily")] {
            out.append(PaletteItem("set-cards-" + title, title, subtitle: "Cards › Review settings", icon: "slider.horizontal.3", group: .settings, words: words, hidden: true, effect: .run {
                app.reviewDeck(app.cards.deckNotebookId)
                app.cards.request = .settings
            }))
        }
        return out
    }
}

extension MacSourcesModel.PreviewKind {
    var icon: String {
        switch self {
        case .pdf: "doc.richtext"
        case .markdown, .text: "doc.plaintext"
        case .image: "photo"
        case .video: "film"
        case .audio: "waveform"
        case .other: "doc"
        }
    }
}
