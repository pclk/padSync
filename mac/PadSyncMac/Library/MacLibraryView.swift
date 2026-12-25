import AppKit
import PadModel
import SwiftUI
import UniformTypeIdentifiers

/// Gallery and List share the virtualized AppKit document. Preview and search use
/// the same selection, ordering, commands and dialogs as the document.
struct MacLibraryView: View {
    enum Mode { case library, books, archive, deleted }

    @Bindable var app: MacAppModel
    let mode: Mode

    @State private var query = ""
    @AppStorage("padsync.library.sort") private var sortRaw = LibrarySort.recent.rawValue
    /// A course's own order: by week, until you choose one of the Library's.
    @AppStorage("padsync.library.courseSort") private var courseSort = LibraryWeek.sort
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
    /// Where a ⇧ range starts, and the item it (or the keyboard) reached last.
    @State private var anchor: String?
    @State private var lead: String?
    @State private var reveal: (id: String, step: Int)?
    /// An item to select once its folder shows.
    @State private var showing: String?
    @State private var cut: [String]?
    @State private var dropTarget: String?
    @State private var fileDrop = false
    @State private var width: CGFloat = 1100
    @State private var error: String?
    @FocusState private var gridFocused: Bool

    /// What the page lists. A selection belongs to one place.
    private struct Place: Equatable {
        var folder: String
        var recent = false
        var query = ""
    }

    private var model: MacLibraryModel { app.library }
    private var selected: Set<String> {
        get { app.librarySelection }
        nonmutating set { app.librarySelection = newValue }
    }
    private var dialog: LibraryDialog? {
        get { app.libraryDialog }
        nonmutating set { app.libraryDialog = newValue }
    }
    private var current: String { app.currentFolderId }
    /// What was just done, unless ⌘K is saying it.
    private var receipt: PaletteReceipt? { app.palette.done ? nil : app.receipt }
    private var isPlainFolder: Bool { !current.isEmpty && model.snapshot.folderMap[current]?.courseCode == nil }
    /// The open course, on its Overview.
    private var course: LibraryFolder? { searching ? nil : model.snapshot.folderMap[current].flatMap { $0.courseCode == nil ? nil : $0 } }
    private var inset: CGFloat { course == nil ? 32 : LibraryGridMetrics.courseInset(width) }
    private var sort: LibrarySort { LibrarySort(rawValue: course == nil ? sortRaw : courseSort) ?? .recent }
    private var searching: Bool { !query.trimmingCharacters(in: .whitespaces).isEmpty }
    private var place: Place { Place(folder: current, recent: recentOnly, query: query) }
    private var now: Int64 { Int64(Date.now.timeIntervalSince1970 * 1000) }

    var body: some View {
        Group {
            switch mode {
            case .books: MacBookshelfView(app: app, onDelete: { app.deleteItems($0) }, onRename: { dialog = .rename($0) }, showToast: { app.tell($0, undo: $1) })
            case .archive: LibraryArchive(app: app) { app.archive(model.items([$0]), false) }
            case .deleted: deletedBody
            case .library: libraryBody
            }
        }
        .background(Pad.chrome)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        .onChange(of: place) { old, new in
            previewExpanded = false
            if new.folder != old.folder {
                if new.folder != createdIn { createdID = nil }
                recentOnly = false
                query = ""
            }
            if let id = showing { showing = nil; land(on: id) }
            else if new.folder == old.folder { clearSelection() }
        }
        // The keyboard goes back to the items after a dialog and on return from another screen.
        .onChange(of: dialog == nil && app.route == .library) { _, back in if back { focusItems() } }
        .onAppear { focusItems() }
        .onChange(of: app.libraryHomeRequest) { _, _ in
            recentOnly = false
            query = ""
            previewExpanded = false
            clearSelection()
        }
        .disabled(dialog != nil)
        .blur(radius: dialog == nil ? 0 : 4)
        .overlay { dialogOverlay }
        .overlay(alignment: .bottom) {
            // The Library shows it in its footer.
            if mode != .library, dialog == nil, let receipt {
                PaletteReceiptToast(receipt: receipt, app: app, undoKey: true).padding(20)
            }
        }
        .animation(.easeOut(duration: 0.15), value: receipt?.id)
        // The first click acts, also when it brings the window forward or a menu has the keyboard.
        .allowsWindowActivationEvents(true)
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
        let listed = notebooks.filter { $0.id != created?.id }
        let weeks = course != nil && courseSort == LibraryWeek.sort
            ? LibraryWeek.groups(listed, weeks: model.snapshot.weeks, pages: model.snapshot.weekPages) : []
        let shown = weeks.isEmpty ? listed : weeks.flatMap(\.notebooks)
        let order = courses.map(\.id) + plain.map(\.id) + shown.map(\.id)
        let nothingAtAll = model.snapshot.loaded && model.snapshot.nonShelfCount == 0 && model.snapshot.folders.isEmpty
        let home = current.isEmpty && !searching && !isRecent
        let showEmpty = !model.snapshot.loaded || nothingAtAll || (order.isEmpty && created == nil && !(home && model.snapshot.nonShelfCount > 0))
        let pinned = home && view == "grid" ? model.presentation.pins.compactMap { model.snapshot.notebookMap[$0] }.filter { !$0.onShelf && !model.isArchived($0) } : []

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
        let notebookItems = shown.map { nb in
            let edited = Library.edited(model.snapshot.edited[nb.id] ?? nb.createdAt, now: currentNow).text
            let metaText = "\(plural(model.snapshot.pages[nb.id] ?? 0, "page")) · \(edited)"
            return LibraryGridSnapshot.NotebookItem(
                id: nb.id,
                title: nb.title,
                name: weeks.isEmpty ? nb.title : nameInWeek(nb),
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
            groups: weeks.isEmpty
                ? [.init(key: "notebooks", label: created != nil ? "Other notebooks" : "Notebooks", topic: "", count: shown.count)]
                : weeks.map { .init(key: $0.id, label: $0.label, topic: $0.topic, count: $0.notebooks.count) },
            order: order,
            isListView: view == "list",
            searching: searching,
            showEmptyState: showEmpty,
            showEmptyFolderNote: !showEmpty && notebooks.isEmpty && !searching && !current.isEmpty,
            showShelf: !pinned.isEmpty,
            countsText: "Name",
            selectedCount: selInOrder.count,
            selected: selected,
            selecting: selInOrder.count > 1,
            cut: Set(cut ?? []),
            dropTarget: dropTarget,
            bottomPadding: 40,
            folderID: current,
            isPlainFolder: isPlainFolder
        )

        let callbacks = LibraryGridCallbacks(
            onClick: { id, flags in click(id, flags, order: order) },
            onDoubleClick: { id in
                guard let item = model.item(id) else { return }
                open(item)
            },
            onToggle: { id, flags in toggle(id, flags, order: order) },
            onToggleSelectAll: {
                gridFocused = true
                if selInOrder.count == order.count { clearSelection() } else { selected = Set(order) }
            },
            onClearSelection: { clearSelection(); gridFocused = true },
            onSetSelection: { next, nextAnchor in
                gridFocused = true
                selected = next
                if let nextAnchor { anchor = nextAnchor; lead = nextAnchor }
            },
            onOpenSources: { courseId in app.openSources(courseId: courseId) },
            onMoveItems: { ids, to in moveTo(ids, to) },
            onCanMove: { ids, to in !model.movable(model.items(ids), to: to).isEmpty },
            onImportFiles: { urls, to in importFiles(urls, into: to.isEmpty ? current : to) },
            onSetDropTarget: { target in dropTarget = target },
            onFileDropTargeted: { active in fileDrop = active },
            onDragIds: { id in selected.contains(id) ? order.filter(selected.contains) : [id] },
            onBuildItemMenu: { id in AnyView(itemMenu(menuIds(id, order))) },
            onBuildPageMenu: { AnyView(pageMenu(order: order)) },
            onCreate: { group in
                switch group {
                case "courses": dialog = .newCourse(under: current)
                case "folders": dialog = .folderName(under: current, group: nil)
                default: dialog = .newNotebook(under: current)
                }
            }
        )

        let headerView = VStack(alignment: .leading, spacing: 0) {
            if !nothingAtAll && !searching && course == nil && (!home || view == "list") { sectionTitle(order: order) }
            if home && !nothingAtAll && view == "grid" { highlights(order: order) }
            if let created { newNotebookSummary(created) }
        }
        .padding(.top, course == nil ? 14 : 0)
        .frame(maxWidth: LibraryGridMetrics.maxWidth, alignment: .leading)
        .padding(.horizontal, inset)
        .frame(maxWidth: .infinity, alignment: course == nil ? .center : .leading)
        .fixedSize(horizontal: false, vertical: true)

        let emptyView = VStack {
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
            navigationBar(first: order.first)
            if let course {
                CourseHeader(app: app, course: course) { sortMenu }.padding(.horizontal, inset)
                CoursePracticeMenu(course: course.id, database: app.store.database, sync: app.store.sync)
                    .padding(.horizontal, inset)
            }
            if let error {
                PadInlineError(message: error, fixTitle: "Dismiss") { self.error = nil }.padding(.horizontal, inset)
            }
            if !searching, let gone = model.breadcrumb(for: current).first(where: { $0.archivedAt != nil }) {
                HStack(spacing: 8) {
                    Label("“\(gone.name)” is archived", systemImage: "archivebox").lineLimit(1)
                    Spacer()
                    Button("Unarchive") { app.archive([.folder(gone)], false) }.buttonStyle(.pad(.secondary, small: true))
                }
                .font(Pad.sm).foregroundStyle(Pad.textMuted)
                .padding(.horizontal, 12).padding(.vertical, 8)
                .background(Pad.slate100, in: RoundedRectangle(cornerRadius: 10))
                .padding(.horizontal, inset).padding(.bottom, 10)
            }
            importRow.padding(.horizontal, inset)
            Group {
                if inPreview && !showEmpty {
                    browser(notebooks: shown, weeks: weeks, folders: courses + plain, order: order)
                } else {
                    MacLibraryScrollView(
                        snapshot: gridSnap, thumbs: app.thumbs, callbacks: callbacks, reveal: reveal, headerView: headerView,
                        shelfView: pinnedShelf(pinned), emptyView: emptyView
                    )
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .focusable()
            .focused($gridFocused)
            .focusEffectDisabled()
            .onKeyPress(phases: .down) { press in
                handleKey(press, order: order, preview: inPreview ? shown.first?.id : nil,
                          sections: LibraryGridMetrics.sections(width: width, courses: courses.count, folders: plain.count,
                                                                notebooks: weeks.isEmpty ? [shown.count] : weeks.map(\.notebooks.count),
                                                                inset: inset, inFolder: isPlainFolder))
            }
            // The Edit menu's items, which take their keys before a key press gets here.
            .onCommand(#selector(NSText.selectAll(_:)), perform: order.isEmpty ? nil : { selected = Set(order) })
            .onCommand(#selector(NSText.cut(_:)), perform: selInOrder.isEmpty ? nil : { cut = selInOrder; clearSelection() })
            .onCommand(#selector(NSText.paste(_:)), perform: cut == nil ? nil : { paste() })
            if !showEmpty || cut != nil || receipt != nil { footer(selInOrder, folders: folders.count, notebooks: notebooks.count) }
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

    private func navigationBar(first: String?) -> some View {
        let path = model.breadcrumb(for: current)
        let folder = path.last
        let compact = LibraryGridMetrics.compactBar(width)
        return LibraryBar(app: app, compact: compact, path: path, root: current.isEmpty, recent: recentOnly) { id, name in
            Button(name) {
                if id.isEmpty { recentOnly = false; query = "" }
                app.currentFolderId = id
            }.buttonStyle(CrumbStyle(drop: dropTarget == id)).modifier(destination(id))
        } actions: {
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
            LibrarySearch(prompt: "Search " + (folder?.courseCode ?? folder?.name ?? "Library"), text: $query,
                          submit: { if searching, let found = first, let item = model.item(found) { open(item) } },
                          down: { if let first { land(on: first) } })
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
    }

    private func destination(_ id: String) -> FolderDrop {
        FolderDrop(folder: id, onItems: { moveTo($0, id) }, onFiles: { importFiles($0, into: id) }, dropTarget: $dropTarget)
    }

    private var sortMenu: some View {
        PadSelect(selection: course == nil ? $sortRaw : $courseSort,
                  options: (course == nil ? [] : [(LibraryWeek.sort, "By week")]) + sortOptions, small: true).help("Sort by")
    }

    private var sortOptions: [(String, String)] {
        [(LibrarySort.recent.rawValue, "Recently edited"), (LibrarySort.newest.rawValue, "Newest first"),
         (LibrarySort.oldest.rawValue, "Oldest first"), (LibrarySort.title.rawValue, "Title A–Z")]
    }

    /// Under its week's heading an Overview or Lesson needs only that name. Your own titles stay as you wrote them.
    private func nameInWeek(_ nb: LibraryNotebook) -> String {
        guard model.snapshot.weeks[nb.id] != nil, let page = model.snapshot.weekPages[nb.id], page.topic(in: nb.title) != nil else { return nb.title }
        return page.kind.label
    }

    private func sectionTitle(order: [String]) -> some View {
        HStack(spacing: 12) {
            Text(recentOnly ? "All recent" : model.snapshot.folderMap[current]?.name ?? "Library")
                .font(.system(size: 26, weight: .semibold)).tracking(-0.65).foregroundStyle(Pad.text).lineLimit(1)
            Spacer()
            if !recentOnly { sortMenu }
        }.padding(.bottom, 14)
    }

    private func newMenu(makeCourse folder: LibraryFolder?) -> some View {
        PadMenu {
            Button { dialog = .newNotebook(under: current) } label: { Label("Notebook", systemImage: "book.closed") }
            Button { dialog = .newCourse(under: current) } label: { Label("Course", systemImage: "graduationcap") }
            Button { dialog = .folderName(under: current, group: nil) } label: { Label("Folder", systemImage: "folder.badge.plus") }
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
        .buttonStyle(LibraryPill(primary: true))
        .fixedSize()
        .background {
            Button("New notebook") { dialog = .newNotebook(under: current) }
                .keyboardShortcut("n", modifiers: .command).hidden()
            Button("New folder") { dialog = .folderName(under: current, group: nil) }
                .keyboardShortcut("n", modifiers: [.command, .shift]).hidden()
        }
    }

    // MARK: Imports

    @ViewBuilder
    private var importRow: some View {
        if let status = model.importStatus {
            HStack(spacing: 8) {
                ProgressView()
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

    /// Finder's rules (P-20, P-47), in every view: a click selects one, ⌘ adds or removes one, ⇧ takes the range.
    private func click(_ id: String, _ flags: NSEvent.ModifierFlags, order: [String]) {
        gridFocused = true
        if flags.contains(.shift), let ids = range(to: id, order) {
            selected = flags.contains(.command) ? selected.union(ids) : Set(ids)
            lead = id
        } else if flags.contains(.command) {
            toggle(id, [], order: order)
        } else {
            selected = [id]
            anchor = id
            lead = id
        }
    }

    /// The checkbox: adds or removes one, and ⇧ adds the range, whatever else is selected.
    private func toggle(_ id: String, _ flags: NSEvent.ModifierFlags, order: [String]) {
        gridFocused = true
        if flags.contains(.shift), let ids = range(to: id, order) {
            selected.formUnion(ids)
        } else {
            if selected.contains(id) { selected.remove(id) } else { selected.insert(id) }
            anchor = id
        }
        lead = id
    }

    /// The items from where the selection started to `id`, or nil when nothing is selected to start from.
    private func range(to id: String, _ order: [String]) -> ArraySlice<String>? {
        guard let from = anchor.flatMap({ selected.contains($0) ? $0 : nil }) ?? order.first(where: selected.contains),
              let a = order.firstIndex(of: from), let b = order.firstIndex(of: id) else { return nil }
        anchor = from
        return order[min(a, b)...max(a, b)]
    }

    /// A moment later: the page can't take the keyboard while the dialog that is closing still disables it.
    private func focusItems() {
        DispatchQueue.main.async { if dialog == nil { gridFocused = true } }
    }

    private func clearSelection() {
        selected = []
        anchor = nil
    }

    /// What a menu or drag on `id` acts on: the selection, in the order shown, when `id` is part of it.
    private func menuIds(_ id: String, _ order: [String]) -> [String] {
        selected.contains(id) ? order.filter(selected.contains) : [id]
    }

    /// Opens an item's folder with the item selected and in view.
    private func show(_ id: String, in folder: String) {
        if place == Place(folder: folder) { land(on: id); return }
        showing = id
        recentOnly = false
        query = ""
        app.currentFolderId = folder
    }

    private func land(on id: String) {
        selected = [id]
        anchor = id
        moveLead(to: id)
        gridFocused = true
    }

    private func moveLead(to id: String) {
        lead = id
        reveal = (id, (reveal?.step ?? 0) + 1)
    }

    /// The modifier keys of the click being handled. The keyboard's current state can be a moment ahead of it.
    private var clickFlags: NSEvent.ModifierFlags {
        (NSApp.currentEvent?.modifierFlags ?? []).intersection([.command, .shift])
    }

    // MARK: - Keys (the web's: arrows, Space, Enter, F2, Delete, ⌘↑, ⌘↓, Esc; ⌘A, ⌘X and ⌘V come from the Edit menu)

    private func handleKey(_ press: KeyPress, order: [String], preview: String?, sections: [(count: Int, columns: Int)]) -> KeyPress.Result {
        let cmd = press.modifiers.contains(.command)
        let sel = order.filter(selected.contains)
        /// Where the keyboard is.
        let at = [lead, sel.first, preview].compactMap { $0 }.first(where: order.contains)
        switch press.key {
        case .escape:
            if dialog != nil { return .ignored }
            if previewExpanded { previewExpanded = false; return .handled }
            if !sel.isEmpty { clearSelection(); return .handled }
            if searching { query = ""; return .handled }
            if recentOnly { recentOnly = false; return .handled }
            if cut != nil { cut = nil; return .handled }
            return .ignored
        // The Delete key arrives as U+007F, which SwiftUI's `.delete` (U+0008) doesn't match.
        case .delete, .deleteForward, KeyEquivalent("\u{7F}"):
            guard !sel.isEmpty else { return .ignored }
            app.deleteItems(sel)
            return .handled
        case .return:
            guard sel.count <= 1, let id = sel.first ?? preview, let item = model.item(id) else { return .ignored }
            open(item)
            return .handled
        case .space:
            guard let at else { return .ignored }
            toggle(at, [], order: order)
            return .handled
        case .upArrow where cmd:
            // Always the enclosing folder, as in Finder. With a selection it used to move the files there instead.
            if recentOnly { recentOnly = false; return .handled }
            if !current.isEmpty { app.currentFolderId = Library.folderOf(model.snapshot.folderMap[current]?.folderId, folders: model.snapshot.folderMap); return .handled }
            return .ignored
        case .downArrow where cmd:
            guard sel.count == 1, let item = model.item(sel[0]) else { return .ignored }
            open(item)
            return .handled
        case .leftArrow, .rightArrow, .upArrow, .downArrow:
            guard !order.isEmpty, !cmd else { return .ignored }
            let from = at.flatMap { order.firstIndex(of: $0) }
            let step: LibraryGridMetrics.Arrow = press.key == .leftArrow ? .left : press.key == .rightArrow ? .right : press.key == .upArrow ? .up : .down
            let grid = view == "list" || inPreview ? [(order.count, 1)] : sections
            let id = order[from.map { LibraryGridMetrics.step(from: $0, step, in: grid) } ?? 0]
            if press.modifiers.contains(.shift), let from {
                if anchor.map(order.contains) != true { anchor = order[from] }
                if let start = anchor.flatMap(order.firstIndex), let end = order.firstIndex(of: id) { selected = Set(order[min(start, end)...max(start, end)]) }
            } else {
                selected = [id]
                anchor = id
            }
            moveLead(to: id)
            return .handled
        default:
            break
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
                Button { app.openOnIPad(notebook: nb.id, section: nil) } label: { Label("Open on the iPad", systemImage: "ipad.landscape") }
                let pinned = model.presentation.pins.contains(nb.id)
                let home = model.parentOf(.notebook(nb))
                if place != Place(folder: home) {
                    Button { show(nb.id, in: home) } label: { Label("Show in Its Folder", systemImage: "folder") }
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
            Button { let undo = model.setShelf(all.map(\.id), true); app.tell(all.count == 1 ? "Moved “\(all[0].name)” to Books" : "Moved \(plural(all.count, "book")) to Books", undo: undo) } label: { Label("Move to Books", systemImage: "book") }
        }
        Divider()
        if one != nil {
            Button { dialog = .rename(ids[0]) } label: { Label("Rename…", systemImage: "pencil") }
        }
        if all.contains(where: { !$0.isFolder }) {
            Button { app.exportNotebooksVectorPDF(all.filter { !$0.isFolder }.map(\.id)) } label: { Label("Export as PDF…", systemImage: "arrow.down.doc") }
        }
        Button { dialog = .move(ids) } label: { Label("Move to…", systemImage: "folder") }
        if !ups.isEmpty {
            Button { app.moveItemsUp(ids) } label: { Label(upLabel, systemImage: "arrow.up") }
        }
        Button { dialog = .folderName(under: current, group: ids) } label: { Label("Group in New Folder…", systemImage: "folder.badge.plus") }
        if !all.isEmpty, all.allSatisfy(\.isFolder) {
            let own = all.filter { model.snapshot.folderMap[$0.id]?.archivedAt != nil }.count
            let count = one != nil ? "" : " " + plural(all.count, "Folder")
            if own == all.count {
                Button { app.archive(all, false) } label: { Label("Unarchive" + count, systemImage: "archivebox") }
            } else if all.allSatisfy({ !model.snapshot.archivedIds.contains($0.id) }) {
                Button { app.archive(all, true) } label: { Label("Archive" + count, systemImage: "archivebox") }
            }
        }
        Divider()
        Button(role: .destructive) { app.deleteItems(ids) } label: { Label(one != nil ? "Delete" : "Delete \(plural(all.count, "Item"))", systemImage: "trash") }
    }

    @ViewBuilder
    private func pageMenu(order: [String]) -> some View {
        DisclosureGroup("New") {
            Button { dialog = .newNotebook(under: current) } label: { Label("Notebook…", systemImage: "book.closed") }
            Button { dialog = .newCourse(under: current) } label: { Label("Course…", systemImage: "graduationcap") }
            Button { dialog = .folderName(under: current, group: nil) } label: { Label("Folder…", systemImage: "folder.badge.plus") }
        }
        if let cut, !cut.isEmpty {
            Button { paste() } label: { Label("Paste \(plural(cut.count, "Item")) Here", systemImage: "doc.on.clipboard") }
        }
        if !order.isEmpty {
            Button { selected = Set(order) } label: { Label("Select All", systemImage: "checkmark.circle") }
        }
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
        app.moveItems(ids, to: to)
    }

    private func paste() {
        guard let ids = cut else { return }
        cut = nil
        moveTo(ids, current)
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
            land(on: last)
        }
    }

    // MARK: - Bars and dialogs

    /// The page's last line: how much is here, or what to do with the selection. It has room of its own, so it
    /// never covers a card's ⋯, and it is always there, so nothing moves when you select.
    private func footer(_ sel: [String], folders: Int, notebooks: Int) -> some View {
        HStack(spacing: 10) {
            if let receipt {
                Text(receipt.message).foregroundStyle(Pad.text).truncationMode(.middle)
                if receipt.undo != nil {
                    Button(receipt.button) { app.answer(receipt) }
                        .buttonStyle(.pad(.secondary, small: true)).fixedSize()
                        .keyboardShortcut(receipt.button == "Undo" ? KeyboardShortcut("z", modifiers: .command) : nil)
                }
                Button { app.dismiss(receipt) } label: { Image(systemName: "xmark") }.buttonStyle(.padIcon(size: 28)).help("Dismiss")
            } else if let cut, !cut.isEmpty {
                Text("\(plural(cut.count, "item")) ready to move").foregroundStyle(Pad.text)
                Button("Paste in \(current.isEmpty ? "top level" : model.snapshot.folderMap[current]?.name ?? "folder")") { paste() }
                    .buttonStyle(.pad(.primary, small: true)).disabled(model.movable(model.items(cut), to: current).isEmpty)
                Button("Cancel") { self.cut = nil }.buttonStyle(.pad(.ghost, small: true)).fixedSize()
            } else if !sel.isEmpty {
                Text("\(sel.count) selected").font(Pad.numbers(13, .medium)).foregroundStyle(Pad.text)
            } else {
                Text([folders == 0 ? nil : plural(folders, "folder"), notebooks == 0 ? nil : plural(notebooks, "notebook")]
                    .compactMap { $0 }.joined(separator: " · "))
            }
            Spacer(minLength: 8)
            if !sel.isEmpty {
                ViewThatFits(in: .horizontal) {
                    selectionActions(sel).labelStyle(.titleAndIcon)
                    selectionActions(sel).labelStyle(.iconOnly)
                }
            }
        }
        .lineLimit(1).font(Pad.sm).foregroundStyle(Pad.slate500)
        .padding(.horizontal, inset).frame(height: 48)
        .overlay(alignment: .top) { Rectangle().fill(Pad.border).frame(height: 1) }
    }

    /// Only what can be done with these items: nothing here is ever greyed out.
    private func selectionActions(_ sel: [String]) -> some View {
        let all = model.items(sel)
        let folders = all.compactMap { model.snapshot.folderMap[$0.id] }
        let archived = folders.filter { $0.archivedAt != nil }.count
        return HStack(spacing: 4) {
            Button { dialog = .move(sel) } label: { Label("Move to…", systemImage: "folder") }.help("Move to another folder")
            if all.contains(where: { model.parentFolder($0) != nil }) {
                Button { app.moveItemsUp(sel) } label: { Label("Move up", systemImage: "arrow.up") }.help("Move to the parent folder")
            }
            Button { dialog = .folderName(under: current, group: sel) } label: { Label("Group", systemImage: "folder.badge.plus") }.help("Put the selection in a new folder")
            if folders.count < all.count {
                Button { app.exportNotebooksVectorPDF(all.filter { !$0.isFolder }.map(\.id)) } label: { Label("Export PDF", systemImage: "arrow.down.doc") }
                    .help("Export the selected notebooks as one PDF")
            } else if archived == folders.count {
                Button { app.archive(all, false) } label: { Label("Unarchive", systemImage: "archivebox") }.help("Bring back to the Library")
            } else if !folders.contains(where: { model.snapshot.archivedIds.contains($0.id) }) {
                Button { app.archive(all, true) } label: { Label("Archive", systemImage: "archivebox") }.help("Hide from the Library, ⌘K, search and Today")
            }
            Button { app.deleteItems(sel) } label: { Label("Delete", systemImage: "trash") }.buttonStyle(.pad(.danger, small: true)).help("Move to Recently Deleted")
            Button { clearSelection() } label: { Image(systemName: "xmark") }.buttonStyle(.padIcon(size: 32)).help("Clear selection (Esc)")
        }
        .buttonStyle(.pad(.ghost, small: true)).fixedSize()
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
                            show(r.folderId, in: under)
                            app.tell("Made “\(name)” with \(plural(r.count, "item"))", undo: r.undo)
                        }
                    } else if let id = try? model.createFolder(name: name, parentId: under) {
                        show(id, in: under)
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

    // MARK: - Recently Deleted

    private var deletedBody: some View {
        LibraryTrash(app: app, query: $deletedQuery, selected: $deletedID, soonestFirst: $soonestFirst, restore: restore)
    }

    private func restore(_ item: MacLibraryModel.DeletedItem) {
        do {
            try model.setDeleted(id: item.id, deleted: false)
            app.tell("Restored “\(item.name)”") {
                guard let undo = model.delete([item.id]) else { return }
                app.tell("Returned “\(item.name)” to Recently Deleted", undo: undo)
            }
        } catch { app.tell(error.localizedDescription) }
    }
}

/// A breadcrumb: muted text with a subtle pill on hover, and a ring as a drop target.
struct CrumbStyle: ButtonStyle {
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

func plural(_ n: Int, _ one: String, _ many: String? = nil) -> String { "\(n) \(n == 1 ? one : (many ?? one + "s"))" }

// MARK: - Library home

private extension MacLibraryView {
    var coverNames: [String] { ["First page", "Indigo", "Pine", "Ochre", "Rust", "Ocean", "Merlot", "Sage", "Slate"] }

    func coverMenu(_ nb: LibraryNotebook) -> some View {
        DisclosureGroup("Notebook cover") {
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
                        allRecent: { recentOnly = true },
                        newCourse: { dialog = .newCourse(under: "") },
                        menu: { nb in itemMenu([nb.id]) }) {
            if !order.isEmpty { sortMenu }
        }
    }

    @ViewBuilder var sortMenuItems: some View {
        ForEach(sortOptions, id: \.0) { value, label in
            Button { sortRaw = value } label: {
                HStack {
                    Text(label)
                    Spacer()
                    if sortRaw == value { Image(systemName: "checkmark").foregroundStyle(Pad.brand700) }
                }
            }.accessibilityAddTraits(sortRaw == value ? .isSelected : [])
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
        .padContextMenu { itemMenu([book.id]) }.onDrag { LibraryDrag.provider([book.id]) }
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
    func browser(notebooks: [LibraryNotebook], weeks: [LibraryWeek], folders: [LibraryFolder], order: [String]) -> some View {
        let ids = order.filter(selected.contains)
        let focus = LibraryPersonalization.previewID(order: notebooks.map(\.id), selection: selected, anchor: anchor)
        let folder = ids.count == 1 ? model.snapshot.folderMap[ids[0]] : nil
        let expanded = previewExpanded && ids.count < 2 && folder == nil && focus != nil
        return HStack(alignment: .top, spacing: 14) {
            if !expanded {
                VStack(alignment: .leading, spacing: 12) {
                    // A course has its title, sorting and Select in the header above.
                    if course == nil {
                        HStack {
                            Text(searching ? "Search results" : recentOnly ? "Recent notebooks" : model.snapshot.folderMap[current]?.name ?? "Library")
                                .font(.system(size: 20, weight: .semibold)).lineLimit(1).foregroundStyle(Pad.text)
                            Spacer(minLength: 0)
                            if !recentOnly {
                                PadMenu { sortMenuItems } label: { Image(systemName: "arrow.up.arrow.down") }
                                    .buttonStyle(.padIcon).fixedSize().help("Sort notebooks")
                            }
                        }.padding(.horizontal, 9)
                    }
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
                                } else if !weeks.isEmpty {
                                    ForEach(weeks) { week in
                                        browserLabel([week.label, week.topic].filter { !$0.isEmpty }.joined(separator: " · ")).lineLimit(1)
                                        notebookRows(week.notebooks, focus: folder == nil ? focus : nil, order: order, inWeek: true)
                                    }
                                } else {
                                    if !notebooks.isEmpty { browserLabel("Notebooks") }
                                    notebookRows(notebooks, focus: folder == nil ? focus : nil, order: order)
                                }
                            }
                        }
                        .onChange(of: reveal?.step) { _, _ in if let reveal { proxy.scrollTo(reveal.id) } }
                        .onChange(of: query) { _, _ in if let first = notebooks.first { proxy.scrollTo(first.id, anchor: .top) } }
                    }
                }.padding(.top, course == nil ? 16 : 0).frame(width: min(328, max(214, width * 0.29)))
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
            .padContextMenu { pageMenu(order: order) }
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
        LibraryBrowserRow(title: f.name, subtitle: "", active: selected.contains(f.id) || dropTarget == f.id, check: check(f.id, order)) {
            LibraryFolderIcon(code: f.courseCode).frame(width: 29, height: 28)
        } trailing: {
            Text(plural(model.inside(f.id), "item"))
        }
        .modifier(BrowserRowClicks(click: { click(f.id, clickFlags, order: order) }, open: { if clickFlags.isEmpty { app.currentFolderId = f.id } }))
        .padContextMenu { itemMenu(menuIds(f.id, order)) }
        .onDrag { LibraryDrag.provider(menuIds(f.id, order)) }
        .modifier(destination(f.id))
        .opacity(cut?.contains(f.id) == true ? 0.45 : 1)
    }

    func notebookRows(_ books: [LibraryNotebook], focus: String?, order: [String], inWeek: Bool = false) -> some View {
        ForEach(books) { book in
            let id = book.id
            let detail = plural(model.snapshot.pages[id] ?? 0, "page")
            LibraryBrowserRow(title: inWeek ? nameInWeek(book) : book.title, subtitle: searching || recentOnly ? "\(subject(book)) · \(detail)" : detail,
                              active: selected.count > 1 ? selected.contains(id) : focus == id, check: check(id, order)) {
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
                if model.ipadNotebookId == id { Image(systemName: "ipad").help("On your iPad") }
                else { Text(modified(book)).lineLimit(1) }
            }
            .opacity(cut?.contains(id) == true ? 0.45 : 1)
            .modifier(BrowserRowClicks(click: { click(id, clickFlags, order: order) }, open: { if clickFlags.isEmpty { app.openNotebook(id) } }))
            .padContextMenu { itemMenu(menuIds(id, order)) }
            .onDrag { LibraryDrag.provider(menuIds(id, order)) }
            .id(id)
        }
    }

    func check(_ id: String, _ order: [String]) -> LibraryRowCheck {
        LibraryRowCheck(on: selected.contains(id), shown: selected.count > 1) { toggle(id, clickFlags, order: order) }
    }

    /// Several selected: what they are. The footer has what to do with them, as in every view.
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
            }
            .padding(.vertical, 45).frame(maxWidth: .infinity)
        }
    }
}

/// A row answers a click at once and a double-click as well. Two tap gestures in sequence would hold the first
/// back to see whether a second follows.
private struct BrowserRowClicks: ViewModifier {
    let click: () -> Void
    let open: () -> Void
    func body(content: Content) -> some View {
        content.onTapGesture(perform: click).simultaneousGesture(TapGesture(count: 2).onEnded(open))
    }
}
