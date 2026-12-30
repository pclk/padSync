import AppKit
import UniformTypeIdentifiers
import PadModel
import SwiftUI

/// Native SwiftUI AI Chat & Spoken Dialogue panel for macOS.
/// Replaces the heavy `ScopedWebView("/notebook?id=...")` side panel so opening a notebook
/// does not boot another notebook editor, IndexedDB or WebSocket.
struct MacChatView: View {
    @Environment(MacSettingsModel.self) private var settings
    @Bindable var model: MacChatModel
    var notebook: MacNotebookModel? = nil
    /// Opens the dedicated review of what a turn sent back (P-27), by job id.
    var onReview: ((String) -> Void)? = nil

    var ipadPages: String?
    var contextPages: String?

    @AppStorage("mac.chat.readingSize") private var readingSize = 16
    @State private var reader = ConversationReader()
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
            if model.turns.isEmpty && model.outgoing == nil {
                emptyConversation
            } else {
                conversationArea
            }
            if let contextPages, !withoutPages {
                HStack(spacing: 12) {
                    if let ipadPages {
                        Label("iPad · \(ipadPages)", systemImage: "ipad.landscape")
                            .foregroundStyle(Pad.amber700)
                    }
                    Label("With next message · \(contextPages)", systemImage: "doc.text")
                        .foregroundStyle(Pad.brand700)
                    Spacer(minLength: 0)
                }
                .font(Pad.font(11, .medium)).lineLimit(1)
                .padding(.horizontal, 16).padding(.vertical, 6)
            }
            if model.dialogue.phase == .speaking {
                HStack(alignment: .top, spacing: 10) {
                    Image(systemName: "waveform").foregroundStyle(Pad.accent)
                    Text(model.dialogue.caption.isEmpty ? "Preparing speech…" : model.dialogue.caption)
                        .font(.system(size: CGFloat(readingSize))).lineSpacing(3)
                        .lineLimit(4).frame(maxWidth: .infinity, alignment: .leading)
                    Button("Interrupt") { model.interruptDialogue() }
                        .buttonStyle(.pad(.secondary, small: true))
                        .help("Stop playback and listen for your next question")
                }
                .padding(12).background(Pad.brand50, in: RoundedRectangle(cornerRadius: 12))
                .padding(.horizontal, 12)
            }
            composerArea
                .dropDestination(for: URL.self) { urls, _ in
                    model.attach(urls)
                    return urls.contains(where: \.isFileURL)
                }
        }
        .background(Pad.surface)
        .onAppear {
            AnswerPages.shared.warm()
            model.start()
        }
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

                PadDropdown(items: [14, 16, 18, 20].map { size in
                    PadDropdownItem(id: String(size), title: "\(size) pt", selected: readingSize == size) { readingSize = size }
                }, width: 156) {
                    Image(systemName: "textformat.size").frame(width: 32, height: 32)
                }
                .help("Chat text size")
                .accessibilityLabel("Chat text size")

                if model.selectedThread != nil {
                    PadMenu {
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
                    .buttonStyle(PadIconButtonStyle(size: 30)).fixedSize()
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
                    model.choose(choice)
                    model.selectedEffort = nil
                }
            }
        }
    }

    private var sourceItems: [PadDropdownItem] {
        [
            PadDropdownItem(id: "sources", title: model.scopeId.hasPrefix("cards:") ? "Cards" : "Sources", icon: "doc.text", selected: model.contextScope != .none) {
                model.contextScope = .activePage
            },
            PadDropdownItem(id: "none", title: "No context", icon: "bubble.left", selected: model.contextScope == .none) {
                model.contextScope = .none
            }
        ]
    }

    private var currentChoice: MacChatModel.CatalogChoice? {
        model.catalog.first { $0.agent == model.selectedAgent && $0.model == model.selectedModel && $0.account == model.selectedAccount }
    }

    private var currentModelLabel: String {
        currentChoice?.label ?? (model.selectedModel.isEmpty ? model.selectedAgent.capitalized : model.selectedModel)
    }

    /// The model by name first, as on the web, then its login where there's room. The tooltip and the menu have both.
    private var modelName: some View {
        let name = currentChoice.flatMap { $0.name.isEmpty ? nil : $0.name } ?? currentModelLabel
        let login = currentChoice?.login ?? ""
        return ViewThatFits(in: .horizontal) {
            if !login.isEmpty { Text(name + " · " + login) }
            Text(name).minimumScaleFactor(0.9)
        }.lineLimit(1)
    }

    // MARK: - Conversation

    private var emptyConversation: some View {
        ScrollView {
            VStack(spacing: 12) {
                if notebook != nil {
                    Image("NotebookStudy").resizable().scaledToFit().frame(width: 138)
                        .accessibilityHidden(true).padding(.bottom, 4)
                } else {
                    Image(systemName: "bubble.left").font(.system(size: 22)).foregroundStyle(Pad.brand700)
                        .frame(width: 44, height: 44).background(Pad.brand50, in: RoundedRectangle(cornerRadius: 14))
                }
                Text(emptyPrompt)
                    .font(Pad.font(Pad.title, .semibold)).foregroundStyle(Pad.text)
                    .multilineTextAlignment(.center)
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 8) { suggestionButtons }
                    VStack(spacing: 6) { suggestionButtons }
                }
            }
            .frame(maxWidth: .infinity)
            .padding(.horizontal, 18).padding(.vertical, 8)
        }
        .defaultScrollAnchor(.center, for: .alignment)
    }

    private var conversationArea: some View {
        ConversationScroll(chat: model.selectedThreadId, rows: rows, reader: reader, onReview: onReview)
            .onChange(of: model.outgoing != nil) { _, sending in
                if sending { reader.showLatest() }
            }
            .overlay(alignment: .bottom) {
                if reader.away {
                    Button { reader.showLatest() } label: {
                        Label("Jump to latest", systemImage: "arrow.down")
                    }
                    .buttonStyle(.padPrimary).clipShape(Capsule()).padding(.bottom, 6)
                }
            }
    }

    /// Two rows to a turn: what was asked with its activity, then the reply. The activity folds up when a
    /// reply finishes, and the line being read in that reply stays where it is.
    private var rows: [ConversationRow] {
        let model = model, size = CGFloat(readingSize), busy = model.isStreaming, reader = reader
        let review: ((String) -> Void)? = onReview == nil ? nil : { reader.onReview?($0) }
        var rows: [ConversationRow] = []
        for (index, turn) in model.turns.enumerated() {
            let last = index == model.turns.count - 1
            let id = "\(model.selectedThreadId ?? "")/\(Int(turn["turn"]?.jsNumber ?? Double(index)))"
            rows.append(ConversationRow(id: id, gap: index == 0 ? 16 : 24, value: [turn, .int(Int64(readingSize)), .bool(busy), .bool(last)]) {
                AnyView(TurnQuestion(model: model, turn: turn, size: size, busy: busy, isLast: last) { reader.stay() })
            })
            rows.append(ConversationRow(id: id + "/reply", gap: 10, value: [turn, .int(Int64(readingSize)), .bool(last)]) {
                AnyView(TurnReply(model: model, turn: turn, size: size, isLast: last, onReview: review))
            })
        }
        if let out = model.outgoing {
            rows.append(ConversationRow(id: "outgoing", gap: rows.isEmpty ? 16 : 24,
                                        value: [.string(out.question), .string(out.stage), .int(Int64(readingSize))]) {
                AnyView(VStack(alignment: .leading, spacing: 8) {
                    UserBubble(text: out.question, size: size)
                    HStack(spacing: 8) {
                        ProgressView()
                        Text(out.stage).font(Pad.sm).foregroundStyle(Pad.textBody)
                        Text(out.startedAt, style: .timer).font(Pad.sm).monospacedDigit()
                            .multilineTextAlignment(.trailing).foregroundStyle(Pad.textMuted)
                    }
                    .padding(.leading, 4)
                })
            })
        }
        return rows
    }

    // MARK: - Composer

    private var composerArea: some View {
        let empty = model.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return VStack(alignment: .leading, spacing: 0) {
            AttachmentStrip(model: model)
            // Return makes a new line; ⌘Return sends (M-102).
            // The hidden text sizes the editor: one line empty, up to eight as you type.
            Text(model.draft.isEmpty ? " " : model.draft + " ")
                .font(.system(size: CGFloat(readingSize))).lineLimit(1...8).padding(.horizontal, 5).padding(.vertical, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .opacity(0).accessibilityHidden(true)
                .overlay(alignment: .topLeading) {
                    ZStack(alignment: .topLeading) {
                        if model.draft.isEmpty {
                            Text("Ask anything…").font(.system(size: CGFloat(readingSize))).foregroundStyle(Pad.textMuted).padding(.horizontal, 5).padding(.vertical, 8).allowsHitTesting(false)
                        }
                        TextEditor(text: Binding(get: { model.draft }, set: { next in
                            if notebook != nil, !next.isEmpty { model.beginNotebookDraft() }
                            model.draft = next
                        }))
                            .focused($writing)
                            .onChange(of: model.focusRequested, initial: true) {
                                guard model.focusRequested else { return }
                                model.focusRequested = false
                                writing = true
                                // Set the insertion point once, after SwiftUI has focused the
                                // editor. A bound TextSelection can restore the previous caret
                                // when the editor grows or the model picker updates.
                                DispatchQueue.main.async {
                                    let window = notebook?.column?.window ?? NSApp.keyWindow
                                    guard writing, let editor = window?.firstResponder as? NSTextView,
                                          editor.isEditable, !editor.hasMarkedText(), editor.string == model.draft else { return }
                                    editor.setSelectedRange(NSRange(location: editor.string.utf16.count, length: 0))
                                }
                            }
                            .onPasteCommand(of: [.image, .pdf, .fileURL]) { _ in model.pasteFiles() }
                            .font(.system(size: CGFloat(readingSize)))
                            .foregroundStyle(Pad.text)
                            .scrollContentBackground(.hidden)
                            .scrollIndicators(.never)
                            .padding(.vertical, 4)
                    }
                }
            .padding(.horizontal, 10)
            .padding(.top, 8)

            // The column can be 340 pt wide. The model's name takes its room first, the context's name next.
            HStack(spacing: 0) {
                if withoutPages {
                    Label("No pages", systemImage: "doc").font(Pad.xs).foregroundStyle(Pad.textMuted)
                } else if let notebook {
                    NotebookContextPicker(book: notebook, chat: model).layoutPriority(1)
                } else {
                    let name = model.contextScope == .none ? "No context" : model.scopeId.hasPrefix("cards:") ? "Cards" : "Sources"
                    PadDropdown(items: sourceItems, width: 220, edge: .top) {
                        ContextChip(name: name, icon: model.contextScope == .none ? "bubble.left" : "doc.text")
                    }
                    .layoutPriority(1)
                    .help("What's sent with the question")
                }
                PadDropdown(items: modelItems, width: 290, edge: .top) {
                    HStack(spacing: 3) {
                        modelName
                        Image(systemName: "chevron.down").font(Pad.font(9, .semibold))
                    }
                    .font(Pad.font(12, .medium)).foregroundStyle(Pad.textMuted)
                    .padding(.horizontal, 6).frame(height: 26)
                    .contentShape(Rectangle())
                }
                .layoutPriority(2)
                .help("Model · " + currentModelLabel)
                let isDefault = model.isDefaultModel
                let action = isDefault ? "Clear default for new chats" : "Make this model and effort the default for new chats"
                Button {
                    let choice: JSONValue = isDefault ? .null : model.modelChoice
                    Task {
                        await settings.savePreference("chat.defaultModel", choice)
                        if let error = settings.error { model.error = error }
                    }
                } label: {
                    Image(systemName: isDefault ? "star.fill" : "star")
                }
                .buttonStyle(.padIcon(size: 30))
                .disabled(settings.loading || settings.saving)
                .help(action)
                .accessibilityLabel(action)
                if let choice = currentChoice {
                    PadDropdown(items: ([""] + choice.efforts).map { effort in
                        PadDropdownItem(id: effort, title: effort.isEmpty ? "Default" : effort.capitalized,
                                        heading: effort.isEmpty ? "Account · " + (choice.account.isEmpty ? choice.agent : choice.account) : nil,
                                        selected: (model.selectedEffort ?? "") == effort) {
                            model.selectedEffort = effort.isEmpty ? nil : effort
                        }
                    }, edge: .top) {
                        Image(systemName: "slider.horizontal.3").frame(width: 32, height: 32)
                    }.help("Account and effort").accessibilityLabel("Account and effort")
                }
                Spacer(minLength: 0)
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

    private var withoutPages: Bool { notebook?.sections.isEmpty == true }

    private var emptyPrompt: String {
        if withoutPages { return "Ask a question without attaching a page." }
        if model.scopeId.hasPrefix("cards:") { return model.contextScope == .none ? "Ask anything." : "Ask about this deck or propose changes." }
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
                HStack(spacing: 6) {
                    if notebook != nil {
                        NotebookGlyph(suggestion == suggestions.first ? "Explain" : "Check", size: 16)
                            .foregroundStyle(Pad.brand700)
                    }
                    Text(suggestion).fixedSize()
                }
            }
            .buttonStyle(.pad(.secondary, small: true))
        }
    }

    /// At most two, chosen by what's attached (P-25).
    private var suggestions: [String] {
        if withoutPages { return [] }
        if model.scopeId.hasPrefix("cards:"), model.contextScope != .none { return ["Explain this card", "Find gaps in this deck"] }
        return switch model.contextScope {
        case .activePage: ["Explain this page", "Check my working"]
        case .above, .below, .picked: ["Explain these pages", "Quiz me"]
        case .screen, .selection: ["Explain this", "Check my working"]
        case .wholeNotebook: ["Summarise the notebook", "Quiz me"]
        case .none: []
        }
    }
}

private func isLive(_ turn: JSONValue) -> Bool {
    ["queued", "running", "uploading"].contains(turn["status"]?.string ?? "done")
}

private struct UserBubble: View {
    let text: String
    let size: CGFloat
    var body: some View {
        HStack {
            Spacer(minLength: 28)
            Text(text).lineSpacing(3)
                .font(.system(size: size))
                .foregroundStyle(Pad.text)
                .textSelection(.enabled)
                .padding(.horizontal, 14)
                .padding(.vertical, 9)
                .background(Pad.brand50, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        }
    }
}

/// What was asked and sent, and what the AI did with it.
private struct TurnQuestion: View {
    let model: MacChatModel
    let turn: JSONValue
    let size: CGFloat
    let busy: Bool
    let isLast: Bool
    let onOpen: () -> Void
    @State private var editing = false
    @State private var draft = ""

    var body: some View {
        let question = turn["question"]?.string ?? ""
        let thinking = turn["thinking"]?.string ?? ""
        let subtasks = turn["subtasks"]?.array ?? []
        let evidence = MacReply(turn["output"]?.string ?? "").evidence
        let live = isLive(turn)

        VStack(alignment: .leading, spacing: 10) {
            if !question.isEmpty {
                if editing {
                    PadTextArea(placeholder: "Question", text: $draft, minHeight: 76)
                    HStack {
                        Button("Cancel") { editing = false }
                        Button("Send edited question") {
                            let question = draft
                            editing = false
                            Task { await model.editQuestion(question, turn: Int(turn["turn"]?.jsNumber ?? 0)) }
                        }.disabled(draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                } else {
                    UserBubble(text: question, size: size)
                    if !live {
                        Button("Edit question") { editing = true; draft = question }
                            .buttonStyle(.pad(.ghost, small: true)).font(Pad.xs).disabled(busy)
                    }
                }
                if isLast && turn["status"]?.string != "uploading" { SentPictures(model: model, turn: turn).id(turn["jobId"]?.string) }
                TurnReceipt(turn: turn)
            }
            if live || !thinking.isEmpty || !subtasks.isEmpty || !evidence.isEmpty || turn["finishedAt"]?.string != nil {
                ActivityLine(model: model, evidence: evidence, turn: turn, live: live, thinking: thinking, subtasks: subtasks,
                             size: size - 1, onOpen: onOpen)
            }
        }
    }
}

/// The answer, its sources and what can be done with it.
private struct TurnReply: View {
    let model: MacChatModel
    let turn: JSONValue
    let size: CGFloat
    let isLast: Bool
    let onReview: ((String) -> Void)?
    @State private var copied = false

    var body: some View {
        let number = Int(turn["turn"]?.jsNumber ?? 0)
        let reply = MacReply(turn["output"]?.string ?? "")
        let output = reply.text
        let status = turn["status"]?.string ?? "done"
        let error = turn["error"]?.string ?? ""
        let live = isLive(turn)

        VStack(alignment: .leading, spacing: 10) {
            if !output.isEmpty {
                if turn["options"]?["dialogue"]?.bool == true {
                    DialogueReply(turn: turn, size: size)
                } else {
                    MacChatAnswer(markdown: output, fontSize: size, streaming: live)
                }
            }

            ForEach(reply.sources) { source in
                if let anchor = source.anchor {
                    Button { model.openCitation?(anchor) } label: {
                        Label(source.label, systemImage: "doc.text.magnifyingglass").multilineTextAlignment(.leading)
                    }.buttonStyle(.pad(.ghost, small: true)).help(anchor["quote"]?.string ?? "Open source")
                } else {
                    Text("Source unavailable · the reply did not include a location.").font(Pad.sm)
                }
            }
            if isLast && (status == "error" || status == "cancelled") {
                Button("Retry") { Task { await model.regenerate(turnNumber: number) } }
            }

            // What the AI sent back is reviewed in its own view (P-27, L-275).
            let returned = (turn["resultFiles"]?.array ?? []).filter { !($0["path"]?.string ?? "").hasPrefix("visual/") }
            if !live, !returned.isEmpty, let job = turn["jobId"]?.string, let onReview {
                Button("Review AI results (\(returned.count))") { onReview(job) }.buttonStyle(.pad(.secondary, small: true))
            }

            if !error.isEmpty {
                PadInlineError(message: error.components(separatedBy: "\n").first ?? error, detail: error)
            }

            if !live && !output.isEmpty {
                HStack(spacing: 10) {
                    Button {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(output, forType: .string)
                        copied = true
                        Task {
                            try? await Task.sleep(for: .seconds(1.4))
                            copied = false
                        }
                    } label: {
                        Image(systemName: copied ? "checkmark" : "doc.on.doc").font(.caption)
                    }
                    .buttonStyle(.pad(.ghost, small: true))
                    .help("Copy answer")

                    if isLast && status == "done" {
                        Button {
                            Task { await model.regenerate(turnNumber: number) }
                        } label: {
                            Image(systemName: "arrow.clockwise").font(.caption)
                        }
                        .buttonStyle(.pad(.ghost, small: true))
                        .help("Regenerate")
                    }

                    Button {
                        Task { await model.fork(uptoTurn: number) }
                    } label: {
                        Image(systemName: "arrow.triangle.branch").font(.caption)
                    }
                    .buttonStyle(.pad(.ghost, small: true))
                    .help("Start new chat from here")

                    Spacer()
                }
                .foregroundStyle(Pad.textFaint)
            }
        }
    }
}

/// Subtitles follow playback independently. Each turn keeps a readable transcript
/// even when no reference was requested or the model only returned speech.
private struct DialogueReply: View {
    let turn: JSONValue
    let size: CGFloat
    @State private var expanded: Bool?

    var body: some View {
        let parts = MacChatModel.dialogueParts(turn)
        let hasReference = parts.reference?.isEmpty == false
        VStack(alignment: .leading, spacing: 12) {
            if !parts.spoken.isEmpty {
                DisclosureGroup(isExpanded: Binding(
                    get: { expanded ?? !hasReference },
                    set: { expanded = $0 }
                )) {
                    Text(parts.spoken).font(.system(size: size)).lineSpacing(4)
                        .textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.top, 6)
                } label: {
                    Label("Spoken reply", systemImage: "waveform").font(Pad.baseMedium)
                }
                .foregroundStyle(Pad.textBody)
            }
            if let reference = parts.reference, !reference.isEmpty {
                VStack(alignment: .leading, spacing: 12) {
                    Label("Visual reference", systemImage: "book.pages")
                        .font(Pad.baseMedium).foregroundStyle(Pad.brand700)
                    MacChatAnswer(markdown: reference, fontSize: size)
                }
                .padding(14)
                .background(Pad.slate50, in: RoundedRectangle(cornerRadius: 14))
                .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(Pad.cardBorder))
            }
        }
    }
}

/// Keep the latest progress visible without letting a long activity log displace the answer.
private struct ActivityLine: View {
    let model: MacChatModel
    let evidence: [String]
    let turn: JSONValue
    let live: Bool
    let thinking: String
    let subtasks: [JSONValue]
    let size: CGFloat
    let onOpen: () -> Void
    @State private var open = false
    @State private var firstSeen = Date()

    private var label: String {
        if live {
            switch turn["status"]?.string {
            case "queued": return "Waiting for your Mac"
            case "uploading": return "Uploading"
            default: break
            }
            if !(turn["output"]?.string ?? "").isEmpty { return "Writing reply" }
            if let task = subtasks.first(where: { ["queued", "running"].contains($0["status"]?.string ?? "") }) {
                return task["title"]?.string ?? "Consulting another model"
            }
            return thinking.isEmpty ? "Working" : "Thinking"
        }
        var parts: [String] = []
        if let start = turn["trace"]?["bridge.agent_spawn"]?.jsNumber,
           let answer = turn["trace"]?["bridge.answer_start"]?.jsNumber, answer > start {
            parts.append("Thought for \(max(1, Int(((answer - start) / 1000).rounded()))) s")
        }
        if !subtasks.isEmpty { parts.append("\(subtasks.count) other model\(subtasks.count == 1 ? "" : "s")") }
        return parts.isEmpty ? "Activity" : parts.joined(separator: " · ")
    }

    private func status(opens: Bool) -> some View {
        HStack(spacing: 8) {
            if live { ProgressView() }
            Text(label).font(.system(size: 13, weight: .medium)).lineLimit(2)
            if live {
                let start = turn["createdAt"]?.string.flatMap { try? Date($0, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)) }
                Text(start ?? firstSeen, style: .timer).monospacedDigit().font(Pad.sm)
                    .multilineTextAlignment(.trailing)
            }
            if opens { Image(systemName: open ? "chevron.down" : "chevron.right").font(Pad.xs) }
        }
        .foregroundStyle(Pad.textBody).contentShape(Rectangle())
    }

    var body: some View {
        let details = !thinking.isEmpty || !subtasks.isEmpty || !evidence.isEmpty || turn["finishedAt"]?.string != nil
        VStack(alignment: .leading, spacing: 9) {
            // A button only once there's something to open: a disabled one fades the status you're waiting on.
            if details {
                Button {
                    // Keep the start of a long disclosure in view for reading.
                    if !open { onOpen() }
                    open.toggle()
                } label: { status(opens: true) }
                .buttonStyle(.plain)
                .accessibilityValue(open ? "Expanded" : "Collapsed")
            } else {
                status(opens: false).accessibilityElement(children: .combine)
            }
            if open {
                if let start = turn["createdAt"]?.string.flatMap(ISO8601DateFormatter.padChat.date),
                   let end = turn["finishedAt"]?.string.flatMap(ISO8601DateFormatter.padChat.date) {
                    Text("Total time \(String(format: "%.1f", end.timeIntervalSince(start))) s").font(Pad.sm)
                }
                if let cost = model.estimate(turn) { Text(cost).font(Pad.sm) }
                if !evidence.isEmpty {
                    Text("Evidence and differences").font(Pad.baseMedium)
                    ForEach(Array(evidence.enumerated()), id: \.offset) { _, text in Text(text).font(Pad.sm).textSelection(.enabled) }
                }
                ForEach(Array(subtasks.enumerated()), id: \.offset) { _, task in
                    let name = task["title"]?.string ?? task["role"]?.string ?? "Background task"
                    let result = task["error"]?.string ?? task["output"]?.string ?? ""
                    if ["running", "queued"].contains(task["status"]?.string ?? ""),
                       let id = task["id"]?.string, let job = turn["jobId"]?.string {
                        Button("Stop helper · \(name)") { Task { await model.stopHelper(job: job, task: id) } }
                    }
                    DisclosureGroup {
                        MacChatAnswer(markdown: result, fontSize: size, streaming: live)
                    } label: {
                        VStack(alignment: .leading, spacing: 3) {
                            Text(name).font(Pad.baseMedium)
                            Text([task["model"]?.string, task["status"]?.string?.capitalized]
                                .compactMap { $0 }.joined(separator: " · ")).font(Pad.sm)
                        }
                    }
                    .disabled(result.isEmpty)
                }
                if !thinking.isEmpty { MacChatAnswer(markdown: thinking, fontSize: size, streaming: live) }
            } else if live && !thinking.isEmpty && (turn["output"]?.string ?? "").isEmpty {
                Text(String(thinking.suffix(480)).trimmingCharacters(in: .whitespacesAndNewlines))
                    .font(.system(size: size)).lineSpacing(3).lineLimit(4).truncationMode(.head)
                    .foregroundStyle(Pad.textBody)
            }
        }
        .padding(live || open ? 12 : 0)
        .background(live || open ? Pad.slate50 : Color.clear, in: RoundedRectangle(cornerRadius: 12))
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

/// A widget owns its isolated web view. Only send the surrounding Markdown
/// to the answer reader, whose security policy does not allow user scripts.
struct MacChatAnswer: View {
    let markdown: String
    let fontSize: CGFloat
    var streaming = false

    enum Part: Equatable {
        case text(String)
        case widget(String)
        case pending(String)
    }

    static func parts(_ markdown: String, streaming: Bool = false) -> [Part] {
        guard markdown.contains("interactive") else { return [.text(markdown)] }
        var parts: [Part] = []
        var start = markdown.startIndex
        var opening: (fence: MacMarkdownFence, start: String.Index)?
        func appendText(until end: String.Index) {
            let text = markdown[start..<end]
            if text.contains(where: { !$0.isWhitespace }) { parts.append(.text(String(text))) }
        }
        // Track ordinary code fences too, so a quoted example of a widget stays code.
        for line in markdown.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline) {
            guard let fence = MacMarkdownFence(line) else { continue }
            guard let open = opening else {
                opening = (fence, line.startIndex)
                continue
            }
            guard fence.closes(open.fence) else { continue }
            opening = nil
            guard open.fence.widgetTitle != nil else { continue }
            appendText(until: open.start)
            parts.append(.widget(String(markdown[open.start..<line.endIndex])))
            start = line.endIndex
        }
        if streaming, let opening, let title = opening.fence.widgetTitle {
            appendText(until: opening.start)
            parts.append(.pending(title))
        } else {
            appendText(until: markdown.endIndex)
        }
        return parts
    }

    var body: some View {
        let parts = Self.parts(markdown, streaming: streaming)
        ForEach(Array(parts.enumerated()), id: \.offset) { _, part in
            switch part {
            case .text(let text): ChatAnswer(markdown: text, fontSize: fontSize, streaming: streaming)
            case .widget(let block): ChatWidget(block: block, fontSize: fontSize)
            case .pending(let title):
                ProgressView(title.isEmpty ? "Building interactive…" : "Building \(title)…")
                    .controlSize(.small).font(Pad.sm).foregroundStyle(Pad.textMuted)
            }
        }
    }
}

/// Runs from when it's first scrolled near, and keeps what you did in it when you scroll away.
private struct ChatWidget: View {
    let block: String
    let fontSize: CGFloat
    @Environment(\.conversationPlace) private var place
    @State private var seen = false

    var body: some View {
        let near = place?.near != false
        Group {
            if seen || near {
                MacRichTextView(markdown: block, fontSize: fontSize, allowWidgets: true)
            } else {
                Color.clear.frame(height: 280)
            }
        }
        .onChange(of: near, initial: true) { if near { seen = true } }
    }
}
