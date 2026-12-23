import AppKit
import Observation
import PadData
import PadModel

/// ⌘K's state: what was typed, the steps you're in, the rows that match and what running one does.
/// The rows themselves come from PaletteCatalog (everything here) and PaletteSearch (looked up).
@MainActor @Observable
final class PaletteModel {
    /// A step over the first list. Esc goes back one.
    struct Level {
        enum Kind {
            case list(@MainActor () -> [PaletteItem])
            case inside(PaletteItem.Inside)
            case question(Question)
            case confirm(Confirm)
            case plan(PalettePlan)
        }
        let title: String
        var prompt = "Search…"
        let kind: Kind
        /// A row for what is being typed here ("New folder “Archive”").
        var typed: (@MainActor (String) -> [PaletteItem])?
        fileprivate var below = (query: "", selected: String?.none)
    }

    /// One line of text, then Return.
    struct Question {
        var note: String?
        var initial = ""
        let button: String
        /// What's wrong with the text, or nil.
        var problem: (String) -> String? = { $0.isEmpty ? "" : nil }
        let submit: @MainActor (String) -> Void
    }

    /// What something will do before it starts: used for everything that spends AI usage.
    struct Confirm {
        let icon: String
        let message: String
        var lines: [String] = []
        let button: String
        let action: @MainActor () -> Void
    }

    struct Section: Identifiable {
        let group: PaletteItem.Group
        var items: [PaletteItem]
        var id: Int { group.rawValue }
    }

    @ObservationIgnored let app: MacAppModel
    @ObservationIgnored let search: PaletteSearch
    var query = "" {
        didSet { if query != oldValue { changed() } }
    }
    private(set) var levels: [Level] = []
    private(set) var sections: [Section] = []
    private(set) var searching = false
    var selected: String?
    /// You moved the selection yourself, so results that arrive later leave it alone.
    @ObservationIgnored private var moved = false
    /// Over other apps, in its own panel, rather than in padSync's window.
    private(set) var floating = false
    private(set) var isOpen = false
    /// The panel over another app shows only what was just done, until its receipt goes.
    private(set) var done = false

    @ObservationIgnored private var usage: PaletteUsage
    @ObservationIgnored private let store: UserDefaults
    @ObservationIgnored private var catalog: [PaletteItem]?
    @ObservationIgnored private var found: [PaletteItem] = []
    @ObservationIgnored private var expanded: Set<PaletteItem.Group> = []
    @ObservationIgnored private var lookup: Task<Void, Never>?
    @ObservationIgnored private var watch = 0
    /// Closes the panel over other apps (GlobalPalette) and brings padSync's window forward.
    @ObservationIgnored var onClose: () -> Void = {}
    @ObservationIgnored var presentWindow: () -> Void = {}
    /// Shows the panel again for something that finished after it closed.
    @ObservationIgnored var onReceipt: () -> Void = {}
    @ObservationIgnored private var closedOver: Date?
    private(set) var routines: [PaletteRoutine] = []

    init(app: MacAppModel, store: UserDefaults? = nil) {
        self.app = app
        self.store = store ?? MacAppModel.places
        usage = .read(self.store)
        routines = PaletteRoutine.read(self.store)
        search = PaletteSearch(database: app.store.database, file: PaletteSearch.defaultFile)
    }

    /// Routines are saved as they change.
    func keep(_ next: [PaletteRoutine]) {
        routines = next
        PaletteRoutine.save(next, store)
        if isOpen { reload() }
    }

    func change(_ id: String, _ edit: (inout PaletteRoutine) -> Void) {
        var next = routines
        guard let at = next.firstIndex(where: { $0.id == id }) else { return }
        edit(&next[at])
        keep(next)
    }

    var level: Level? { levels.last }
    var rows: [PaletteItem] { sections.flatMap(\.items) }
    var current: PaletteItem? { rows.first { $0.id == selected } }
    var text: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }
    var plan: PalettePlan? {
        if case .plan(let plan) = level?.kind { return plan }
        return nil
    }
    var question: Question? {
        if case .question(let question) = level?.kind { return question }
        return nil
    }
    var confirm: Confirm? {
        if case .confirm(let confirm) = level?.kind { return confirm }
        return nil
    }
    var prompt: String { level?.prompt ?? "Go to or do anything…" }

    // MARK: Opening and closing

    func open(floating: Bool = false) {
        self.floating = floating
        levels = []
        found = []
        expanded = []
        catalog = nil
        selected = nil
        searching = false
        done = false
        closedOver = nil
        isOpen = true
        query = ""
        refresh()
        follow()
        search.prepare()
        if !app.settings.prefsLoaded { Task { await app.settings.refresh() } }
    }

    func close() {
        guard isOpen else { return }
        isOpen = false
        done = false
        lookup?.cancel()
        plan?.cancel()
        watch += 1
        levels = []
        sections = []
        found = []
        catalog = nil
        query = ""
        app.paletteOpen = false
        if floating { onClose() }
        floating = false
    }

    /// Rows are made once and again only when something they show changes, not on every key.
    private func follow() {
        watch += 1
        let turn = watch
        withObservationTracking {
            _ = app.library.snapshot.notebooks.count
            _ = app.library.ipadNotebookId
            _ = app.sources.sourcesByCourse.count
            _ = app.sources.jobs
            _ = app.cards.snapshot.loaded
            _ = app.settings.prefsLoaded
        } onChange: { [weak self] in
            Task { @MainActor in
                guard let self, self.isOpen, self.watch == turn else { return }
                self.reload()
                self.follow()
            }
        }
    }

    /// Makes the rows again (a setting was switched, a folder was made) and keeps your place.
    func reload() {
        catalog = nil
        refresh()
    }

    // MARK: Steps

    func push(_ level: Level) {
        var next = level
        next.below = (query, selected)
        levels.append(next)
        lookup?.cancel()
        found = []
        expanded = []
        selected = nil
        let initial = question?.initial ?? ""
        if query == initial { changed() } else { query = initial }
    }

    func push(_ title: String, prompt: String = "Search…", typed: (@MainActor (String) -> [PaletteItem])? = nil, items: @escaping @MainActor () -> [PaletteItem]) {
        push(Level(title: title, prompt: prompt, kind: .list(items), typed: typed))
    }

    func ask(_ title: String, prompt: String, _ question: Question) {
        push(Level(title: title, prompt: prompt, kind: .question(question)))
    }

    func pop() {
        guard let last = levels.popLast() else { return close() }
        if case .plan(let plan) = last.kind { plan.cancel() }
        lookup?.cancel()
        found = []
        expanded = []
        if query == last.below.query { changed() } else { query = last.below.query }
        if let id = last.below.selected, rows.contains(where: { $0.id == id }) { selected = id }
    }

    /// Tab: search inside the highlighted row.
    func enter() {
        guard let item = current, let inside = item.inside else { return }
        push(Level(title: inside.title, prompt: "Search in \(inside.title)…", kind: .inside(inside)))
    }

    /// →: what else can be done with the highlighted row.
    func showActions() {
        guard let item = current else { return }
        let actions = allActions(item)
        guard !actions.isEmpty else { return }
        push(item.title, prompt: "What to do with “\(item.title)”…") { actions }
    }

    func allActions(_ item: PaletteItem) -> [PaletteItem] {
        var out = item.actions?() ?? []
        if item.step { out += routineActions(for: item) }
        return out
    }

    // MARK: Running

    func move(_ by: Int) {
        let all = rows
        guard !all.isEmpty else { return }
        moved = true
        let at = all.firstIndex { $0.id == selected } ?? 0
        selected = all[min(max(at + by, 0), all.count - 1)].id
    }

    /// The next or previous group's first row (⌥↑ and ⌥↓).
    func moveGroup(_ by: Int) {
        guard let at = sections.firstIndex(where: { $0.items.contains { $0.id == selected } }) else { return }
        guard sections.indices.contains(at + by) else { return }
        moved = true
        selected = sections[at + by].items.first?.id
    }

    func submit() {
        if let question {
            guard question.problem(text) == nil else { return }
            question.submit(text)
        } else if let confirm {
            confirm.action()
        } else if let plan {
            plan.advance()
        } else if let item = current {
            run(item)
        }
    }

    func run(_ item: PaletteItem) {
        if item.group != .typed && !item.id.hasPrefix("more-") {
            usage.note(item.id, query: levels.isEmpty ? query : "")
            usage.save(store)
        }
        perform(item.effect)
    }

    func perform(_ effect: PaletteItem.Effect) {
        switch effect {
        case .stay(let action): action(self)
        case .run(let action): finish(showing: true, action)
        case .quiet(let action): finish(showing: false, action)
        }
    }

    /// Closes ⌘K, then acts. From another app, what needs padSync's window brings it forward; the
    /// rest leaves you where you were, with a receipt in the panel.
    func finish(showing: Bool, _ action: @MainActor () -> Void) {
        guard floating, !showing else {
            let show = floating
            close()
            if show { presentWindow() }
            return action()
        }
        action()
        // `tell` keeps the panel open for its receipt.
        guard !done else { return }
        close()
        closedOver = .now
    }

    /// From another app there is no window to show a receipt in, so the panel does. It opens again for
    /// a request that was answered a few seconds later.
    fileprivate func told() {
        if floating, isOpen { done = true; return }
        guard let closedOver, Date.now.timeIntervalSince(closedOver) < 15, !NSApp.isActive else { return }
        floating = true
        isOpen = true
        done = true
        onReceipt()
    }

    /// The receipt has gone, and the panel that only showed it goes too.
    fileprivate func receiptGone() { if done { close() } }

    // MARK: Results

    private func changed() {
        expanded = []
        moved = false
        refresh()
        look()
    }

    func refresh() {
        guard isOpen else { return }
        var items: [PaletteItem]
        var ranked = !text.isEmpty
        switch level?.kind {
        case nil:
            if catalog == nil { catalog = rootItems() }
            items = (text.isEmpty ? [] : typedItems()) + (catalog ?? [])
        case .list(let make):
            items = make()
        case .inside(let inside):
            items = inside.items()
        case .question, .confirm, .plan:
            items = []
            ranked = false
        }
        if let typed = level?.typed, !text.isEmpty { items = typed(text) + items }
        let base = Self.arrange(items, query: ranked ? text : "", usage: usage, root: levels.isEmpty, expanded: expanded,
                                recentFirst: app.showsListScreen)
        let asks = levels.isEmpty && !text.isEmpty ? askItems() : []
        let ask = asks.isEmpty ? [] : [Section(group: .ask, items: asks)]
        let looked = Self.looked(ranked ? found : [], besides: base, expanded: expanded)
        // A question or an instruction goes to the AI unless something here answers it: a page that
        // happens to hold the same words comes after.
        sections = PaletteLanguage.isRequest(text) ? base + ask + looked : base + looked + ask
        let all = rows
        // What was looked up goes below what was here, so the first row stays the first unless it was
        // only the offer to ask.
        if !moved || !all.contains(where: { $0.id == selected }) { selected = all.first?.id }
    }

    /// Everything not looked up, matched and grouped. With nothing typed, the first list: what this
    /// screen offers, what you used last, and what needs you.
    static func arrange(_ items: [PaletteItem], query: String, usage: PaletteUsage, root: Bool,
                        expanded: Set<PaletteItem.Group>, recentFirst: Bool = false) -> [Section] {
        guard !query.isEmpty else {
            guard root else { return grouped(items, limit: nil, expanded: expanded) }
            let shown = items.filter { !$0.hidden }
            var order: [PaletteItem.Group] = [.here, .recent, .answers, .routines, .go, .commands]
            if recentFirst { order = [.recent, .here, .answers, .routines, .go, .commands] }
            let byId = Dictionary(items.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
            let recent = usage.recent(limit: 24).compactMap { byId[$0] }.filter { [.notebooks, .courses, .files, .commands, .practice, .settings].contains($0.group) }
            var used = Set<String>()
            return order.compactMap { group -> Section? in
                var rows = shown.filter { $0.group == group }
                if group == .recent {
                    rows = (rows + recent.map { $0.moved(to: .recent) }).filter { used.insert($0.id).inserted }
                    rows = Array(rows.prefix(7))
                } else {
                    rows = rows.filter { used.insert($0.id).inserted }
                    rows = trim(rows, limit: group == .here ? 6 : group == .answers ? 4 : 12, group: group, expanded: expanded)
                }
                return rows.isEmpty ? nil : Section(group: group, items: rows)
            }
        }
        let words = PaletteMatcher.Query(query)
        var scored: [(item: PaletteItem, score: Double)] = []
        var used = Set<String>()
        for item in items {
            if item.group == .typed { scored.append((item, 1000 + item.weight)); continue }
            // The recent ones are listed again as notebooks.
            if item.group == .recent { continue }
            guard let score = PaletteMatcher.score(words, item.target), used.insert(item.id).inserted else { continue }
            scored.append((item, score + item.weight + usage.boost(item.id, query: root ? query : "")))
        }
        let sorted = scored.enumerated().sorted { a, b in
            a.element.score != b.element.score ? a.element.score > b.element.score : a.offset < b.offset
        }.map(\.element)
        return grouped(sorted.map(\.item), limit: root ? 6 : 40, expanded: expanded)
    }

    /// Groups in the order their first row comes.
    private static func grouped(_ items: [PaletteItem], limit: Int?, expanded: Set<PaletteItem.Group>) -> [Section] {
        var order: [PaletteItem.Group] = []
        var rows: [PaletteItem.Group: [PaletteItem]] = [:]
        for item in items {
            if rows[item.group] == nil { order.append(item.group) }
            rows[item.group, default: []].append(item)
        }
        return order.map { group in
            Section(group: group, items: limit.map { trim(rows[group] ?? [], limit: $0, group: group, expanded: expanded) } ?? rows[group] ?? [])
        }
    }

    private static func trim(_ rows: [PaletteItem], limit: Int, group: PaletteItem.Group, expanded: Set<PaletteItem.Group>) -> [PaletteItem] {
        guard rows.count > limit + 1, !expanded.contains(group) else { return Array(rows.prefix(200)) }
        let more = PaletteItem("more-\(group.rawValue)", "Show all \(rows.count) in \(group.title)", icon: "ellipsis", group: group, effect: .stay { model in
            model.expanded.insert(group)
            model.moved = true
            model.selected = rows[limit].id
            model.refresh()
        })
        return rows.prefix(limit) + [more]
    }

    private static func looked(_ found: [PaletteItem], besides base: [Section], expanded: Set<PaletteItem.Group>) -> [Section] {
        guard !found.isEmpty else { return [] }
        let have = Set(base.flatMap(\.items).map(\.id))
        return grouped(found.filter { !have.contains($0.id) }, limit: 5, expanded: expanded)
            .filter { !$0.items.isEmpty }.sorted { $0.group.rawValue < $1.group.rawValue }
    }

    /// Pages, cards, chats and help for what's typed, a moment after the last key.
    private func look() {
        lookup?.cancel()
        let inside: PaletteItem.Inside?
        switch level?.kind {
        case nil: inside = nil
        case .inside(let scope): inside = scope
        default:
            searching = false
            if !found.isEmpty { found = []; refresh() }
            return
        }
        let words = text
        guard words.count >= 2 else {
            searching = false
            if !found.isEmpty { found = []; refresh() }
            return
        }
        searching = true
        lookup = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(90))
            guard let self, !Task.isCancelled else { return }
            await self.lookUp(words, inside: inside) { [weak self] rows in
                guard let self, !Task.isCancelled, self.isOpen, self.text == words else { return }
                self.found = rows
                self.refresh()
            }
            if !Task.isCancelled { self.searching = false }
        }
    }
}

extension MacAppModel {
    /// Screens that are lists of things themselves: ⌘K then starts with what you used last.
    var showsListScreen: Bool {
        switch route {
        case .library, .books, .archive, .deleted, .chats, .settings, .guide, .web: true
        case .cards, .notebook, .sources: false
        }
    }

    /// Says what was done, with the way back. The last one stays available in ⌘K for a while.
    /// With another `button` it offers a next step instead, which isn't something to undo.
    func tell(_ message: String, button: String = "Undo", undo: (@MainActor () -> Void)? = nil) {
        let next = PaletteReceipt(message: message, button: button, undo: undo)
        receipt = next
        if undo != nil, button == "Undo" { lastUndo = (next, .now) }
        palette.told()
        Task {
            try? await Task.sleep(for: .seconds(padUndoSeconds))
            dismiss(next)
        }
    }

    func dismiss(_ shown: PaletteReceipt) {
        guard receipt?.id == shown.id else { return }
        receipt = nil
        palette.receiptGone()
    }

    /// The receipt's button: Undo, or the next step it offers.
    func answer(_ shown: PaletteReceipt) {
        if lastUndo?.receipt.id == shown.id { lastUndo = nil }
        dismiss(shown)
        shown.undo?()
    }

    func undoLast() {
        guard let last = lastUndo?.receipt else { return }
        lastUndo = nil
        dismiss(last)
        last.undo?()
    }
}
