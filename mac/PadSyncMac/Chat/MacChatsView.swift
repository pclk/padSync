import PadModel
import SwiftUI

/// Every conversation in one place (owner's answer P-49): searchable, grouped by notebook, newest
/// first. Opening one opens its notebook with that chat selected; each notebook's chat panel still
/// lists its own chats first.
struct MacChatsView: View {
    @Bindable var app: MacAppModel
    @State private var query = ""
    @State private var threads: [MacChatModel.ThreadRow] = []
    @State private var loading = true
    @State private var error: String?
    private let client = MacChatClient()

    private func name(_ scope: String, _ notebooks: [String: String]) -> String? {
        if scope == "sources" { return "Sources" }
        if scope.hasPrefix("cards:") {
            let deck = String(scope.dropFirst(6))
            return deck.isEmpty ? "Cards · All notebooks" : "Cards · " + (notebooks[deck] ?? app.library.snapshot.folderMap[deck]?.name ?? "Unavailable deck")
        }
        return notebooks[scope]
    }

    var body: some View {
        let notebooks = Dictionary(uniqueKeysWithValues: app.library.snapshot.notebooks.map { ($0.id, $0.title) })
        let groups = Dictionary(grouping: threads) { $0.notebookId ?? "" }
            .sorted { ($0.value.map(\.updatedAt).max() ?? "") > ($1.value.map(\.updatedAt).max() ?? "") }
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                HStack(alignment: .bottom) {
                    Text("Chats").font(Pad.font(Pad.largeTitle, .semibold)).tracking(-0.4).foregroundStyle(Pad.text)
                    Spacer()
                }
                PadField(placeholder: "Search chats…", text: $query, icon: "magnifyingglass")
                    .frame(maxWidth: 384)
                    .onSubmit { Task { await load() } }
                if let error {
                    PadInlineError(message: error, fixTitle: "Try again") { Task { await load() } }
                }
                if loading && threads.isEmpty {
                    PadSkeletonRows(count: 5)
                } else if threads.isEmpty {
                    PadEmpty(icon: "bubble.left.and.bubble.right", title: query.isEmpty ? "No chats yet" : "No chats match “\(query)”",
                             message: query.isEmpty ? "Open a notebook and ask about a page." : "Searched every chat's title and messages.") {
                        if query.isEmpty {
                            Button("Open Library") { app.route = .library }.buttonStyle(.padSecondary)
                        } else {
                            Button("Clear search") { query = "" }.buttonStyle(.padSecondary)
                        }
                    }
                } else {
                    ForEach(groups, id: \.key) { group in
                        VStack(alignment: .leading, spacing: 4) {
                            Text(name(group.key, notebooks) ?? (group.key.isEmpty ? "Other" : "Notebook unavailable"))
                                .font(Pad.baseMedium).foregroundStyle(Pad.text).padding(.bottom, 6)
                            VStack(spacing: 1) {
                                ForEach(group.value.sorted { ($0.pinned ? 0 : 1, $1.updatedAt) < ($1.pinned ? 0 : 1, $0.updatedAt) }) { t in
                                    ChatRow(thread: t, enabled: name(group.key, notebooks) != nil) {
                                        if let nb = t.notebookId { app.openChat(threadId: t.id, notebookId: nb) }
                                    }
                                }
                            }
                            .padding(6)
                            .padCard(radius: 14)
                        }
                    }
                }
            }
            .frame(maxWidth: 880, alignment: .leading)
            .padding(.horizontal, 32)
            .padding(.top, 36)
            .padding(.bottom, 48)
            .frame(maxWidth: .infinity)
        }
        .background(Pad.chrome)
        .task(id: query) {
            if !query.isEmpty { try? await Task.sleep(for: .milliseconds(250)) }
            if !Task.isCancelled { await load() }
        }
    }

    private func load() async {
        loading = true
        defer { loading = false }
        do {
            let raw = try await client.listThreads(notebookId: nil, query: query.trimmingCharacters(in: .whitespaces).isEmpty ? nil : query)
            guard !Task.isCancelled else { return }
            threads = raw.compactMap(MacChatModel.ThreadRow.init(json:)).filter { !$0.archived }
            error = nil
        } catch {
            if Task.isCancelled { return }
            self.error = "Could not load your chats"
        }
    }
}

private struct ChatRow: View {
    let thread: MacChatModel.ThreadRow
    let enabled: Bool
    let open: () -> Void
    @State private var hovering = false
    var body: some View {
        Button(action: open) {
            HStack(spacing: 10) {
                Image(systemName: thread.pinned ? "pin" : "bubble.left").font(Pad.font(12)).foregroundStyle(Pad.textMuted).frame(width: 16)
                Text(thread.title).font(Pad.sm).foregroundStyle(enabled ? Pad.text : Pad.textFaint).lineLimit(1)
                Spacer()
                if let date = ISO8601DateFormatter.padChat.date(from: thread.updatedAt) ?? ISO8601DateFormatter().date(from: thread.updatedAt) {
                    PadRelativeDate(date: date).font(Pad.xs).foregroundStyle(Pad.textFaint)
                }
            }
            .padding(.horizontal, 10)
            .frame(height: 40)
            .background(hovering ? Pad.slate50 : .clear, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .onHover { hovering = $0 }
    }
}

extension ISO8601DateFormatter {
    nonisolated(unsafe) static let padChat: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
}
