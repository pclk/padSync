import AppKit
import SwiftUI

/// ⌘K's keys, read before the text field sees them, so Tab, the arrows and Esc act on the rows.
/// Everything else types.
struct PaletteKeys: NSViewRepresentable {
    let model: PaletteModel

    enum Action: Equatable {
        case up, down, previousGroup, nextGroup, first, last
        case submit, askAI, enter, actions, back, close, toggle
        /// Nothing takes text now, so the key does nothing.
        case ignore
    }

    struct State {
        var takesText = true
        var reviewing = false
        var empty = true
        var deep = false
        /// The caret is after the last letter with nothing selected.
        var atEnd = true
        var asking = false
    }

    static func action(key: UInt16, modifiers: NSEvent.ModifierFlags, state: State) -> Action? {
        let held = modifiers.intersection([.command, .option, .control, .shift])
        switch key {
        case 126: // ↑
            return held == .option ? .previousGroup : held == .command ? .first : held.isEmpty ? .up : nil
        case 125: // ↓
            return held == .option ? .nextGroup : held == .command ? .last : held.isEmpty ? .down : nil
        case 35 where held == .control: return .up // ⌃P
        case 45 where held == .control: return .down // ⌃N
        case 36, 76: // Return
            return held == .command ? .askAI : held.isEmpty ? .submit : nil
        case 48: // Tab
            return held.isEmpty && !state.asking ? .enter : held == .shift ? .back : .ignore
        case 53: return .back
        case 124 where held.isEmpty: // →
            return state.takesText && state.atEnd && !state.asking ? .actions : state.takesText ? nil : .ignore
        case 123 where held.isEmpty: // ←
            return state.empty && state.deep && !state.asking ? .back : state.takesText ? nil : .ignore
        case 51 where held.isEmpty: // Backspace
            return state.empty && state.deep ? .back : state.takesText ? nil : .ignore
        case 49 where held.isEmpty && state.reviewing: return .toggle
        default:
            return state.takesText || held.contains(.command) ? nil : .ignore
        }
    }

    func makeNSView(context: Context) -> KeyView { KeyView() }
    func updateNSView(_ view: KeyView, context: Context) { view.model = model }

    final class KeyView: NSView {
        var model: PaletteModel?
        private var monitor: Any?

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if let monitor { NSEvent.removeMonitor(monitor) }
            monitor = nil
            guard window != nil else { return }
            monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
                // Monitors run on the main thread.
                nonisolated(unsafe) let event = event
                return MainActor.assumeIsolated { self?.take(event) == true } ? nil : event
            }
        }

        private func take(_ event: NSEvent) -> Bool {
            guard let model, let window, event.window === window, model.isOpen else { return false }
            let editor = window.firstResponder as? NSTextView
            // Letters still being composed (an accent, pinyin) belong to the keyboard.
            if editor?.hasMarkedText() == true { return false }
            let range = editor?.selectedRange()
            let end = range.map { $0.length == 0 && $0.location == (editor?.string as NSString?)?.length } ?? true
            let state = State(takesText: model.takesText, reviewing: model.plan?.phase == .review, empty: model.query.isEmpty, deep: !model.levels.isEmpty,
                              atEnd: end, asking: model.question != nil)
            guard let action = PaletteKeys.action(key: event.keyCode, modifiers: event.modifierFlags, state: state) else { return false }
            model.press(action)
            return true
        }

        isolated deinit {
            if let monitor { NSEvent.removeMonitor(monitor) }
        }
    }
}

extension PaletteModel {
    /// Something to type into: every step but the ones that only ask Yes.
    var takesText: Bool { confirm == nil && plan == nil }

    func hasActions(_ item: PaletteItem) -> Bool { item.actions != nil || item.step }

    func press(_ action: PaletteKeys.Action) {
        switch action {
        case .up: plan.map { $0.move(-1) } ?? move(-1)
        case .down: plan.map { $0.move(1) } ?? move(1)
        case .previousGroup: moveGroup(-1)
        case .nextGroup: moveGroup(1)
        case .first: move(-10_000)
        case .last: move(10_000)
        case .submit: submit()
        case .askAI: askNow()
        case .enter: enter()
        case .actions: showActions()
        case .back: pop()
        case .close: close()
        case .toggle: if let plan { plan.toggle(plan.selected) }
        case .ignore: break
        }
    }

    /// The keys that do something now, shown at the foot.
    var hints: [(key: String, what: String)] {
        let back = (key: "Esc", what: levels.isEmpty ? "Close" : "Back")
        if let question { return [(key: "Return", what: question.button), back] }
        if let confirm { return [(key: "Return", what: confirm.button), back] }
        if let plan {
            switch plan.phase {
            case .ready, .failed: return [(key: "Return", what: "Ask"), back]
            case .asking: return [(key: "Esc", what: "Stop and go back")]
            case .review: return [(key: "↑ ↓", what: "Step"), (key: "Space", what: "Include or skip"), (key: "Return", what: "Do them"), back]
            }
        }
        var out: [(key: String, what: String)] = []
        if let item = current {
            out.append((key: "Return", what: item.runs))
            if item.inside != nil { out.append((key: "Tab", what: "Search inside")) }
            if hasActions(item) { out.append((key: "→", what: "Actions")) }
        }
        if levels.isEmpty, text.count >= 2, app.store.sync.status != .localOnly { out.append((key: "⌘Return", what: "Ask AI")) }
        return out + [back]
    }

    nonisolated static func uncloze(_ card: String) -> String {
        card.replacingOccurrences(of: #"\{\{c\d+::(.*?)(::.*?)?\}\}"#, with: "$1", options: .regularExpression)
    }
}

extension PaletteItem {
    /// What Return does, in a word.
    var runs: String {
        if id.hasPrefix("more-") { return "Show all" }
        switch group {
        case .notebooks, .courses, .files, .topics, .pages, .cards, .chats, .help, .go, .settings, .recent: return "Open"
        case .deleted: return "Restore"
        case .ask: return id == "ask-ai" ? "Ask" : "Continue"
        default:
            if case .stay = effect { return "Continue" }
            return "Run"
        }
    }
}
