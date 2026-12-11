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

    @State private var query = ""
    @AppStorage("padsync.library.sort") private var sortRaw = LibrarySort.recent.rawValue
    @AppStorage("padsync.library.view") private var view = "grid"
    @State private var anchor: String?
    @State private var cut: [String]?
    @State private var toast: Toast?
    @State private var dropTarget: String?
    @State private var fileDrop = false
    @State private var width: CGFloat = 1100
    @State private var frames: [String: CGRect] = [:]
    @State private var marquee: CGRect?
    @State private var marqueeBase: Set<String> = []
    @State private var error: String?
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
            case .books: MacBookshelfView(app: app, onDelete: { dialog = .delete($0) }, onRename: { dialog = .rename($0) }, showToast: showToast)
            case .deleted: deletedBody
            case .library: libraryBody
            }
        }
        .background(Pad.chrome)
        .overlay { dialogOverlay }
        .overlay(alignment: .bottom) { bottomBars }
        .onChange(of: app.currentFolderId) { _, _ in
            selected = []
            selectMode = false
        }
    }

    // MARK: - Library

    private var libraryBody: some View {
        let folders = searching ? [] : model.folders(in: current)
        let courses = folders.filter { $0.courseCode != nil }
        let plain = folders.filter { $0.courseCode == nil }
        let notebooks = model.notebooks(in: current, query: query, sort: sort)
        let order = courses.map(\.id) + plain.map(\.id) + notebooks.map(\.id)
        let nothingAtAll = model.snapshot.loaded && model.snapshot.notebooks.filter { !$0.onShelf }.isEmpty && model.snapshot.folders.isEmpty
        return ScrollView {
            LazyVStack(alignment: .leading, spacing: 0, pinnedViews: [.sectionHeaders]) {
                VStack(alignment: .leading, spacing: 0) {
                    header(nothingAtAll: nothingAtAll)
                        .padding(.bottom, 24)
                    if let error {
                        Text(error)
                            .font(Pad.sm).foregroundStyle(Pad.rose800)
                            .padding(16).frame(maxWidth: .infinity, alignment: .leading)
                            .background(Pad.rose50, in: RoundedRectangle(cornerRadius: 12))
                            .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Pad.rose200))
                            .padding(.bottom, 16)
                            .onTapGesture { self.error = nil }
                    }
                    banners
                    importRow
                    if !current.isEmpty || searching || model.snapshot.notebooks.isEmpty {
                        EmptyView()
                    } else {
                        continueRow
                    }
                }
                .frame(maxWidth: 1152, alignment: .leading)
                .padding(.horizontal, 32)
                .padding(.top, 36)
                .frame(maxWidth: .infinity)

                Section {
                    content(courses: courses, plain: plain, notebooks: notebooks, order: order, nothingAtAll: nothingAtAll)
                        .frame(maxWidth: 1152, alignment: .leading)
                        .padding(.horizontal, 32)
                        .padding(.bottom, selecting || cut != nil ? 120 : 64)
                        .frame(maxWidth: .infinity)
                } header: {
                    if !nothingAtAll && model.snapshot.loaded { toolbar(order: order) }
                }
            }
            .background {
                // Clicking or dragging empty space: clears the selection, or draws a selection box.
                Color.clear
                    .contentShape(Rectangle())
                    .onTapGesture { clearSelection(); gridFocused = true }
                    .gesture(marqueeGesture(order: order))
            }
            .overlay(alignment: .topLeading) {
                if let marquee {
                    Rectangle()
                        .fill(Pad.brand500.opacity(0.1))
                        .overlay(Rectangle().strokeBorder(Pad.brand500, lineWidth: 1))
                        .frame(width: marquee.width, height: marquee.height)
                        .offset(x: marquee.minX, y: marquee.minY)
                        .allowsHitTesting(false)
                }
            }
            .coordinateSpace(name: "library")
            .onPreferenceChange(CardFramesKey.self) { frames = $0 }
        }
        .scrollContentBackground(.hidden)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        .focusable()
        .focused($gridFocused)
        .focusEffectDisabled()
        .onKeyPress(phases: .down) { press in handleKey(press, order: order) }
        .onDrop(of: [.fileURL], isTargeted: $fileDrop) { providers in
            LibraryDrag.handle(providers, onItems: { _ in }, onFiles: { importFiles($0, into: current) })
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
        .contextMenu { pageMenu(order: order) }
    }

    // MARK: Header

    private func header(nothingAtAll: Bool) -> some View {
        let path = current.isEmpty ? [] : model.breadcrumb(for: current)
        let here = path.last
        let course = path.last { $0.courseCode != nil }
        let live = model.snapshot.notebooks.filter { !$0.onShelf }
        let subtitle: String = {
            if let here {
                let n = model.snapshot.notebooksByFolder[here.id]?.count ?? 0
                let f = model.folders(in: here.id).count
                return ([plural(n, "notebook")] + (f > 0 ? [plural(f, "folder")] : [])).joined(separator: " · ")
            }
            let c = model.folders(in: "").filter { $0.courseCode != nil }.count
            return ([plural(live.count, "notebook")] + (c > 0 ? [plural(c, "course")] : [])).joined(separator: " · ")
        }()
        return HStack(alignment: .bottom, spacing: 16) {
            VStack(alignment: .leading, spacing: 4) {
                if !path.isEmpty {
                    HStack(spacing: 4) {
                        ForEach([("", "All notebooks")] + path.dropLast().map { ($0.id, $0.name) }, id: \.0) { crumb in
                            Button(crumb.1) { app.currentFolderId = crumb.0 }
                                .buttonStyle(CrumbStyle(drop: dropTarget == crumb.0))
                                .help("Open folder, or drop items here to move them")
                                .modifier(FolderDrop(folder: crumb.0, onItems: { moveTo($0, crumb.0) }, onFiles: { importFiles($0, into: crumb.0) }, dropTarget: $dropTarget))
                            Image(systemName: "chevron.right").font(Pad.font(10, .semibold)).foregroundStyle(Pad.textFaint)
                        }
                    }
                }
                HStack(spacing: 12) {
                    Text(here?.name ?? "All notebooks")
                        .font(Pad.font(30, .semibold))
                        .tracking(-0.75)
                        .foregroundStyle(Pad.text)
                        .lineLimit(2)
                    if let code = here?.courseCode, !(here?.name.contains(code) ?? false) {
                        Text(code)
                            .font(Pad.font(14, .semibold))
                            .foregroundStyle(Pad.emerald700)
                            .padding(.horizontal, 8).padding(.vertical, 2)
                            .background(Pad.emerald50, in: RoundedRectangle(cornerRadius: 8))
                    }
                }
                if model.snapshot.loaded {
                    Text(subtitle).font(Pad.sm).foregroundStyle(Pad.slate500)
                }
            }
            Spacer(minLength: 12)
            HStack(spacing: 8) {
                if let here, course == nil {
                    Button { app.openSources(courseId: here.id) } label: { Label("Make it a course", systemImage: "graduationcap") }
                        .buttonStyle(.padGhost)
                        .help("Link this folder to a course folder on the Mac")
                }
                if !nothingAtAll {
                    Button { pickAndImport(into: current, asBook: false) } label: { Label("Import", systemImage: "square.and.arrow.up") }
                        .buttonStyle(.padSecondary)
                        .help("Import PDFs or EPUBs")
                }
                newMenu
            }
        }
    }

    private var newMenu: some View {
        Menu {
            Button { dialog = .newNotebook(under: current) } label: { Label("Notebook", systemImage: "book.closed") }
                .keyboardShortcut("n", modifiers: .command)
            Button { dialog = .newCourse(under: current) } label: { Label("Course", systemImage: "graduationcap") }
            Button { dialog = .folderName(under: current, group: nil) } label: { Label("Folder", systemImage: "folder.badge.plus") }
                .keyboardShortcut("n", modifiers: [.command, .shift])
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
                .padding(.bottom, 24)
        } else {
            ResumeBanner(today: app.today, title: { id in model.snapshot.notebooks.first { $0.id == id }?.title }) { resume() }
                .padding(.bottom, app.today.remote == nil ? 0 : 16)
        }
        if current.isEmpty {
            DailySessionCard(today: app.today) { a in app.navigate(to: a.route) }
                .padding(.bottom, 20)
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
            Label(err, systemImage: "exclamationmark.triangle.fill")
                .font(Pad.sm).foregroundStyle(Pad.amber700)
                .padding(.bottom, 16)
        }
    }

    private var continueRow: some View {
        let live = model.snapshot.notebooks.filter { !$0.onShelf }
        let recent = (!model.snapshot.folders.isEmpty || live.count > 3 || !model.opened.isEmpty) ? model.continueNotebooks() : []
        let cols = windowWidth >= 1280 ? 4 : windowWidth >= 640 ? 2 : 1
        return Group {
            if !recent.isEmpty {
                VStack(alignment: .leading, spacing: 12) {
                    Text("Continue").font(Pad.font(14, .semibold)).foregroundStyle(Pad.slate700)
                    LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 12), count: cols), spacing: 12) {
                        ForEach(recent) { nb in
                            let loc = Library.folderOf(nb.folderId, folders: model.snapshot.folderMap).isEmpty ? nil : model.location(.notebook(nb))
                            ContinueCard(notebook: nb, location: loc, edited: editedText(nb), thumbs: app.thumbs, stamp: stamp(nb))
                                .onTapGesture { app.openNotebook(nb.id) }
                                .contextMenu { itemMenu([nb.id]) }
                        }
                    }
                }
                .padding(.bottom, 32)
            }
        }
    }

    // MARK: Toolbar

    private func toolbar(order: [String]) -> some View {
        HStack(spacing: 8) {
            PadField(placeholder: app.currentFolderId.isEmpty ? "Search by title…" : "Search all notebooks…", text: $query, icon: "magnifyingglass")
                .focused($searchFocused)
                .frame(maxWidth: 384)
            Spacer(minLength: 8)
            Picker("Sort by", selection: $sortRaw) {
                Text("Recently edited").tag(LibrarySort.recent.rawValue)
                Text("Newest first").tag(LibrarySort.newest.rawValue)
                Text("Oldest first").tag(LibrarySort.oldest.rawValue)
                Text("Title A–Z").tag(LibrarySort.title.rawValue)
            }
            .labelsHidden()
            .pickerStyle(.menu)
            .fixedSize()
            .help("Sort by")
            PadSegmented(selection: $view, items: [
                .init(value: "grid", label: nil, icon: "square.grid.2x2", help: "Grid"),
                .init(value: "list", label: nil, icon: "list.bullet", help: "List"),
            ], iconOnly: true)
            Button(selectMode ? "Done" : "Select") {
                if selectMode { clearSelection() } else { selectMode = true }
            }
            .buttonStyle(.pad(.ghost, pressed: selectMode))
        }
        .padding(.vertical, 10)
        .frame(maxWidth: 1152)
        .padding(.horizontal, 32)
        .frame(maxWidth: .infinity)
        .background(Pad.chrome)
        .overlay(alignment: .bottom) { Rectangle().fill(Pad.border.opacity(0.7)).frame(height: 1) }
        .padding(.bottom, 8)
    }

    // MARK: Content

    @ViewBuilder
    private func content(courses: [LibraryFolder], plain: [LibraryFolder], notebooks: [LibraryNotebook], order: [String], nothingAtAll: Bool) -> some View {
        if !model.snapshot.loaded {
            Text("Loading notebooks…").font(Pad.sm).foregroundStyle(Pad.slate500).frame(maxWidth: .infinity).padding(.vertical, 48)
        } else if nothingAtAll {
            firstNotebookCard
        } else if order.isEmpty {
            if searching {
                VStack(spacing: 8) {
                    Text("No matching notebooks").font(Pad.baseMedium).foregroundStyle(Pad.text)
                    Text("Try another title or clear your search to see all your notebooks.").font(Pad.sm).foregroundStyle(Pad.slate500)
                    Button("Clear search") { query = ""; searchFocused = true }.buttonStyle(.padSecondary).padding(.top, 8)
                }
                .frame(maxWidth: .infinity).padding(40).padCard().padding(.top, 24)
            } else {
                VStack(spacing: 8) {
                    Text(current.isEmpty ? "Nothing at the top level" : "This folder is empty").font(Pad.baseMedium).foregroundStyle(Pad.text)
                    Text("Drop PDFs here, use Import, or start a notebook. To bring in notebooks from elsewhere, select them and use Move to….")
                        .font(Pad.sm).foregroundStyle(Pad.slate500).multilineTextAlignment(.center).frame(maxWidth: 448)
                    Button { dialog = .newNotebook(under: current) } label: { Label("New notebook", systemImage: "plus") }
                        .buttonStyle(.padPrimary).padding(.top, 12)
                }
                .frame(maxWidth: .infinity).padding(.vertical, 48).padding(.horizontal, 24)
                .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(Pad.border, style: StrokeStyle(lineWidth: 1, dash: [5, 4])))
                .padding(.top, 24)
            }
        } else {
            VStack(alignment: .leading, spacing: 0) {
                if view == "list" || searching {
                    countsLine(folders: courses.count + plain.count, shown: notebooks.count, order: order)
                }
                if view == "list" {
                    VStack(spacing: 0) {
                        ForEach(Array((courses + plain).enumerated()), id: \.element.id) { i, f in
                            listRow(.folder(f), order: order, last: i == courses.count + plain.count - 1 && notebooks.isEmpty)
                        }
                        ForEach(Array(notebooks.enumerated()), id: \.element.id) { i, nb in
                            listRow(.notebook(nb), order: order, last: i == notebooks.count - 1)
                        }
                    }
                    .padCard()
                } else {
                    let nbCols = windowWidth >= 1280 ? 4 : windowWidth >= 1024 ? 3 : windowWidth >= 640 ? 2 : 1
                    let courseCols = windowWidth >= 1280 ? 3 : windowWidth >= 640 ? 2 : 1
                    if !courses.isEmpty {
                        GroupHeading(label: "Courses", count: courses.count).padding(.top, 20).padding(.bottom, 12)
                        grid(cols: courseCols) { ForEach(courses) { folderCard($0, order: order) } }
                    }
                    if !plain.isEmpty {
                        GroupHeading(label: "Folders", count: plain.count).padding(.top, courses.isEmpty ? 20 : 32).padding(.bottom, 12)
                        grid(cols: nbCols) { ForEach(plain) { folderCard($0, order: order) } }
                    }
                    if !notebooks.isEmpty {
                        GroupHeading(label: "Notebooks", count: notebooks.count).padding(.top, courses.isEmpty && plain.isEmpty ? 20 : 32).padding(.bottom, 12)
                        grid(cols: nbCols) { ForEach(notebooks) { notebookCard($0, order: order) } }
                    }
                }
                if notebooks.isEmpty && !searching && !current.isEmpty {
                    Text("No notebooks in this folder yet.").font(Pad.sm).foregroundStyle(Pad.textFaint).frame(maxWidth: .infinity).padding(.top, 24)
                }
            }
        }
    }

    private func grid<C: View>(cols: Int, @ViewBuilder _ content: () -> C) -> some View {
        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 12, alignment: .top), count: cols), alignment: .leading, spacing: 12, content: content)
    }

    private func countsLine(folders: Int, shown: Int, order: [String]) -> some View {
        let scope = searching ? model.snapshot.notebooks.filter { !$0.onShelf }.count : (model.snapshot.notebooksByFolder[current]?.count ?? 0)
        let parts = [folders > 0 ? plural(folders, "folder") : nil, shown > 0 || folders == 0 ? "\(shown) of \(plural(scope, "notebook"))" : nil].compactMap { $0 }
        let sel = order.filter(selected.contains)
        return HStack(spacing: 12) {
            if view == "list" {
                SelectCheck(selected: !sel.isEmpty, visible: true) {
                    if sel.count == order.count { clearSelection() } else { selected = Set(order) }
                }
                .padding(.leading, 12)
            }
            (Text(parts.joined(separator: " · ").uppercased()).tracking(0.6)
                + Text(searching ? " FOUND IN ALL FOLDERS" : "").tracking(0.6)
                + Text(searching && !current.isEmpty ? " · new items go to “\(model.snapshot.folderMap[current]?.name ?? "")”" : ""))
                .font(Pad.font(12, .medium))
                .foregroundStyle(Pad.textFaint)
        }
        .padding(.top, 16)
        .padding(.bottom, 12)
    }

    private var firstNotebookCard: some View {
        VStack(spacing: 8) {
            PadIconTile(icon: "book.closed", size: 48).padding(.bottom, 8)
            Text("Start your first notebook").font(Pad.font(18, .semibold)).foregroundStyle(Pad.text)
            Text("Import PDFs to write on, start a blank notebook, or set up a course to bring in its files from the Mac.")
                .font(Pad.sm).foregroundStyle(Pad.slate500).multilineTextAlignment(.center).frame(maxWidth: 448)
            HStack(spacing: 8) {
                Button { dialog = .newNotebook(under: current) } label: { Label("New notebook", systemImage: "plus") }.buttonStyle(.padPrimary)
                Button { dialog = .newCourse(under: current) } label: { Label("New course", systemImage: "graduationcap") }.buttonStyle(.padSecondary)
                Button { pickAndImport(into: current, asBook: false) } label: { Label("Import", systemImage: "square.and.arrow.up") }.buttonStyle(.padSecondary)
            }
            .padding(.top, 16)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 56).padding(.horizontal, 24)
        .padCard()
        .padding(.top, 32)
    }

    // MARK: Cards

    private func notebookCard(_ nb: LibraryNotebook, order: [String]) -> some View {
        let isSel = selected.contains(nb.id)
        return NotebookGridCard(notebook: nb, meta: meta(nb), location: searching ? model.location(.notebook(nb)) : nil,
                                thumbs: app.thumbs, stamp: stamp(nb), selected: isSel, selecting: selecting,
                                onToggle: { toggle(nb.id) }, menu: { itemMenu(menuIds(nb.id)) })
            .modifier(chrome(nb.id, order: order, open: { open(.notebook(nb)) }))
            .contextMenu { itemMenu(menuIds(nb.id)) }
            .background(frameReader(nb.id))
    }

    private func folderCard(_ f: LibraryFolder, order: [String]) -> some View {
        let isSel = selected.contains(f.id)
        let n = model.inside(f.id)
        let metaText = (searching ? "In \(model.location(.folder(f))) · " : "") + plural(n, "item")
        let activity = app.sources.runningJob(courseId: f.id).map(activityText)
        return Group {
            if f.courseCode != nil {
                CourseGridCard(folder: f, meta: metaText, activity: activity, selected: isSel, selecting: selecting, dropTarget: dropTarget == f.id,
                               onToggle: { toggle(f.id) }, onSources: { app.openSources(courseId: f.id) }, menu: { itemMenu(menuIds(f.id)) })
            } else {
                FolderGridCard(folder: f, meta: metaText, activity: activity, selected: isSel, selecting: selecting, dropTarget: dropTarget == f.id,
                               onToggle: { toggle(f.id) }, menu: { itemMenu(menuIds(f.id)) })
            }
        }
        .modifier(chrome(f.id, order: order, open: { open(.folder(f)) }, folder: f.id))
        .contextMenu { itemMenu(menuIds(f.id)) }
        .background(frameReader(f.id))
    }

    private func listRow(_ item: MacLibraryModel.Item, order: [String], last: Bool) -> some View {
        let isSel = selected.contains(item.id)
        let metaText: String = switch item {
        case .folder(let f): plural(model.inside(f.id), "item")
        case .notebook(let nb): meta(nb)
        }
        let course: String? = if case .folder(let f) = item { f.courseCode } else { nil }
        let activity = item.isFolder ? app.sources.runningJob(courseId: item.id).map(activityText) : nil
        return LibraryListRow(item: item, meta: metaText, location: searching ? model.location(item) : nil, activity: activity,
                              selected: isSel, selecting: selecting, dropTarget: dropTarget == item.id,
                              onToggle: { toggle(item.id) }, onSources: course == nil ? nil : { app.openSources(courseId: item.id) },
                              menu: { itemMenu(menuIds(item.id)) })
            .overlay(alignment: .bottom) { if !last { Rectangle().fill(Pad.slate100).frame(height: 1) } }
            .modifier(chrome(item.id, order: order, open: { open(item) }, folder: item.isFolder ? item.id : nil))
            .contextMenu { itemMenu(menuIds(item.id)) }
            .background(frameReader(item.id))
    }

    private func chrome(_ id: String, order: [String], open: @escaping () -> Void, folder: String? = nil) -> LibraryCardChrome {
        LibraryCardChrome(
            id: id,
            selected: selected.contains(id),
            cut: cut?.contains(id) ?? false,
            onClick: { click(id, order: order, open: open) },
            onDoubleClick: open,
            dragIds: { selected.contains(id) ? order.filter(selected.contains) : [id] },
            dropFolder: folder,
            onDropItems: folder.map { f in { ids in moveTo(ids, f) } },
            onDropFiles: folder.map { f in { urls in importFiles(urls, into: f) } },
            dropTarget: $dropTarget
        )
    }

    private func frameReader(_ id: String) -> some View {
        GeometryReader { geo in
            Color.clear.preference(key: CardFramesKey.self, value: [id: geo.frame(in: .named("library"))])
        }
    }

    // MARK: Text

    /// The preview's stamp: it changes with the newest edit and the amount of ink.
    private func stamp(_ nb: LibraryNotebook) -> Int64 { model.snapshot.thumbStamps[nb.id] ?? nb.createdAt }
    private func editedText(_ nb: LibraryNotebook) -> String { Library.edited(model.snapshot.edited[nb.id] ?? nb.createdAt, now: now).text }
    private func meta(_ nb: LibraryNotebook) -> String {
        "\(plural(model.snapshot.pages[nb.id] ?? 0, "section")) · \(editedText(nb))"
    }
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
        if !range && !toggleKey && !selecting {
            open()
            return
        }
        if range, let anchor, let a = order.firstIndex(of: anchor), let b = order.firstIndex(of: id) {
            let ids = order[min(a, b)...max(a, b)]
            selected = toggleKey ? selected.union(ids) : Set(ids)
        } else if toggleKey || selectMode {
            toggle(id)
        } else {
            // A plain click while others are selected selects just this one; double-click opens.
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

    private func marqueeGesture(order: [String]) -> some Gesture {
        DragGesture(minimumDistance: 4, coordinateSpace: .named("library"))
            .onChanged { g in
                if marquee == nil {
                    marqueeBase = NSEvent.modifierFlags.contains(.command) || NSEvent.modifierFlags.contains(.shift) ? selected : []
                    gridFocused = true
                }
                let r = CGRect(x: min(g.startLocation.x, g.location.x), y: min(g.startLocation.y, g.location.y),
                               width: abs(g.location.x - g.startLocation.x), height: abs(g.location.y - g.startLocation.y))
                marquee = r
                let hit = order.filter { frames[$0]?.intersects(r) ?? false }
                selected = marqueeBase.union(hit)
            }
            .onEnded { _ in
                marquee = nil
                if let first = selected.first { anchor = first }
            }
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
            dialog = .delete(sel)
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
        if all.allSatisfy({ selected.contains($0.id) }) {
            Button { selected.subtract(ids); if selected.isEmpty { selectMode = false } } label: { Label(all.count == 1 ? "Deselect" : "Clear Selection", systemImage: "xmark") }
        } else {
            Button { selectMode = true; selected.formUnion(ids); anchor = ids.first } label: { Label("Select", systemImage: "checkmark.circle") }
        }
        Button(role: .destructive) { dialog = .delete(ids) } label: { Label(one != nil ? "Delete…" : "Delete \(plural(all.count, "Item"))…", systemImage: "trash") }
    }

    @ViewBuilder
    private func pageMenu(order: [String]) -> some View {
        Button { dialog = .newNotebook(under: current) } label: { Label("New Notebook", systemImage: "book.closed") }
        Button { dialog = .newCourse(under: current) } label: { Label("New Course", systemImage: "graduationcap") }
        Button { dialog = .folderName(under: current, group: nil) } label: { Label("New Folder", systemImage: "folder.badge.plus") }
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

    private func resume() {
        Task {
            let lib = model
            guard let r = await app.today.resolveRemote(notebookExists: { id in lib.snapshot.notebooks.contains { $0.id == id } }) else { return }
            guard let nb = r.notebookId else {
                error = "The notebook you were studying on the other device was deleted."
                return
            }
            app.openNotebook(nb, sectionId: r.sectionId)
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
        panel.allowedContentTypes = [.pdf, UTType(filenameExtension: "epub") ?? .data]
        guard panel.runModal() == .OK else { return }
        importFiles(panel.urls, into: folder, asBook: asBook)
    }

    private func importFiles(_ urls: [URL], into folder: String, asBook: Bool = false) {
        Task {
            var last: String?
            for url in urls {
                last = await model.importFile(url: url, folderId: folder.isEmpty ? nil : folder, asBook: asBook) ?? last
            }
            if urls.count == 1, let last { app.openNotebook(last) }
        }
    }

    // MARK: - Bars and dialogs

    @ViewBuilder
    private var bottomBars: some View {
        VStack(spacing: 10) {
            if let toast {
                PadToast(message: toast.message) {
                    if let undo = toast.undo {
                        Button("Undo") { undo(); self.toast = nil }
                            .buttonStyle(.pad(.ghost, small: true))
                            .foregroundStyle(Pad.brand700)
                    }
                    Button { self.toast = nil } label: { Image(systemName: "xmark") }.buttonStyle(.padIcon(size: 28))
                }
                .frame(maxWidth: 448)
                .transition(.move(edge: .bottom).combined(with: .opacity))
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
            if mode == .library && selecting { selectionBar }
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
            Text(none ? "Select items" : "\(sel.count) selected").font(Pad.smMedium).foregroundStyle(Pad.slate800).padding(.horizontal, 8)
            if sel.count < order.count {
                Button("Select all") { selected = Set(order) }.buttonStyle(.pad(.ghost, small: true))
            }
            Spacer(minLength: 8)
            Button { dialog = .move(sel) } label: { Label("Move to…", systemImage: "folder") }.buttonStyle(.pad(.ghost, small: true)).disabled(none)
            Button { if let r = model.moveUp(sel) { movedToast(r.moved, target: r.target, undo: r.undo) } } label: { Label("Move up", systemImage: "arrow.up") }
                .buttonStyle(.pad(.ghost, small: true)).disabled(none || !canMoveUp).help("Move to the parent folder")
            Button { dialog = .folderName(under: current, group: sel) } label: { Label("Group", systemImage: "folder.badge.plus") }
                .buttonStyle(.pad(.ghost, small: true)).disabled(none).help("Put the selection in a new folder")
            Button { app.exportNotebooksVectorPDF(model.items(sel).filter { !$0.isFolder }.map(\.id)) } label: { Label("Export PDF", systemImage: "arrow.down.doc") }
                .buttonStyle(.pad(.ghost, small: true)).disabled(none || !canExport).help("Export the selected notebooks as one PDF")
            Button { dialog = .delete(sel) } label: { Label("Delete", systemImage: "trash") }.buttonStyle(.pad(.danger, small: true)).disabled(none)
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
                    if let id = try? model.createCourse(name: name, code: code, under: under) { app.openSources(courseId: id) }
                }
            case .folderName(let under, let group):
                NameDialog(title: group.map { "New folder with \(plural($0.count, "item"))" } ?? "New folder", placeholder: "Folder name", confirm: "Create", initial: "", onCancel: close) { name in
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
                NameDialog(title: item?.isFolder == true ? "Rename folder" : "Rename notebook", placeholder: item?.isFolder == true ? "Folder name" : "Notebook title",
                           confirm: "Rename", initial: item?.name ?? "", onCancel: close) { name in
                    close()
                    if item?.isFolder == true { try? model.renameFolder(id: id, name: name) } else { try? model.renameNotebook(id: id, title: name) }
                }
            case .move(let ids):
                MoveDialog(model: model, ids: ids, onCancel: close) { to in close(); moveTo(ids, to) }
            case .delete(let ids):
                DeleteDialog(model: model, ids: ids, onCancel: close) {
                    close()
                    let all = model.items(ids)
                    // Leave a folder that is going away for the nearest one that stays.
                    if !current.isEmpty, let gone = all.first(where: { $0.isFolder && Library.isWithin(current, $0.id, folders: model.snapshot.folderMap) }) {
                        app.currentFolderId = model.parentOf(gone)
                    }
                    if let undo = model.delete(ids) {
                        selected.subtract(ids)
                        showToast(all.count == 1 ? "Deleted “\(all[0].name)”" : "Deleted \(plural(all.count, "item"))", undo: undo)
                    }
                }
            }
        }
    }

    // MARK: - Recently Deleted

    private var deletedBody: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                Text("Recently deleted").font(Pad.font(30, .semibold)).tracking(-0.75).foregroundStyle(Pad.text)
                Text("Deleted notebooks and folders stay here for 30 days.").font(Pad.sm).foregroundStyle(Pad.slate500).padding(.top, 4).padding(.bottom, 24)
                if model.snapshot.deleted.isEmpty {
                    VStack(spacing: 8) {
                        PadIconTile(icon: "trash", tint: Pad.slate500, fill: Pad.slate100, size: 48).padding(.bottom, 8)
                        Text("Nothing deleted").font(Pad.font(18, .semibold)).foregroundStyle(Pad.text)
                        Text("What you delete on any device waits here before it's gone for good.").font(Pad.sm).foregroundStyle(Pad.slate500)
                    }
                    .frame(maxWidth: .infinity).padding(.vertical, 56).padCard()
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
                .foregroundStyle(item.isFolder ? Pad.brand600 : Pad.slate500)
                .frame(width: 32, height: 32)
                .background(item.isFolder ? Pad.brand50 : Pad.slate100, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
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

/// A breadcrumb: muted text that underlines in brand blue on hover, and rings as a drop target.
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
                .foregroundStyle(drop ? Pad.brand800 : hovering ? Pad.brand700 : Pad.slate500)
                .underline(hovering)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(drop ? Pad.brand100 : .clear, in: RoundedRectangle(cornerRadius: 6))
                .overlay { if drop { RoundedRectangle(cornerRadius: 6).strokeBorder(Pad.brand500, lineWidth: 2) } }
                .padding(.leading, -6)
                .onHover { hovering = $0 }
        }
    }
}

struct CardFramesKey: PreferenceKey {
    static let defaultValue: [String: CGRect] = [:]
    static func reduce(value: inout [String: CGRect], nextValue: () -> [String: CGRect]) {
        value.merge(nextValue()) { $1 }
    }
}

func plural(_ n: Int, _ one: String, _ many: String? = nil) -> String { "\(n) \(n == 1 ? one : (many ?? one + "s"))" }
