import AppKit
import PadModel
import SwiftUI

/// Native SwiftUI AI Chat & Spoken Dialogue panel for macOS.
/// Replaces the heavy `ScopedWebView("/notebook?id=...")` side panel so opening a notebook
/// requires zero WebKit boot, zero duplicate `NotebookEditor`, and zero second IndexedDB/WebSocket.
struct MacChatView: View {
    @Bindable var model: MacChatModel
    var notebook: MacNotebookModel? = nil
    var onOpenWebFallback: (() -> Void)? = nil
    /// Opens the dedicated review of what a turn sent back (P-27), by job id.
    var onReview: ((String) -> Void)? = nil

    var ipadPages: String?
    var contextPages: String?

    @State private var expandedThinking: Set<Int> = []
    @State private var copiedTurn: Int?
    @FocusState private var writing: Bool

    var body: some View {
        VStack(spacing: 0) {
            headerBar
            if let err = model.error {
                PadInlineError(message: err.components(separatedBy: "\n").first ?? err, detail: err, fixTitle: "Dismiss") { model.dismissError() }
                    .padding(.horizontal, 12).padding(.vertical, 6)
            }
            if let error = model.dialogue.lastError {
                Text(error).font(Pad.xs).foregroundStyle(Pad.amber700).padding(10)
            }
            conversationArea
            if let contextPages {
                HStack(spacing: 12) {
                    if let ipadPages {
                        Label("iPad · \(ipadPages)", systemImage: "ipad.landscape")
                            .foregroundStyle(Pad.amber700)
                    }
                    Label("Sent to AI · \(contextPages)", systemImage: "doc.text")
                        .foregroundStyle(Pad.accent)
                    Spacer(minLength: 0)
                }
                .font(Pad.font(11, .medium)).lineLimit(1)
                .padding(.horizontal, 16).padding(.vertical, 6)
            }
            composerArea
        }
        .background(Pad.surface)
        .onAppear { model.start() }
        .onDisappear { model.stop() }
    }

    // MARK: - Header

    private var headerBar: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                PadDropdown(items: threadItems, width: 300) {
                    HStack(spacing: 5) {
                        Image(systemName: "bubble.left").foregroundStyle(Pad.brand700)
                        Text(model.selectedThread?.title ?? "New chat").font(Pad.baseMedium).foregroundStyle(Pad.text).lineLimit(1)
                        Image(systemName: "chevron.down").font(Pad.font(10, .semibold)).foregroundStyle(Pad.textMuted)
                    }
                    .contentShape(Rectangle())
                }
                .help("This notebook's chats")

                Spacer()

                if model.selectedThread != nil {
                    Menu {
                        Button("Copy Conversation as Markdown") {
                            NSPasteboard.general.clearContents()
                            NSPasteboard.general.setString(model.exportTranscriptMarkdown(), forType: .string)
                        }
                        Button(model.selectedThread?.pinned == true ? "Unpin" : "Pin") { Task { await model.togglePinSelected() } }
                        Divider()
                        Button("Delete Chat", role: .destructive) { Task { await model.deleteSelectedThread() } }
                    } label: {
                        Image(systemName: "ellipsis").font(Pad.font(14, .semibold)).foregroundStyle(Pad.textMuted).frame(width: 30, height: 30).contentShape(Rectangle())
                    }
                    .menuStyle(.button).buttonStyle(PadIconButtonStyle(size: 30)).menuIndicator(.hidden).fixedSize()
                    .help("More")
                }
                Button { model.startNewThread() } label: { Image(systemName: "square.and.pencil") }
                    .buttonStyle(.padIcon(size: 30))
                    .help("New chat")
            }
            .padding(.horizontal, 16)
            .frame(height: 48)
            if let origin = model.branchedFrom {
                // After branching: you're in the new chat, with a way back (L-243).
                HStack(spacing: 6) {
                    Image(systemName: "arrow.triangle.branch").font(Pad.font(11))
                    Text("New chat from “\(origin.title)”").lineLimit(1)
                    Spacer()
                    Button("Back to original") { Task { await model.selectThread(origin.id) } }.buttonStyle(.pad(.ghost, small: true))
                }
                .font(Pad.xs)
                .foregroundStyle(Pad.textMuted)
                .padding(.horizontal, 16)
                .padding(.bottom, 6)
            }
        }
    }

    private var threadItems: [PadDropdownItem] {
        var items = [PadDropdownItem(id: "new", title: "New chat", icon: "square.and.pencil") {
            model.startNewThread()
        }]
        for pinned in [true, false] {
            let threads = model.threads.filter { $0.pinned == pinned }
            for (index, thread) in threads.enumerated() {
                items.append(PadDropdownItem(id: "chat:" + thread.id, title: thread.title,
                    heading: index == 0 ? (pinned ? "Pinned" : "Recent") : nil,
                    selected: thread.id == model.selectedThreadId) {
                    Task { await model.selectThread(thread.id) }
                })
            }
        }
        return items
    }

    private var modelItems: [PadDropdownItem] {
        var agents: [String] = []
        for choice in model.catalog where !agents.contains(choice.agent) { agents.append(choice.agent) }
        return agents.flatMap { agent in
            model.catalog.filter { $0.agent == agent }.enumerated().map { index, choice in
                PadDropdownItem(id: choice.id, title: choice.label,
                    heading: index == 0 ? agent.capitalized : nil,
                    selected: choice.agent == model.selectedAgent && choice.model == model.selectedModel
                        && choice.account == model.selectedAccount) {
                    model.selectedAgent = choice.agent
                    model.selectedModel = choice.model
                    model.selectedAccount = choice.account
                    model.selectedEffort = nil
                }
            }
        }
    }

    private var sourceItems: [PadDropdownItem] {
        [
            PadDropdownItem(id: "sources", title: "Sources", icon: "doc.text", selected: model.contextScope != .none) {
                model.contextScope = .activePage
            },
            PadDropdownItem(id: "none", title: "No context", icon: "bubble.left", selected: model.contextScope == .none) {
                model.contextScope = .none
            }
        ]
    }

    private var currentModelLabel: String {
        if let hit = model.catalog.first(where: { $0.agent == model.selectedAgent && $0.model == model.selectedModel && $0.account == model.selectedAccount }) {
            return hit.label
        }
        return model.selectedModel.isEmpty ? model.selectedAgent.capitalized : model.selectedModel
    }

    // MARK: - Conversation

    private var conversationArea: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 16) {
                    if model.turns.isEmpty && model.outgoing == nil {
                        // One line, and at most two quiet suggestions that fit what's attached (P-17, P-25).
                        VStack(spacing: 14) {
                            Image(systemName: "bubble.left").font(.system(size: 22)).foregroundStyle(Pad.brand700)
                                .frame(width: 48, height: 48).background(Pad.brand50, in: RoundedRectangle(cornerRadius: 16))
                            Text(emptyPrompt)
                                .font(Pad.font(Pad.title, .semibold)).foregroundStyle(Pad.text)
                            ViewThatFits(in: .horizontal) {
                                HStack(spacing: 8) { suggestionButtons }
                                VStack(spacing: 6) { suggestionButtons }
                            }
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.top, 120)
                    }

                    ForEach(Array(model.turns.enumerated()), id: \.offset) { idx, turn in
                        turnView(turn, isLast: idx == model.turns.count - 1)
                            .id("turn-\(idx)")
                    }

                    if let out = model.outgoing {
                        VStack(alignment: .leading, spacing: 8) {
                            userBubble(out.question)
                            HStack(spacing: 8) {
                                ProgressView().controlSize(.small)
                                Text(out.stage)
                                    .font(.caption)
                                    .foregroundStyle(Pad.textMuted)
                            }
                            .padding(.leading, 4)
                        }
                        .id("outgoing")
                    }
                }
                .padding(16)
            }
            .scrollContentBackground(.hidden)
            .onChange(of: model.turns.count) { _, count in
                if count > 0 {
                    withAnimation(.easeOut(duration: 0.15)) {
                        proxy.scrollTo("turn-\(count - 1)", anchor: .bottom)
                    }
                }
            }
            .onChange(of: model.outgoing) { _, out in
                if out != nil {
                    withAnimation(.easeOut(duration: 0.15)) {
                        proxy.scrollTo("outgoing", anchor: .bottom)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func turnView(_ turn: JSONValue, isLast: Bool) -> some View {
        let turnNum = Int(turn["turn"]?.jsNumber ?? 0)
        let question = turn["question"]?.string ?? ""
        let thinking = turn["thinking"]?.string ?? ""
        let output = turn["output"]?.string ?? ""
        let status = turn["status"]?.string ?? "done"
        let errMsg = turn["error"]?.string
        let live = status == "queued" || status == "running" || status == "uploading"

        VStack(alignment: .leading, spacing: 10) {
            if !question.isEmpty {
                userBubble(question)
            }

            // The AI's work: one line while it works, a short summary after, details on click (P-09).
            let subtasks = turn["subtasks"]?.array ?? []
            if !thinking.isEmpty || !subtasks.isEmpty {
                ActivityLine(turnNum: turnNum, live: live, thinking: thinking, subtasks: subtasks, open: Binding(
                    get: { expandedThinking.contains(turnNum) },
                    set: { if $0 { expandedThinking.insert(turnNum) } else { expandedThinking.remove(turnNum) } }))
            }

            // Main streamed reply
            if !output.isEmpty {
                MacRichTextView(markdown: output, fontSize: 14)
            } else if live {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text(status == "queued" ? "Waiting for your Mac…" : "Answering…")
                        .font(.caption)
                        .foregroundStyle(Pad.textMuted)
                }
            }

            // What the AI sent back is reviewed in its own view (P-27, L-275).
            let returned = (turn["resultFiles"]?.array ?? []).filter { !($0["path"]?.string ?? "").hasPrefix("visual/") }
            if !live, !returned.isEmpty, let job = turn["jobId"]?.string, let onReview {
                Button("Review AI results (\(returned.count))") { onReview(job) }.buttonStyle(.pad(.secondary, small: true))
            }

            if let errMsg, !errMsg.isEmpty {
                PadInlineError(message: errMsg.components(separatedBy: "\n").first ?? errMsg, detail: errMsg)
            }

            // Turn footer actions
            if !live && !output.isEmpty {
                HStack(spacing: 10) {
                    Button {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(output, forType: .string)
                        copiedTurn = turnNum
                        Task {
                            try? await Task.sleep(for: .seconds(1.4))
                            if copiedTurn == turnNum { copiedTurn = nil }
                        }
                    } label: {
                        Image(systemName: copiedTurn == turnNum ? "checkmark" : "doc.on.doc")
                            .font(.caption)
                    }
                    .buttonStyle(.borderless)
                    .help("Copy answer")

                    if isLast {
                        Button {
                            Task { await model.regenerate(turnNumber: turnNum) }
                        } label: {
                            Image(systemName: "arrow.clockwise").font(.caption)
                        }
                        .buttonStyle(.borderless)
                        .help("Regenerate")
                    }

                    Button {
                        Task { await model.fork(uptoTurn: turnNum) }
                    } label: {
                        Image(systemName: "arrow.triangle.branch").font(.caption)
                    }
                    .buttonStyle(.borderless)
                    .help("Start new chat from here")

                    Spacer()
                }
                .foregroundStyle(Pad.textFaint)
            }
        }
    }

    private func userBubble(_ text: String) -> some View {
        HStack {
            Spacer(minLength: 28)
            Text(text)
                .font(Pad.sm)
                .foregroundStyle(Pad.text)
                .textSelection(.enabled)
                .padding(.horizontal, 14)
                .padding(.vertical, 9)
                .background(Pad.slate100, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        }
    }

    // MARK: - Composer

    private var composerArea: some View {
        let empty = model.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return VStack(alignment: .leading, spacing: 0) {
            // Return makes a new line; ⌘Return sends (M-102).
            // The hidden text sizes the editor: one line empty, up to eight as you type.
            Text(model.draft.isEmpty ? " " : model.draft + " ")
                .font(Pad.sm).lineLimit(1...8).padding(.horizontal, 5).padding(.vertical, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .opacity(0).accessibilityHidden(true)
                .overlay(alignment: .topLeading) {
                    ZStack(alignment: .topLeading) {
                        if model.draft.isEmpty {
                            Text("Ask anything…").font(Pad.sm).foregroundStyle(Pad.textFaint).padding(.horizontal, 5).padding(.vertical, 8).allowsHitTesting(false)
                        }
                        TextEditor(text: $model.draft)
                            .focused($writing)
                            .font(Pad.sm)
                            .foregroundStyle(Pad.text)
                            .scrollContentBackground(.hidden)
                            .scrollIndicators(.never)
                            .padding(.vertical, 4)
                    }
                }
            .padding(.horizontal, 10)
            .padding(.top, 8)

            HStack(spacing: 6) {
                if let notebook {
                    NotebookContextPicker(book: notebook, chat: model)
                } else {
                    PadDropdown(items: sourceItems, width: 220, edge: .top) {
                        HStack(spacing: 4) {
                            Image(systemName: model.contextScope == .none ? "bubble.left" : "doc.text")
                            Text(model.contextScope == .none ? "No context" : "Sources")
                            Image(systemName: "chevron.down").font(Pad.font(9, .semibold))
                        }
                        .font(Pad.font(12, .medium)).foregroundStyle(Pad.textBody)
                        .padding(.horizontal, 10).padding(.vertical, 7)
                        .background(Pad.slate100, in: Capsule())
                    }
                    .fixedSize()
                    .help("What's sent with the question")
                }
                PadDropdown(items: modelItems, width: 290, edge: .top) {
                    HStack(spacing: 3) {
                        Text(currentModelLabel).lineLimit(1).truncationMode(.middle)
                        Image(systemName: "chevron.down").font(Pad.font(9, .semibold))
                    }
                    .font(Pad.font(12, .medium)).foregroundStyle(Pad.textMuted)
                    .padding(.horizontal, 6).frame(height: 26)
                    .contentShape(Rectangle())
                }
                .help("Model")
                Spacer()
                VoiceButton(dialogue: model.dialogue, toggle: model.toggleDialogue)
                if model.isStreaming {
                    Button { Task { await model.stopActiveTurn() } } label: {
                        Image(systemName: "stop.fill").font(Pad.font(11)).foregroundStyle(Pad.text)
                            .frame(width: 30, height: 30).background(Pad.slate100, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .keyboardShortcut(.escape, modifiers: [])
                    .help("Stop the reply (Esc)")
                } else {
                    Button { Task { await model.send() } } label: {
                        Image(systemName: "arrow.up").font(Pad.font(13, .semibold)).foregroundStyle(empty ? Pad.textFaint : Pad.onAccent)
                            .frame(width: 30, height: 30).background(empty ? Pad.slate100 : Pad.accent, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .disabled(empty)
                    .keyboardShortcut(.return, modifiers: .command)
                    .help("Send (⌘Return)")
                }
            }
            .padding(.horizontal, 8)
            .padding(.bottom, 8)
        }
        .background {
            RoundedRectangle(cornerRadius: 18, style: .continuous).fill(Pad.surface)
                .shadow(color: Pad.shadow, radius: 5, y: 2)
        }
        .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(writing ? Pad.brand500.opacity(0.65) : Pad.cardBorder, lineWidth: 0.75))
        .padding(12)
    }

    private var emptyPrompt: String {
        if notebook == nil { return model.contextScope == .none ? "Ask anything." : "Ask about your sources." }
        switch model.contextScope {
        case .none: return "Ask anything."
        case .activePage: return "Ask about this page."
        case .above, .below, .picked: return "Ask about these pages."
        case .selection: return "Ask about your selection."
        case .screen: return "Ask about what’s on screen."
        case .wholeNotebook: return "Ask about this notebook."
        }
    }

    private var suggestionButtons: some View {
        ForEach(suggestions, id: \.self) { suggestion in
            Button { model.draft = suggestion; Task { await model.send() } } label: {
                Text(suggestion).fixedSize()
            }
            .buttonStyle(.pad(.secondary, small: true))
        }
    }

    /// At most two, chosen by what's attached (P-25).
    private var suggestions: [String] {
        switch model.contextScope {
        case .activePage: ["Explain this page", "Check my working"]
        case .above, .below, .picked: ["Explain these pages", "Quiz me"]
        case .screen, .selection: ["Explain this", "Check my working"]
        case .wholeNotebook: ["Summarise the notebook", "Quiz me"]
        case .none: []
        }
    }
}

/// One line for the AI's work in a turn (P-09): what it's doing while live ("Thinking…", "Asking 2
/// other models…"), then "Thought for 12 s · 2 other models consulted". Click for the thinking and
/// each model's card. Everything stays recorded; nothing is unfolded by default.
private struct ActivityLine: View {
    let turnNum: Int
    let live: Bool
    let thinking: String
    let subtasks: [JSONValue]
    @Binding var open: Bool

    var body: some View {
        let running = subtasks.filter { ["running", "queued"].contains($0["status"]?.string ?? "running") }.count
        let label: String = {
            if live {
                if running > 0 { return "Asking \(running == 1 ? "another model" : "\(running) other models")…" }
                return "Thinking…"
            }
            var parts: [String] = []
            if !thinking.isEmpty { parts.append("Thought it through") }
            if !subtasks.isEmpty { parts.append(subtasks.count == 1 ? "1 other model consulted" : "\(subtasks.count) other models consulted") }
            return parts.joined(separator: " · ")
        }()
        VStack(alignment: .leading, spacing: 6) {
            Button { open.toggle() } label: {
                HStack(spacing: 6) {
                    if live { ProgressView().controlSize(.mini) }
                    Text(label).font(Pad.font(12, .medium))
                    Image(systemName: open ? "chevron.down" : "chevron.right").font(Pad.font(9, .semibold))
                }
                .foregroundStyle(Pad.textMuted)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(open ? "Hide the details" : "Show the thinking and each model consulted")
            if open {
                VStack(alignment: .leading, spacing: 8) {
                    if !thinking.isEmpty {
                        MacRichTextView(markdown: thinking, fontSize: 12.5)
                            .foregroundStyle(Pad.textMuted)
                    }
                    ForEach(Array(subtasks.enumerated()), id: \.offset) { _, sub in
                        let role = sub["role"]?.string, model = sub["model"]?.string
                        let status = sub["status"]?.string ?? "running"
                        HStack(spacing: 8) {
                            if status == "running" || status == "queued" { ProgressView().controlSize(.mini) }
                            else { Image(systemName: status == "done" ? "checkmark.circle" : "xmark.circle").font(Pad.font(11)).foregroundStyle(status == "done" ? Pad.textMuted : Pad.amber700) }
                            // Its role first, then its model (L-271); no role reads "Background task" (L-253).
                            Text([role ?? "Background task", model].compactMap { $0 }.joined(separator: " · ")).font(Pad.font(12, .medium))
                            Spacer()
                            Text(status == "done" ? "Finished" : status == "cancelled" ? "Stopped" : status.capitalized).font(Pad.font(11)).foregroundStyle(Pad.textFaint)
                        }
                        .padding(.horizontal, 10).padding(.vertical, 6)
                        .background(Pad.slate50, in: RoundedRectangle(cornerRadius: 8))
                    }
                }
                .padding(.leading, 10)
                .overlay(alignment: .leading) { Rectangle().fill(Pad.cardBorder).frame(width: 2) }
            }
        }
    }
}

/// One voice control with clear states (P-26): Talk, then Listening / Thinking / Speaking with End.
/// It looks nothing like Stop reply.
private struct VoiceButton: View {
    let dialogue: MacDialogueEngine
    let toggle: () -> Void
    var body: some View {
        Button(action: toggle) {
            if dialogue.active {
                HStack(spacing: 5) {
                    Image(systemName: "waveform").font(Pad.font(11))
                    Text(stateLabel).font(Pad.font(11, .medium))
                    Text("End").font(Pad.font(11, .semibold))
                }
                .foregroundStyle(Pad.accent)
                .padding(.horizontal, 8).frame(height: 26)
                .background(Pad.brand50, in: Capsule())
            } else {
                Image(systemName: "mic").font(Pad.font(13)).foregroundStyle(Pad.textMuted).frame(width: 30, height: 30)
            }
        }
        .buttonStyle(.plain)
        .help(dialogue.active ? "End the spoken conversation" : "Talk it through")
    }

    private var stateLabel: String {
        switch dialogue.phase {
        case .listening, .idle: "Listening"
        case .recording: "Hearing you"
        case .thinking: "Thinking"
        case .speaking: "Speaking"
        }
    }
}
