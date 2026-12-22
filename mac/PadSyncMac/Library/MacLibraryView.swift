import AppKit
import PadModel
import SwiftUI
import UniformTypeIdentifiers

/// Gallery and List share the virtualized AppKit document. Preview and search use
/// the same selection, ordering, commands and dialogs as the document.
struct MacLibraryView: View {
    enum Mode { case library, books, deleted }

    @Bindable var app: MacAppModel
    let mode: Mode

    @State private var query = ""
    @AppStorage("padsync.library.sort") private var sortRaw = LibrarySort.recent.rawValue
    @AppStorage("padsync.library.view") private var defaultView = "grid"
    @State private var recentOnly = false
    @State private var previewExpanded = false
    @State private var createdID: String?
    @State private var createdIn = ""
    @State private var todayOpen = false
    @State private var deletedQuery = ""
    @State private var deletedID: String?
    @State private var soonestFirst = true
    private var view: String {
        get { recentOnly ? "preview" : model.presentation.layout(in: current, fallback: defaultView) }
        nonmutating set {
            recentOnly = false
            if current.isEmpty { defaultView = newValue }
            else { model.presentation.layouts[current] = newValue }
            previewExpanded = false
        }
    }
    private var inPreview: Bool { searching || view == "preview" }
    @State private var anchor: String?
    @State private var cut: [String]?
    @State private var toast: Toast?
    @State private var dropTarget: String?
    @State private var fileDrop = false
    @State private var width: CGFloat = 1100
    @State private var error: String?
    @FocusState private var gridFocused: Bool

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
    private var isPlainFolder: Bool { !current.isEmpty && model.snapshot.folderMap[current]?.courseCode == nil }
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
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        .onChange(of: current) { _, _ in
            recentOnly = false
            previewExpanded = false
            if current != createdIn { createdID = nil }
            query = ""
            anchor = nil
        }
        .onChange(of: query) { _, _ in clearSelection(); anchor = nil; previewExpanded = false }
        .onChange(of: app.libraryHomeRequest) { _, _ in
            recentOnly = false
            query = ""
            previewExpanded = false
            anchor = nil
            clearSelection()
        }
        .disabled(dialog != nil)
        .blur(radius: dialog == nil ? 0 : 4)
        .overlay { dialogOverlay }
        .overlay(alignment: .bottom) { bottomBars }
        .onChange(of: app.importRequested) { pickAndImport(into: current, asBook: false) }
    }

    // MARK: - Library

    private var libraryBody: some View {
        let isRecent = recentOnly && current.isEmpty && !searching
        let folders = searching || isRecent ? [] : model.folders(in: current)
        let courses = folders.filter { $0.courseCode != nil }
        let plain = folders.filter { $0.courseCode == nil }
        let notebooks = isRecent ? model.continueNotebooks(limit: model.snapshot.nonShelfCount)
            : model.notebooks(in: current, query: query.trimmingCharacters(in: .whitespaces), sort: sort)
        let created = !searching && view == "grid" && !current.isEmpty ? notebooks.first { $0.id == createdID } : nil
        let order = courses.map(\.id) + plain.map(\.id) + notebooks.map(\.id)
        let nothingAtAll = model.snapshot.loaded && model.snapshot.nonShelfCount == 0 && model.snapshot.folders.isEmpty
        let home = current.isEmpty && !searching && !isRecent
        let showEmpty = !model.snapshot.loaded || nothingAtAll || (order.isEmpty && !(home && model.snapshot.nonShelfCount > 0))
        let pinned = home && view == "grid" ? model.presentation.pins.compactMap { model.snapshot.notebookMap[$0] }.filter { !$0.onShelf } : []

        let courseItems = courses.map { f in
            let n = model.inside(f.id)
            let sources = app.sources.sourcesByCourse[f.id]?.filter { $0.state != "deleted" }.count ?? 0
            let metaText = [n == 0 ? nil : plural(n, "item"), sources == 0 ? nil : plural(sources, "file")]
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
        let notebookItems = notebooks.filter { $0.id != created?.id }.map { nb in
            let edited = Library.edited(model.snapshot.edited[nb.id] ?? nb.createdAt, now: currentNow).text
            let metaText = "\(plural(model.snapshot.pages[nb.id] ?? 0, "page")) · \(edited)"
            return LibraryGridSnapshot.NotebookItem(
                id: nb.id,
                title: nb.title,
                meta: metaText,
                location: searching ? model.location(.notebook(nb)) : nil,
                stamp: stamp(nb),
                isBook: nb.reading != nil,
                cover: model.presentation.cover(for: nb.id, blank: model.snapshot.blankNotebooks.contains(nb.id)),
                onPad: model.ipadNotebookId == nb.id
            )
        }

        let selInOrder = order.filter(selected.contains)
        let gridSnap = LibraryGridSnapshot(
            courses: courseItems,
            plainFolders: plainItems,
            notebooks: notebookItems,
            order: order,
            isListView: view == "list",
            searching: searching,
            showEmptyState: showEmpty,
            showEmptyFolderNote: !showEmpty && notebooks.isEmpty && !searching && !current.isEmpty,
            showShelf: !pinned.isEmpty,
            countsText: "Name",
            countsAnySelected: !selInOrder.isEmpty,
            selected: selected,
            selecting: selecting,
            cut: Set(cut ?? []),
            dropTarget: dropTarget,
            bottomPadding: selecting || cut != nil ? 120 : 64,
            folderID: current,
            isPlainFolder: isPlainFolder,
            hasNewNotebook: created != nil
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
            onCreate: { group in
                switch group {
                case "courses": dialog = .newCourse(under: current)
                case "folders": dialog = .folderName(under: current, group: nil)
                default: dialog = .newNotebook(under: current)
                }
            }
        )

        let headerView = VStack(alignment: .leading, spacing: 0) {
            if !nothingAtAll && !searching && (!home || view == "list") { sectionTitle(order: order) }
            if home && !nothingAtAll && view == "grid" { highlights(order: order) }
            if let created { newNotebookSummary(created) }
            else if !current.isEmpty { banners }
        }
        .padding(.top, 14)
        .frame(maxWidth: 1152, alignment: .leading)
        .padding(.horizontal, 32)
        .frame(maxWidth: .infinity)
        .fixedSize(horizontal: false, vertical: true)

        let emptyView = Group {
            if !model.snapshot.loaded {
                PadSkeletonRows().frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 24)
            } else if nothingAtAll {
                firstNotebookCard
            } else if searching {
                // Names the query and where it looked (L-017), with one way out (L-154: the query stays selected to edit).
                PadEmpty(icon: "magnifyingglass", title: "No notebooks match “\(query.trimmingCharacters(in: .whitespaces))”",
                         message: current.isEmpty ? "Searched your whole library on this Mac." : "Searched this folder, then your whole library.") {
                    Button("Clear search") { query = "" }.buttonStyle(.padSecondary)
                }
                .padding(.top, 24)
            } else if let course = model.snapshot.folderMap[current], course.courseCode != nil, model.inside(current) == 0 {
                // A new course's welcome (M-067): its files, or a first notebook.
                LibraryFolderIcon(code: course.courseCode).frame(width: 148, height: 122).padding(.top, 58)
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

        return VStack(spacing: 0) {
            navigationBar
            if !searching, let folder = model.snapshot.folderMap[current], folder.courseCode != nil {
                CourseNavigation(app: app, course: current, live: app.sources.runningJob(courseId: current) != nil)
                    .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 24).padding(.bottom, 6)
            }
            if let error {
                PadInlineError(message: error, fixTitle: "Dismiss") { self.error = nil }.padding(.horizontal, 32)
            }
            importRow.padding(.horizontal, 32)
            Group {
                if inPreview && !showEmpty {
                    browser(notebooks: notebooks, folders: courses + plain, order: order)
                } else {
                    MacLibraryScrollView(
                        snapshot: gridSnap, thumbs: app.thumbs, callbacks: callbacks, headerView: headerView,
                        shelfView: pinnedShelf(pinned), emptyView: emptyView
                    )
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .focusable()
            .focused($gridFocused)
            .focusEffectDisabled()
            .onKeyPress(phases: .down) { press in
                handleKey(press, order: order, preview: inPreview ? notebooks.first?.id : nil)
            }
            if view == "list", !searching, !order.isEmpty {
                HStack(spacing: 14) {
                    Text([folders.isEmpty ? nil : plural(folders.count, "folder"),
                          notebooks.isEmpty ? nil : plural(notebooks.count, "notebook")]
                        .compactMap { $0 }.joined(separator: " · "))
                        .foregroundStyle(Pad.slate500)
                    Spacer()
                    Button { view = "preview" } label: { Label("Show preview", systemImage: "sidebar.right") }
                        .buttonStyle(.plain).foregroundStyle(Pad.brand700)
                }.font(Pad.sm).padding(.horizontal, 32).padding(.vertical, 12)
            }
        }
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

    private var navigationBar: some View {
        let path = model.breadcrumb(for: current)
        let folder = path.last
        // Narrower than this, the full labels leave no room for a course code in the path.
        let compact = width < 1024
        return HStack(spacing: compact ? 8 : 14) {
            LibraryArrows(app: app)
            HStack(spacing: 4) {
                if current.isEmpty && !recentOnly {
                    Text("Library").font(.system(size: 16, weight: .semibold))
                } else {
                    Button("Library") { recentOnly = false; query = ""; app.currentFolderId = "" }
                        .buttonStyle(CrumbStyle(drop: dropTarget == ""))
                        .modifier(destination(""))
                    if recentOnly { Image(systemName: "chevron.right"); Text("Recent") }
                    ForEach(path) { f in
                        Image(systemName: "chevron.right").font(.system(size: 10, weight: .medium)).foregroundStyle(Pad.slate500)
                        if f.id == current { Text(f.courseCode ?? f.name).font(.system(size: 15, weight: .semibold)) }
                        else {
                            Button(f.courseCode ?? f.name) { app.currentFolderId = f.id }
                                .buttonStyle(CrumbStyle(drop: dropTarget == f.id)).modifier(destination(f.id))
                        }
                    }
                }
            }.lineLimit(1).foregroundStyle(Pad.text)
            Spacer(minLength: 0)
            if current.isEmpty && !searching && (app.today.remote != nil || !app.today.activities.isEmpty) {
                Button { todayOpen = true } label: { Image(systemName: "sun.max") }
                    .buttonStyle(.padIcon(size: 28)).help("Today and handoff")
                    .popover(isPresented: $todayOpen) {
                        VStack(spacing: 12) {
                            ResumeBanner(today: app.today, title: { model.snapshot.notebookMap[$0]?.title }) {
                                todayOpen = false
                                app.resumeSession()
                            }
                            DailySessionCard(today: app.today) { activity in
                                todayOpen = false
                                if activity.kind == "onboarding", activity.route == "/" { dialog = .newCourse(under: "") }
                                else { app.navigate(to: activity.route) }
                            }
                        }.frame(width: 440).padding(12)
                    }
            }
            if !searching {
                LibraryModePicker(mode: Binding(get: { view }, set: { view = $0 }), compact: compact)
            }
            LibrarySearch(prompt: "Search " + (folder?.courseCode ?? folder?.name ?? "Library"), text: $query)
                .frame(width: compact ? 161 : 194)
            Divider().frame(height: 21)
            HStack(spacing: 4) {
                Button { pickAndImport(into: current, asBook: false) } label: {
                    HStack(spacing: 7) {
                        Image(systemName: "tray.and.arrow.down")
                        if !compact { Text("Import") }
                    }
                }.buttonStyle(LibraryPill()).fixedSize().help("Import PDFs, EPUBs or HTML")
                Button { app.importOptions(folder: current) } label: { Image(systemName: "slider.horizontal.3") }
                    .buttonStyle(.padIcon(size: 26)).help("Import options · preview and PDF storage")
            }
            newMenu(makeCourse: path.contains(where: { $0.courseCode != nil }) ? nil : folder)
        }
        .padding(.horizontal, compact ? 14 : 24).frame(height: 72)
        .background(WindowDragArea())
    }

    private func destination(_ id: String) -> FolderDrop {
        FolderDrop(folder: id, onItems: { moveTo($0, id) }, onFiles: { importFiles($0, into: id) }, dropTarget: $dropTarget)
    }

    private var sortMenu: some View {
        PadSelect(selection: $sortRaw, options: [
            (LibrarySort.recent.rawValue, "Recently edited"), (LibrarySort.newest.rawValue, "Newest first"),
            (LibrarySort.oldest.rawValue, "Oldest first"), (LibrarySort.title.rawValue, "Title A–Z")
        ], small: true).help("Sort by")
    }

    private var selectButton: some View {
        Button {
            if selectMode { clearSelection() } else { selectMode = true }
            gridFocused = true
        } label: { Label(selectMode ? "Done" : "Select", systemImage: "checkmark.circle") }
        .buttonStyle(.plain).foregroundStyle(Pad.brand700)
    }

    private func sectionTitle(order: [String]) -> some View {
        let folder = model.snapshot.folderMap[current]
        return HStack(spacing: 12) {
            Text(recentOnly ? "All recent" : folder?.name ?? "Library")
                .font(.system(size: 26, weight: .semibold)).tracking(-0.65).foregroundStyle(Pad.text).lineLimit(1)
            if let code = folder?.courseCode, code != folder?.name {
                Label(code, systemImage: "graduationcap").font(.system(size: 13, weight: .medium))
                    .foregroundStyle(LibraryStyle.tint(code)).padding(.horizontal, 9).padding(.vertical, 4)
                    .background(Pad.slate100, in: Capsule())
            }
            Spacer()
            if !recentOnly { sortMenu }
            if !order.isEmpty { selectButton }
        }.padding(.bottom, 14)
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
        .buttonStyle(LibraryPill(primary: true))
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
        } else if let waiting = app.store.pdfUploads.status {
            Label(waiting, systemImage: "icloud.and.arrow.up").font(Pad.sm).foregroundStyle(Pad.textMuted).padding(.bottom, 16)
        }
        if let err = model.importError {
            PadInlineError(message: err.components(separatedBy: "\n").first ?? err, detail: err, fixTitle: "Choose again") { pickAndImport(into: current, asBook: false) }
            ForEach(app.failedImports, id: \.url) { failed in
                Button("Retry " + failed.url.lastPathComponent) { app.importFiles([failed.url], into: failed.folder) }
            }
                .padding(.bottom, 16)
        }
    }

    // MARK: Empty State Card

    private var firstNotebookCard: some View {
        VStack(spacing: 12) {
            HStack(spacing: -32) {
                ForEach(0..<3, id: \.self) { index in
                    let paper = MacPaper.presets[index].paper
                    PaperSwatch(template: paper.template, color: paper.color, weight: paper.weight, scale: 0.25)
                        .frame(width: 105, height: 139).clipShape(RoundedRectangle(cornerRadius: 6))
                        .shadow(color: Pad.shadowStrong, radius: 7, y: 3)
                        .rotationEffect(.degrees(Double(index - 1) * 13)).zIndex(index == 1 ? 1 : 0)
                }
            }.padding(.bottom, 22)
            Text("Start your first notebook").modifier(LibraryHeading())
            Text("Drop a PDF here to annotate it, or choose a paper style.").foregroundStyle(Pad.slate500)
            HStack(spacing: 10) {
                Button { dialog = .newNotebook(under: current) } label: { Label("New notebook", systemImage: "plus") }.buttonStyle(.padPrimary)
                Button { pickAndImport(into: current, asBook: false) } label: { Label("Import…", systemImage: "tray.and.arrow.down") }.buttonStyle(.padSecondary)
            }.padding(.top, 12)
        }.padding(.top, 88).frame(maxWidth: .infinity)
    }

    // MARK: Text

    /// The preview's stamp: it changes with the newest edit and the amount of ink.
    private func stamp(_ nb: LibraryNotebook) -> Int64 { model.snapshot.thumbStamps[nb.id] ?? nb.createdAt }
    private func activityText(_ job: MacSourcesModel.ActiveJob) -> String {
        var s = job.runningLabel + "…"
        if let d = job.progressDone, let t = job.progressTotal { s += " \(d)/\(t)\(job.progressStage == "weeks" ? " weeks" : "")" }
        return s
    }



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
        } else if toggleKey || selectMode {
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

    private func handleKey(_ press: KeyPress, order: [String], preview: String?) -> KeyPress.Result {
        let cmd = press.modifiers.contains(.command)
        let sel = order.filter(selected.contains)
        switch press.key {
        case .escape:
            if dialog != nil { return .ignored }
            if previewExpanded { previewExpanded = false; return .handled }
            if selecting { clearSelection(); return .handled }
            if searching { query = ""; return .handled }
            if recentOnly { recentOnly = false; return .handled }
            if cut != nil { cut = nil; return .handled }
            return .ignored
        case .delete, .deleteForward:
            guard !sel.isEmpty else { return .ignored }
            deleteNow(sel)
            return .handled
        case .return:
            guard sel.count <= 1, let id = sel.first ?? preview, let item = model.item(id) else { return .ignored }
            open(item)
            return .handled
        case .space:
            guard let a = anchor ?? sel.first ?? preview, order.contains(a) else { return .ignored }
            toggle(a)
            return .handled
        case .upArrow where cmd:
            if !sel.isEmpty, let r = model.moveUp(sel) { movedToast(r.moved, target: r.target, undo: r.undo); return .handled }
            if recentOnly { recentOnly = false; clearSelection(); return .handled }
            if !current.isEmpty { app.currentFolderId = Library.folderOf(model.snapshot.folderMap[current]?.folderId, folders: model.snapshot.folderMap); return .handled }
            return .ignored
        case .leftArrow, .rightArrow, .upArrow, .downArrow:
            guard !order.isEmpty else { return .ignored }
            let count = model.snapshot.notebooksByFolder[current]?.count ?? order.count
            let cols = view == "list" || inPreview ? 1 : LibraryGridMetrics.columns(width: width, count: count, inFolder: isPlainFolder)
            let here = (anchor ?? sel.first ?? preview).flatMap { order.firstIndex(of: $0) }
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
            case "x" where !sel.isEmpty: cut = sel; clearSelection(); return .handled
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
                let pinned = model.presentation.pins.contains(nb.id)
                Button("Show in Library") {
                    recentOnly = false
                    query = ""
                    app.currentFolderId = model.parentOf(.notebook(nb))
                    selected = [nb.id]
                    anchor = nb.id
                }
                Button { model.presentation.togglePin(nb.id) } label: { Label(pinned ? "Unpin" : "Pin to Library", systemImage: pinned ? "pin.slash" : "pin") }
                coverMenu(nb)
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
        Button { cut = ids; clearSelection() } label: { Label("Cut to Move Elsewhere", systemImage: "scissors") }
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
                let pinned = model.presentation.pins.contains(nb.id)
                add(pinned ? "Unpin" : "Pin to Library", symbol: pinned ? "pin.slash" : "pin") { model.presentation.togglePin(nb.id) }
                let coverItem = NSMenuItem(title: "Notebook cover", action: nil, keyEquivalent: "")
                let before = menu.items.count
                for (index, name) in coverNames.enumerated() {
                    add(name, symbol: index == 0 ? "doc" : "book.closed") { model.presentation.covers[nb.id] = index == 0 ? nil : index - 1 }
                    menu.items.last?.state = (model.presentation.covers[nb.id] ?? -1) == index - 1 ? .on : .off
                }
                let choices = NSMenu()
                for option in Array(menu.items.dropFirst(before)) { menu.removeItem(option); choices.addItem(option) }
                coverItem.submenu = choices
                menu.addItem(coverItem)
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
        add("Cut to Move Elsewhere", symbol: "scissors") { cut = ids; clearSelection() }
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
        removeFromSelection(r.moved.map(\.id))
        showToast("Moved \(r.moved.count == 1 ? "“\(r.moved[0].name)”" : plural(r.moved.count, "item")) to \(model.folderName(to))", undo: r.undo)
    }

    private func removeFromSelection(_ ids: [String]) {
        selected.subtract(ids)
        if selected.isEmpty { selectMode = false }
        if let anchor, ids.contains(anchor) { self.anchor = nil }
    }

    private func movedToast(_ moved: [MacLibraryModel.Item], target: String?, undo: @escaping MacLibraryModel.Undo) {
        removeFromSelection(moved.map(\.id))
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
            if dialog == nil, let toast {
                PadUndoToast(message: toast.message, undo: toast.undo) { self.toast = nil }
            }
            if dialog == nil, mode == .library, let cut, !cut.isEmpty, !selecting {
                PadToast(message: "\(plural(cut.count, "item")) ready to move. Open the folder you want, then paste.") {
                    Button("Paste in \(current.isEmpty ? "top level" : model.snapshot.folderMap[current]?.name ?? "folder")") { paste() }
                        .buttonStyle(.pad(.primary, small: true))
                        .disabled(model.movable(model.items(cut), to: current).isEmpty)
                    Button("Cancel") { self.cut = nil }.buttonStyle(.pad(.ghost, small: true))
                }
                .frame(maxWidth: 576)
            }
            // A contextual bar only when two or more are selected (P-20); one item uses its menu.
            if mode == .library && dialog == nil && !inPreview && selected.count >= 2 { selectionBar }
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 24)
    }

    private var selectionBar: some View {
        let order = recentOnly ? model.continueNotebooks(limit: model.snapshot.nonShelfCount).map(\.id) : model.folders(in: current).map(\.id) + model.notebooks(in: current, query: "", sort: sort).map(\.id)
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
                NewNotebookDialog(model: model, initial: model.lastPaper(), under: under, onCancel: close) { title, paper, pages, destination, cover in
                    close()
                    do {
                        let id = try model.createNotebook(title: title, paper: paper, pages: pages, folderId: destination)
                        if let cover { model.presentation.covers[id] = cover }
                        createdID = id
                        createdIn = destination
                        if current != destination { app.currentFolderId = destination }
                        app.openNotebook(id)
                    } catch { self.error = error.localizedDescription }
                }
            case .newCourse(let under):
                NewCourseDialog(model: model, under: under, onCancel: close) { name, code, destination in
                    close()
                    // Leave the owner in the new course, which offers files or a first notebook (M-067).
                    if let id = try? model.createCourse(name: name, code: code, under: destination) { app.currentFolderId = id; app.route = .library }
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
            removeFromSelection(ids)
            showToast(all.count == 1 ? "Deleted “\(all[0].name)”" : "Deleted \(plural(all.count, "item"))", undo: undo)
        }
    }

    // MARK: - Recently Deleted

    private var deletedBody: some View {
        LibraryTrash(app: app, query: $deletedQuery, selected: $deletedID, soonestFirst: $soonestFirst, restore: restore)
    }

    private func restore(_ item: MacLibraryModel.DeletedItem) {
        do {
            try model.setDeleted(id: item.id, deleted: false)
            showToast("Restored “\(item.name)”") {
                guard let undo = model.delete([item.id]) else { return }
                showToast("Returned “\(item.name)” to Recently Deleted", undo: undo)
            }
        } catch { showToast(error.localizedDescription) }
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

// MARK: - Library home

private extension MacLibraryView {
    var coverNames: [String] { ["First page", "Indigo", "Pine", "Ochre", "Rust", "Ocean", "Merlot", "Sage", "Slate"] }

    func coverMenu(_ nb: LibraryNotebook) -> some View {
        Menu("Notebook cover") {
            ForEach(coverNames.indices, id: \.self) { position in
                Button {
                    model.presentation.covers[nb.id] = position == 0 ? nil : position - 1
                } label: {
                    if (model.presentation.covers[nb.id] ?? -1) == position - 1 {
                        Label(coverNames[position], systemImage: "checkmark")
                    } else { Text(coverNames[position]) }
                }
            }
        }
    }

    func subject(_ nb: LibraryNotebook) -> String {
        let path = model.breadcrumb(for: nb.folderId ?? "")
        return path.last(where: { $0.courseCode != nil })?.courseCode ?? path.last?.name ?? "Library"
    }

    func modified(_ nb: LibraryNotebook) -> String {
        model.editedLabel(for: nb).replacingOccurrences(of: "Edited ", with: "")
    }

    @ViewBuilder
    func highlights(order: [String]) -> some View {
        LibraryContinue(app: app, width: width, preferences: model.presentation,
                        allRecent: { clearSelection(); recentOnly = true },
                        newCourse: { dialog = .newCourse(under: "") },
                        menu: { nb in itemMenu([nb.id]) }) {
            if !order.isEmpty {
                Menu {
                    sortMenuItems
                    Divider()
                    Button(selectMode ? "Done selecting" : "Select") {
                        if selectMode { clearSelection() } else { selectMode = true }
                    }
                } label: { Image(systemName: "arrow.up.arrow.down") }
                    .menuStyle(.borderlessButton).fixedSize().help("Sort and select")
            }
        }
    }

    @ViewBuilder var sortMenuItems: some View {
        Picker("Sort notebooks", selection: $sortRaw) {
            Text("Recently edited").tag("recent")
            Text("Newest first").tag("newest")
            Text("Oldest first").tag("oldest")
            Text("Title A–Z").tag("title")
        }
    }

    func newNotebookSummary(_ book: LibraryNotebook) -> some View {
        HStack(spacing: 28) {
            Group {
                if let style = model.presentation.cover(for: book.id, blank: model.snapshot.blankNotebooks.contains(book.id)) {
                    LibraryCover(title: book.title, subtitle: subject(book), style: style)
                } else {
                    NotebookThumbView(thumbs: app.thumbs, notebookId: book.id, stamp: stamp(book), kind: .cover)
                        .clipShape(RoundedRectangle(cornerRadius: 6))
                }
            }.frame(width: 127, height: 174).shadow(color: Pad.shadowStrong, radius: 9, y: 7)
            VStack(alignment: .leading, spacing: 7) {
                Text("New notebook").font(Pad.smMedium).foregroundStyle(Pad.brand700)
                Text(book.title).modifier(LibraryHeading()).lineLimit(2)
                Text("\(subject(book)) · \(plural(model.snapshot.pages[book.id] ?? 0, "page"))").foregroundStyle(Pad.textMuted)
                Button { app.openNotebook(book.id) } label: { Label("Open notebook", systemImage: "arrow.up.right") }
                    .buttonStyle(LibraryPill(primary: true)).padding(.top, 12)
            }.frame(maxWidth: .infinity, alignment: .leading)
            Button { createdID = nil } label: { Image(systemName: "xmark") }
                .buttonStyle(.padIcon(size: 28)).help("Back to folder")
        }
        .padding(24).background(Pad.slate100, in: RoundedRectangle(cornerRadius: 18))
        .contextMenu { itemMenu([book.id]) }.onDrag { LibraryDrag.provider([book.id]) }
    }

    @ViewBuilder
    func pinnedShelf(_ notebooks: [LibraryNotebook]) -> some View {
        if !notebooks.isEmpty {
            LibraryPins(app: app, notebooks: notebooks, preferences: model.presentation) { nb in itemMenu([nb.id]) }
                .frame(maxWidth: 1152, alignment: .leading)
                .padding(.horizontal, 32).padding(.top, 32).padding(.bottom, 10)
                .frame(maxWidth: .infinity).fixedSize(horizontal: false, vertical: true)
        }
    }
}

// MARK: - Preview and scoped search

private extension MacLibraryView {
    func browser(notebooks: [LibraryNotebook], folders: [LibraryFolder], order: [String]) -> some View {
        let ids = order.filter(selected.contains)
        let focus = LibraryPersonalization.previewID(order: notebooks.map(\.id), selection: selected, anchor: anchor)
        let folder = ids.count == 1 ? model.snapshot.folderMap[ids[0]] : nil
        let expanded = previewExpanded && ids.count < 2 && folder == nil && focus != nil
        return HStack(alignment: .top, spacing: 14) {
            if !expanded {
                VStack(alignment: .leading, spacing: 12) {
                    HStack {
                        Text(searching ? "Search results" : recentOnly ? "Recent notebooks" : model.snapshot.folderMap[current]?.name ?? "Library")
                            .font(.system(size: 20, weight: .semibold)).lineLimit(1).foregroundStyle(Pad.text)
                        Spacer(minLength: 0)
                        selectButton
                        if !recentOnly {
                            Menu { sortMenuItems } label: { Image(systemName: "arrow.up.arrow.down") }
                                .menuStyle(.borderlessButton).fixedSize().help("Sort notebooks")
                        }
                    }.padding(.horizontal, 9)
                    if searching {
                        Text("\(plural(notebooks.count, "notebook")) matching “\(query)”").font(Pad.sm).foregroundStyle(Pad.slate500)
                            .lineLimit(2).padding(.horizontal, 9)
                    }
                    ScrollViewReader { proxy in
                        ScrollView {
                            LazyVStack(alignment: .leading, spacing: 0) {
                                if !folders.isEmpty {
                                    browserLabel("Folders")
                                    ForEach(folders) { f in
                                        folderRow(f, order: order).id(f.id)
                                    }
                                }
                                if searching {
                                    let split = LibraryPersonalization.splitSearch(notebooks, in: current, folders: model.snapshot.folderMap)
                                    if !split.local.isEmpty {
                                        browserLabel("In \(model.snapshot.folderMap[current]?.name ?? "Library") · \(split.local.count)")
                                        notebookRows(split.local, focus: focus, order: order)
                                    }
                                    if !split.elsewhere.isEmpty {
                                        browserLabel("Elsewhere in Library · \(split.elsewhere.count)")
                                        notebookRows(split.elsewhere, focus: focus, order: order)
                                    }
                                } else {
                                    if !notebooks.isEmpty { browserLabel("Notebooks") }
                                    notebookRows(notebooks, focus: folder == nil ? focus : nil, order: order)
                                }
                            }
                        }
                        .onChange(of: anchor) { _, value in if let value { proxy.scrollTo(value) } }
                        .onChange(of: query) { _, _ in if let first = notebooks.first { proxy.scrollTo(first.id, anchor: .top) } }
                    }
                    if !searching, let course = model.breadcrumb(for: current).last(where: { $0.courseCode != nil }) {
                        Divider()
                        Button { app.openSources(courseId: course.id) } label: {
                            Label("Course sources", systemImage: "doc.on.doc").frame(maxWidth: .infinity, alignment: .leading)
                            Image(systemName: "chevron.right")
                        }.buttonStyle(.plain).padding(.horizontal, 10).padding(.bottom, 14)
                    }
                }.padding(.top, 16).frame(width: min(328, max(214, width * 0.29)))
            }
            Group {
                if ids.count >= 2 {
                    multiplePreview(ids)
                } else if let folder {
                    VStack(spacing: 16) {
                        LibraryFolderIcon(code: folder.courseCode).frame(width: 144, height: 128)
                        Text(folder.name).modifier(LibraryHeading())
                        Text(plural(model.inside(folder.id), "item")).foregroundStyle(Pad.textMuted)
                        Button("Open folder") { app.currentFolderId = folder.id }.buttonStyle(LibraryPill(primary: true))
                        MoreMenu { itemMenu([folder.id]) }
                    }.frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if let id = focus, let book = model.snapshot.notebookMap[id] {
                    VStack(spacing: 18) {
                        HStack(spacing: 12) {
                            previewTitle(book.title, subtitle: model.location(.notebook(book)))
                            Button { app.openNotebook(id) } label: { Label("Open notebook", systemImage: "arrow.up.right") }
                                .buttonStyle(LibraryPill(primary: true)).fixedSize()
                            MoreMenu { itemMenu([id]) }
                        }
                        if let count = model.snapshot.pages[id], count > 0 {
                            LibraryPagePreview(thumbs: app.thumbs, id: id, stamp: stamp(book), count: count,
                                               expanded: $previewExpanded).id(id)
                        } else {
                            PadEmpty(icon: "doc", title: "No pages yet", message: "Open this notebook to start writing on your Mac or add a page on your iPad.")
                                .frame(maxHeight: .infinity)
                        }
                    }
                } else { ContentUnavailableView("Choose a folder", systemImage: "folder") }
            }
            .padding(.horizontal, width < 820 ? 14 : 25).padding(.top, 23)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Pad.slate100, in: RoundedRectangle(cornerRadius: 21))
            .contextMenu { Button("New notebook") { dialog = .newNotebook(under: current) } }
        }
        .padding(.leading, 20).padding(.trailing, 12).padding(.bottom, 12)
        .onDrop(of: [.fileURL], isTargeted: $fileDrop) { providers in
            LibraryDrag.handle(providers, onItems: { _ in }, onFiles: { importFiles($0, into: current) })
        }
    }

    func browserLabel(_ name: String) -> some View {
        Text(name).font(.system(size: 13, weight: .medium)).foregroundStyle(Pad.slate500)
            .padding(.horizontal, 10).padding(.top, 15).padding(.bottom, 8)
    }

    func previewTitle(_ name: String, subtitle: String) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(name).font(.system(size: 19, weight: .semibold)).foregroundStyle(Pad.text)
            Text(subtitle).font(.system(size: 13)).foregroundStyle(Pad.slate500).truncationMode(.middle)
        }.lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
    }

    func folderRow(_ f: LibraryFolder, order: [String]) -> some View {
        LibraryBrowserRow(title: f.name, subtitle: "", active: selected.contains(f.id) || dropTarget == f.id) {
            LibraryFolderIcon(code: f.courseCode).frame(width: 29, height: 28)
        } trailing: {
            Text(String(model.inside(f.id)))
            Image(systemName: "chevron.right")
        }
        .onTapGesture {
            if selectMode || !NSEvent.modifierFlags.intersection([.command, .shift]).isEmpty {
                click(f.id, order: order) {}
            } else { app.currentFolderId = f.id }
        }
        .contextMenu { itemMenu(menuIds(f.id)) }
        .onDrag { LibraryDrag.provider(menuIds(f.id)) }
        .modifier(destination(f.id))
        .opacity(cut?.contains(f.id) == true ? 0.45 : 1)
    }

    func notebookRows(_ books: [LibraryNotebook], focus: String?, order: [String]) -> some View {
        ForEach(books) { book in
            let id = book.id
            let detail = plural(model.snapshot.pages[id] ?? 0, "page")
            let multiple = selectMode || selected.count > 1
            LibraryBrowserRow(title: book.title, subtitle: searching || recentOnly ? "\(subject(book)) · \(detail)" : detail,
                              active: multiple ? selected.contains(id) : focus == id) {
                Group {
                    if let style = model.presentation.cover(for: id, blank: model.snapshot.blankNotebooks.contains(id)) {
                        LibraryCover(title: book.title, subtitle: subject(book), style: style)
                    } else {
                        NotebookThumbView(thumbs: app.thumbs, notebookId: id, stamp: stamp(book), kind: .cover)
                    }
                }
                    .frame(width: 35, height: 49).clipShape(RoundedRectangle(cornerRadius: 4))
                    .shadow(color: Pad.shadow, radius: 2, y: 1)
            } trailing: {
                if multiple {
                    Image(systemName: selected.contains(id) ? "checkmark.circle.fill" : "circle").font(.system(size: 17))
                } else if model.ipadNotebookId == id { Image(systemName: "ipad").help("On your iPad") }
                else { Text(modified(book)).lineLimit(1) }
            }
            .opacity(cut?.contains(id) == true ? 0.45 : 1)
            .onTapGesture(count: 2) { app.openNotebook(id) }
            .onTapGesture { click(id, order: order) {} }
            .contextMenu { itemMenu(menuIds(id)) }
            .onDrag { LibraryDrag.provider(menuIds(id)) }
            .id(id)
        }
    }

    func multiplePreview(_ ids: [String]) -> some View {
        let items = model.items(ids)
        let books = items.filter { !$0.isFolder }.map(\.id)
        return ScrollView {
            VStack(spacing: 15) {
                HStack(spacing: -50) {
                    ForEach(Array(items.prefix(2).enumerated()), id: \.element.id) { i, item in
                        Group {
                            if let nb = item.notebook {
                                NotebookThumbView(thumbs: app.thumbs, notebookId: nb.id, stamp: stamp(nb), kind: .cover)
                                    .clipShape(RoundedRectangle(cornerRadius: 7))
                            } else { LibraryFolderIcon(code: model.snapshot.folderMap[item.id]?.courseCode) }
                        }
                        .frame(width: min(191, width * 0.18), height: min(265, width * 0.25))
                        .rotationEffect(.degrees(i == 0 ? -10 : 10)).shadow(color: Pad.shadowStrong, radius: 12, y: 6)
                    }
                }.padding(.vertical, 30)
                Text("\(ids.count) \(books.count == ids.count ? "notebooks" : "items") selected").modifier(LibraryHeading())
                Text(items.prefix(4).map(\.name).joined(separator: " · ")).lineLimit(2).foregroundStyle(Pad.slate500)
                let layout = width > 870 ? AnyLayout(HStackLayout(spacing: 9)) : AnyLayout(VStackLayout(spacing: 9))
                layout {
                    Button { dialog = .move(ids) } label: { Label("Move to…", systemImage: "folder") }.buttonStyle(LibraryPill(primary: true))
                    Button { dialog = .folderName(under: current, group: ids) } label: { Label("Group", systemImage: "folder.badge.plus") }.buttonStyle(LibraryPill())
                    Button { app.exportNotebooksVectorPDF(books) } label: { Label("Export PDF", systemImage: "arrow.down.doc") }
                        .buttonStyle(LibraryPill()).disabled(books.isEmpty)
                    Button { deleteNow(ids) } label: { Image(systemName: "trash").foregroundStyle(Pad.rose600) }
                        .buttonStyle(LibraryPill()).help("Delete")
                    MoreMenu { itemMenu(ids) }
                }
                Button("Clear selection", action: clearSelection).buttonStyle(.link)
            }
            .padding(.vertical, 45).frame(maxWidth: .infinity)
        }
    }
}
