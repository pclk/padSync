import PadData
import PadModel
import SwiftUI

/// Primary routes stay above the scrolling notebook shortcuts and collection tree.
/// Recovery and settings stay available even when the tree is long.
struct MacSidebar: View {
    @Bindable var app: MacAppModel
    let onSignIn: () -> Void
    let onNewCourse: () -> Void
    let onNewFolder: () -> Void
    @State private var dropTarget: String?
    @AppStorage("padsync.sidebar.visible") private var sidebarVisible = true
    @Environment(\.colorScheme) private var scheme
    @State private var showToday = false
    @State private var showActivity = false

    private var model: MacLibraryModel { app.library }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Spacer()
                Button { sidebarVisible = false } label: { Image(systemName: "sidebar.left") }
                    .buttonStyle(.padIcon).help("Hide sidebar")
            }
            .frame(height: 48)
            .padding(.horizontal, 12)
            .background(WindowDragArea())
            HStack(spacing: 10) {
                Image(systemName: "scribble").font(.system(size: 17, weight: .semibold))
                    .foregroundStyle(Pad.onAccent).frame(width: 30, height: 30)
                    .background(Pad.accent, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                Text("padSync").font(.system(size: 17, weight: .semibold)).tracking(-0.4).foregroundStyle(Pad.text)
                Spacer()
                Button { app.paletteOpen = true } label: { Image(systemName: "magnifyingglass") }
                    .buttonStyle(.padIcon).help("Search and commands (⌘K)")
                    .accessibilityLabel("Search and commands")
            }
            .padding(.horizontal, 20).padding(.bottom, 16)
            VStack(spacing: 2) {
                row("Library", icon: "books.vertical", here: app.route == .library && app.currentFolderId.isEmpty, drop: "") {
                    app.currentFolderId = ""
                    app.route = .library
                }
                let counts = app.cards.queueResult.counts
                row("Cards", icon: "rectangle.on.rectangle.angled", here: isCards, count: counts.due + counts.fresh + app.store.pendingCardsCount) {
                    app.cardsTab = .review
                    app.route = .cards(.review)
                }
                .help("\(counts.due) due · \(counts.fresh) new · \(app.store.pendingCardsCount) to approve")
                .accessibilityValue("\(counts.due) due, \(counts.fresh) new, \(app.store.pendingCardsCount) to approve")
                row("Chats", icon: "bubble.left.and.bubble.right", here: app.route == .chats) { app.route = .chats }
                row("Books", icon: "book", here: app.route == .books) { app.route = .books }
                row("Sources", icon: "doc.on.doc", here: showingSources) { app.openSources() }
                if let id = model.ipadNotebookId, let nb = model.snapshot.notebooks.first(where: { $0.id == id }) {
                    // With a session left on it, this row resumes it (its page), so the home
                    // strip needn't show the notebook again (H-095).
                    row(nb.title, icon: "ipad.landscape", here: isNotebook(nb.id), hint: "On your iPad") {
                        guard app.today.remote?["notebookId"]?.string == nb.id else { return app.openNotebook(nb.id) }
                        app.resumeSession()
                    }
                }
            }
            .padding(.horizontal, 12)
            .padding(.bottom, 20)
            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    collections
                    let recent = model.continueNotebooks().filter { $0.id != model.ipadNotebookId }
                    if !recent.isEmpty && (!model.opened.isEmpty || !model.snapshot.folders.isEmpty || model.snapshot.nonShelfCount > 3) {
                        VStack(alignment: .leading, spacing: 2) {
                            groupTitle("Continue").padding(.horizontal, 10).padding(.bottom, 6)
                            ForEach(recent) { nb in
                                row(nb.title, icon: "clock", here: false) { app.openNotebook(nb.id) }
                            }
                        }
                    }
                }
                .padding(.horizontal, 12)
                .padding(.bottom, 16)
            }
            if app.today.loaded && !app.today.activities.isEmpty {
                todayButton.padding(.horizontal, 12).padding(.bottom, 12)
            }
            VStack(spacing: 2) {
                row("Recently Deleted", icon: "trash", here: app.route == .deleted) { app.route = .deleted }
                row("Settings", icon: "gearshape", here: app.route == .settings) { app.route = .settings }
            }
            .padding(.horizontal, 12).padding(.top, 8)
            .overlay(alignment: .top) { Rectangle().fill(Pad.border).frame(height: 1).padding(.horizontal, 18) }
            footer
        }
        .frame(maxHeight: .infinity, alignment: .top)
        .background(LinearGradient(colors: [Pad.current.opacity(0.48), Pad.rail, Pad.slate50],
                                   startPoint: .topLeading, endPoint: .bottomTrailing),
                    in: RoundedRectangle(cornerRadius: 23))
        .overlay(RoundedRectangle(cornerRadius: 23).strokeBorder(Pad.cardBorder))
        .padding(.vertical, 9).padding(.leading, 9)
    }

    // MARK: Pieces

    private var todayButton: some View {
        let next = app.today.left.first { $0.status == "active" } ?? app.today.left.first
        let count = app.cards.queueResult.counts
        return Button { showToday.toggle() } label: {
            HStack(spacing: 12) {
                Text("\(count.due + count.fresh)").font(Pad.smMedium)
                    .frame(width: 34, height: 34).overlay(Circle().strokeBorder(Pad.brand500, lineWidth: 3))
                VStack(alignment: .leading, spacing: 4) {
                    Text(next?.title ?? "Today").lineLimit(1).font(Pad.smMedium)
                    Text(next.map { "About \($0.estimatedMinutes) min" } ?? "All done").font(Pad.xs).foregroundStyle(Pad.textMuted)
                }
                Spacer()
                Image(systemName: "chevron.right").font(Pad.xs)
            }.padding(12).background(Pad.surface.opacity(0.72), in: RoundedRectangle(cornerRadius: 15))
        }.buttonStyle(.plain).popover(isPresented: $showToday) {
            DailySessionCard(today: app.today, onOpen: { activity in
                showToday = false
                if activity.kind == "onboarding", activity.route == "/" { onNewCourse() }
                else { app.navigate(to: activity.route) }
            }).frame(width: 420).padding(8)
        }
    }

    private var showingSources: Bool {
        if case .sources = app.route { return true }
        return false
    }

    private func groupTitle(_ title: String) -> some View {
        Text(title).font(Pad.font(Pad.small, .medium)).foregroundStyle(Pad.slate500)
    }

    private var collections: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                groupTitle("Collections")
                Spacer()
                Menu {
                    Button("New Course…", action: onNewCourse)
                    Button("New Folder…", action: onNewFolder)
                } label: {
                    Image(systemName: "plus").font(Pad.font(12, .medium)).foregroundStyle(Pad.textMuted).frame(width: 22, height: 22)
                }
                .menuStyle(.borderlessButton)
                .menuIndicator(.hidden)
                .fixedSize()
                .help("New course or folder")
            }
            .padding(.horizontal, 10)
            VStack(spacing: 2) {
                if topFolders.isEmpty { row("New course", icon: "plus", here: false, action: onNewCourse) }
                ForEach(topFolders.sorted { ($0.courseCode != nil ? 0 : 1, $0.name.localizedLowercase) < ($1.courseCode != nil ? 0 : 1, $1.name.localizedLowercase) }) { folderRows($0, depth: 0) }
            }
        }
    }

    private var footer: some View {
        HStack(spacing: 6) {
            SyncBadge(store: app.store)
            Button { app.settings.appearance = scheme == .dark ? .light : .dark } label: {
                Image(systemName: scheme == .dark ? "sun.max" : "moon")
            }.buttonStyle(.padIcon(size: 26)).help("Switch light or dark appearance")
            if let login = MacAccount.shared.session?.login {
                Label(login, systemImage: "person.crop.circle")
                    .labelStyle(PadLabelStyle(spacing: 6))
                    .lineLimit(1)
                    .font(Pad.xs)
                    .foregroundStyle(Pad.textMuted)
            } else if app.store.sync.status == .needsLogin {
                Button("Sign in with GitHub…", action: onSignIn).buttonStyle(.pad(.secondary, small: true))
            }
            Spacer()
            if let job = runningJob {
                Button { showActivity.toggle() } label: {
                    ActivityLabel(text: "").frame(width: 22, height: 22)
                }
                .buttonStyle(.plain)
                .help("\(job.runningLabel)…")
                .popover(isPresented: $showActivity, arrowEdge: .top) { ActivityCentre(sources: app.sources, open: { app.openSources(courseId: $0) }) }
            }
            Button { app.navigate(to: "/doc") } label: {
                Image(systemName: "questionmark.circle")
            }
            .buttonStyle(.padIcon(size: 28))
            .help("Help and developer documentation")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
    }

    /// A folder's row, with its subfolders unfolded when the open folder is inside it.
    private func folderRows(_ f: LibraryFolder, depth: Int) -> AnyView {
        let path = app.currentFolderId.isEmpty ? [] : model.breadcrumb(for: app.currentFolderId)
        let onPath = path.contains { $0.id == f.id }
        let here = (app.route == .library) && app.currentFolderId == f.id
        let course = f.courseCode != nil
        return AnyView(VStack(spacing: 2) {
            row(f.courseCode ?? f.name, icon: course ? "graduationcap" : "folder", here: here,
                busy: app.sources.runningJob(courseId: f.id) != nil, drop: f.id, depth: depth) {
                app.currentFolderId = f.id
                app.route = .library
            }
            if onPath && depth < path.count {
                ForEach(model.folders(in: f.id)) { folderRows($0, depth: depth + 1) }
            }
        })
    }

    private func row(_ title: String, icon: String?, here: Bool, count: Int = 0, hint: String? = nil,
                     busy: Bool = false, drop: String? = nil, depth: Int = 0, action: @escaping () -> Void) -> some View {
        SidebarRow(title: title, icon: icon, here: here, count: count, hint: hint, busy: busy,
                   isDrop: drop != nil && dropTarget == drop, leading: CGFloat(depth) * 14, action: action)
            .modifier(FolderDrop(folder: drop, onItems: drop.map { to in { ids in moveTo(ids, to) } },
                                 onFiles: drop.map { to in { urls in importFiles(urls, to) } }, dropTarget: $dropTarget))
    }

    private func moveTo(_ ids: [String], _ to: String) {
        _ = model.move(ids, to: to)
    }

    private func importFiles(_ urls: [URL], _ to: String) {
        app.importFiles(urls, into: to)
    }

    // MARK: State

    private var topFolders: [LibraryFolder] { model.folders(in: "") }

    private var runningJob: MacSourcesModel.ActiveJob? {
        guard let job = app.sources.activeJob, job.running else { return nil }
        return job
    }

    private var isCards: Bool {
        if case .cards = app.route { return true }
        return false
    }
    private func isNotebook(_ id: String) -> Bool {
        if case .notebook(let current, _) = app.route { return current == id }
        return false
    }
}

/// One sidebar row: a quiet fill where you are and on hover, a ring as a drop target. Icons are
/// monochrome (P-02); a count shows only when something waits (P-04).
private struct SidebarRow: View {
    let title: String
    let icon: String?
    let here: Bool
    let count: Int
    let hint: String?
    let busy: Bool
    let isDrop: Bool
    let leading: CGFloat
    let action: () -> Void
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 9) {
                if let icon {
                    Image(systemName: icon)
                        .font(Pad.font(13))
                        .foregroundStyle(here ? Pad.brand700 : Pad.textMuted)
                        .frame(width: 16)
                }
                VStack(alignment: .leading, spacing: 0) {
                    if let hint { Text(hint).font(Pad.font(Pad.caption)).foregroundStyle(Pad.textFaint) }
                    Text(title).lineLimit(1).truncationMode(.tail)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                if busy { ActivityLabel(text: "").help("Working on the Mac") }
                PadCount(value: count, tint: Pad.accent)
            }
            .font(Pad.font(Pad.body, here ? .semibold : .regular))
            .foregroundStyle(isDrop || here ? Pad.brand700 : Pad.textBody)
            .padding(.leading, 10 + leading)
            .padding(.trailing, 8)
            .frame(minHeight: 38)
            .padding(.vertical, hint == nil ? 0 : 3)
            .background(isDrop ? Pad.brand100 : here ? Pad.current : hovering ? Pad.surface : .clear, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
            .overlay { if isDrop { RoundedRectangle(cornerRadius: 9, style: .continuous).strokeBorder(Pad.brand500, lineWidth: 2) } }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
        .help(hint.map { "\($0): \(title)" } ?? title)
    }
}

/// Everything running in the background, in one place (P-28): each job with its progress and Cancel.
private struct ActivityCentre: View {
    let sources: MacSourcesModel
    let open: (String) -> Void
    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Running").font(Pad.font(Pad.small, .semibold)).foregroundStyle(Pad.textMuted)
            if let job = sources.activeJob, job.running {
                let course = sources.courses.first { $0.id == job.courseId }?.name ?? "Course"
                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Text("\(job.runningLabel) · \(course)").font(Pad.smMedium).foregroundStyle(Pad.text).lineLimit(1)
                        Spacer()
                        Button("Open") { open(job.courseId) }.buttonStyle(.pad(.ghost, small: true))
                        Button("Cancel") { Task { await sources.cancelActiveJob() } }.buttonStyle(.pad(.ghost, small: true))
                    }
                    if let done = job.progressDone, let total = job.progressTotal, total > 0 {
                        ProgressView(value: Double(done), total: Double(total)).progressViewStyle(.linear).tint(Pad.accent)
                        Text("\(done) of \(total)\(job.progressStage.map { " · \($0)" } ?? "")").font(Pad.numbers(11, .regular)).foregroundStyle(Pad.textFaint)
                    } else {
                        ProgressView().progressViewStyle(.linear).tint(Pad.accent)
                    }
                }
            } else {
                Text("Nothing is running.").font(Pad.sm).foregroundStyle(Pad.textMuted)
            }
        }
        .padding(14)
        .frame(width: 320)
    }
}

/// Sync's one status entry, shown only when something needs you (P-07): offline, signed out or an
/// error. Healthy (synced, syncing, live) shows nothing. Click to sync now.
struct SyncBadge: View {
    let store: MacStore
    var body: some View {
        if let (icon, tint, label) = problem {
            Button { store.sync.requestSync(after: 0, reason: "manual") } label: {
                Label(label, systemImage: icon)
                    .labelStyle(PadLabelStyle(spacing: 5))
                    .font(Pad.font(Pad.small, .medium))
                    .foregroundStyle(tint)
                    .padding(.horizontal, 8)
                    .frame(height: 24)
                    .background(Pad.slate100, in: Capsule())
                    .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .help("\(label) — click to try again")
        }
    }

    private var problem: (String, Color, String)? {
        if store.socketStatus == .live { return nil }
        switch store.sync.status {
        case .synced, .idle, .syncing, .localOnly: return nil
        case .offline: return ("wifi.slash", Pad.amber700, "Offline")
        case .needsLogin: return ("person.crop.circle.badge.exclamationmark", Pad.amber700, "Sign in to sync")
        case .error: return ("exclamationmark.circle", Pad.rose600, "Can't sync")
        }
    }
}
