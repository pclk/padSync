import PDFKit
import AppKit
import Foundation
import Observation
import PadData
import PadModel

/// Top-level route for the Native Mac Shell.
/// Web Mode and the optional writing editor use WebController.
enum MacRoute: Hashable {
    case library
    case books
    case archive
    case deleted
    case cards(MacCardsView.Tab)
    case notebook(id: String, sectionId: String?)
    case sources(courseId: String?)
    case settings
    case chats
    case guide(String)
    case web(path: String, title: String)

    /// Maps any `padsync://` or site path into the native shell's route.
    static func from(path: String) -> MacRoute {
        guard let comps = URLComponents(string: path) else { return .library }
        let pathname = comps.path
        let query = comps.queryItems ?? []
        switch pathname {
        case "/", "":
            return .library
        case "/cards":
            let tab = query.first { $0.name == "tab" }?.value
            switch tab {
            case "approve": return .cards(.approve)
            case "cards", "browse": return .cards(.browse)
            default: return .cards(.review)
            }
        case "/notebook":
            if let id = query.first(where: { $0.name == "id" })?.value, !id.isEmpty {
                let sec: String?
                if let frag = comps.fragment, frag.hasPrefix("section-") {
                    sec = String(frag.dropFirst("section-".count))
                } else {
                    sec = query.first(where: { $0.name == "section" })?.value
                }
                return .notebook(id: id, sectionId: sec)
            }
            return .library
        case "/sources":
            let cid = query.first(where: { $0.name == "course" })?.value
            return .sources(courseId: cid)
        case "/settings":
            return .settings
        case "/chats":
            return .chats
        case "/doc":
            return .guide(comps.fragment ?? "")
        default:
            return .web(path: path, title: "padSync")
        }
    }

    var webPath: String {
        switch self {
        case .library, .books, .archive, .deleted: return "/"
        case .cards(let tab):
            switch tab {
            case .review: return "/cards"
            case .approve: return "/cards?tab=approve"
            case .browse: return "/cards?tab=cards"
            }
        case .notebook(let id, let sec):
            return sec.map { "/notebook?id=\(id)#section-\($0)" } ?? "/notebook?id=\(id)"
        case .sources(let cid):
            return cid.map { "/sources?course=\($0)" } ?? "/sources"
        case .settings:
            return "/settings"
        case .chats:
            return "/chats"
        case .guide(let chapter): return "/doc" + (chapter.isEmpty ? "" : "#" + chapter)
        case .web(let path, _):
            return path
        }
    }
}

/// Shared `@Observable` application state for the Hybrid Native Mac Shell.
@MainActor @Observable
final class MacAppModel {
    let store: MacStore
    let library: MacLibraryModel
    let cards: MacCardsModel
    let settings: MacSettingsModel
    let sources: MacSourcesModel
    let today: MacTodayModel
    let thumbs: MacThumbnails
    let webController: WebController

    /// Where you are. A fresh window starts on the last place used on this Mac (H-025); web pages
    /// and notebooks that no longer exist fall back to the library.
    var route: MacRoute = .library {
        willSet {
            if case .notebook(let a, _) = route, case .notebook(let b, _) = newValue, a == b {
                if !restoring { future.removeAll() }
            } else if route != newValue && !restoring { record() }
        }
        didSet {
            if case .notebook(let id, let section?) = route {
                notebookModel(for: id).requestJump(section, offset: jumpOffset)
                jumpOffset = 0
            }
            persistRoute()
        }
    }

    var tool: MacTool?
    var parked = false
    var settingsSection = "account"
    var importRequested = 0
    var failedImports: [(url: URL, folder: String, reason: String)] = []
    var canResume: Bool { today.remote != nil || library.ipadNotebookId != nil }
    var currentNotebook: MacNotebookModel? {
        if case .notebook(let id, _) = route { return notebookModel(for: id) }
        return nil
    }
    var exportIDs: [String] {
        if case .notebook(let id, _) = route { return [id] }
        guard route == .library else { return [] }
        return library.items(librarySelection.sorted()).filter { !$0.isFolder }.map(\.id)
    }
    private var jumpOffset = 0.0
    private struct Visit {
        let route: MacRoute
        let folder: String
        let selection: Set<String>
        let deck: String
        let card: String?
        let chatVisible: Bool
        let thread: String?
        let index: Int
        let filter: String
        let course: String
        let panel: String
        let settings: String
    }
    private var past: [Visit] = []
    private var future: [Visit] = []
    private var restoring = false
    var canGoBack: Bool { !past.isEmpty || route != .library }
    var canGoForward: Bool { !future.isEmpty }

    private func visit() -> Visit {
        var destination = route
        if case .notebook(let id, let section) = route {
            destination = .notebook(id: id, sectionId: notebookCache[id]?.activeSectionId ?? section)
        }
        return Visit(route: destination, folder: currentFolderId, selection: librarySelection,
                     deck: cards.deckNotebookId, card: cards.selectedID, chatVisible: cardChatVisible, thread: cardThread ?? cardChat?.selectedThreadId, index: cards.approvalIndex,
                     filter: cards.approvalFilter, course: sources.selectedCourseId,
                     panel: sources.workspaceTab, settings: settingsSection)
    }

    private func record() {
        past.append(visit())
        if past.count > 80 { past.removeFirst() }
        future.removeAll()
    }

    private func restore(_ target: Visit?) {
        restoring = true
        defer { restoring = false }
        guard let target else { route = .library; return }
        if target.route == .library {
            currentFolderId = target.folder
            librarySelection = target.selection
        }
        if case .cards = target.route {
            cards.deckNotebookId = target.deck
            cards.selectedID = target.card
            cardChatVisible = target.chatVisible
            cardThread = target.thread
            cards.approvalFilter = target.filter
            cards.approvalIndex = target.index
        }
        if case .sources = target.route {
            sources.selectedCourseId = target.course
            sources.workspaceTab = target.panel
        }
        if target.route == .settings { settingsSection = target.settings }
        route = target.route
        settleCourse()
    }

    func leaveSettings() { goBack() }
    func goBack() {
        guard canGoBack else { return }
        future.append(visit())
        restore(past.popLast())
    }
    func goForward() {
        guard let next = future.popLast() else { return }
        past.append(visit())
        restore(next)
    }
    func persistRoute() {
        if case .web = route { return }
        Self.places.set(webPath, forKey: Self.lastRouteKey)
    }

    var webPath: String {
        if case .cards = route { return cardsPath(deck: cards.deckNotebookId, card: cards.selectedID, chat: cardChatVisible, thread: cardChatVisible ? cardThread ?? cardChat?.selectedThreadId : nil, requests: cardsTab == .approve && cards.approvalFilter == "requests") }
        return route.webPath
    }

    private func cardsPath(deck: String, card: String?, chat: Bool = false, thread: String? = nil, requests: Bool = false) -> String {
        var path = URLComponents()
        path.path = "/cards"
        var items = [URLQueryItem(name: "tab", value: requests || cardsTab == .approve ? "approve" : cardsTab == .browse ? "cards" : "review")]
        if !deck.isEmpty { items.append(URLQueryItem(name: "notebook", value: deck)) }
        if let card { items.append(URLQueryItem(name: "card", value: card)) }
        if chat { items.append(URLQueryItem(name: "chat", value: "1")) }
        if let thread { items.append(URLQueryItem(name: "thread", value: thread)) }
        if requests { items.append(URLQueryItem(name: "queue", value: "requests")) }
        path.queryItems = items
        return path.string ?? "/cards"
    }

    var cardChatVisible = false
    var cardThread: String?
    var cardChat: MacChatModel?

    func setCardChat(_ visible: Bool) {
        guard visible != cardChatVisible else { return }
        if visible { record() }
        cardChatVisible = visible
        cardThread = nil
        persistRoute()
    }

    static let lastRouteKey = "padsync.lastRoute"
    /// Where this Mac keeps your place: the last screen and the notebooks you opened. The unit tests and
    /// the Mac app check share the installed app's bundle id, so its preferences too. They keep their
    /// places in a suite of their own, or the next launch would open on a test's course.
    static let places: UserDefaults =
        AppDelegate.underTest || Server.testBase != nil ? UserDefaults(suiteName: "com.weiheng.padsync.mac.check") ?? .standard : .standard
    /// ⌘K and the ⌘/ shortcuts sheet (P-12).
    var paletteOpen = false {
        didSet {
            guard paletteOpen != oldValue else { return }
            if paletteOpen { palette.open() } else { palette.close() }
        }
    }
    @ObservationIgnored private(set) lazy var palette = PaletteModel(app: self)
    /// What ⌘K just did, at the foot of the window for a few seconds, and the last one that can be undone.
    var receipt: PaletteReceipt?
    @ObservationIgnored var lastUndo: (receipt: PaletteReceipt, at: Date)?
    /// The setting a ⌘K row or link means, once Settings shows its section.
    var settingsDestination: String?
    var shortcutsOpen = false
    /// The first-run setup (P-32), and Help → Set Up padSync….
    var showSetup = false
    var currentFolderId: String = "" {
        willSet {
            if !restoring && newValue != currentFolderId {
                if route == .library { record() }
                librarySelection.removeAll()
            }
        }
    }
    var cardsTab: MacCardsView.Tab {
        get { if case .cards(let tab) = route { return tab }; return .review }
        set { route = .cards(newValue) }
    }
    /// The library's open dialog; the sidebar opens New course and New folder here too.
    var libraryDialog: LibraryDialog?
    /// A second click on Library also leaves transient searches and the Recent browser.
    var libraryHomeRequest = UUID()
    /// The library's selection, kept while you visit a notebook and come back.
    var librarySelection: Set<String> = []

    @ObservationIgnored private var notebookCache: [String: MacNotebookModel] = [:]

    init(store: MacStore, webController: WebController) {
        self.store = store
        self.webController = webController
        self.library = MacLibraryModel(database: store.database, sync: store.sync, uploads: store.pdfUploads)
        self.cards = MacCardsModel(database: store.database, sync: store.sync)
        self.settings = MacSettingsModel(store: store)
        self.sources = MacSourcesModel(database: store.database)
        self.today = MacTodayModel(database: store.database, sync: store.sync)
        self.thumbs = MacThumbnails(store: store, maker: webController.artifacts)

        webController.onCourseJobs = { [weak self] in self?.sources.updateJobs($0) }
        sources.onFilesChanged = { [weak store] in store?.courseFilesChanged() }
        sources.chat.openCitation = { [weak self] in self?.openCitation($0) }
        let cards = self.cards
        cards.remote.socket = store.socket
        store.socket.onCards = { [weak cards] in cards?.remote.receive($0) }
        today.newPerDay = { cards.newPerDay }
        cards.notebooksInCourse = { [weak library] in library?.snapshot.folderMap[$0] == nil ? nil : library?.notebooks(within: $0) }

        settings.onChatSettingsChanged = { [weak self] in
            guard let self else { return }
            for chat in [self.sources.chat] + [self.cardChat].compactMap({ $0 }) + self.notebookCache.values.map(\.chat) {
                chat.applySettings(self.settings)
            }
        }
        store.onChatOrJobHint = { [weak self] msg in
            guard let self else { return }
            // Load the course collector without navigating away from the native window.
            if msg["courseRequest"] as? String == "mac" {
                Task { _ = try? await self.webController.materials(["action": "courseRequests"]) }
            }
            self.sources.chat.handleRoomHint(msg)
            self.cardChat?.handleRoomHint(msg)
            for nb in self.notebookCache.values {
                nb.chat.handleRoomHint(msg)
            }
        }
    }

    /// Puts the window back where it was last used (H-025). Called once the library has loaded, so a
    /// notebook or course that was deleted meanwhile falls back to the library.
    func restoreLastRoute() {
        guard route == .library, let path = Self.places.string(forKey: Self.lastRouteKey), path != "/" else { return }
        let next = MacRoute.from(path: path)
        if case .notebook(let id, _) = next, !library.snapshot.notebooks.contains(where: { $0.id == id }) { return }
        if case .sources(let id) = next, course(for: id) == nil { return }
        if case .web = next { return }
        navigate(to: path)
    }

    func navigate(to path: String) {
        if let url = URLComponents(string: path), presentNativeTool(url) { return }
        let next = MacRoute.from(path: path)
        if next == .library { currentFolderId = "" }
        if case .cards = next {
            let items = URLComponents(string: path)?.queryItems ?? []
            let showChat = items.contains { $0.name == "chat" && $0.value == "1" }
            let deck = items.first { $0.name == "notebook" }?.value ?? ""
            if route == next && (deck != cards.deckNotebookId || cardChatVisible != showChat) { record() }
            route = next
            if deck != cards.deckNotebookId { cardChat = nil }
            cards.deckNotebookId = deck
            cardChatVisible = showChat
            cardThread = items.first { $0.name == "thread" }?.value
            cards.approvalIndex = 0
            cards.approvalFilter = items.contains { $0.name == "queue" && $0.value == "requests" } ? "requests" : "pending"
            cards.selectedID = items.first { $0.name == "card" }?.value
            persistRoute()
            return
        }
        if case .sources(let cid) = next {
            sources.courseSetup = library.snapshot.folders.first { $0.id == cid && $0.courseCode == nil }
            if let cid, !cid.isEmpty, sources.courseSetup == nil { sources.selectedCourseId = cid }
            let panel = URLComponents(string: path)?.queryItems?.first { $0.name == "panel" }?.value
            switch panel {
            case "study": sources.workspaceTab = "Study"
            case "workspace": sources.workspaceTab = "Pipeline"
            case "materials", "review": sources.workspaceTab = "Review"
            case "orphans", "topics": sources.workspaceTab = "Topics"
            default: sources.workspaceTab = "Pipeline"
            }
        }
        route = next
        settleCourse()
    }

    /// The course an address means: the one it names, or the first when it names none.
    private func course(for id: String?) -> String? {
        guard let id, !id.isEmpty else { return library.snapshot.courses.first?.id }
        return library.snapshot.folderMap[id]?.courseCode == nil ? nil : id
    }

    /// A course page needs its course. Without one (a stale link, a course deleted on another device, no
    /// courses yet) the Library opens instead, as `/sources` does on the web. Back skips the missing page.
    func settleCourse() {
        guard case .sources(let id) = route, library.snapshot.loaded, sources.courseSetup == nil else { return }
        if let found = course(for: sources.selectedCourseId) ?? (id == nil ? course(for: nil) : nil) {
            sources.selectedCourseId = found
            return
        }
        let wasRestoring = restoring
        restoring = true
        defer { restoring = wasRestoring }
        currentFolderId = ""
        route = .library
    }

    func showCourse(_ id: String, panel: String) {
        if panel == "Overview" {
            currentFolderId = id
            route = .library
        } else if case .sources = route, sources.selectedCourseId == id {
            if panel != sources.workspaceTab { record() }
            sources.workspaceTab = panel
        } else {
            openSources(courseId: id)
            sources.workspaceTab = panel
        }
    }

    // MARK: Library actions. The grid, its footer, menus and keys, the sidebar and ⌘K all run these, so each one
    // leaves the same message and Undo (`tell`) wherever it started.

    private func named(_ items: [MacLibraryModel.Item], _ kind: String = "item") -> String {
        items.count == 1 ? "“\(items[0].name)”" : plural(items.count, kind)
    }

    func moveItems(_ ids: [String], to folder: String) {
        guard let r = library.move(ids, to: folder) else { return tell("Already there") }
        librarySelection.subtract(r.moved.map(\.id))
        tell("Moved \(named(r.moved)) to \(library.folderName(folder))", undo: r.undo)
    }

    func moveItemsUp(_ ids: [String]) {
        guard let r = library.moveUp(ids) else { return }
        librarySelection.subtract(r.moved.map(\.id))
        tell("Moved \(named(r.moved)) up to \(r.target.map(library.folderName) ?? "their parent folders")", undo: r.undo)
    }

    func archive(_ items: [MacLibraryModel.Item], _ on: Bool) {
        guard let undo = setArchived(items.map(\.id), on) else { return }
        tell("\(on ? "Archived" : "Unarchived") \(named(items, "folder"))", undo: undo)
    }

    /// Archives folders, or brings them back, without a word. An open folder that goes away gives way to the one above it.
    func setArchived(_ ids: [String], _ on: Bool) -> MacLibraryModel.Undo? {
        guard let undo = library.setArchived(ids, on) else { return nil }
        let folders = library.snapshot.folderMap
        if on, let gone = ids.first(where: { Library.isWithin(currentFolderId, $0, folders: folders) }) {
            currentFolderId = Library.folderOf(folders[gone]?.folderId, folders: folders)
        }
        librarySelection.subtract(ids)
        return undo
    }

    /// Deletes at once, with Undo, and keeps it in Recently deleted for 30 days (P-19): no dialog.
    func deleteItems(_ ids: [String]) {
        let all = library.items(ids)
        guard !all.isEmpty else { return }
        // Leave what is going away first: its page or its folder.
        if let open = currentNotebook, ids.contains(open.notebookId) { goBack() }
        if !currentFolderId.isEmpty, let gone = all.first(where: { $0.isFolder && Library.isWithin(currentFolderId, $0.id, folders: library.snapshot.folderMap) }) {
            currentFolderId = library.parentOf(gone)
        }
        guard let undo = library.delete(ids) else { return tell("Couldn't delete it") }
        librarySelection.subtract(ids)
        tell("Deleted \(named(all))", undo: undo)
    }

    func openSources(courseId: String? = nil) {
        sources.courseSetup = library.snapshot.folders.first { $0.id == courseId && $0.courseCode == nil }
        if let courseId, !courseId.isEmpty, sources.courseSetup == nil {
            sources.selectedCourseId = courseId
        }
        sources.workspaceTab = "Pipeline"
        route = .sources(courseId: courseId)
        settleCourse()
    }

    func openNotebook(_ id: String, sectionId: String? = nil, offset: Double = 0) {
        jumpOffset = offset
        library.markOpened(id)
        route = .notebook(id: id, sectionId: sectionId)
    }

    /// Opens a chat from the Chats list: its notebook, with that chat selected (P-49).
    func openChat(threadId: String, notebookId: String) {
        if notebookId == "sources" {
            openSources()
            if case .sources = route { sources.requestedChat = threadId }
            return
        }
        if notebookId.hasPrefix("cards:") {
            navigate(to: cardsPath(deck: String(notebookId.dropFirst(6)), card: nil, chat: true, thread: threadId))
            return
        }
        let notebook = notebookModel(for: notebookId)
        notebook.showChatPanel = true
        let chat = notebook.chat
        openNotebook(notebookId)
        Task { await chat.selectThread(threadId) }
    }

    var notice: String?

    func openCitation(_ anchor: JSONValue) {
        if anchor["kind"]?.string == "section", let id = anchor["notebookId"]?.string,
           case .notebook(let current, _) = route, current == id, let section = anchor["sectionId"]?.string,
           notebookModel(for: id).sections.contains(where: { $0.id == section }) {
            openNotebook(id, sectionId: section)
            return
        }
        tool = .source(anchor)
    }

    func resumeSession() {
        guard let session = today.remote, let id = session["notebookId"]?.string else {
            if let id = library.ipadNotebookId { openNotebook(id) }
            return
        }
        resume(session, id: id)
    }

    func resume(_ session: JSONValue, id: String) {
        let origin = route
        Task {
            let result = await today.resolveRemote(session, notebookExists: library.snapshot.notebooks.contains { $0.id == id })
            guard route == origin else { return }
            notice = Today.restoreNotice(result)
            guard let book = result["notebookId"]?.string else { return }
            openNotebook(book, sectionId: result["sectionId"]?.string, offset: result["offsetY"]?.jsNumber ?? 0)
            let notebook = notebookModel(for: book)
            notebook.restorePassage(result["passage"])
            notebook.lecture = MacRecording.anchor(result["lecture"])
            if let chat = result["chatThreadId"]?.string {
                notebook.showChatPanel = true
                await notebook.chat.selectThread(chat)
            }
        }
    }

    func openWeb(_ path: String, title: String = "padSync") {
        route = .web(path: path, title: title)
    }

    func notebookModel(for id: String) -> MacNotebookModel {
        if let existing = notebookCache[id] { return existing }
        // Keep at most 4 open notebook models cached in memory.
        if notebookCache.count >= 4, let first = notebookCache.keys.first {
            notebookCache.removeValue(forKey: first)
        }
        let created = MacNotebookModel(notebookId: id, store: store, artifactMaker: webController.artifacts)
        created.chat.openCitation = { [weak self] in self?.openCitation($0) }
        notebookCache[id] = created
        return created
    }

    /// Exports notebooks as one vector PDF, in the order given (the library's Export as PDF).
    func exportNotebooksVectorPDF(_ ids: [String]) {
        guard !ids.isEmpty else { return }
        if ids.count == 1 { return exportNotebookVectorPDF(ids[0]) }
        Task {
            let merged = PDFDocument()
            for id in ids {
                let model = notebookCache[id] ?? MacNotebookModel(notebookId: id, store: store, artifactMaker: webController.artifacts)
                guard let data = await model.buildVectorPDFData(), let doc = PDFDocument(data: data),
                      doc.pageCount > 0 else { return MacNotebookModel.exportError() }
                for i in 0..<doc.pageCount {
                    guard let page = doc.page(at: i) else { return MacNotebookModel.exportError() }
                    merged.insert(page, at: merged.pageCount)
                }
            }
            guard merged.pageCount > 0, let data = merged.dataRepresentation() else { return }
            let panel = NSSavePanel()
            panel.allowedContentTypes = [.pdf]
            panel.nameFieldStringValue = "\(ids.count) notebooks.pdf"
            guard panel.runModal() == .OK, let dest = panel.url else { return }
            do { try data.write(to: dest, options: .atomic) } catch { MacNotebookModel.exportError(error.localizedDescription) }
        }
    }

    func exportNotebookVectorPDF(_ id: String) {
        let model = notebookModel(for: id)
        Task {
            await model.exportVectorPDFWithSavePanel()
        }
    }
}
