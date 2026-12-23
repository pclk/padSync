import Foundation
import PadModel

/// A named list of ⌘K rows run one after another ("Evening review": open Cards, then the chat).
/// Kept on this Mac. A step whose notebook is gone is skipped.
struct PaletteRoutine: Codable, Equatable, Identifiable {
    struct Step: Codable, Equatable {
        let id: String
        let title: String
    }
    var id = UUID().uuidString
    var name: String
    var steps: [Step]

    static let key = "padsync.palette.routines"

    static func read(_ store: UserDefaults) -> [Self] {
        store.data(forKey: key).flatMap { try? JSONDecoder().decode([Self].self, from: $0) } ?? []
    }
    static func save(_ routines: [Self], _ store: UserDefaults) {
        if let data = try? JSONEncoder().encode(routines) { store.set(data, forKey: key) }
    }
}

extension PaletteModel {
    func routineItems() -> [PaletteItem] {
        [studyItem()].compactMap { $0 } + routines.map { routine in
            PaletteItem("routine-\(routine.id)", routine.name, subtitle: routine.steps.map(\.title).joined(separator: " → "), icon: "list.triangle", group: .routines, words: "routine run", weight: 10,
                        actions: { [weak self] in self?.actions(for: routine) ?? [] }, effect: .run { [weak self] in self?.start(routine) })
        }
    }

    /// Today's next activity with its chat beside it, or the last lesson when nothing is planned.
    private func studyItem() -> PaletteItem? {
        let app = app
        let next = app.today.left.first { $0.kind != "onboarding" }
        let fallback = app.library.continueNotebooks(limit: 1).first
        guard next != nil || fallback != nil else { return nil }
        let subtitle = next.map { "\($0.title) · \(app.today.minutesLeft) min left today" } ?? fallback.map { "Continue “\($0.title)”" }
        return PaletteItem("routine-study", "Start studying", subtitle: subtitle, icon: "play.circle", group: .routines, words: "today session begin lesson continue routine", weight: 10, effect: .run { app.startStudying() })
    }

    private func actions(for routine: PaletteRoutine) -> [PaletteItem] {
        var out = [
            PaletteItem("run", "Run", icon: "play", group: .commands, effect: .run { [weak self] in self?.start(routine) }),
            PaletteItem("rename", "Rename…", icon: "pencil", group: .commands, effect: .stay { model in
                model.ask("Rename", prompt: "Routine name…", .init(initial: routine.name, button: "Rename") { name in
                    model.change(routine.id) { $0.name = name }
                    model.pop()
                    model.pop()
                })
            }),
        ]
        for (i, step) in routine.steps.enumerated() {
            out.append(PaletteItem("step-\(i)", "Remove step \(i + 1): \(step.title)", icon: "minus.circle", group: .commands, effect: .stay { model in
                model.change(routine.id) { if $0.steps.indices.contains(i) { $0.steps.remove(at: i) } }
                model.pop()
            }))
        }
        out.append(PaletteItem("delete", "Delete this routine", icon: "trash", group: .commands, destructive: true, effect: .quiet { [weak self] in
            guard let self else { return }
            let before = self.routines
            self.keep(before.filter { $0.id != routine.id })
            self.app.tell("Deleted the routine “\(routine.name)”", undo: { [weak self] in self?.keep(before) })
        }))
        return out
    }

    /// Under → on anything a routine can do.
    func routineActions(for item: PaletteItem) -> [PaletteItem] {
        let step = PaletteRoutine.Step(id: item.id, title: item.title)
        return [PaletteItem("routine", "Add to a routine…", icon: "text.badge.plus", group: .commands, words: "save sequence", effect: .stay { model in
            model.push("Add “\(item.title)” to", prompt: "A routine, or a name for a new one…", typed: { name in
                guard !model.routines.contains(where: { $0.name.caseInsensitiveCompare(name) == .orderedSame }) else { return [] }
                return [PaletteItem("typed-routine", "New routine “\(name)”", icon: "plus", group: .commands, words: name, weight: -30, effect: .quiet {
                    model.keep(model.routines + [PaletteRoutine(name: name, steps: [step])])
                    model.app.tell("Made the routine “\(name)”. Add more steps with → on any row.")
                })]
            }) {
                model.routines.map { routine in
                    PaletteItem("into-\(routine.id)", routine.name, subtitle: "\(routine.steps.count) step\(routine.steps.count == 1 ? "" : "s")", icon: "list.triangle", group: .commands, effect: .quiet {
                        model.change(routine.id) { $0.steps.append(step) }
                        model.app.tell("Added to “\(routine.name)”", undo: { model.change(routine.id) { if $0.steps.last == step { $0.steps.removeLast() } } })
                    })
                }
            }
        })]
    }

    /// Each step is looked up when its turn comes: what a screen offers depends on the step before.
    func start(_ routine: PaletteRoutine) {
        Task {
            var missing = 0
            for step in routine.steps {
                guard let item = rootItems().first(where: { $0.id == step.id }) else { missing += 1; continue }
                switch item.effect {
                case .run(let action), .quiet(let action): action()
                case .stay: missing += 1
                }
                try? await Task.sleep(for: .milliseconds(180))
            }
            if missing > 0 { app.tell("Skipped \(missing) step\(missing == 1 ? "" : "s") of “\(routine.name)” that \(missing == 1 ? "isn't" : "aren't") available now") }
        }
    }
}

extension MacAppModel {
    /// Opens what today's session says is next, with the chat beside it. Cards that are due come after.
    func startStudying() {
        let next = today.left.first { $0.kind != "onboarding" }
        if let next {
            today.mark(next, "active")
            navigate(to: next.route)
        } else if let book = library.continueNotebooks(limit: 1).first {
            openNotebook(book.id)
        }
        guard let notebook = currentNotebook else { return }
        notebook.showChatPanel = true
        let course = library.course(around: library.item(notebook.notebookId).map(library.parentOf) ?? "")
        let decks = course.map { library.notebooks(within: $0.id) } ?? [notebook.notebookId]
        let snapshot = cards.snapshot, now = MacCardsModel.clock()
        let due = Cards.queue(snapshot.reviewCards.filter { decks.contains($0.notebookId) }, states: snapshot.schedules, now: now, newPerDay: cards.newPerDay,
                              introducedToday: Cards.introducedToday(snapshot.schedules.values, now: now)).counts.due
        if due > 0 {
            let deck = course?.id ?? notebook.notebookId
            tell("\(due) card\(due == 1 ? " is" : "s are") due here too", button: "Review") { [weak self] in self?.reviewDeck(deck) }
        }
    }
}
