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
            Divider()
            if let err = model.error {
                HStack(spacing: 6) {
                    Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
                    Text(err).font(.caption).lineLimit(2)
                    Spacer()
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(Color.orange.opacity(0.1))
                Divider()
            }
            conversationArea
            Divider()
            composerArea
        }
        .background(Color(nsColor: .windowBackgroundColor))
        .onAppear { model.start() }
        .onDisappear { model.stop() }
    }

    // MARK: - Header

    private var headerBar: some View {
        HStack(spacing: 8) {
            Menu {
                Button {
                    model.startNewThread()
                } label: {
                    Label("New Chat", systemImage: "square.and.pencil")
                }
                if !model.threads.isEmpty {
                    Divider()
                    ForEach(model.threads) { t in
                        Button {
                            Task { await model.selectThread(t.id) }
                        } label: {
                            HStack {
                                if t.id == model.selectedThreadId { Image(systemName: "checkmark") }
                                Text(t.pinned ? "★ \(t.title)" : t.title)
                            }
                        }
                    }
                }
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "bubble.left.and.bubble.right")
                        .font(.caption)
                    Text(model.selectedThread?.title ?? "New Chat")
                        .font(.subheadline.weight(.medium))
                        .lineLimit(1)
                    Image(systemName: "chevron.down")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
            }
            .menuStyle(.borderlessButton)
            .fixedSize(horizontal: false, vertical: true)

            Spacer()

            // Model selector
            Menu {
                ForEach(model.catalog) { c in
                    Button {
                        model.selectedAgent = c.agent
                        model.selectedModel = c.model
                    } label: {
                        HStack {
                            if model.selectedAgent == c.agent && model.selectedModel == c.model {
                                Image(systemName: "checkmark")
                            }
                            Text(c.label)
                        }
                    }
                }
            } label: {
                Text(currentModelLabel)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(Color.secondary.opacity(0.12), in: Capsule())
            }
            .menuStyle(.borderlessButton)
            .help("Choose AI model")

            Button {
                model.startNewThread()
            } label: {
                Image(systemName: "square.and.pencil")
            }
            .buttonStyle(.borderless)
            .help("New chat")

            if model.selectedThread != nil {
                Menu {
                    Button("Copy Transcript (Markdown)") {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(model.exportTranscriptMarkdown(), forType: .string)
                    }
                    Button(model.selectedThread?.pinned == true ? "Unpin Thread" : "Pin Thread") {
                        Task { await model.togglePinSelected() }
                    }
                    if let lastTurn = model.turns.last?["turn"]?.int {
                        Button("Fork from Here") {
                            Task { await model.fork(uptoTurn: Int(lastTurn)) }
                        }
                    }
                    if let onOpenWebFallback {
                        Divider()
                        Button("Open Full Web Chat…", action: onOpenWebFallback)
                    }
                    Divider()
                    Button("Delete Thread", role: .destructive) {
                        Task { await model.deleteSelectedThread() }
                    }
                } label: {
                    Image(systemName: "ellipsis.circle")
                }
                .menuStyle(.borderlessButton)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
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
                            Image(systemName: "sparkles")
                                .font(.title2)
                                .foregroundStyle(.secondary)
                            Text("Ask anything about this notebook")
                                .font(.subheadline.weight(.medium))
                            Text("Native Mac Chat · zero WebKit overhead")
                                .font(.caption)
                                .foregroundStyle(.tertiary)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.top, 70)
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
                                    .foregroundStyle(.secondary)
                            }
                            .padding(.leading, 4)
                        }
                        .id("outgoing")
                    }
                }
                .padding(14)
            }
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
                        .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)

                    if open {
                        MacRichTextView(markdown: thinking, fontSize: 12.5)
                            .foregroundStyle(.secondary)
                            .padding(.leading, 10)
                            .overlay(alignment: .leading) {
                                Rectangle().fill(Color.secondary.opacity(0.25)).frame(width: 2)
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
                                    .foregroundStyle(subStatus == "done" ? .green : .orange)
                                    .font(.caption)
                            }
                            Text(subLabel).font(.caption.weight(.medium))
                            Spacer()
                            Text(subStatus).font(.caption2).foregroundStyle(.secondary)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 8))
                        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Color(nsColor: .separatorColor)))
                    }
                }
            }

            // Main streamed reply
            if !output.isEmpty {
                MacRichTextView(markdown: output, fontSize: 13.5)
            } else if live {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text(status == "queued" ? "Waiting for Mac bridge…" : "Answering…")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }

            if let errMsg, !errMsg.isEmpty {
                Label(errMsg, systemImage: "exclamationmark.circle")
                    .font(.caption)
                    .foregroundStyle(.red)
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
                .foregroundStyle(.secondary)
            }
        }
    }

    private func userBubble(_ text: String) -> some View {
        HStack {
            Spacer(minLength: 28)
            Text(text)
                .font(.system(size: 13.5))
                .textSelection(.enabled)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(Color.accentColor.opacity(0.14), in: RoundedRectangle(cornerRadius: 12))
        }
    }

    // MARK: - Composer

    private var composerArea: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Picker("Context", selection: $model.contextScope) {
                    ForEach(MacChatModel.ContextScope.allCases) { scope in
                        Text(scope.rawValue).tag(scope)
                    }
                }
                .labelsHidden()
                .controlSize(.small)
                .frame(maxWidth: 155)

                Spacer()

                // Native AVAudioEngine + AVSpeechSynthesizer Dialogue toggle
                Button {
                    model.dialogue.toggle()
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: model.dialogue.active ? "waveform.circle.fill" : "mic")
                            .foregroundStyle(model.dialogue.active ? .red : .secondary)
                        if model.dialogue.active {
                            Text(model.dialogue.phase.rawValue.capitalized)
                                .font(.caption2)
                        }
                    }
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .help("Toggle native spoken dialogue mode")
            }

            HStack(alignment: .bottom, spacing: 8) {
                TextField("Ask a question…", text: $model.draft, axis: .vertical)
                    .textFieldStyle(.plain)
                    .lineLimit(1...6)
                    .padding(8)
                    .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 8))
                    .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Color(nsColor: .separatorColor)))
                    .onSubmit {
                        Task { await model.send() }
                    }

                if model.isStreaming {
                    Button {
                        Task { await model.stopActiveTurn() }
                    } label: {
                        Image(systemName: "stop.circle.fill")
                            .font(.title3)
                            .foregroundStyle(.red)
                    }
                    .buttonStyle(.plain)
                    .help("Stop reply")
                } else {
                    Button {
                        Task { await model.send() }
                    } label: {
                        Image(systemName: "arrow.up.circle.fill")
                            .font(.title2)
                            .foregroundStyle(model.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? Color.secondary : Color.accentColor)
                    }
                    .buttonStyle(.plain)
                    .disabled(model.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .keyboardShortcut(.return, modifiers: .command)
                    .help("Send (⌘↩)")
                }
            }
        }
        .padding(10)
    }
}
