import PDFKit
import AppKit
import Foundation
import Observation
import PadData
import PadModel

/// Top-level route for the Native Mac Shell.
/// All core study & hub surfaces (Library, Books, Cards/Approve, Notebook PDFKit/Artifact Canvas +
/// Native AI Chat & Dialogue, Course Sources & Pipeline, and Settings) run 100% natively in
/// SwiftUI/AppKit over GRDB `PadData`; `ScopedWebView` is mounted lazily only for Developer Guide
/// (`/doc`) or explicit Web Editor / Web Mode (`⌘⌥W`) fallbacks.
enum MacRoute: Hashable {
    case library
    case books
    case deleted
    case cards(MacCardsView.Tab)
    case notebook(id: String, sectionId: String?)
    case sources(courseId: String?)
    case settings
    case chats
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
            case "browse": return .cards(.browse)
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
            return .web(path: path, title: "Developer Guide")
        default:
            return .web(path: path, title: "padSync")
        }
    }

    var webPath: String {
        switch self {
        case .library, .books, .deleted: return "/"
        case .cards(let tab):
            switch tab {
            case .review: return "/cards"
            case .approve: return "/cards?tab=approve"
            case .browse: return "/cards?tab=browse"
            }
        case .notebook(let id, let sec):
            return sec.map { "/notebook?id=\(id)#section-\($0)" } ?? "/notebook?id=\(id)"
        case .sources(let cid):
            return cid.map { "/sources?course=\($0)" } ?? "/sources"
        case .settings:
            return "/settings"
        case .chats:
            return "/chats"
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
        didSet {
            if case .web = route {} else { UserDefaults.standard.set(route.webPath, forKey: Self.lastRouteKey) }
            // Back from a notebook returns exactly where you came from (P-48).
            if case .notebook = route {
                if case .notebook = oldValue {} else { backRoute = oldValue; backFolderId = currentFolderId }
            }
            if route == .settings, oldValue != .settings { settingsBack = oldValue }
        }
    }
    private var backRoute: MacRoute = .library
    private var settingsBack: MacRoute = .library

    /// Done in Settings goes back to where it was opened from.
    func leaveSettings() { route = settingsBack == .settings ? .library : settingsBack }
    private var backFolderId = ""

    /// Leaves a notebook for the place it was opened from: the same folder, Cards, Sources…
    func goBack() {
        currentFolderId = backFolderId
        route = backRoute
    }
    static let lastRouteKey = "padsync.lastRoute"
    /// ⌘K and the ⌘/ shortcuts sheet (P-12).
    var paletteOpen = false
    var shortcutsOpen = false
    /// The first-run setup (P-32), and Help → Set Up padSync….
    var showSetup = false
    var currentFolderId: String = ""
    var cardsTab: MacCardsView.Tab = .review
    /// The library's open dialog; the sidebar opens New course and New folder here too.
    var libraryDialog: LibraryDialog?
    /// The library's selection, kept while you visit a notebook and come back.
    var librarySelection: Set<String> = []
    var librarySelectMode = false

    @ObservationIgnored private var notebookCache: [String: MacNotebookModel] = [:]

    init(store: MacStore, webController: WebController) {
        self.store = store
        self.webController = webController
        self.library = MacLibraryModel(database: store.database, sync: store.sync)
        self.cards = MacCardsModel(database: store.database, sync: store.sync)
        self.settings = MacSettingsModel(store: store)
        self.sources = MacSourcesModel(database: store.database)
        self.today = MacTodayModel(database: store.database, sync: store.sync)
        self.thumbs = MacThumbnails(store: store)

        webController.onCourseJobs = { [weak self] in self?.sources.updateJobs($0) }
        let cards = self.cards
        today.newPerDay = { cards.newPerDay }

        settings.onChatSettingsChanged = { [weak self] in
            guard let self else { return }
            for chat in [self.sources.chat] + self.notebookCache.values.map(\.chat) {
                chat.applySettings(self.settings)
            }
        }
        store.onChatOrJobHint = { [weak self] msg in
            guard let self else { return }
            self.sources.chat.handleRoomHint(msg)
            for nb in self.notebookCache.values {
                nb.chat.handleRoomHint(msg)
            }
        }
    }

    /// Puts the window back where it was last used (H-025). Called once the library has loaded, so a
    /// notebook that was deleted meanwhile falls back to the library.
    func restoreLastRoute() {
        guard route == .library, let path = UserDefaults.standard.string(forKey: Self.lastRouteKey), path != "/" else { return }
        let next = MacRoute.from(path: path)
        if case .notebook(let id, _) = next, !library.snapshot.notebooks.contains(where: { $0.id == id }) { return }
        if case .web = next { return }
        navigate(to: path)
    }

    func navigate(to path: String) {
        let next = MacRoute.from(path: path)
        if case .cards(let t) = next { cardsTab = t }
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
    }

    func openSources(courseId: String? = nil) {
        sources.courseSetup = library.snapshot.folders.first { $0.id == courseId && $0.courseCode == nil }
        if let courseId, !courseId.isEmpty, sources.courseSetup == nil {
            sources.selectedCourseId = courseId
        }
        sources.workspaceTab = "Pipeline"
        route = .sources(courseId: courseId)
    }

    func openNotebook(_ id: String, sectionId: String? = nil) {
        library.markOpened(id)
        route = .notebook(id: id, sectionId: sectionId)
    }

    /// Opens a chat from the Chats list: its notebook, with that chat selected (P-49).
    func openChat(threadId: String, notebookId: String) {
        let chat = notebookModel(for: notebookId).chat
        openNotebook(notebookId)
        Task { await chat.selectThread(threadId) }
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
                var attempts = 0
                while !model.loaded && attempts < 40 {
                    try? await Task.sleep(for: .milliseconds(25))
                    attempts += 1
                }
                guard let data = await model.buildVectorPDFData(), let doc = PDFDocument(data: data) else { continue }
                for i in 0..<doc.pageCount {
                    if let page = doc.page(at: i) { merged.insert(page, at: merged.pageCount) }
                }
            }
            guard merged.pageCount > 0, let data = merged.dataRepresentation() else { return }
            let panel = NSSavePanel()
            panel.allowedContentTypes = [.pdf]
            panel.nameFieldStringValue = "\(ids.count) notebooks.pdf"
            guard panel.runModal() == .OK, let dest = panel.url else { return }
            try? data.write(to: dest, options: .atomic)
        }
    }

    func exportNotebookVectorPDF(_ id: String) {
        let model = notebookModel(for: id)
        Task {
            // Brief yield if freshly opened so initial GRDB snapshot populates.
            var attempts = 0
            while !model.loaded && attempts < 20 {
                try? await Task.sleep(for: .milliseconds(25))
                attempts += 1
            }
            await model.exportVectorPDFWithSavePanel()
        }
    }
}
