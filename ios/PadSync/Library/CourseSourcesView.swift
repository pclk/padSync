import QuickLook
import SwiftUI

/// A course's original files. Download the ones you pick, read them in place, or make a notebook
/// from a PDF to write on. Nothing here starts a processing job.
struct CourseSourcesView: View {
    enum Filter: String, CaseIterable { case all = "All", pdfs = "PDFs", downloaded = "Downloaded" }

    let course: CourseOffline
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""
    @State private var filter = Filter.all
    @State private var path: [CourseSource] = []
    /// The files ticked, by id, while choosing several.
    @State private var picked: Set<String>?
    @State private var toast: UndoToast?
    /// PDFs about to be notebooks, waiting for how their slides go on the page.
    @State private var asking: SlidesRequest?

    private var files: [CourseSource] {
        course.sources.filter { file in
            let shown = switch filter {
            case .all: true
            case .pdfs: file.isPDF
            case .downloaded: course.here.contains(file.id)
            }
            return shown && (query.isEmpty || file.path.localizedStandardContains(query))
        }
    }

    var body: some View {
        let files = files
        let groups = Dictionary(grouping: files, by: \.folder)
        NavigationStack(path: $path) {
            List {
                if !course.sources.isEmpty {
                    Picker("Show files", selection: $filter) {
                        ForEach(Filter.allCases, id: \.self) { Text($0.rawValue).tag($0) }
                    }
                    .pickerStyle(.segmented).listRowInsets(EdgeInsets()).listRowBackground(Color.clear)
                }
                ForEach(groups.keys.sorted { $0.localizedStandardCompare($1) == .orderedAscending }, id: \.self) { folder in
                    let inFolder = groups[folder] ?? []
                    Section {
                        ForEach(inFolder) { row($0) }
                    } header: {
                        HStack {
                            Text(folder.isEmpty ? files.first?.code ?? "Course" : folder)
                            Spacer()
                            if picked != nil { pickAll(inFolder, of: folder.isEmpty ? "the course folder" : folder) }
                        }
                    }
                }
            }
            .overlay {
                if course.readiness == nil {
                    ProgressView()
                } else if course.sources.isEmpty {
                    ContentUnavailableView("No sources yet", systemImage: "doc.on.doc",
                                           description: Text("Scan the course folder on your Mac, then let both devices sync."))
                } else if files.isEmpty {
                    if !query.isEmpty { ContentUnavailableView.search(text: query) }
                    else if filter == .downloaded {
                        ContentUnavailableView("Nothing downloaded", systemImage: "arrow.down.circle",
                                               description: Text("In All, tap the arrow beside a file, or Select to choose several."))
                    } else { ContentUnavailableView("No PDFs", systemImage: "doc.richtext") }
                }
            }
            .safeAreaInset(edge: .bottom) { footer }
            .navigationTitle(picked == nil ? "\(course.sources.first?.code ?? "Course") Sources" : "Choose files")
            .navigationBarTitleDisplayMode(.inline)
            .searchable(text: $query, prompt: "File or folder")
            .toolbar {
                if let picked {
                    ToolbarItem(placement: .topBarLeading) {
                        let all = files.allSatisfy { picked.contains($0.id) }
                        Button(all ? "Deselect shown" : "Select all shown") { pick(files, !all) }.disabled(files.isEmpty)
                    }
                    ToolbarItem(placement: .confirmationAction) { Button("Cancel") { self.picked = nil } }
                } else {
                    ToolbarItem(placement: .topBarLeading) {
                        Button("Select") { picked = [] }.disabled(course.sources.isEmpty).accessibilityIdentifier("sources-select")
                    }
                    ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
                }
            }
            .navigationDestination(for: CourseSource.self) { file in
                CourseSourceReader(file: file, course: course) { makeNotebooks([file]) }
            }
        }
        .tint(Color.brand)
        .overlay(alignment: .top) { ImportStatusBanner() }
        .overlay(alignment: .bottom) { UndoToastView(toast: $toast) }
        .sheet(item: $asking) { SlidesSheet(request: $0) }
        .task(id: model.sync.lastSyncedAt) { await course.inspect() }
    }

    // MARK: Files

    @ViewBuilder private func row(_ file: CourseSource) -> some View {
        if let picked {
            let on = picked.contains(file.id)
            Button { pick([file], !on) } label: {
                HStack(spacing: 14) {
                    Image(systemName: on ? "checkmark.circle.fill" : "circle")
                        .font(.title2).foregroundStyle(on ? Color.brand : Color.secondary)
                    details(file)
                }.contentShape(.rect)
            }
            .buttonStyle(.plain).accessibilityAddTraits(on ? .isSelected : [])
        } else {
            HStack(spacing: 8) {
                Button { path.append(file) } label: { details(file).contentShape(.rect) }.buttonStyle(.plain)
                if course.fetching != nil, course.fetching == file.storedId {
                    ProgressView().frame(width: 44, height: 44)
                } else if !course.here.contains(file.id), file.storedId != nil, !isWaiting(file) {
                    Button { Task { await course.keep([file]) } } label: {
                        Image(systemName: "arrow.down.circle").font(.title2).frame(width: 44, height: 44).contentShape(.rect)
                    }
                    .buttonStyle(.borderless).accessibilityLabel("Download \(file.name)")
                }
                Menu { menu(file) } label: {
                    Image(systemName: "ellipsis.circle").font(.title2).frame(width: 44, height: 44).contentShape(.rect)
                }
                .buttonStyle(.borderless).accessibilityLabel("Options for \(file.name)")
            }
        }
    }

    private func details(_ file: CourseSource) -> some View {
        HStack(spacing: 14) {
            Image(systemName: file.isPDF ? "doc.richtext" : file.isMedia ? "play.rectangle" : "doc")
                .font(.title2).foregroundStyle(Color.brand).frame(width: 32)
            VStack(alignment: .leading, spacing: 4) {
                Text(file.name).lineLimit(2)
                HStack(spacing: 8) {
                    Text(file.size, format: .byteCount(style: .file))
                    if course.here.contains(file.id) {
                        tag("Downloaded", "checkmark.circle")
                    } else if isWaiting(file) {
                        tag("Waiting", "clock")
                    } else if file.documentId == nil {
                        tag("Requires Mac", "desktopcomputer")
                    }
                    if course.isDrawnOn(file) { tag("Notebook", "book.closed") }
                }.font(.caption).foregroundStyle(.secondary)
                if !course.here.contains(file.id), let reason = file.storedId.flatMap({ course.failures[$0] }) {
                    Text(reason).font(.caption).foregroundStyle(Color.warning).lineLimit(3)
                }
            }
            Spacer(minLength: 0)
        }.padding(.vertical, 5)
    }

    /// A Label in a list spaces its icon as a row's.
    private func tag(_ text: String, _ symbol: String) -> some View {
        HStack(spacing: 4) { Image(systemName: symbol).accessibilityHidden(true); Text(text) }
    }

    /// Chosen, and the running download hasn't come to it.
    private func isWaiting(_ file: CourseSource) -> Bool {
        course.progress != nil && course.chosen.contains(file.id) && !course.here.contains(file.id)
            && file.storedId.map { course.failures[$0] == nil && course.fetching != $0 } ?? false
    }

    @ViewBuilder private func menu(_ file: CourseSource) -> some View {
        let notebooks = course.notebooks(on: file)
        ForEach(notebooks) { notebook in
            Button("Open “\(notebook.title)”", systemImage: "book.closed") { model.openFromSources(notebook.id) }
        }
        if !model.isPhone, file.canBeNotebook {
            Button(notebooks.isEmpty ? "New notebook…" : "Another notebook…", systemImage: "square.and.pencil") { makeNotebooks([file]) }
                .disabled(model.importer.busy)
        }
        if course.here.contains(file.id) {
            if notebooks.isEmpty {
                Button("Remove download", systemImage: "trash", role: .destructive) { Task { await course.remove([file]) } }
            } else {
                Text("Stays downloaded for its notebook")
            }
        } else if file.storedId != nil {
            Button("Download", systemImage: "arrow.down.circle") { Task { await course.keep([file]) } }
        }
    }

    // MARK: Choosing several

    private func pick(_ files: [CourseSource], _ on: Bool) {
        let ids = Set(files.map(\.id))
        picked = on ? (picked ?? []).union(ids) : (picked ?? []).subtracting(ids)
    }

    private func pickAll(_ files: [CourseSource], of folder: String) -> some View {
        let all = files.allSatisfy { picked?.contains($0.id) == true }
        return Button(all ? "Deselect" : "Select") { pick(files, !all) }
            .font(.footnote).textCase(nil).accessibilityLabel("\(all ? "Deselect" : "Select") everything in \(folder)")
    }

    @ViewBuilder private var footer: some View {
        if let picked {
            let files = course.sources.filter { picked.contains($0.id) }
            let missing = files.filter { !course.here.contains($0.id) && $0.storedId != nil }
            let pdfs = files.filter(\.canBeNotebook)
            let removable = files.filter { course.here.contains($0.id) && !course.isDrawnOn($0) }
            VStack(spacing: 10) {
                Text(files.isEmpty ? "Tick the files you want" : "\(files.count) selected · \(files.reduce(0) { $0 + $1.size }.formatted(.byteCount(style: .file)))")
                    .font(.footnote).foregroundStyle(Color.quiet).monospacedDigit()
                HStack(spacing: 10) {
                    Button("Remove", role: .destructive) {
                        self.picked = nil
                        Task { await course.remove(removable) }
                    }
                    .buttonStyle(.bordered).tint(.red).disabled(removable.isEmpty).accessibilityLabel("Remove \(removable.count) downloads")
                    if !model.isPhone {
                        Button(pdfs.count > 1 ? "\(pdfs.count) new notebooks…" : "New notebook…", systemImage: "square.and.pencil") { makeNotebooks(pdfs) }
                            .buttonStyle(.bordered).disabled(pdfs.isEmpty || model.importer.busy)
                    }
                    Button(missing.isEmpty ? "Download" : "Download \(missing.count)", systemImage: "arrow.down.circle") {
                        self.picked = nil
                        Task { await course.keep(missing) }
                    }
                    .buttonStyle(.borderedProminent).disabled(missing.isEmpty).accessibilityIdentifier("sources-download")
                }
            }
            .padding(.vertical, 12).frame(maxWidth: .infinity).background(.bar)
        } else if let p = course.progress {
            HStack(spacing: 12) {
                ProgressView(value: Double(p.done), total: Double(max(1, p.total))).frame(width: 90)
                Text(p.current.map { "Downloading \($0)…" } ?? "Downloading…").font(.callout).lineLimit(1)
                Button("Cancel") { course.cancel() }
            }
            .padding(12).frame(maxWidth: .infinity).background(.bar)
        }
    }

    private func makeNotebooks(_ files: [CourseSource]) {
        let here = files.first { course.here.contains($0.id) }?.localURL
        asking = SlidesRequest(titles: files.map { Importer.title($0.name) }, preview: here) { slides, title in
            picked = nil
            Task {
                let made = await model.makeNotebooks(from: files, in: course, slides: slides, title: title)
                if made.count > 1 {
                    withAnimation { toast = UndoToast(message: "Made \(made.count) notebooks in this course", actionTitle: "Show") { dismiss() } }
                }
            }
        }
    }
}

extension CourseSource {
    var isMedia: Bool {
        ["mp4", "m4v", "mov", "mp3", "m4a", "wav", "aac"].contains((name as NSString).pathExtension.lowercased())
    }

    /// Pages to write on come from a PDF, up to what any import takes.
    var canBeNotebook: Bool { isPDF && storedId != nil && size <= Int64(Importer.maxPDFBytes) }

    /// Where this device keeps the file. Notebooks drawn on a shared PDF read the same copy.
    var localURL: URL? {
        if let documentId { return PDFFiles.localURL(documentId) }
        let kept = storedId.map { PDFFiles.folder.appendingPathComponent("originals", isDirectory: true).appendingPathComponent($0) }
        let type = (name as NSString).pathExtension
        return type.isEmpty ? kept : kept?.appendingPathExtension(type)
    }

    var isHere: Bool { localURL.map { FileManager.default.fileExists(atPath: $0.path) } ?? false }

    /// Puts the file on this device: from the server when it has a copy, or straight from the Mac.
    @MainActor func download() async throws {
        if isHere { return }
        if let documentId, (try? await PDFStore.shared.prefetch(documentId)) != nil { return }
        try Task.checkCancellation()
        guard let host = await LecternHost.fetch(), let url = host.file(course: code, path: path) else {
            throw PDFFiles.Failure.unavailable(documentId == nil
                ? "This file needs the Mac bridge. Start it on your Mac and try again."
                : "Check your connection. If this PDF hasn’t uploaded yet, open padSync on your Mac to finish syncing.")
        }
        try await saveOriginal(from: url)
    }

    /// Same signed file route as citations. The server copy may still be in the Mac's
    /// upload queue. Check the scan before keeping the file under its id.
    private func saveOriginal(from url: URL) async throws {
        guard var target = localURL else { throw PDFFiles.Failure.unavailable("Scan the course folder on your Mac and sync again.") }
        let (temp, response) = try await URLSession.shared.download(from: url)
        let fm = FileManager.default
        defer { try? fm.removeItem(at: temp) }
        guard (response as? HTTPURLResponse)?.statusCode == 200 else {
            throw PDFFiles.Failure.unavailable("Check the original on your Mac and scan the course folder again.")
        }
        guard try temp.resourceValues(forKeys: [.fileSizeKey]).fileSize == Int(size),
              try Importer.sha256Hex(temp) == fingerprint else {
            throw PDFFiles.Failure.unavailable("The file has changed. Scan the course folder on your Mac and sync again.")
        }
        try Task.checkCancellation()
        try fm.createDirectory(at: target.deletingLastPathComponent(), withIntermediateDirectories: true)
        if !isHere { try fm.moveItem(at: temp, to: target) }
        if documentId == nil {
            // Recordings and whole textbooks can be fetched again: keep them out of backups.
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try? target.setResourceValues(values)
        }
    }
}

private struct CourseSourceReader: View {
    let file: CourseSource
    let course: CourseOffline
    let makeNotebook: () -> Void
    @Environment(AppModel.self) private var model
    @State private var location: URL?
    @State private var error: String?
    @State private var attempt = 0

    var body: some View {
        Group {
            if !course.sources.contains(file) {
                ContentUnavailableView("Source changed", systemImage: "doc.badge.clock",
                                       description: Text("Return to Sources to see the current files."))
            } else if let location {
                if file.isMedia {
                    RecordingView(url: location, start: 0)
                } else if QLPreviewController.canPreview(location as NSURL) {
                    OriginalPreview(url: location, name: file.name)
                } else {
                    ShareLink(item: location, label: { Label("Open in another app", systemImage: "square.and.arrow.up") })
                }
            } else if let error {
                ContentUnavailableView {
                    Label("Couldn’t open the file", systemImage: "doc.badge.ellipsis")
                } description: { Text(error) } actions: {
                    Button("Try again") { attempt += 1 }.buttonStyle(.borderedProminent)
                }
            } else {
                ProgressView("Opening \(file.name)…")
            }
        }
        .navigationTitle(file.name)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if !model.isPhone, file.canBeNotebook {
                ToolbarItem(placement: .primaryAction) {
                    if let notebook = course.notebooks(on: file).first {
                        Button("Open notebook", systemImage: "book.closed") { model.openFromSources(notebook.id) }
                    } else {
                        Button("New notebook…", systemImage: "square.and.pencil", action: makeNotebook)
                            .disabled(location == nil || model.importer.busy)
                    }
                }
            }
        }
        .task(id: attempt) { await open() }
    }

    /// A document is saved here to be read, as when it's downloaded. A recording plays from the Mac
    /// unless it was downloaded.
    private func open() async {
        error = nil
        do {
            if file.isMedia, !file.isHere {
                guard let host = await LecternHost.fetch(), let url = host.file(course: file.code, path: file.path) else {
                    throw PDFFiles.Failure.unavailable("This file needs the Mac bridge. Start it on your Mac and try again.")
                }
                location = url
                return
            }
            try await course.fetchFile(file)
            location = file.localURL
            await course.inspect()
        } catch {
            if !Task.isCancelled { self.error = error.localizedDescription }
        }
    }
}

/// Quick Look supplies the full document reader, including PDF zoom and page navigation.
/// Use the scanned filename for the title instead of the cache's fingerprint.
private struct OriginalPreview: UIViewControllerRepresentable {
    let url: URL
    let name: String

    final class Item: NSObject, QLPreviewItem, QLPreviewControllerDataSource {
        let previewItemURL: URL?
        let previewItemTitle: String?
        init(_ url: URL, _ title: String) { previewItemURL = url; previewItemTitle = title }
        func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }
        func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem { self }
    }

    func makeCoordinator() -> Item { Item(url, name) }
    func makeUIViewController(context: Context) -> QLPreviewController {
        let controller = QLPreviewController()
        controller.dataSource = context.coordinator
        controller.view.accessibilityIdentifier = "source-preview"
        return controller
    }
    func updateUIViewController(_ controller: QLPreviewController, context: Context) {}
}
