import AppKit
import PadModel
import SwiftUI
import UniformTypeIdentifiers

/// The native library (src/components/Library.tsx): the same header, Today's session, course and
/// resume banners, Continue, sticky search/sort/view bar, Courses/Folders/Notebooks groups with
/// page previews or a list, selection (click, ⌘/⇧-click, drag a box, ⌘A) with its action bar,
/// Move/Cut/Paste/Move up/Group, drag onto folders, delete with Undo, and the web's keys.
struct MacLibraryView: View {
    enum Mode { case library, books, deleted }

    @Bindable var app: MacAppModel
    let mode: Mode

    @AppStorage("padsync.sidebar.visible") private var sidebarVisible = true
    @State private var query = ""
    @AppStorage("padsync.library.sort") private var sortRaw = LibrarySort.recent.rawValue
    @AppStorage("padsync.library.view") private var view = "grid"
    @State private var anchor: String?
    @State private var cut: [String]?
    @State private var toast: Toast?
    @State private var dropTarget: String?
    @State private var fileDrop = false
    @State private var width: CGFloat = 1100
    @State private var error: String?
    @AppStorage("padsync.resume.dismissed") private var resumeDismissed = ""
    @FocusState private var gridFocused: Bool
    @FocusState private var searchFocused: Bool

    struct Toast: Equatable {
        let key = UUID()
        let message: String
        let undo: MacLibraryModel.Undo?
        static func == (a: Toast, b: Toast) -> Bool { a.key == b.key }
    }

    private var model: MacLibraryModel { app.library }
    private var selected: Set<String> {
        get { app.librarySelection }
        nonmutating set { app.librarySelection = newValue }
    }
    private var selectMode: Bool {
        get { app.librarySelectMode }
        nonmutating set { app.librarySelectMode = newValue }
    }
    private var dialog: LibraryDialog? {
        get { app.libraryDialog }
        nonmutating set { app.libraryDialog = newValue }
    }
    private var current: String { app.currentFolderId }
    private var sort: LibrarySort { LibrarySort(rawValue: sortRaw) ?? .recent }
    private var searching: Bool { !query.trimmingCharacters(in: .whitespaces).isEmpty }
    private var selecting: Bool { selectMode || !selected.isEmpty }
    private var now: Int64 { Int64(Date.now.timeIntervalSince1970 * 1000) }

    var body: some View {
        Group {
            switch mode {
            case .books: MacBookshelfView(app: app, onDelete: { deleteNow($0) }, onRename: { dialog = .rename($0) }, showToast: showToast)
            case .deleted: deletedBody
            case .library: libraryBody
            }
        }
        .background(Pad.chrome)
        .overlay { dialogOverlay }
        .overlay(alignment: .bottom) { bottomBars }
        .onChange(of: app.importRequested) { pickAndImport(into: current, asBook: false) }
    }

    // MARK: - Library

    private var libraryBody: some View {
        let folders = searching ? [] : model.folders(in: current)
        let courses = folders.filter { $0.courseCode != nil }
        let plain = folders.filter { $0.courseCode == nil }
        let notebooks = model.notebooks(in: current, query: query, sort: sort)
        let order = courses.map(\.id) + plain.map(\.id) + notebooks.map(\.id)
        let nothingAtAll = model.snapshot.loaded && model.snapshot.nonShelfCount == 0 && model.snapshot.folders.isEmpty
        let showEmpty = !model.snapshot.loaded || nothingAtAll || order.isEmpty

        let courseItems = courses.map { f in
            let n = model.inside(f.id)
            let sources = app.sources.sourcesByCourse[f.id]?.filter { $0.state != "deleted" }.count ?? 0
            let metaText = [n == 0 ? nil : plural(n, "library item"), sources == 0 ? nil : plural(sources, "source file")]
                .compactMap { $0 }.joined(separator: " · ")
            let activity = app.sources.runningJob(courseId: f.id).map(activityText)
            return LibraryGridSnapshot.FolderItem(
                id: f.id,
                name: f.name,
                courseCode: f.courseCode,
                meta: metaText,
                location: searching ? model.location(.folder(f)) : nil,
                activity: activity
            )
        }
        let plainItems = plain.map { f in
            let n = model.inside(f.id)
            let metaText = (searching ? "In \(model.location(.folder(f))) · " : "") + plural(n, "item")
            let activity = app.sources.runningJob(courseId: f.id).map(activityText)
            return LibraryGridSnapshot.FolderItem(
                id: f.id,
                name: f.name,
                courseCode: f.courseCode,
                meta: metaText,
                location: searching ? model.location(.folder(f)) : nil,
                activity: activity
            )
        }
        let currentNow = now
        let notebookItems = notebooks.map { nb in
            let edited = Library.edited(model.snapshot.edited[nb.id] ?? nb.createdAt, now: currentNow).text
            let metaText = "\(plural(model.snapshot.pages[nb.id] ?? 0, "section")) · \(edited)"
            return LibraryGridSnapshot.NotebookItem(
                id: nb.id,
                title: nb.title,
                meta: metaText,
                location: searching ? model.location(.notebook(nb)) : nil,
                stamp: stamp(nb),
                isBook: nb.reading != nil
            )
        }

        let selInOrder = order.filter(selected.contains)
        let scope = searching ? model.snapshot.nonShelfCount : (model.snapshot.notebooksByFolder[current]?.count ?? 0)
        // No informational totals (P-04); a search says how many it found and where it looked first.
        let countsText = searching ? "\(plural(notebooks.count, "notebook")) found" + (current.isEmpty ? "" : ", this folder first") : ""
        _ = scope

        let gridSnap = LibraryGridSnapshot(
            courses: courseItems,
            plainFolders: plainItems,
            notebooks: notebookItems,
            order: order,
            isListView: view == "list",
            searching: searching,
            showEmptyState: showEmpty,
            showEmptyFolderNote: !showEmpty && notebooks.isEmpty && !searching && !current.isEmpty,
            showToolbar: !nothingAtAll && model.snapshot.loaded,
            countsText: countsText,
            countsAllSelected: !order.isEmpty && selInOrder.count == order.count,
            countsAnySelected: !selInOrder.isEmpty,
            selected: selected,
            selecting: selecting,
            cut: Set(cut ?? []),
            dropTarget: dropTarget,
            bottomPadding: selecting || cut != nil ? 120 : 64,
            headerKey: 0,
            toolbarKey: 0
        )

        let callbacks = LibraryGridCallbacks(
            onClick: { id in
                guard let item = model.item(id) else { return }
                click(id, order: order, open: { open(item) })
            },
            onDoubleClick: { id in
                guard let item = model.item(id) else { return }
                open(item)
            },
            onToggle: { id in toggle(id) },
            onToggleSelectAll: {
                if selInOrder.count == order.count { clearSelection() } else { selected = Set(order) }
            },
            onClearSelection: { clearSelection(); gridFocused = true },
            onSetSelection: { next, nextAnchor in
                gridFocused = true
                selected = next
                if let nextAnchor { anchor = nextAnchor }
            },
            onOpenSources: { courseId in app.openSources(courseId: courseId) },
            onMoveItems: { ids, to in moveTo(ids, to) },
            onImportFiles: { urls, to in importFiles(urls, into: to.isEmpty ? current : to) },
            onSetDropTarget: { target in dropTarget = target },
            onFileDropTargeted: { active in fileDrop = active },
            onDragIds: { id in selected.contains(id) ? order.filter(selected.contains) : [id] },
            onBuildItemMenu: { id in buildItemNSMenu(menuIds(id)) },
            onBuildPageMenu: { buildPageNSMenu(order: order) },
            onWidthChanged: { w in width = w }
        )

        let headerView = VStack(alignment: .leading, spacing: 0) {
            header(nothingAtAll: nothingAtAll)
                .padding(.bottom, 18)
            if let error {
                PadInlineError(message: error, fixTitle: "Dismiss") { self.error = nil }.padding(.bottom, 16)
            }
            banners
            importRow
        }
        .frame(maxWidth: 1152, alignment: .leading)
        .padding(.horizontal, 32)
        .padding(.top, 36)
        .frame(maxWidth: .infinity)

        let emptyView = Group {
            if !model.snapshot.loaded {
                PadSkeletonRows().frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 24)
            } else if nothingAtAll {
                firstNotebookCard
            } else if searching {
                // Names the query and where it looked (L-017), with one way out (L-154: the query stays selected to edit).
                PadEmpty(icon: "magnifyingglass", title: "No notebooks match “\(query.trimmingCharacters(in: .whitespaces))”",
                         message: current.isEmpty ? "Searched your whole library on this Mac." : "Searched this folder, then your whole library.") {
                    Button("Clear search") { query = ""; searchFocused = true }.buttonStyle(.padSecondary)
                }
                .padding(.top, 24)
            } else if let course = model.snapshot.folderMap[current], course.courseCode != nil, model.inside(current) == 0 {
                // A new course's welcome (M-067): its files, or a first notebook.
                PadEmpty(icon: "graduationcap", title: "\(course.name) is ready",
                         message: "Put its files in ~/padSync/Courses/\(course.courseCode ?? "")/ or start a notebook.") {
                    Button("Open sources") { app.openSources(courseId: course.id) }.buttonStyle(.padPrimary)
                    Button("New notebook") { dialog = .newNotebook(under: current) }.buttonStyle(.padSecondary)
                }
                .padding(.top, 24)
            } else {
                PadEmpty(icon: "tray", title: current.isEmpty ? "Nothing at the top level" : "This folder is empty", message: "Drop PDFs here or start a notebook.") {
                    Button { dialog = .newNotebook(under: current) } label: { Label("New notebook", systemImage: "plus") }.buttonStyle(.padPrimary)
                }
                .padding(.top, 24)
            }
        }

        return MacLibraryScrollView(
            snapshot: gridSnap,
            thumbs: app.thumbs,
            callbacks: callbacks,
            headerView: headerView,
            toolbarView: toolbar(order: order),
            emptyView: emptyView
        )
        .focusable()
        .focused($gridFocused)
        .focusEffectDisabled()
        .onKeyPress(phases: .down) { press in handleKey(press, order: order) }
        .overlay {
            if fileDrop {
                RoundedRectangle(cornerRadius: 16)
                    .strokeBorder(Pad.brand500, style: StrokeStyle(lineWidth: 2, dash: [8]))
                    .background(Pad.brand500.opacity(0.06), in: RoundedRectangle(cornerRadius: 16))
                    .padding(12)
                    .allowsHitTesting(false)
            }
        }
    }

    // MARK: Header

    private func header(nothingAtAll: Bool) -> some View {
        let path = current.isEmpty ? [] : model.breadcrumb(for: current)
        let here = path.last
        let course = path.last { $0.courseCode != nil }
        return HStack(alignment: .bottom, spacing: 16) {
            if !sidebarVisible {
                Button { sidebarVisible = true } label: { Image(systemName: "sidebar.left") }.buttonStyle(.padIcon).help("Show sidebar")
                Button { app.paletteOpen = true } label: { Image(systemName: "magnifyingglass") }.buttonStyle(.padIcon).help("Search and commands (⌘K)")
            }
            VStack(alignment: .leading, spacing: 4) {
                if !path.isEmpty {
                    HStack(spacing: 4) {
                        ForEach([("", "Library")] + path.dropLast().map { ($0.id, $0.name) }, id: \.0) { crumb in
                            Button(crumb.1) { app.currentFolderId = crumb.0 }
                                .buttonStyle(CrumbStyle(drop: dropTarget == crumb.0))
                                .help("Open folder, or drop items here to move them")
                                .modifier(FolderDrop(folder: crumb.0, onItems: { moveTo($0, crumb.0) }, onFiles: { importFiles($0, into: crumb.0) }, dropTarget: $dropTarget))
                            Image(systemName: "chevron.right").font(Pad.font(10, .semibold)).foregroundStyle(Pad.textFaint)
                        }
                    }
                }
                HStack(spacing: 12) {
                    Text(here?.name ?? "Library")
                        .font(Pad.font(Pad.largeTitle, .semibold))
                        .tracking(-0.4)
                        .foregroundStyle(Pad.text)
                        .lineLimit(2)
                    if let code = here?.courseCode {
                        // The course's mark everywhere a course appears (M-033): cap and code.
                        Label(code, systemImage: "graduationcap")
                            .labelStyle(PadLabelStyle(spacing: 4))
                            .font(Pad.font(12, .semibold))
                            .foregroundStyle(Pad.textMuted)
                            .padding(.horizontal, 7).padding(.vertical, 2)
                            .background(Pad.slate100, in: RoundedRectangle(cornerRadius: 6))
                    }
                }
            }
            Spacer(minLength: 12)
            HStack(spacing: 8) {
                if !nothingAtAll {
                    // An arrow into a tray means Import everywhere (L-015).
                    Button { pickAndImport(into: current, asBook: false) } label: { Label("Import…", systemImage: "tray.and.arrow.down") }
                        .buttonStyle(.padSecondary)
                        .help("Import PDFs, EPUBs or HTML")
                    Button { app.importOptions(folder: current) } label: { Image(systemName: "slider.horizontal.3") }
                        .buttonStyle(.padIcon).help("Import options · preview and PDF storage")
                }
                newMenu(makeCourse: course == nil ? here : nil)
            }
        }
    }

    private func newMenu(makeCourse folder: LibraryFolder?) -> some View {
        Menu {
            Button { dialog = .newNotebook(under: current) } label: { Label("Notebook", systemImage: "book.closed") }
                .keyboardShortcut("n", modifiers: .command)
            Button { dialog = .newCourse(under: current) } label: { Label("Course", systemImage: "graduationcap") }
            Button { dialog = .folderName(under: current, group: nil) } label: { Label("Folder", systemImage: "folder.badge.plus") }
                .keyboardShortcut("n", modifiers: [.command, .shift])
            if let folder {
                Divider()
                Button { app.openSources(courseId: folder.id) } label: { Label("Make This Folder a Course…", systemImage: "graduationcap") }
            }
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "plus").font(Pad.font(13, .semibold))
                Text("New")
                Image(systemName: "chevron.down").font(Pad.font(10, .semibold)).opacity(0.8)
            }
        }
        .menuStyle(.button)
        .buttonStyle(.padPrimary)
        .menuIndicator(.hidden)
        .fixedSize()
    }

    // MARK: Banners

    @ViewBuilder
    private var banners: some View {
        let path = current.isEmpty ? [] : model.breadcrumb(for: current)
        if let course = path.last(where: { $0.courseCode != nil }) {
            CourseBanner(course: course, inside: course.id != path.last?.id,
                         sources: app.sources.sourcesByCourse[course.id] ?? (app.sources.courses.isEmpty ? nil : []),
                         job: app.sources.runningJob(courseId: course.id)) { app.openSources(courseId: course.id) }
                .padding(.bottom, 16)
        } else if current.isEmpty, !searching {
            // Keep Today and hand-off here. Recent notebooks remain in the sidebar.
            let remoteId = app.today.remote?["notebookId"]?.string
            // Not again here when the sidebar's "On your iPad" row shows that notebook (H-095).
            let resume = app.today.remoteKey.flatMap { $0 == resumeDismissed ? nil : remoteId }.flatMap { id in id == model.ipadNotebookId ? nil : model.snapshot.notebooks.first { $0.id == id }?.title }
            HomeStrip(today: app.today, resumeTitle: resume, resumeDevice: app.today.remoteDeviceName,
                      onOpenActivity: { a in
                          if a.kind == "onboarding", a.route == "/" { dialog = .newCourse(under: "") }
                          else { app.navigate(to: a.route) }
                      }, onResume: app.resumeSession)
                .padding(.bottom, 8)
        }
    }

    @ViewBuilder
    private var importRow: some View {
        if let status = model.importStatus {
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text(status).font(Pad.sm).foregroundStyle(Pad.textMuted)
            }
            .padding(.bottom, 16)
        }
        if let err = model.importError {
            PadInlineError(message: err.components(separatedBy: "\n").first ?? err, detail: err, fixTitle: "Choose again") { pickAndImport(into: current, asBook: false) }
            ForEach(app.failedImports, id: \.url) { failed in
                Button("Retry " + failed.url.lastPathComponent) { app.importFiles([failed.url], into: failed.folder) }
            }
                .padding(.bottom, 16)
        }
    }

    // MARK: Toolbar

    private func toolbar(order: [String]) -> some View {
        HStack(spacing: 8) {
            // Searches this place first, then everywhere (P-47, L-203).
            PadField(placeholder: current.isEmpty ? "Search Library…" : "Search in \(model.snapshot.folderMap[current]?.courseCode ?? model.snapshot.folderMap[current]?.name ?? "this folder")…", text: $query, icon: "magnifyingglass")
                .focused($searchFocused)
                .frame(maxWidth: 384)
            Spacer(minLength: 8)
            PadSelect(selection: $sortRaw, options: [
                (LibrarySort.recent.rawValue, "Recently edited"), (LibrarySort.newest.rawValue, "Newest first"),
                (LibrarySort.oldest.rawValue, "Oldest first"), (LibrarySort.title.rawValue, "Title A–Z")
            ], small: true)
            .help("Sort by")
            PadSegmented(selection: $view, items: [
                .init(value: "grid", label: nil, icon: "square.grid.2x2", help: "Grid"),
                .init(value: "list", label: nil, icon: "list.bullet", help: "List"),
            ], iconOnly: true)
        }
        .padding(.vertical, 10)
        .frame(maxWidth: 1152)
        .padding(.horizontal, 32)
        .frame(maxWidth: .infinity)
        .background(Pad.chrome)
        .overlay(alignment: .bottom) { Rectangle().fill(Pad.border).frame(height: 1) }
    }

    // MARK: Empty State Card

    private var firstNotebookCard: some View {
        PadEmpty(icon: "book.closed", title: "Start your first notebook", message: "Import PDFs to write on, or start a blank notebook.") {
            Button { dialog = .newNotebook(under: current) } label: { Label("New notebook", systemImage: "plus") }.buttonStyle(.padPrimary)
            Button { pickAndImport(into: current, asBook: false) } label: { Label("Import…", systemImage: "tray.and.arrow.down") }.buttonStyle(.padSecondary)
        }
        .padding(.top, 32)
    }

    // MARK: Text

    /// The preview's stamp: it changes with the newest edit and the amount of ink.
    private func stamp(_ nb: LibraryNotebook) -> Int64 { model.snapshot.thumbStamps[nb.id] ?? nb.createdAt }
    private func activityText(_ job: MacSourcesModel.ActiveJob) -> String {
        var s = job.runningLabel + "…"
        if let d = job.progressDone, let t = job.progressTotal { s += " \(d)/\(t)\(job.progressStage == "weeks" ? " weeks" : "")" }
        return s
    }

    private var windowWidth: CGFloat { width + 256 }

    // MARK: - Selection

    private func click(_ id: String, order: [String], open: () -> Void) {
        gridFocused = true
        let flags = NSEvent.modifierFlags
        let range = flags.contains(.shift), toggleKey = flags.contains(.command)
        // Finder-style (P-20, P-47): a click selects, a double-click opens, ⌘ and ⇧ extend.
        _ = open
        if range, let anchor, let a = order.firstIndex(of: anchor), let b = order.firstIndex(of: id) {
            let ids = order[min(a, b)...max(a, b)]
            selected = toggleKey ? selected.union(ids) : Set(ids)
        } else if toggleKey {
            toggle(id)
        } else {
            selected = [id]
            anchor = id
        }
    }

    private func toggle(_ id: String) {
        if selected.contains(id) { selected.remove(id) } else { selected.insert(id) }
        anchor = id
    }

    private func clearSelection() {
        selected = []
        selectMode = false
    }

    private func menuIds(_ id: String) -> [String] {
        selected.contains(id) ? Array(selected) : [id]
    }

    // MARK: - Keys (the web's: arrows, Space, Enter, F2, Delete, ⌘A, ⌘X, ⌘V, ⌘↑, Esc)

    private func handleKey(_ press: KeyPress, order: [String]) -> KeyPress.Result {
        let cmd = press.modifiers.contains(.command)
        let sel = order.filter(selected.contains)
        switch press.key {
        case .escape:
            if dialog != nil { return .ignored }
            if selecting { clearSelection(); return .handled }
            if cut != nil { cut = nil; return .handled }
            return .ignored
        case .delete, .deleteForward:
            guard !sel.isEmpty else { return .ignored }
            deleteNow(sel)
            return .handled
        case .return:
            guard sel.count == 1, let item = model.item(sel[0]) else { return .ignored }
            open(item)
            return .handled
        case .space:
            guard let a = anchor ?? sel.first else { return .ignored }
            toggle(a)
            return .handled
        case .upArrow where cmd:
            if !sel.isEmpty, let r = model.moveUp(sel) { movedToast(r.moved, target: r.target, undo: r.undo); return .handled }
            if !current.isEmpty { app.currentFolderId = Library.folderOf(model.snapshot.folderMap[current]?.folderId, folders: model.snapshot.folderMap); return .handled }
            return .ignored
        case .leftArrow, .rightArrow, .upArrow, .downArrow:
            guard !order.isEmpty else { return .ignored }
            let cols = view == "list" ? 1 : (windowWidth >= 1280 ? 4 : windowWidth >= 1024 ? 3 : 2)
            let here = (anchor ?? sel.first).flatMap { order.firstIndex(of: $0) }
            let step = press.key == .leftArrow ? -1 : press.key == .rightArrow ? 1 : press.key == .upArrow ? -cols : cols
            let next = here.map { min(order.count - 1, max(0, $0 + step)) } ?? 0
            let id = order[next]
            if press.modifiers.contains(.shift) { selected.insert(id) } else { selected = [id] }
            anchor = id
            return .handled
        default:
            break
        }
        if cmd {
            switch press.characters.lowercased() {
            case "a": selected = Set(order); return .handled
            case "x" where !sel.isEmpty: cut = sel; selected = []; return .handled
            case "v" where cut != nil: paste(); return .handled
            default: return .ignored
            }
        }
        if press.key == KeyEquivalent(Character(UnicodeScalar(NSF2FunctionKey)!)), sel.count == 1 {
            dialog = .rename(sel[0])
            return .handled
        }
        return .ignored
    }

    // MARK: - Menus

    @ViewBuilder
    private func itemMenu(_ ids: [String]) -> some View {
        let all = model.items(ids)
        let one = all.count == 1 ? all.first : nil
        let ups = all.compactMap(model.parentFolder)
        let upLabel = !ups.isEmpty && Set(ups).count == 1 ? "Move Up to \(ups[0].isEmpty ? "the Top Level" : model.folderName(ups[0]))" : "Move Up a Level"
        if let one {
            Button { open(one) } label: { Label("Open", systemImage: one.isFolder ? "folder" : "book.closed") }
            if case .notebook(let nb) = one {
                Button { app.openWeb("/notebook?id=\(nb.id)", title: "Web Editor") } label: { Label("Open in Web Editor", systemImage: "globe") }
            }
            if case .folder(let f) = one {
                Button { app.openSources(courseId: f.id) } label: { Label(f.courseCode != nil ? "Open Sources" : "Make It a Course…", systemImage: "graduationcap") }
            }
        }
        if !all.isEmpty, all.allSatisfy({ $0.notebook?.reading != nil }) {
            Button { let undo = model.setShelf(all.map(\.id), true); showToast(all.count == 1 ? "Moved “\(all[0].name)” to Books" : "Moved \(plural(all.count, "book")) to Books", undo: undo) } label: { Label("Move to Books", systemImage: "book") }
        }
        Divider()
        if one != nil {
            Button { dialog = .rename(ids[0]) } label: { Label("Rename…", systemImage: "pencil") }
        }
        if all.contains(where: { !$0.isFolder }) {
            Button { app.exportNotebooksVectorPDF(all.filter { !$0.isFolder }.map(\.id)) } label: { Label("Export as PDF…", systemImage: "arrow.down.doc") }
        }
        Button { dialog = .move(ids) } label: { Label("Move to…", systemImage: "folder") }
        Button { cut = ids; selected = [] } label: { Label("Cut to Move Elsewhere", systemImage: "scissors") }
        if !ups.isEmpty {
            Button { if let r = model.moveUp(ids) { movedToast(r.moved, target: r.target, undo: r.undo) } } label: { Label(upLabel, systemImage: "arrow.up") }
        }
        Button { dialog = .folderName(under: current, group: ids) } label: { Label(one != nil ? "New Folder with This" : "New Folder with \(plural(all.count, "Item"))", systemImage: "folder.badge.plus") }
        Divider()
        Button(role: .destructive) { deleteNow(ids) } label: { Label(one != nil ? "Delete" : "Delete \(plural(all.count, "Item"))", systemImage: "trash") }
    }

    /// Lazily builds the AppKit NSMenu for an item only when clicked or right-clicked (zero scroll cost).
    private func buildItemNSMenu(_ ids: [String]) -> NSMenu {
        let menu = NSMenu()
        let all = model.items(ids)
        let one = all.count == 1 ? all.first : nil
        let ups = all.compactMap(model.parentFolder)
        let upLabel = !ups.isEmpty && Set(ups).count == 1 ? "Move Up to \(ups[0].isEmpty ? "the Top Level" : model.folderName(ups[0]))" : "Move Up a Level"

        func add(_ title: String, symbol: String, action: @escaping @MainActor () -> Void) {
            let item = NSMenuItem(title: title, action: #selector(LibraryMenuTarget.invoke(_:)), keyEquivalent: "")
            let target = LibraryMenuTarget(action: action)
            item.target = target
            item.representedObject = target
            item.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)
            menu.addItem(item)
        }

        if let one {
            add("Open", symbol: one.isFolder ? "folder" : "book.closed") { open(one) }
            if case .notebook(let nb) = one {
                add("Open in Web Editor", symbol: "globe") { app.openWeb("/notebook?id=\(nb.id)", title: "Web Editor") }
            }
            if case .folder(let f) = one {
                add(f.courseCode != nil ? "Open Sources" : "Make It a Course…", symbol: "graduationcap") { app.openSources(courseId: f.id) }
            }
        }
        if !all.isEmpty, all.allSatisfy({ $0.notebook?.reading != nil }) {
            add("Move to Books", symbol: "book") {
                let undo = model.setShelf(all.map(\.id), true)
                showToast(all.count == 1 ? "Moved “\(all[0].name)” to Books" : "Moved \(plural(all.count, "book")) to Books", undo: undo)
            }
        }
        menu.addItem(.separator())
        if one != nil {
            add("Rename…", symbol: "pencil") { dialog = .rename(ids[0]) }
        }
        if all.contains(where: { !$0.isFolder }) {
            add("Export as PDF…", symbol: "arrow.down.doc") { app.exportNotebooksVectorPDF(all.filter { !$0.isFolder }.map(\.id)) }
        }
        add("Move to…", symbol: "folder") { dialog = .move(ids) }
        add("Cut to Move Elsewhere", symbol: "scissors") { cut = ids; selected = [] }
        if !ups.isEmpty {
            add(upLabel, symbol: "arrow.up") { if let r = model.moveUp(ids) { movedToast(r.moved, target: r.target, undo: r.undo) } }
        }
        add(one != nil ? "New Folder with This" : "New Folder with \(plural(all.count, "Item"))", symbol: "folder.badge.plus") {
            dialog = .folderName(under: current, group: ids)
        }
        menu.addItem(.separator())
        add(one != nil ? "Delete" : "Delete \(plural(all.count, "Item"))", symbol: "trash") { deleteNow(ids) }
        return menu
    }

    private func buildPageNSMenu(order: [String]) -> NSMenu {
        let menu = NSMenu()
        func add(_ title: String, symbol: String, action: @escaping @MainActor () -> Void) {
            let item = NSMenuItem(title: title, action: #selector(LibraryMenuTarget.invoke(_:)), keyEquivalent: "")
            let target = LibraryMenuTarget(action: action)
            item.target = target
            item.representedObject = target
            item.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)
            menu.addItem(item)
        }
        // One New submenu first (L-159).
        let newItem = NSMenuItem(title: "New", action: nil, keyEquivalent: "")
        newItem.image = NSImage(systemSymbolName: "plus", accessibilityDescription: nil)
        let sub = NSMenu()
        func addSub(_ title: String, _ symbol: String, _ act: @escaping @MainActor () -> Void) {
            let item = NSMenuItem(title: title, action: #selector(LibraryMenuTarget.invoke(_:)), keyEquivalent: "")
            let target = LibraryMenuTarget(action: act)
            item.target = target
            item.representedObject = target
            item.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)
            sub.addItem(item)
        }
        addSub("Notebook…", "book.closed") { dialog = .newNotebook(under: current) }
        addSub("Course…", "graduationcap") { dialog = .newCourse(under: current) }
        addSub("Folder…", "folder.badge.plus") { dialog = .folderName(under: current, group: nil) }
        newItem.submenu = sub
        menu.addItem(newItem)
        menu.addItem(.separator())
        if let cut, !cut.isEmpty {
            add("Paste \(plural(cut.count, "Item")) Here", symbol: "doc.on.clipboard") { paste() }
        }
        if !order.isEmpty {
            add("Select All", symbol: "checkmark.circle") { selected = Set(order) }
        }
        return menu
    }

    // MARK: - Actions

    private func open(_ item: MacLibraryModel.Item) {
        switch item {
        case .folder(let f): app.currentFolderId = f.id
        case .notebook(let nb): app.openNotebook(nb.id)
        }
    }

    private func moveTo(_ ids: [String], _ to: String) {
        let all = model.items(ids)
        if all.contains(where: { $0.isFolder && !to.isEmpty && Library.isWithin(to, $0.id, folders: model.snapshot.folderMap) }) && model.movable(all, to: to).isEmpty {
            error = "A folder can't go inside itself."
            return
        }
        guard let r = model.move(ids, to: to) else { return }
        selected.subtract(r.moved.map(\.id))
        showToast("Moved \(r.moved.count == 1 ? "“\(r.moved[0].name)”" : plural(r.moved.count, "item")) to \(model.folderName(to))", undo: r.undo)
    }

    private func movedToast(_ moved: [MacLibraryModel.Item], target: String?, undo: @escaping MacLibraryModel.Undo) {
        showToast("Moved \(moved.count == 1 ? "“\(moved[0].name)”" : plural(moved.count, "item")) up to \(target.map(model.folderName) ?? "their parent folders")", undo: undo)
    }

    private func paste() {
        guard let ids = cut else { return }
        cut = nil
        moveTo(ids, current)
    }

    private func showToast(_ message: String, undo: MacLibraryModel.Undo? = nil) {
        let t = Toast(message: message, undo: undo)
        withAnimation(.easeOut(duration: 0.15)) { toast = t }
        Task {
            try? await Task.sleep(for: .seconds(6))
            if toast == t { withAnimation { toast = nil } }
        }
    }

    private func pickAndImport(into folder: String, asBook: Bool) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = true
        panel.canChooseDirectories = false
        panel.allowedContentTypes = [.pdf, UTType(filenameExtension: "epub") ?? .data] + (asBook ? [] : [.html])
        panel.message = "Import to " + (model.snapshot.folderMap[folder]?.name ?? "Library") + " · EPUBs go to Books"
        guard panel.runModal() == .OK else { return }
        importFiles(panel.urls, into: folder, asBook: asBook)
    }

    private func importFiles(_ urls: [URL], into folder: String, asBook: Bool = false) {
        app.importFiles(urls, into: folder, asBook: asBook) { last in
            selected = [last]; anchor = last; gridFocused = true
        }
    }

    // MARK: - Bars and dialogs

    @ViewBuilder
    private var bottomBars: some View {
        VStack(spacing: 10) {
            if let toast {
                PadUndoToast(message: toast.message, undo: toast.undo) { self.toast = nil }
            }
            if mode == .library, let cut, !cut.isEmpty, !selecting {
                PadToast(message: "\(plural(cut.count, "item")) ready to move. Open the folder you want, then paste.") {
                    Button("Paste in \(current.isEmpty ? "top level" : model.snapshot.folderMap[current]?.name ?? "folder")") { paste() }
                        .buttonStyle(.pad(.primary, small: true))
                        .disabled(model.movable(model.items(cut), to: current).isEmpty)
                    Button("Cancel") { self.cut = nil }.buttonStyle(.pad(.ghost, small: true))
                }
                .frame(maxWidth: 576)
            }
            // A contextual bar only when two or more are selected (P-20); one item uses its menu.
            if mode == .library && selected.count >= 2 { selectionBar }
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 24)
    }

    private var selectionBar: some View {
        let order = (searching ? [] : model.folders(in: current).map(\.id)) + model.notebooks(in: current, query: query, sort: sort).map(\.id)
        let sel = order.filter(selected.contains)
        let none = sel.isEmpty
        let canMoveUp = model.items(sel).contains { model.parentFolder($0) != nil }
        let canExport = model.items(sel).contains { !$0.isFolder }
        return HStack(spacing: 4) {
            Text("\(sel.count) selected").font(Pad.numbers(13, .medium)).foregroundStyle(Pad.text).padding(.horizontal, 8)
            Spacer(minLength: 8)
            Button { dialog = .move(sel) } label: { Label("Move to…", systemImage: "folder") }.buttonStyle(.pad(.ghost, small: true)).disabled(none)
            Button { if let r = model.moveUp(sel) { movedToast(r.moved, target: r.target, undo: r.undo) } } label: { Label("Move up", systemImage: "arrow.up") }
                .buttonStyle(.pad(.ghost, small: true)).disabled(none || !canMoveUp).help("Move to the parent folder")
            Button { dialog = .folderName(under: current, group: sel) } label: { Label("Group", systemImage: "folder.badge.plus") }
                .buttonStyle(.pad(.ghost, small: true)).disabled(none).help("Put the selection in a new folder")
            Button { app.exportNotebooksVectorPDF(model.items(sel).filter { !$0.isFolder }.map(\.id)) } label: { Label("Export PDF", systemImage: "arrow.down.doc") }
                .buttonStyle(.pad(.ghost, small: true)).disabled(none || !canExport).help("Export the selected notebooks as one PDF")
            Button { deleteNow(sel) } label: { Label("Delete", systemImage: "trash") }.buttonStyle(.pad(.danger, small: true)).disabled(none)
            Button { clearSelection() } label: { Image(systemName: "xmark") }.buttonStyle(.padIcon(size: 32)).help("Clear selection (Esc)")
        }
        .padding(8)
        .padCard()
        .shadow(color: Pad.shadowStrong, radius: 8, y: 4)
        .frame(maxWidth: 768)
    }

    @ViewBuilder
    private var dialogOverlay: some View {
        if let dialog {
            let close = { self.dialog = nil }
            switch dialog {
            case .newNotebook(let under):
                NewNotebookDialog(initial: model.lastPaper(), onCancel: close) { title, paper, pages in
                    close()
                    if let id = try? model.createNotebook(title: title, paper: paper, pages: pages, folderId: under) { app.openNotebook(id) }
                }
            case .newCourse(let under):
                NewCourseDialog(onCancel: close) { name, code in
                    close()
                    // Leave the owner in the new course, which offers files or a first notebook (M-067).
                    if let id = try? model.createCourse(name: name, code: code, under: under) { app.currentFolderId = id; app.route = .library }
                }
            case .folderName(let under, let group):
                NameDialog(title: group.map { "New folder with \(plural($0.count, "item"))" } ?? "New folder", placeholder: "Folder name", confirm: "Create folder", initial: "", onCancel: close) { name in
                    close()
                    if let group {
                        if let r = model.group(group, name: name, under: under) {
                            selected = [r.folderId]
                            showToast("Made “\(name)” with \(plural(r.count, "item"))", undo: r.undo)
                        }
                    } else if let id = try? model.createFolder(name: name, parentId: under) {
                        selected = [id]
                        anchor = id
                    }
                }
            case .rename(let id):
                let item = model.item(id)
                // A shelved book is renamed by its book title (L-190).
                let isBook = item?.notebook?.onShelf == true
                NameDialog(title: item?.isFolder == true ? "Rename folder" : isBook ? "Rename book" : "Rename notebook", placeholder: item?.isFolder == true ? "Folder name" : isBook ? "Book title" : "Notebook title",
                           confirm: "Rename", initial: item?.name ?? "", onCancel: close) { name in
                    close()
                    if item?.isFolder == true { try? model.renameFolder(id: id, name: name) } else { try? model.renameNotebook(id: id, title: name) }
                }
            case .move(let ids):
                MoveDialog(model: model, ids: ids, onCancel: close) { to in close(); moveTo(ids, to) }
            }
        }
    }

    /// Deletes at once, with Undo, and keeps it in Recently deleted for 30 days (P-19): no dialog.
    private func deleteNow(_ ids: [String]) {
        let all = model.items(ids)
        guard !all.isEmpty else { return }
        // Leave a folder that is going away for the nearest one that stays.
        if !current.isEmpty, let gone = all.first(where: { $0.isFolder && Library.isWithin(current, $0.id, folders: model.snapshot.folderMap) }) {
            app.currentFolderId = model.parentOf(gone)
        }
        if let undo = model.delete(ids) {
            selected.subtract(ids)
            showToast(all.count == 1 ? "Deleted “\(all[0].name)”" : "Deleted \(plural(all.count, "item"))", undo: undo)
        }
    }

    // MARK: - Recently Deleted

    private var deletedBody: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                Text("Recently deleted").font(Pad.font(Pad.largeTitle, .semibold)).tracking(-0.4).foregroundStyle(Pad.text)
                Text("Deleted notebooks and folders stay here for 30 days.").font(Pad.sm).foregroundStyle(Pad.slate500).padding(.top, 4).padding(.bottom, 24)
                if model.snapshot.deleted.isEmpty {
                    PadEmpty(icon: "trash", title: "Nothing deleted", message: "") { EmptyView() }
                } else {
                    VStack(spacing: 0) {
                        ForEach(Array(model.snapshot.deleted.enumerated()), id: \.element.id) { i, item in
                            DeletedRow(item: item, last: i == model.snapshot.deleted.count - 1) {
                                try? model.setDeleted(id: item.id, deleted: false)
                                showToast("Restored “\(item.name)”")
                            }
                        }
                    }
                    .padCard()
                }
            }
            .frame(maxWidth: 1152, alignment: .leading)
            .padding(.horizontal, 32)
            .padding(.top, 36)
            .padding(.bottom, 64)
            .frame(maxWidth: .infinity)
        }
    }
}

private struct DeletedRow: View {
    let item: MacLibraryModel.DeletedItem
    let last: Bool
    let onRestore: () -> Void
    @State private var hovering = false
    var body: some View {
        let days = max(0, 30 - Int((Int64(Date.now.timeIntervalSince1970 * 1000) - item.deletedAt) / 86_400_000))
        HStack(spacing: 12) {
            Image(systemName: item.isFolder ? "folder" : "book.closed")
                .font(Pad.font(15))
                .foregroundStyle(Pad.textMuted)
                .frame(width: 32, height: 32)
                .background(Pad.slate100, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            VStack(alignment: .leading, spacing: 1) {
                Text(item.name).font(Pad.smMedium).foregroundStyle(Pad.text).lineLimit(1)
                Text("Deleted \(Library.edited(item.deletedAt, now: Int64(Date.now.timeIntervalSince1970 * 1000)).text.replacingOccurrences(of: "Edited ", with: "")) · gone in \(days) day\(days == 1 ? "" : "s")")
                    .font(Pad.xs).foregroundStyle(Pad.slate500)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Button { onRestore() } label: { Label("Restore", systemImage: "arrow.uturn.backward") }.buttonStyle(.pad(.secondary, small: true))
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(hovering ? Pad.slate50 : .clear)
        .overlay(alignment: .bottom) { if !last { Rectangle().fill(Pad.slate100).frame(height: 1) } }
        .onHover { hovering = $0 }
    }
}

/// A breadcrumb: muted text with a subtle pill on hover, and a ring as a drop target.
private struct CrumbStyle: ButtonStyle {
    let drop: Bool
    func makeBody(configuration: Configuration) -> some View {
        CrumbBody(configuration: configuration, drop: drop)
    }
    private struct CrumbBody: View {
        let configuration: Configuration
        let drop: Bool
        @State private var hovering = false
        var body: some View {
            configuration.label
                .font(Pad.sm)
                .foregroundStyle(drop ? Pad.brand800 : hovering ? Pad.text : Pad.textMuted)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                // A subtle pill on hover marks it as a link (L-206).
                .background(drop ? Pad.brand100 : hovering ? Pad.slate100 : .clear, in: RoundedRectangle(cornerRadius: 6))
                .overlay { if drop { RoundedRectangle(cornerRadius: 6).strokeBorder(Pad.brand500, lineWidth: 2) } }
                .padding(.leading, -6)
                .onHover { hovering = $0 }
        }
    }
}

@MainActor
private final class LibraryMenuTarget: NSObject {
    let action: @MainActor () -> Void
    init(action: @escaping @MainActor () -> Void) { self.action = action }
    @objc func invoke(_ sender: Any?) { action() }
}

func plural(_ n: Int, _ one: String, _ many: String? = nil) -> String { "\(n) \(n == 1 ? one : (many ?? one + "s"))" }
