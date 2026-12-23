import PadData
import PadModel
import SwiftUI

/// ⌘K: go anywhere and do anything from the keyboard (owner's answer P-12). Places, notebooks,
/// courses and folders, and the main actions, filtered as you type; ↑↓ move, Return runs, Esc closes.
/// Archived folders and what's inside them stay out; the Archive itself is a place to go.
struct MacCommandPalette: View {
    @Bindable var app: MacAppModel
    @State private var query = ""
    @State private var index = 0
    @State private var matches: [MacChatModel.ThreadRow] = []
    @FocusState private var focused: Bool

    struct Command: Identifiable {
        let id: String
        let title: String
        let subtitle: String?
        let icon: String
        let shortcut: String?
        let run: @MainActor () -> Void
    }

    var body: some View {
        let list = results
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Image(systemName: "magnifyingglass").foregroundStyle(Pad.textFaint)
                TextField("Go to or do anything…", text: $query)
                    .textFieldStyle(.plain)
                    .font(Pad.font(Pad.title))
                    .focused($focused)
                    .onSubmit { run(list) }
                    .onKeyPress(.downArrow) { index = min(index + 1, max(list.count - 1, 0)); return .handled }
                    .onKeyPress(.upArrow) { index = max(index - 1, 0); return .handled }
                    .onKeyPress(.escape) { close(); return .handled }
            }
            .padding(.horizontal, 16)
            .frame(height: 48)
            Rectangle().fill(Pad.cardBorder).frame(height: 1)
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(spacing: 1) {
                        if list.isEmpty {
                            Text("Nothing matches “\(query)”").font(Pad.sm).foregroundStyle(Pad.textMuted).padding(20)
                        }
                        ForEach(Array(list.enumerated()), id: \.element.id) { i, c in
                            Button { index = i; run(list) } label: {
                                HStack(spacing: 10) {
                                    Image(systemName: c.icon).font(Pad.font(13)).foregroundStyle(Pad.textMuted).frame(width: 18)
                                    Text(c.title).font(Pad.sm).foregroundStyle(Pad.text).lineLimit(1)
                                    if let sub = c.subtitle { Text(sub).font(Pad.xs).foregroundStyle(Pad.textFaint).lineLimit(1) }
                                    Spacer()
                                    if let k = c.shortcut { Text(k).font(Pad.xs).foregroundStyle(Pad.textFaint) }
                                }
                                .padding(.horizontal, 12)
                                .frame(height: 34)
                                .background(i == index ? Pad.slate100 : .clear, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .id(c.id)
                        }
                    }
                    .padding(6)
                }
                .frame(maxHeight: 360)
                .onChange(of: index) { _, i in if list.indices.contains(i) { proxy.scrollTo(list[i].id) } }
            }
        }
        .frame(width: 560)
        .background(Pad.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Pad.cardBorder))
        .shadow(color: Pad.shadowStrong, radius: 24, y: 12)
        .onAppear { focused = true }
        .onChange(of: query) { _, _ in index = 0; matches = [] }
        .task(id: query) {
            guard query.count >= 2 else { return }
            do {
                try await Task.sleep(for: .milliseconds(120))
                let rows = try await MacChatClient().listThreads(query: query)
                try Task.checkCancellation()
                matches = rows.compactMap(MacChatModel.ThreadRow.init(json:)).filter { !$0.archived }
            } catch { /* Local results remain usable offline. */ }
        }
    }

    private func run(_ list: [Command]) {
        guard list.indices.contains(index) else { return }
        let c = list[index]
        close()
        c.run()
    }

    private func close() {
        app.paletteOpen = false
        query = ""
    }

    private var results: [Command] {
        let q = query.trimmingCharacters(in: .whitespaces).localizedLowercase
        let all = commands
        guard !q.isEmpty else { return Array(all.prefix(40)) }
        // Words in any order; titles that start with the query first.
        let words = q.split(separator: " ").map(String.init)
        return all
            .filter { c in let hay = (c.title + " " + (c.subtitle ?? "")).localizedLowercase; return words.allSatisfy { hay.contains($0) } }
            .sorted { ($0.title.localizedLowercase.hasPrefix(q) ? 0 : 1) < ($1.title.localizedLowercase.hasPrefix(q) ? 0 : 1) }
            .prefix(60).map { $0 }
    }

    var commands: [Command] {
        let lib = app.library
        var out: [Command] = [
            Command(id: "go-library", title: "Library", subtitle: nil, icon: "books.vertical", shortcut: "⌘1") { app.currentFolderId = ""; app.route = .library },
            Command(id: "go-cards", title: "Cards", subtitle: "Review", icon: "rectangle.on.rectangle.angled", shortcut: "⌘2") { app.cardsTab = .review; app.route = .cards(.review) },
            Command(id: "go-approve", title: "To approve", subtitle: "Cards", icon: "tray", shortcut: "⌘3") { app.cardsTab = .approve; app.route = .cards(.approve) },
            Command(id: "go-browse", title: "Browse cards", subtitle: "Cards", icon: "list.bullet.rectangle", shortcut: nil) { app.cardsTab = .browse; app.route = .cards(.browse) },
            Command(id: "go-chats", title: "Chats", subtitle: nil, icon: "bubble.left.and.bubble.right", shortcut: nil) { app.route = .chats },
            Command(id: "go-books", title: "Books", subtitle: nil, icon: "book", shortcut: nil) { app.route = .books },
            Command(id: "go-sources", title: "Sources", subtitle: "Course files and jobs", icon: "doc.on.doc", shortcut: nil) { app.openSources() },
            Command(id: "go-settings", title: "Settings", subtitle: nil, icon: "gearshape", shortcut: "⌘,") { app.route = .settings },
            Command(id: "go-deleted", title: "Recently deleted", subtitle: nil, icon: "trash", shortcut: nil) { app.route = .deleted },
            Command(id: "go-help", title: "Help and developer documentation", subtitle: nil, icon: "questionmark.circle", shortcut: nil) { app.navigate(to: "/doc") },
            Command(id: "new-notebook", title: "New notebook…", subtitle: nil, icon: "plus", shortcut: "⌘N") { app.route = .library; app.libraryDialog = .newNotebook(under: app.currentFolderId) },
            Command(id: "new-course", title: "New course…", subtitle: nil, icon: "graduationcap", shortcut: nil) { app.route = .library; app.libraryDialog = .newCourse(under: "") },
            Command(id: "new-folder", title: "New folder…", subtitle: nil, icon: "folder.badge.plus", shortcut: nil) { app.route = .library; app.libraryDialog = .folderName(under: app.currentFolderId, group: nil) },
            Command(id: "shortcuts", title: "Keyboard shortcuts", subtitle: nil, icon: "keyboard", shortcut: "⌘/") { app.shortcutsOpen = true },
        ]
        if !lib.snapshot.archived.isEmpty {
            out.append(Command(id: "go-archive", title: "Archive", subtitle: nil, icon: "archivebox", shortcut: nil) { app.route = .archive })
        }
        for command in MacCommand.allCases where command.enabled(app) {
            out.append(Command(id: command.rawValue, title: command.title, subtitle: nil, icon: "command", shortcut: command.shortcut) { command.run(app) })
        }
        for row in matches {
            guard let scope = row.notebookId, scope == "sources" || scope.hasPrefix("cards:") || lib.snapshot.notebookMap[scope] != nil else { continue }
            if let nb = lib.snapshot.notebookMap[scope.replacing("cards:", with: "")], lib.isArchived(nb) { continue }
            out.append(Command(id: "thread-" + row.id, title: row.title, subtitle: "Chat", icon: "bubble.left", shortcut: nil) {
                app.openChat(threadId: row.id, notebookId: scope)
            })
        }
        if let id = lib.ipadNotebookId, let nb = lib.snapshot.notebookMap[id], !lib.isArchived(nb) {
            out.insert(Command(id: "ipad", title: nb.title, subtitle: "On your iPad", icon: "ipad.landscape", shortcut: nil) { app.openNotebook(nb.id) }, at: 0)
        }
        for f in lib.snapshot.folders where !lib.snapshot.archivedIds.contains(f.id) {
            out.append(Command(id: "f-\(f.id)", title: f.name, subtitle: f.courseCode != nil ? "Course" : "Folder", icon: f.courseCode != nil ? "graduationcap" : "folder", shortcut: nil) {
                app.currentFolderId = f.id
                app.route = .library
            })
        }
        // Use pre-sorted snapshot.recent (O(N) instead of O(N log N) sort on every keystroke/arrow key).
        let recent = lib.snapshot.recent
        for nb in recent {
            out.append(Command(id: "n-\(nb.id)", title: nb.title, subtitle: nb.onShelf ? "Book" : "Notebook", icon: nb.onShelf ? "book" : "doc.text", shortcut: nil) { app.openNotebook(nb.id) })
        }
        return out
    }
}

/// ⌘/ (or ? from the palette): every shortcut in one sheet, instead of keycaps printed beside buttons.
struct MacShortcutsSheet: View {
    @Bindable var app: MacAppModel
    private let groups: [(String, [(String, String)])] = [
        ("Anywhere", [("⌘K", "Go to or do anything"), ("⌘1", "Library"), ("⌘2", "Cards"), ("⌘3", "To approve"), ("⌘,", "Settings"), ("⌘[ / ⌘]", "Back and forward"), ("⌘/", "This sheet")]),
        ("Library", [("Return", "Open the selection"), ("⌘↑", "Go to the folder above"), ("⌘N / ⇧⌘N", "New notebook, new folder"), ("⌘-click", "Add to or take from the selection"), ("⇧-click", "Select a range"), ("⌘A", "Select all"), ("F2", "Rename"), ("⌘X / ⌘V", "Cut and paste to move"), ("Delete", "Move to Recently deleted"), ("⌘Z", "Undo")]),
        ("Notebook", [("⌘+ / ⌘−", "Zoom"), ("⌘0", "Actual size")]),
        ("Commands", MacCommand.allCases.compactMap { command in command.shortcut.map { ($0, command.title) } }),
        ("Chat", [("⌘Return", "Send"), ("Return", "New line"), ("Esc", "Stop the reply")]),
        ("Cards", [("Space", "Show the answer"), ("1–4", "Again, Hard, Good, Easy"), ("A or D", "Approve"), ("X or Q", "Exclude"), ("E / W", "Edit / request change"), ("⌘Z", "Undo decision")]),
    ]

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack {
                Text("Keyboard shortcuts").font(Pad.font(Pad.title, .semibold))
                Spacer()
                Button("Done") { app.shortcutsOpen = false }.buttonStyle(.pad(.secondary, small: true)).keyboardShortcut(.cancelAction)
            }
            LazyVGrid(columns: [GridItem(.flexible(), spacing: 32, alignment: .top), GridItem(.flexible(), alignment: .top)], alignment: .leading, spacing: 18) {
                ForEach(groups, id: \.0) { group in
                    VStack(alignment: .leading, spacing: 6) {
                        Text(group.0).font(Pad.font(Pad.small, .semibold)).foregroundStyle(Pad.textMuted)
                        ForEach(group.1, id: \.0) { k in
                            HStack {
                                Text(k.1).font(Pad.sm).foregroundStyle(Pad.textBody)
                                Spacer()
                                Text(k.0).font(Pad.numbers(12, .regular)).foregroundStyle(Pad.textMuted)
                            }
                        }
                    }
                }
            }
        }
        .padding(20)
        .frame(width: 600)
    }
}
