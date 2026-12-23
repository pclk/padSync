import PadModel
import SwiftUI

/// One row of ⌘K: a place, a thing or an action, with what Return, Tab and → do on it.
@MainActor
struct PaletteItem: Identifiable {
    /// Rows are listed under these headings. While you type, the groups with the best rows come first,
    /// and what has to be looked up (pages, cards, chats, help) stays below them, so nothing moves
    /// under the selection when it arrives.
    enum Group: Int, CaseIterable, Sendable {
        case typed, answers, here, routines, recent, go, commands, notebooks, courses, practice, topics, files, settings, deleted
        case pages, cards, chats, help, ask

        var title: String {
            switch self {
            case .typed: "From what you typed"
            case .answers: "Now"
            case .here: "On this screen"
            case .routines: "Routines"
            case .recent: "Recent"
            case .go: "Go to"
            case .commands: "Commands"
            case .notebooks: "Notebooks and folders"
            case .courses: "Courses"
            case .practice: "Practice"
            case .topics: "Course topics"
            case .files: "Course files"
            case .settings: "Settings"
            case .deleted: "Recently deleted"
            case .pages: "Pages"
            case .cards: "Cards"
            case .chats: "Chats"
            case .help: "Help"
            case .ask: "AI"
            }
        }
        /// Looked up away from the main thread, so listed after everything already here.
        var lookedUp: Bool { rawValue >= Self.pages.rawValue }
    }

    enum Effect {
        /// Closes ⌘K, brings the window forward and runs.
        case run(@MainActor () -> Void)
        /// Closes ⌘K and runs, without the window.
        case quiet(@MainActor () -> Void)
        /// Keeps ⌘K open: another step, or a list that changes in place.
        case stay(@MainActor (PaletteModel) -> Void)
    }

    /// Shown beside the list for the highlighted row.
    enum Preview: Equatable {
        case notebook(id: String)
        case page(notebook: String, index: Int)
        case text(title: String, body: String)
        case card(front: String, back: String, note: String)
    }

    /// What Tab searches: rows, and where pages, cards and chats are looked up meanwhile.
    struct Inside {
        let title: String
        var notebooks: Set<String> = []
        var cards = false
        var chats = false
        let items: @MainActor () -> [PaletteItem]
    }

    let id: String
    let title: String
    var subtitle: String?
    /// The line that matched, for text found inside something.
    var line: String?
    let icon: String
    var shortcut: String?
    let group: Group
    let target: PaletteMatcher.Target
    /// Rows that matter more than their words say.
    var weight = 0.0
    var checked = false
    var destructive = false
    /// Offered only when typed for, never in the first list.
    var hidden = false
    /// Can be a step of a routine: it does its whole job without asking anything.
    var step = false
    var preview: Preview?
    var inside: Inside?
    var actions: (@MainActor () -> [PaletteItem])?
    let effect: Effect

    init(_ id: String, _ title: String, subtitle: String? = nil, line: String? = nil, icon: String, shortcut: String? = nil,
         group: Group, matching: String? = nil, words: String = "", weight: Double = 0, checked: Bool = false, destructive: Bool = false,
         hidden: Bool = false, step: Bool = false, preview: Preview? = nil, inside: Inside? = nil,
         actions: (@MainActor () -> [PaletteItem])? = nil, effect: Effect) {
        self.id = id
        self.title = title
        self.subtitle = subtitle
        self.line = line
        self.icon = icon
        self.shortcut = shortcut
        self.group = group
        // `matching` stands in for a title that quotes something else ("Undo: Moved “Week 3”").
        self.target = .init(matching ?? title, extra: matching == nil ? [subtitle ?? "", words].joined(separator: " ") : words)
        self.weight = weight
        self.checked = checked
        self.destructive = destructive
        self.hidden = hidden
        self.step = step
        self.preview = preview
        self.inside = inside
        self.actions = actions
        self.effect = effect
    }

    /// The same row under another heading (a notebook among the recent ones).
    func moved(to group: Group) -> PaletteItem {
        PaletteItem(copying: self, group: group)
    }

    private init(copying other: PaletteItem, group: Group) {
        id = other.id
        title = other.title
        subtitle = other.subtitle
        line = other.line
        icon = other.icon
        shortcut = other.shortcut
        self.group = group
        target = other.target
        weight = other.weight
        checked = other.checked
        destructive = other.destructive
        hidden = other.hidden
        step = other.step
        preview = other.preview
        inside = other.inside
        actions = other.actions
        effect = other.effect
    }
}

/// What ⌘K did to something, with the way back. It shows for a few seconds at the foot of the window.
struct PaletteReceipt: Identifiable {
    let id = UUID()
    let message: String
    var button = "Undo"
    var undo: (@MainActor () -> Void)?
}
