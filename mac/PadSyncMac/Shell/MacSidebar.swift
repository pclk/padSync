import PadData
import PadModel
import SwiftUI

/// The sidebar (src/components/LibraryNav.tsx): padSync and its sync state, All notebooks and
/// Cards, the notebook open on the iPad, Courses, Books, Folders (each a drop target), and below
/// them the Mac's own places: sources and pipeline, Recently deleted, the developer guide,
/// Settings, and the switch to the web shell.
struct MacSidebar: View {
    @Bindable var app: MacAppModel
    let onSwitchToWebMode: () -> Void
    let onSignIn: () -> Void
    let onNewCourse: () -> Void
    let onNewFolder: () -> Void
    @State private var dropTarget: String?

    private var model: MacLibraryModel { app.library }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            WindowDragArea().frame(height: 36)
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    brand
                    VStack(spacing: 2) {
                        row("All notebooks", icon: "book.closed", here: app.route == .library && app.currentFolderId.isEmpty,
                            count: model.snapshot.loaded ? model.snapshot.notebooks.filter { !$0.onShelf }.count : nil, drop: "") {
                            app.currentFolderId = ""
                            app.route = .library
                        }
                        let counts = app.cards.queueResult.counts
                        row("Cards", icon: "rectangle.on.rectangle", here: isCards(.review) || isCards(.browse),
                            badgeText: counts.due + counts.fresh > 0 ? "\(counts.due) due · \(counts.fresh) new" : nil) {
                            app.cardsTab = .review
                            app.route = .cards(.review)
                        }
                        if app.store.pendingCardsCount > 0 || isCards(.approve) {
                            row("Approve", icon: "checkmark.seal", here: isCards(.approve), badge: app.store.pendingCardsCount, badgeTint: Pad.amber600, indent: true) {
                                app.cardsTab = .approve
                                app.route = .cards(.approve)
                            }
                        }
                    }
                    if let id = model.ipadNotebookId, let nb = model.snapshot.notebooks.first(where: { $0.id == id }) {
                        IPadCard(title: nb.title) { app.openNotebook(nb.id) }
                    }
                    group("Courses", add: "New course", onAdd: onNewCourse) {
                        let courses = topFolders.filter { $0.courseCode != nil }
                        if courses.isEmpty {
                            Text("A course keeps a class's notebooks with its files from the Mac.")
                                .font(Pad.xs).foregroundStyle(Pad.textFaint).padding(.horizontal, 10)
                        } else {
                            VStack(spacing: 2) { ForEach(courses) { folderRows($0, depth: 0) } }
                        }
                    }
                    group("Books", add: "Import book", onAdd: { app.route = .books }) {
                        VStack(spacing: 2) {
                            row("Bookshelf", icon: "book", iconTint: Pad.amber600, here: app.route == .books, count: model.snapshot.books.count) { app.route = .books }
                            ForEach(readingBooks) { b in
                                row(b.title, icon: nil, here: isNotebook(b.id), indent: true) { app.openNotebook(b.id) }
                            }
                        }
                    }
                    let plain = topFolders.filter { $0.courseCode == nil }
                    if !plain.isEmpty {
                        group("Folders", add: "New folder", onAdd: onNewFolder) {
                            VStack(spacing: 2) { ForEach(plain) { folderRows($0, depth: 0) } }
                        }
                    }
                }
                .padding(.horizontal, 12)
                .padding(.bottom, 16)
            }
            .scrollIndicators(.never)
            footer
        }
        .frame(maxHeight: .infinity, alignment: .top)
        .background(Pad.surface)
        .overlay(alignment: .trailing) { Rectangle().fill(Pad.border).frame(width: 1) }
    }

    // MARK: Pieces

    private var brand: some View {
        HStack(spacing: 10) {
            PadLogo()
            Text("padSync").font(Pad.font(18, .semibold)).tracking(-0.4).foregroundStyle(Pad.text)
            Spacer()
            SyncBadge(store: app.store)
        }
        .padding(.horizontal, 6)
    }

    private var footer: some View {
        VStack(alignment: .leading, spacing: 2) {
            Rectangle().fill(Pad.slate100).frame(height: 1).padding(.bottom, 10)
            row("Sources and pipeline", icon: "cpu", here: isSources) { app.openSources() }
            if !model.snapshot.deleted.isEmpty || app.route == .deleted {
                row("Recently deleted", icon: "trash", here: app.route == .deleted, count: model.snapshot.deleted.count) { app.route = .deleted }
            }
            row("Developer guide", icon: "book.pages", here: isWebPrefix("/doc")) { app.openWeb("/doc", title: "Developer Guide") }
            row("Settings", icon: "gearshape", here: app.route == .settings) { app.route = .settings }
            HStack(spacing: 8) {
                if let login = MacAccount.shared.session?.login {
                    Label(login, systemImage: "person.crop.circle")
                        .labelStyle(PadLabelStyle(spacing: 5))
                        .lineLimit(1)
                } else if app.store.sync.status == .needsLogin {
                    Button("Sign in…", action: onSignIn).buttonStyle(.pad(.secondary, small: true))
                }
                Spacer()
                Button("Web shell", action: onSwitchToWebMode)
                    .buttonStyle(.plain)
                    .foregroundStyle(Pad.brand700)
                    .help("Switch to the web shell (⌘⌥W)")
            }
            .font(Pad.xs)
            .foregroundStyle(Pad.slate500)
            .padding(.horizontal, 10)
            .padding(.top, 8)
        }
        .padding(.horizontal, 12)
        .padding(.bottom, 12)
    }

    private func group<C: View>(_ title: String, add: String, onAdd: @escaping () -> Void, @ViewBuilder content: () -> C) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(title.uppercased()).font(Pad.font(12, .semibold)).tracking(0.6).foregroundStyle(Pad.textFaint)
                Spacer()
                Button(action: onAdd) { Image(systemName: "plus") }
                    .buttonStyle(.padIcon(size: 24))
                    .help(add)
                    .padding(.trailing, -4)
            }
            .padding(.horizontal, 10)
            content()
        }
    }

    /// A folder's row, with its subfolders unfolded when the open folder is inside it.
    private func folderRows(_ f: LibraryFolder, depth: Int) -> AnyView {
        let path = app.currentFolderId.isEmpty ? [] : model.breadcrumb(for: app.currentFolderId)
        let onPath = path.contains { $0.id == f.id }
        let here = (app.route == .library) && app.currentFolderId == f.id
        let course = f.courseCode != nil
        return AnyView(VStack(spacing: 2) {
            row(f.name, icon: course ? "graduationcap" : "folder", iconTint: course ? Pad.emerald600 : Pad.textFaint, here: here,
                busy: app.sources.runningJob(courseId: f.id) != nil, drop: f.id, depth: depth) {
                app.currentFolderId = f.id
                app.route = .library
            }
            if onPath {
                ForEach(model.folders(in: f.id)) { folderRows($0, depth: depth + 1) }
            }
        })
    }

    private func row(_ title: String, icon: String?, iconTint: Color? = nil, here: Bool, count: Int? = nil, badge: Int = 0, badgeText: String? = nil, badgeTint: Color = Pad.accent,
                     busy: Bool = false, drop: String? = nil, indent: Bool = false, depth: Int = 0, action: @escaping () -> Void) -> some View {
        SidebarRow(title: title, icon: icon, iconTint: iconTint, here: here, count: count, badge: badgeText ?? (badge > 0 ? "\(badge)" : nil), badgeTint: badgeTint, busy: busy,
                   isDrop: drop != nil && dropTarget == drop, leading: (indent ? 22 : 0) + CGFloat(depth) * 14, action: action)
            .modifier(FolderDrop(folder: drop, onItems: drop.map { to in { ids in moveTo(ids, to) } },
                                 onFiles: drop.map { to in { urls in importFiles(urls, to) } }, dropTarget: $dropTarget))
    }

    private func moveTo(_ ids: [String], _ to: String) {
        _ = model.move(ids, to: to)
    }

    private func importFiles(_ urls: [URL], _ to: String) {
        Task { for url in urls { _ = await model.importFile(url: url, folderId: to.isEmpty ? nil : to) } }
    }

    // MARK: State

    private var topFolders: [LibraryFolder] { model.folders(in: "") }

    /// The books being read, last opened first, so the one you're in is a click away.
    private var readingBooks: [LibraryNotebook] {
        model.snapshot.books
            .filter { ($0.reading?["reached"]?.jsNumber ?? 0) > 0 && ($0.reading?["finishedAt"].map { $0 == .null } ?? true) }
            .sorted { (model.opened[$0.id] ?? model.snapshot.edited[$0.id] ?? 0) > (model.opened[$1.id] ?? model.snapshot.edited[$1.id] ?? 0) }
            .prefix(3)
            .map { $0 }
    }

    private func isCards(_ tab: MacCardsView.Tab) -> Bool {
        if case .cards(let t) = app.route { return t == tab }
        return false
    }
    private func isNotebook(_ id: String) -> Bool {
        if case .notebook(let current, _) = app.route { return current == id }
        return false
    }
    private var isSources: Bool {
        if case .sources = app.route { return true }
        return false
    }
    private func isWebPrefix(_ prefix: String) -> Bool {
        if case .web(let path, _) = app.route { return path.hasPrefix(prefix) }
        return false
    }
}

/// One sidebar row (`rowClass`): brand tint where you are, a soft fill on hover, a ring as a drop target.
private struct SidebarRow: View {
    let title: String
    let icon: String?
    let iconTint: Color?
    let here: Bool
    let count: Int?
    let badge: String?
    let badgeTint: Color
    let busy: Bool
    let isDrop: Bool
    let leading: CGFloat
    let action: () -> Void
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 10) {
                if let icon {
                    Image(systemName: icon)
                        .font(Pad.font(13))
                        .foregroundStyle(iconTint ?? (here ? Pad.brand800 : Pad.textBody))
                        .frame(width: 16)
                }
                Text(title).lineLimit(1).truncationMode(.tail).frame(maxWidth: .infinity, alignment: .leading)
                if busy {
                    ActivityLabel(text: "").help("Working on the Mac")
                }
                if let badge {
                    Text(badge)
                        .font(Pad.font(11, .semibold).monospacedDigit())
                        .foregroundStyle(Pad.onAccent)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1)
                        .background(badgeTint, in: Capsule())
                } else if let count {
                    Text("\(count)").font(Pad.font(12).monospacedDigit()).foregroundStyle(Pad.textFaint)
                }
            }
            .font(Pad.font(14, here ? .medium : .regular))
            .foregroundStyle(isDrop ? Pad.brand800 : here ? Pad.brand800 : Pad.textBody)
            .padding(.leading, 10 + leading)
            .padding(.trailing, 10)
            .frame(height: 32)
            .background(isDrop ? Pad.brand100 : here ? Pad.brand50 : hovering ? Pad.slate100 : .clear, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay { if isDrop { RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Pad.brand500, lineWidth: 2) } }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
        .help(title)
    }
}

/// "On your iPad: <title> · Follow" — the notebook the iPad has open.
private struct IPadCard: View {
    let title: String
    let action: () -> Void
    @State private var hovering = false
    var body: some View {
        Button(action: action) {
            HStack(spacing: 10) {
                Image(systemName: "ipad.landscape")
                    .font(Pad.font(12))
                    .foregroundStyle(Pad.onAccent)
                    .frame(width: 28, height: 28)
                    .background(Pad.accent, in: Circle())
                VStack(alignment: .leading, spacing: 0) {
                    Text("On your iPad").font(Pad.xs).foregroundStyle(Pad.brand700)
                    Text(title).font(Pad.smMedium).foregroundStyle(Pad.brand800).lineLimit(1)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                Text("Follow").font(Pad.font(12, .medium)).foregroundStyle(Pad.brand800)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(hovering ? Pad.brand100 : Pad.brand50, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Pad.brand200))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
        .help("Open \(title) and follow the iPad")
    }
}

/// The sync state as an icon (SyncBadge.tsx): a green tick when synced; click to sync now.
struct SyncBadge: View {
    let store: MacStore
    var body: some View {
        let (icon, tint, label) = state
        Button { store.sync.requestSync(after: 0, reason: "manual") } label: {
            Image(systemName: icon)
                .font(Pad.font(15, .medium))
                .foregroundStyle(tint)
                .frame(width: 28, height: 28)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help("\(label) — click to sync now")
    }

    private var state: (String, Color, String) {
        if store.socketStatus == .live { return ("checkmark.circle", Pad.emerald500, "Synced, live") }
        switch store.sync.status {
        case .synced, .idle: return ("checkmark.circle", Pad.emerald500, "Synced")
        case .syncing: return ("arrow.triangle.2.circlepath.circle", Pad.brand500, "Syncing…")
        case .offline: return ("wifi.slash", Pad.amber600, "Offline")
        case .needsLogin: return ("person.crop.circle.badge.exclamationmark", Pad.amber600, "Sign in to sync")
        case .localOnly: return ("internaldrive", Pad.slate500, "Local only")
        case .error: return ("exclamationmark.circle", Pad.rose600, "Sync error")
        }
    }
}
