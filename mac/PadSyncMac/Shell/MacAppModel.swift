import AppKit
import Foundation
import Observation
import PadData
import PadModel

/// Top-level route for the Hybrid Native Mac Shell.
/// Core study surfaces (Library, Books, Cards, Approve, Notebook PDFKit/Artifact Canvas) render
/// natively in SwiftUI/AppKit over GRDB `PadData`; Mac-hub web surfaces (Courses/Sources,
/// Settings, Developer Guide, Web Editor) host in the lazy scoped `WKWebView`.
enum MacRoute: Hashable {
    case library
    case books
    case deleted
    case cards(MacCardsView.Tab)
    case notebook(id: String, sectionId: String?)
    case web(path: String, title: String)

    /// Maps any `padsync://` or site path into the hybrid shell's route.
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
            return .web(path: path, title: "Course Sources")
        case "/settings":
            return .web(path: path, title: "Settings")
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
    let webController: WebController

    var route: MacRoute = .library
    var currentFolderId: String = ""
    var cardsTab: MacCardsView.Tab = .review

    @ObservationIgnored private var notebookCache: [String: MacNotebookModel] = [:]

    init(store: MacStore, webController: WebController) {
        self.store = store
        self.webController = webController
        self.library = MacLibraryModel(database: store.database, sync: store.sync)
        self.cards = MacCardsModel(database: store.database, sync: store.sync)
    }

    func navigate(to path: String) {
        let next = MacRoute.from(path: path)
        if case .cards(let t) = next { cardsTab = t }
        route = next
    }

    func openNotebook(_ id: String, sectionId: String? = nil) {
        route = .notebook(id: id, sectionId: sectionId)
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
