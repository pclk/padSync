import AppKit
import PadModel
import SwiftUI

/// Native SwiftUI AI Chat & Spoken Dialogue panel for macOS.
/// Replaces the heavy `ScopedWebView("/notebook?id=...")` side panel so opening a notebook
/// requires zero WebKit boot, zero duplicate `NotebookEditor`, and zero second IndexedDB/WebSocket.
struct MacChatView: View {
    @Bindable var model: MacChatModel
    var onOpenWebFallback: (() -> Void)? = nil

    @State private var expandedThinking: Set<Int> = []
    @State private var copiedTurn: Int?

    var body: some View {
        VStack(spacing: 0) {
            headerBar
            if let err = model.error {
                Label(err, systemImage: "exclamationmark.triangle.fill")
                    .font(Pad.xs).foregroundStyle(Pad.rose800).lineLimit(2)
                    .padding(.horizontal, 12).padding(.vertical, 8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Pad.rose50)
            }
            conversationArea
            composerArea
        }
        .background(Pad.surface)
        .onAppear { model.start() }
        .onDisappear { model.stop() }
    }

    // MARK: - Header

    private var headerBar: some View {
        HStack(spacing: 8) {
            Menu {
                Button { model.startNewThread() } label: { Label("New chat", systemImage: "square.and.pencil") }
                if !model.threads.isEmpty {
                    Divider()
                    ForEach(model.threads) { t in
                        Button { Task { await model.selectThread(t.id) } } label: {
                            if t.id == model.selectedThreadId { Label(t.pinned ? "★ \(t.title)" : t.title, systemImage: "checkmark") }
                            else { Text(t.pinned ? "★ \(t.title)" : t.title) }
                        }
                    }
                }
            } label: {
                HStack(spacing: 5) {
                    Text(model.selectedThread?.title ?? "New chat").font(Pad.smMedium).foregroundStyle(Pad.text).lineLimit(1)
                    Image(systemName: "chevron.down").font(Pad.font(10, .semibold)).foregroundStyle(Pad.textMuted)
                }
                .contentShape(Rectangle())
            }
            .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden)
            .help("Your chats")

            Spacer()

            if model.selectedThread != nil {
                Menu {
                    Button("Copy transcript (Markdown)") {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(model.exportTranscriptMarkdown(), forType: .string)
                    }
                    Button(model.selectedThread?.pinned == true ? "Unpin chat" : "Pin chat") { Task { await model.togglePinSelected() } }
                    if let lastTurn = model.turns.last?["turn"]?.int {
                        Button("Fork from here") { Task { await model.fork(uptoTurn: Int(lastTurn)) } }
                    }
                    if let onOpenWebFallback {
                        Divider()
                        Button("Open the full web chat…", action: onOpenWebFallback)
                    }
                    Divider()
                    Button("Delete chat", role: .destructive) { Task { await model.deleteSelectedThread() } }
                } label: {
                    Image(systemName: "ellipsis").font(Pad.font(14, .semibold)).foregroundStyle(Pad.textMuted).frame(width: 30, height: 30).contentShape(Rectangle())
                }
                .menuStyle(.button).buttonStyle(PadIconButtonStyle(size: 30)).menuIndicator(.hidden).fixedSize()
            }
            Button { model.startNewThread() } label: { Image(systemName: "square.and.pencil") }
                .buttonStyle(.padIcon(size: 30))
                .help("New chat")
        }
        .padding(.horizontal, 16)
        .frame(height: 48)
    }

    private var currentModelLabel: String {
        if let hit = model.catalog.first(where: { $0.agent == model.selectedAgent && $0.model == model.selectedModel }) {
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
                        VStack(spacing: 8) {
                            PadIconTile(icon: "sparkles", size: 44).padding(.bottom, 8)
                            Text("What are we working on?").font(Pad.font(18, .semibold)).foregroundStyle(Pad.text)
                            Text("Ask about the page you are writing on. The page the iPad is on is sent along by default.")
                                .font(Pad.sm).foregroundStyle(Pad.slate500).multilineTextAlignment(.center).frame(maxWidth: 320)
                            FlowLayout(spacing: 8) {
                                ForEach(["Explain this step by step", "Check my working", "Quiz me on this", "Summarise the key ideas"], id: \.self) { s in
                                    Button {
                                        model.draft = s
                                        Task { await model.send() }
                                    } label: {
                                        Text(s).font(Pad.sm).foregroundStyle(Pad.textBody)
                                            .padding(.horizontal, 12).frame(height: 32)
                                            .overlay(Capsule().strokeBorder(Pad.borderStrong))
                                            .contentShape(Capsule())
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                            .frame(maxWidth: 360)
                            .padding(.top, 12)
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

            // Thinking block (streams open while live, collapses once answered)
            if !thinking.isEmpty {
                let open = live || expandedThinking.contains(turnNum)
                VStack(alignment: .leading, spacing: 4) {
                    Button {
                        if expandedThinking.contains(turnNum) { expandedThinking.remove(turnNum) }
                        else { expandedThinking.insert(turnNum) }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: open ? "chevron.down" : "chevron.right")
                                .font(.caption2)
                            Text(live ? "Thinking…" : "Thought process")
                                .font(.caption.weight(.medium))
                        }
                        .foregroundStyle(Pad.textMuted)
                    }
                    .buttonStyle(.plain)

                    if open {
                        MacRichTextView(markdown: thinking, fontSize: 12.5)
                            .foregroundStyle(Pad.textMuted)
                            .padding(.leading, 10)
                            .overlay(alignment: .leading) {
                                Rectangle().fill(Pad.border).frame(width: 2)
                            }
                    }
                }
            }

            // Sub-agents (if any)
            if let subtasks = turn["subtasks"]?.array, !subtasks.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(Array(subtasks.enumerated()), id: \.offset) { _, sub in
                        let subLabel = sub["role"]?.string ?? sub["model"]?.string ?? "Sub-agent"
                        let subStatus = sub["status"]?.string ?? "running"
                        HStack(spacing: 8) {
                            if subStatus == "running" || subStatus == "queued" {
                                ProgressView().controlSize(.mini)
                            } else {
                                Image(systemName: subStatus == "done" ? "checkmark.circle.fill" : "xmark.circle")
                                    .foregroundStyle(subStatus == "done" ? Pad.emerald700 : Pad.amber700)
                                    .font(.caption)
                            }
                            Text(subLabel).font(.caption.weight(.medium))
                            Spacer()
                            Text(subStatus).font(.caption2).foregroundStyle(Pad.textMuted)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(Pad.slate50, in: RoundedRectangle(cornerRadius: 10))
                        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Pad.border))
                    }
                }
            }

            // Main streamed reply
            if !output.isEmpty {
                MacRichTextView(markdown: output, fontSize: 14)
            } else if live {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text(status == "queued" ? "Waiting for Mac bridge…" : "Answering…")
                        .font(.caption)
                        .foregroundStyle(Pad.textMuted)
                }
            }

            if let errMsg, !errMsg.isEmpty {
                Label(errMsg, systemImage: "exclamationmark.circle")
                    .font(.caption)
                    .foregroundStyle(Pad.rose700)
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
                    .help("Fork thread here")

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
            HStack(spacing: 6) {
                ForEach(Array(MacChatModel.ContextScope.allCases.enumerated()), id: \.element.id) { i, scope in
                    let on = model.contextScope == scope
                    Button { model.contextScope = scope } label: {
                        HStack(spacing: 5) {
                            Text(scope.rawValue)
                            Text("⌥\(i + 1)").font(Pad.font(10).monospaced()).opacity(0.6)
                        }
                        .font(Pad.font(12, .medium))
                        .foregroundStyle(on ? Pad.onAccent : Pad.textBody)
                        .padding(.horizontal, 9).frame(height: 24)
                        .background(on ? Pad.accent : .clear, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .keyboardShortcut(KeyEquivalent(Character("\(i + 1)")), modifiers: .option)
                    .help("Send \(scope.rawValue.lowercased()) with the question")
                }
                Spacer()
            }
            .padding(8)
            .overlay(alignment: .bottom) { Rectangle().fill(Pad.border).frame(height: 1) }

            TextField("", text: $model.draft, prompt: Text("Ask anything about your notes…").foregroundStyle(Pad.textFaint), axis: .vertical)
                .textFieldStyle(.plain)
                .font(Pad.sm)
                .foregroundStyle(Pad.text)
                .lineLimit(1...8)
                .padding(.horizontal, 16)
                .padding(.vertical, 14)
                .onSubmit { Task { await model.send() } }

            HStack(spacing: 6) {
                Menu {
                    ForEach(model.catalog) { c in
                        Button {
                            model.selectedAgent = c.agent
                            model.selectedModel = c.model
                        } label: {
                            if model.selectedAgent == c.agent && model.selectedModel == c.model { Label(c.label, systemImage: "checkmark") } else { Text(c.label) }
                        }
                    }
                } label: {
                    HStack(spacing: 4) {
                        Text(currentModelLabel).lineLimit(1)
                        Image(systemName: "chevron.down").font(Pad.font(9, .semibold))
                    }
                    .font(Pad.font(13)).foregroundStyle(Pad.textMuted)
                    .padding(.horizontal, 8).frame(height: 30)
                    .contentShape(Rectangle())
                }
                .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden).fixedSize()
                .help("Choose the AI model")
                Spacer()
                Button { model.dialogue.toggle() } label: {
                    HStack(spacing: 4) {
                        Image(systemName: model.dialogue.active ? "waveform" : "mic")
                        if model.dialogue.active { Text(model.dialogue.phase.rawValue.capitalized).font(Pad.font(11, .medium)) }
                    }
                    .foregroundStyle(model.dialogue.active ? Pad.rose600 : Pad.textMuted)
                }
                .buttonStyle(.padIcon(size: 30, active: model.dialogue.active))
                .help("Talk it through (spoken dialogue)")
                if model.isStreaming {
                    Button { Task { await model.stopActiveTurn() } } label: {
                        Image(systemName: "stop.fill").font(Pad.font(11)).foregroundStyle(Pad.onAccent)
                            .frame(width: 32, height: 32).background(Pad.rose600, in: Circle())
                    }
                    .buttonStyle(.plain)
                    .help("Stop the reply")
                } else {
                    Button { Task { await model.send() } } label: {
                        Image(systemName: "arrow.up").font(Pad.font(13, .semibold)).foregroundStyle(empty ? Pad.textFaint : Pad.onAccent)
                            .frame(width: 32, height: 32).background(empty ? Pad.slate100 : Pad.accent, in: Circle())
                    }
                    .buttonStyle(.plain)
                    .disabled(empty)
                    .keyboardShortcut(.return, modifiers: .command)
                    .help("Send (⌘↩)")
                }
            }
            .padding(.horizontal, 8)
            .padding(.bottom, 8)
        }
        .background(Pad.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(Pad.borderStrong))
        .padding(12)
    }
}
